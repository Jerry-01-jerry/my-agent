'use strict';

require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { buildDependencyGraph } = require('../project/role-dependencies');
const {
  DISPATCH_POLICY_VERSION,
  LARGE_PROJECT_THRESHOLDS,
  classifyProjectPlan,
  createDefaultNodeAdapter,
} = require('../project/role-plan');

const FORBIDDEN_LEADER_IPC_FIELDS = [
  'draftingAuth',
  'paidGrants',
  'approvedDraftingCard',
  'draftingLedger',
  'draftingReceipt',
  'actor',
  'ownerWho',
  'discussionMaxCalls',
];

function withTempProject(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-role-plan-'));
  function write(rel, content) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  try {
    for (const [rel, content] of Object.entries(files)) write(rel, content);
    return run(root, write);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function loadLeaderIpcHandlers(mainPath = path.join(__dirname, '..', 'main.js')) {
  const src = fs.readFileSync(mainPath, 'utf8');
  const start = src.indexOf("ipcMain.handle('leader:propose',");
  const end = src.indexOf("ipcMain.handle('leader:dispatch',", start);
  assert.ok(start >= 0 && end > start, 'main.js must define leader:propose and leader:message before leader:dispatch');
  const slice = src.slice(start, end);

  const handlers = {};
  const received = { propose: [], message: [] };
  const state = {
    isLeaderSender: true,
    scopeResult: { ok: true, spaceId: 'sp1', selectionRevision: 1 },
    spaceMeta: { isCasual: false, bindingStatus: 'ok' },
    quotaRefreshes: [],
  };

  vm.runInNewContext(slice, {
    ipcMain: {
      handle: (channel, fn) => {
        handlers[channel] = fn;
      },
    },
    isLeaderWindowSender: () => state.isLeaderSender,
    spacesManager: {
      validateScope: () => state.scopeResult,
      getSpaceMeta: () => state.spaceMeta,
      getRuntime: () => ({
        leader: {
          propose: async (payload) => {
            received.propose.push(payload);
            return { ok: true, draft: { planId: 'pplan-1', revision: 1, plan: { tasks: [{ providerId: 'openai' }] } } };
          },
          handleOwnerMessage: async (payload) => {
            received.message.push(payload);
            return { ok: true, draft: { planId: 'pplan-1', revision: 2, plan: { tasks: [{ providerId: 'deepseek' }] } } };
          },
        },
      }),
    },
    triggerConfirmCardQuotaRefresh: (...args) => state.quotaRefreshes.push(args),
  });

  return { slice, handlers, received, state };
}

function makeBaseContext(files, options = {}) {
  return withTempProject(files, (root, write) => {
    const entries = options.entries || Object.keys(files);
    const graph = options.skipGraph
      ? null
      : buildDependencyGraph({
          root,
          entries,
          aliases: options.graphAliases || new Map(),
          complete: options.complete !== false,
          caseInsensitive: Boolean(options.caseInsensitive),
        });
    const candidateGraph = options.candidateFiles
      ? (() => {
          for (const [rel, content] of Object.entries(options.candidateFiles)) write(rel, content);
          return buildDependencyGraph({
            root,
            entries: options.candidateEntries || [...new Set([...entries, ...Object.keys(options.candidateFiles)])],
            aliases: options.graphAliases || new Map(),
            complete: options.candidateComplete !== false,
            caseInsensitive: Boolean(options.caseInsensitive),
          });
        })()
      : undefined;
    return options.run({ root, graph, candidateGraph, baselineFiles: Object.keys(files) });
  });
}

function makeTestFingerprint(overrides = {}) {
  return {
    supportedCommand: true,
    command: 'npm test',
    fingerprint: 'sha256-baseline-tests',
    ...overrides,
  };
}

function makeAdapter(overrides = {}) {
  return createDefaultNodeAdapter({
    modules: [
      { id: 'mod-a', dir: 'src/a', entries: ['src/a/index.js'], kind: 'lib' },
      { id: 'mod-b', dir: 'src/b', entries: ['src/b/index.js'], kind: 'lib' },
      { id: 'mod-c', dir: 'src/c', entries: ['src/c/index.js'], kind: 'lib' },
      { id: 'cli-mod', dir: 'src/cli', entries: ['src/cli/main.js'], kind: 'cli' },
    ],
    ...overrides,
  });
}

async function runRolePlanTests(test) {
  await test('R11-B IPC-1: leader:propose 与 leader:message 共用同一清洗函数，剥离全部 8 个伪造字段且不修改原对象', async () => {
    const { slice, handlers, received } = loadLeaderIpcHandlers();
    assert.ok(typeof handlers['leader:propose'] === 'function');
    assert.ok(typeof handlers['leader:message'] === 'function');

    const proposeBody = slice.slice(0, slice.indexOf("ipcMain.handle('leader:message',"));
    const messageBody = slice.slice(slice.indexOf("ipcMain.handle('leader:message',"));
    assert.match(proposeBody, /sanitizeLeaderIpcPayload\s*\(/, 'leader:propose 必须调用共用清洗函数');
    assert.match(messageBody, /sanitizeLeaderIpcPayload\s*\(/, 'leader:message 必须调用共用清洗函数');

    const forgedExtras = {
      draftingAuth: { approved: true },
      paidGrants: [{ providerId: 'deepseek', maxCalls: 99 }],
      approvedDraftingCard: { id: 'forged-card' },
      draftingLedger: { balance: 9999 },
      draftingReceipt: { receiptId: 'forged' },
      actor: 'host',
      ownerWho: 'admin-override',
      discussionMaxCalls: 999,
    };

    for (const [channel, bucket] of [['leader:propose', 'propose'], ['leader:message', 'message']]) {
      const payload = {
        text: `测试请求-${channel}`,
        scope: { spaceId: 'sp1', selectionRevision: 1 },
        providerId: 'openai',
        action: 'discuss',
        skipFolderSearch: true,
        ...forgedExtras,
      };
      const snapshotBefore = JSON.parse(JSON.stringify(payload));
      const res = await handlers[channel]({}, payload);
      assert.equal(res.ok, true);
      assert.deepEqual(payload, snapshotBefore, `${channel} 不得就地修改输入对象`);
      const forwarded = received[bucket].at(-1);
      assert.equal(forwarded.text, payload.text);
      assert.deepEqual(forwarded.scope, payload.scope);
      assert.equal(forwarded.providerId, 'openai');
      assert.equal(forwarded.action, 'discuss');
      assert.equal(forwarded.skipFolderSearch, true);
      for (const key of FORBIDDEN_LEADER_IPC_FIELDS) {
        assert.equal(Object.hasOwn(forwarded, key), false, `${channel} 必须剥离 ${key}`);
      }
    }
  });

  await test('R11-B IPC-2: leader:propose 与 leader:message 处理非对象输入回退空对象并保留 sender/scope/binding 校验', async () => {
    const { handlers, received, state } = loadLeaderIpcHandlers();

    for (const badInput of [null, undefined, 'hello', 42, true, ['x']]) {
      for (const [channel, bucket] of [['leader:propose', 'propose'], ['leader:message', 'message']]) {
        const res = await handlers[channel]({}, badInput);
        assert.equal(res.ok, true);
        assert.deepEqual(Object.keys(received[bucket].at(-1)), [], `${channel} 非对象输入应回退为空对象`);
      }
    }

    state.isLeaderSender = false;
    assert.deepEqual(JSON.parse(JSON.stringify(await handlers['leader:propose']({}, { text: 'a' }))), { ok: false, error: 'INVALID_SENDER' });
    assert.deepEqual(JSON.parse(JSON.stringify(await handlers['leader:message']({}, { text: 'a' }))), { ok: false, error: 'INVALID_SENDER' });

    state.isLeaderSender = true;
    state.scopeResult = { ok: false, error: 'STALE_CONTEXT' };
    assert.deepEqual(JSON.parse(JSON.stringify(await handlers['leader:propose']({}, { text: 'a' }))), { ok: false, error: 'STALE_CONTEXT' });
    assert.deepEqual(JSON.parse(JSON.stringify(await handlers['leader:message']({}, { text: 'a' }))), { ok: false, error: 'STALE_CONTEXT' });

    state.scopeResult = { ok: true, spaceId: 'sp1', selectionRevision: 1 };
    state.spaceMeta = { isCasual: false, bindingStatus: 'missing', bindingWarning: '目录缺失' };
    assert.equal((await handlers['leader:propose']({}, { text: 'a' })).error, 'BINDING_CHANGED');
    assert.equal((await handlers['leader:message']({}, { text: 'a' })).error, 'BINDING_CHANGED');
  });

  await test('R11-B 分级消费 C1 依赖图结果，不直接引入或调用 acorn 解析源码', () => {
    const rolePlanSrc = fs.readFileSync(path.join(__dirname, '..', 'project', 'role-plan.js'), 'utf8');
    assert.equal(/\bacorn\b/.test(rolePlanSrc), false, 'project/role-plan.js 不得直接解析 JS AST');
    assert.match(rolePlanSrc, /require\(['"]\.\/role-dependencies['"]\)/);
  });

  await test('R11-B 阈值上下界：模块数 2 vs 3、写路径数 11 vs 12、跨模块接口 1 vs 2 及高风险标志', () => {
    const files = {
      'src/a/index.js': 'exports.a = 1;',
      'src/b/index.js': 'exports.b = 1;',
      'src/c/index.js': 'exports.c = 1;',
    };
    for (let i = 1; i <= 12; i++) files[`src/a/f${i}.js`] = `exports.v = ${i};`;
    makeBaseContext(files, {
      run: ({ graph, baselineFiles }) => {
        const adapter = makeAdapter();
        const mkDraft = (writes, extra = {}) => ({
          acceptanceItems: [{ id: 'AC-1', text: '完成功能验收' }],
          tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: [writes[0]?.path || writes[0]], writes }],
          ...extra,
        });

        // 模块数 2 (architecture) vs 3 (large)
        const twoMods = classifyProjectPlan({
          draft: mkDraft(['src/a/index.js', 'src/b/index.js']),
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(twoMods.policyVersion, DISPATCH_POLICY_VERSION);
        assert.equal(twoMods.counts.modules, 2);
        assert.equal(twoMods.tier, 'architecture');
        assert.equal(twoMods.dispatchAllowed, true);

        const threeMods = classifyProjectPlan({
          draft: mkDraft(['src/a/index.js', 'src/b/index.js', 'src/c/index.js']),
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(threeMods.counts.modules, LARGE_PROJECT_THRESHOLDS.minModules);
        assert.equal(threeMods.tier, 'large');
        assert.ok(threeMods.largeReasons.includes('module-threshold'));

        // 写路径数 11 (architecture) vs 12 (large)
        const elevenPaths = classifyProjectPlan({
          draft: mkDraft(Array.from({ length: 11 }, (_, i) => `src/a/f${i + 1}.js`)),
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(elevenPaths.counts.writePaths, 11);
        assert.equal(elevenPaths.tier, 'architecture');

        const twelvePaths = classifyProjectPlan({
          draft: mkDraft(Array.from({ length: 12 }, (_, i) => `src/a/f${i + 1}.js`)),
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(twelvePaths.counts.writePaths, LARGE_PROJECT_THRESHOLDS.minWritePaths);
        assert.equal(twelvePaths.tier, 'large');
        assert.ok(twelvePaths.largeReasons.includes('write-path-threshold'));

        // 新增跨模块接口 1 (architecture) vs 2 (large)
        const api1 = { from: 'src/a/index.js', to: 'src/b/index.js', id: 'api1', signature: { args: [{ name: 'x', type: 'string', required: true }], error: 'E1' } };
        const api2 = { from: 'src/b/index.js', to: 'src/a/index.js', id: 'api2', signature: { args: [{ name: 'y', type: 'number', required: false }], error: 'E2' } };

        const oneIface = classifyProjectPlan({
          draft: mkDraft(['src/a/index.js', 'src/b/index.js']),
          baselineFiles,
          dependencyGraph: graph,
          beforeContracts: [],
          afterContracts: [api1],
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(oneIface.counts.changedCrossModuleInterfaces, 1);
        assert.equal(oneIface.tier, 'architecture');

        const twoIface = classifyProjectPlan({
          draft: mkDraft(['src/a/index.js', 'src/b/index.js']),
          baselineFiles,
          dependencyGraph: graph,
          beforeContracts: [],
          afterContracts: [api1, api2],
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(twoIface.counts.changedCrossModuleInterfaces, 2);
        assert.equal(twoIface.tier, 'large');
        assert.ok(twoIface.largeReasons.includes('cross-module-interface-threshold'));

        // 不兼容公开接口变更（可选转必填、删导出、改错误协议）-> large
        const incompatible = classifyProjectPlan({
          draft: mkDraft(['src/a/index.js', 'src/b/index.js']),
          baselineFiles,
          dependencyGraph: graph,
          beforeContracts: [{ ...api2, signature: { args: [{ name: 'y', type: 'number', required: false }], exports: ['fnA', 'fnB'], error: 'E2' } }],
          afterContracts: [{ ...api2, signature: { args: [{ name: 'y', type: 'number', required: true }], exports: ['fnA'], error: 'E2_NEW' } }],
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(incompatible.tier, 'large');
        assert.equal(incompatible.contracts.hasIncompatiblePublicInterface, true);
        assert.ok(incompatible.largeReasons.includes('incompatible-public-interface'));
      },
    });
  });

  await test('R11-B 持久化迁移与权限边界变更触发大项目；移动计两端且阻断直通', () => {
    const files = {
      'src/a/index.js': 'exports.a = 1;',
      'src/a/db-migrate.js': 'exports.up = () => {};',
      'src/a/rbac.js': 'exports.allow = () => true;',
    };
    for (let i = 1; i <= 10; i++) files[`src/a/f${i}.js`] = `exports.v = ${i};`;
    makeBaseContext(files, {
      run: ({ graph, baselineFiles }) => {
        const adapter = makeAdapter({
          persistencePaths: ['src/a/db-migrate.js'],
          permissionPaths: ['src/a/rbac.js'],
        });

        const persistRes = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '迁移表结构' }],
            tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/db-migrate.js'], writes: ['src/a/db-migrate.js'] }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(persistRes.tier, 'large');
        assert.equal(persistRes.risks.hasPersistenceMigration, true);

        const permRes = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '调整权限策略' }],
            tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/rbac.js'], writes: ['src/a/rbac.js'] }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(permRes.tier, 'large');
        assert.equal(permRes.risks.hasPermissionBoundaryChange, true);

        // 10 个普通路径 + 1 个移动（两端均为新/旧路径，共 12）-> large
        const move12 = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '重命名' }],
            tasks: [{
              id: 't1',
              writer: 'qoder',
              acceptanceId: 'AC-1',
              entries: ['src/a/f1.js'],
              writes: [
                ...Array.from({ length: 10 }, (_, i) => `src/a/f${i + 1}.js`),
                { op: 'move', fromPath: 'src/a/index.js', toPath: 'src/a/index-moved.js' },
              ],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(move12.counts.writePaths, 12);
        assert.equal(move12.risks.hasMove, true);
        assert.equal(move12.tier, 'large');

        // 9 个普通路径 + 1 个移动 = 11 -> architecture（同时单个移动不可走小任务直通）
        const move11 = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '重命名' }],
            tasks: [{
              id: 't1',
              writer: 'qoder',
              acceptanceId: 'AC-1',
              entries: ['src/a/f1.js'],
              writes: [
                ...Array.from({ length: 9 }, (_, i) => `src/a/f${i + 1}.js`),
                { op: 'move', fromPath: 'src/a/index.js', toPath: 'src/a/index-moved.js' },
              ],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(move11.counts.writePaths, 11);
        assert.equal(move11.tier, 'architecture');

        const singleMove = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '单文件移动' }],
            tasks: [{
              id: 't1',
              writer: 'qoder',
              acceptanceId: 'AC-1',
              entries: ['src/a/index.js'],
              writes: [{ op: 'move', fromPath: 'src/a/index.js', toPath: 'src/a/moved.js' }],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(singleMove.tier, 'architecture');
      },
    });
  });

  await test('R11-B 大小写/Unicode/别名去重，同名目录不误合，拆并任务与改显示名不改已核实计数', () => {
    const nfcName = 'caf\u00e9.js';
    const nfdName = 'cafe\u0301.js';
    const files = {
      [`src/a/${nfcName}`]: 'exports.cafe = 1;',
      'packages/alpha/src/entry.js': 'exports.alpha = 1;',
      'packages/beta/src/entry.js': 'exports.beta = 1;',
      'packages/gamma/src/entry.js': 'exports.gamma = 1;',
    };
    for (let i = 1; i <= 10; i++) files[`src/a/p${i}.js`] = `exports.p = ${i};`;

    makeBaseContext(files, {
      caseInsensitive: true,
      run: ({ graph, baselineFiles }) => {
        const adapter = createDefaultNodeAdapter({
          caseInsensitive: true,
          pathAliases: new Map([['@modA/', 'src/a/']]),
          modules: [
            { id: 'mod-a', dir: 'src/a', entries: [`src/a/${nfcName}`], kind: 'lib' },
            { id: 'pkg-alpha', dir: 'packages/alpha/src', entries: ['packages/alpha/src/entry.js'], kind: 'lib' },
            { id: 'pkg-beta', dir: 'packages/beta/src', entries: ['packages/beta/src/entry.js'], kind: 'lib' },
            { id: 'pkg-gamma', dir: 'packages/gamma/src', entries: ['packages/gamma/src/entry.js'], kind: 'lib' },
          ],
        });

        // 13 条写法（含大写、NFD、别名）实际只对应 11 条唯一路径 -> architecture
        const deduped = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '别名去重' }],
            tasks: [{
              id: 't1',
              writer: 'qoder',
              acceptanceId: 'AC-1',
              entries: [`src/a/${nfcName}`],
              writes: [
                ...Array.from({ length: 10 }, (_, i) => `src/a/p${i + 1}.js`),
                `src/a/${nfcName}`,
                `SRC/A/${nfdName}`,
                '@modA/P1.JS',
              ],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(deduped.counts.writePaths, 11);
        assert.equal(deduped.tier, 'architecture');

        // 同名目录 src/ 下属不同包依然计 3 个模块，合并为 1 个任务且改 displayName 不变计数
        const sameBasenameModules = classifyProjectPlan({
          draft: {
            displayName: '合并后的假单模块名',
            acceptanceItems: [{ id: 'AC-1', text: '跨包' }],
            tasks: [{
              id: 'single-merged-task',
              moduleId: 'fake-single-module',
              displayName: '改显示名',
              writer: 'qoder',
              acceptanceId: 'AC-1',
              entries: ['packages/alpha/src/entry.js', 'packages/beta/src/entry.js', 'packages/gamma/src/entry.js'],
              writes: ['packages/alpha/src/entry.js', 'packages/beta/src/entry.js', 'packages/gamma/src/entry.js'],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(sameBasenameModules.counts.modules, 3);
        assert.equal(sameBasenameModules.tier, 'large');

        // 将单模块拆为 3 个任务并编造不同 moduleId -> 仍计 1 个宿主核实模块
        const splitTasks = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '拆任务' }],
            tasks: [
              { id: 't1', moduleId: 'fake-1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/p1.js'], writes: ['src/a/p1.js'] },
              { id: 't2', moduleId: 'fake-2', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/p2.js'], writes: ['src/a/p2.js'] },
              { id: 't3', moduleId: 'fake-3', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/p3.js'], writes: ['src/a/p3.js'] },
            ],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(splitTasks.counts.modules, 1);
        assert.equal(splitTasks.tier, 'architecture');
      },
    });
  });

  await test('R11-B 小任务直通 ① 既有单文件修复 & ② 纯 CLI（含 1-3 文件、新私有子目录、无前端规则）', () => {
    const files = {
      'src/a/index.js': 'exports.fix = () => 1;',
      'src/cli/main.js': "const helper = require('./helper'); console.log(helper());",
      'src/cli/helper.js': 'module.exports = () => "ok";',
      'src/cli/fmt.js': 'module.exports = (s) => String(s);',
      'src/cli/extra.js': 'module.exports = 4;',
    };
    makeBaseContext(files, {
      run: ({ graph, baselineFiles }) => {
        const adapter = makeAdapter({ privateSubdirRoots: ['tools'] });

        // ① 既有单文件修复
        const bugfix = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-FIX', text: '修复空指针异常' }],
            tasks: [{
              id: 't-fix',
              writer: 'qoder',
              acceptanceId: 'AC-FIX',
              entries: ['src/a/index.js'],
              writes: [{ op: 'modify', path: 'src/a/index.js' }],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(bugfix.tier, 'small_fast_track');
        assert.equal(bugfix.fastTrackKind, 'existing_single_file_fix');

        // ② 已登记 CLI 模块，3 个生产源文件 -> small_fast_track (pure_cli)
        const cli3 = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-CLI', text: '新增 --json 参数输出' }],
            tasks: [{
              id: 't-cli',
              writer: 'qoder',
              acceptanceId: 'AC-CLI',
              entries: ['src/cli/main.js'],
              writes: ['src/cli/main.js', 'src/cli/helper.js', 'src/cli/fmt.js'],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(cli3.tier, 'small_fast_track');
        assert.equal(cli3.fastTrackKind, 'pure_cli');

        // ② 4 个 CLI 源文件超上限 -> architecture
        const cli4 = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-CLI', text: '四文件超上限' }],
            tasks: [{
              id: 't-cli',
              writer: 'qoder',
              acceptanceId: 'AC-CLI',
              entries: ['src/cli/main.js'],
              writes: ['src/cli/main.js', 'src/cli/helper.js', 'src/cli/fmt.js', 'src/cli/extra.js'],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(cli4.tier, 'architecture');

        // ② 新私有子目录纯 CLI（3 个新建文件）-> small_fast_track (pure_cli)
        const newSubdirCli = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-NEWCLI', text: '创建独立命令行小工具' }],
            tasks: [{
              id: 't-newcli',
              writer: 'qoder',
              acceptanceId: 'AC-NEWCLI',
              entries: ['tools/check/bin.js'],
              writes: [
                { op: 'create', path: 'tools/check/bin.js' },
                { op: 'create', path: 'tools/check/lib/parse.js' },
                { op: 'create', path: 'tools/check/lib/print.js' },
              ],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(newSubdirCli.tier, 'small_fast_track');
        assert.equal(newSubdirCli.fastTrackKind, 'pure_cli');
        assert.deepEqual(newSubdirCli.verifiedModules, ['new-private:tools/check']);
      },
    });
  });

  await test('R11-B 前端规则命中（路径或 C1 图导入）阻断纯 CLI 直通', () => {
    // 导入 react 的 CLI
    makeBaseContext({
      'src/cli/main.js': "const React = require('react'); console.log(React);",
      'src/cli/view.jsx': 'export const View = () => null;',
    }, {
      run: ({ graph, baselineFiles }) => {
        const adapter = makeAdapter();
        const importFrontend = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: 'CLI 导入 react' }],
            tasks: [{
              id: 't1',
              writer: 'qoder',
              acceptanceId: 'AC-1',
              entries: ['src/cli/main.js'],
              writes: ['src/cli/main.js'],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(importFrontend.risks.hitsFrontendRule, true);
        assert.equal(importFrontend.tier, 'architecture');

        const jsxPath = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '写 jsx 文件' }],
            tasks: [{
              id: 't1',
              writer: 'qoder',
              acceptanceId: 'AC-1',
              entries: ['src/cli/view.jsx'],
              writes: [{ op: 'create', path: 'src/cli/view.jsx' }],
            }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(jsxPath.risks.hitsFrontendRule, true);
        assert.equal(jsxPath.tier, 'architecture');
      },
    });
  });

  await test('R11-B 小任务直通反例：多任务/多验收 ID/多模块/多写手/空白验收文本/未引用验收/锁文件与删除', () => {
    const files = {
      'src/a/index.js': 'exports.a = 1;',
      'src/a/other.js': 'exports.other = 1;',
      'src/b/index.js': 'exports.b = 1;',
      'package-lock.json': '{}',
    };
    makeBaseContext(files, {
      run: ({ graph, baselineFiles }) => {
        const adapter = makeAdapter();
        const runCase = (draft) => classifyProjectPlan({
          draft,
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });

        // 2 个任务
        assert.equal(runCase({
          acceptanceItems: [{ id: 'AC-1', text: 'ok' }],
          tasks: [
            { id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/index.js'] },
            { id: 't2', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/other.js'], writes: ['src/a/other.js'] },
          ],
        }).tier, 'architecture');

        // 2 个验收 ID
        assert.equal(runCase({
          acceptanceItems: [{ id: 'AC-1', text: 'first' }, { id: 'AC-2', text: 'second' }],
          tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/index.js'] }],
        }).tier, 'architecture');

        // 任务未引用该验收 ID
        assert.equal(runCase({
          acceptanceItems: [{ id: 'AC-1', text: 'first' }],
          tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-OTHER', entries: ['src/a/index.js'], writes: ['src/a/index.js'] }],
        }).tier, 'architecture');

        // 2 个模块
        assert.equal(runCase({
          acceptanceItems: [{ id: 'AC-1', text: 'two mods' }],
          tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/index.js', 'src/b/index.js'] }],
        }).tier, 'architecture');

        // 2 个写手
        assert.equal(runCase({
          acceptanceItems: [{ id: 'AC-1', text: 'two writers' }],
          tasks: [{ id: 't1', writers: ['qoder', 'dsh'], acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/index.js'] }],
        }).tier, 'architecture');

        // 空白验收文本
        for (const blank of ['', '   \t\n  ']) {
          assert.equal(runCase({
            acceptanceItems: [{ id: 'AC-1', text: blank }],
            tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/index.js'] }],
          }).tier, 'architecture');
        }

        // 锁文件变更 / 删除
        const lockAdapter = makeAdapter({
          modules: [
            { id: 'mod-a', dir: 'src/a', entries: ['src/a/index.js', 'package-lock.json'], kind: 'lib' },
          ],
        });
        assert.equal(classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: 'lock' }],
            tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['package-lock.json'] }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter: lockAdapter,
          testFingerprint: makeTestFingerprint(),
        }).tier, 'architecture');

        assert.equal(runCase({
          acceptanceItems: [{ id: 'AC-1', text: 'del' }],
          tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: [{ op: 'delete', path: 'src/a/index.js' }] }],
        }).tier, 'architecture');
      },
    });
  });

  await test('R11-B 契约散列变动：键序与 undefined 不变，真实签名变动阻断直通并消费 C1 compareContracts', () => {
    const files = {
      'src/a/index.js': 'exports.a = 1;',
      'src/b/index.js': 'exports.b = 1;',
    };
    makeBaseContext(files, {
      run: ({ graph, baselineFiles }) => {
        const adapter = makeAdapter();
        const baseContract = [{
          from: 'src/a/index.js',
          to: 'src/b/index.js',
          id: 'api',
          signature: { args: [{ name: 'x', type: 'string', required: false }], error: 'ERR' },
        }];
        const equivalentContract = [{
          from: 'src/a/index.js',
          to: 'src/b/index.js',
          id: 'api',
          signature: { error: 'ERR', label: undefined, args: [{ required: false, type: 'string', name: 'x', note: undefined }] },
        }];
        const changedContract = [{
          from: 'src/a/index.js',
          to: 'src/b/index.js',
          id: 'api',
          signature: { args: [{ name: 'x', type: 'string', required: false }, { name: 'y', type: 'number', required: false }], error: 'ERR' },
        }];

        const draft = {
          acceptanceItems: [{ id: 'AC-1', text: '修改单文件内部实现' }],
          tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/index.js'] }],
        };

        const unchanged = classifyProjectPlan({
          draft,
          baselineFiles,
          dependencyGraph: graph,
          beforeContracts: baseContract,
          afterContracts: equivalentContract,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(unchanged.contracts.hashChanged, false);
        assert.equal(unchanged.tier, 'small_fast_track');

        const changed = classifyProjectPlan({
          draft,
          baselineFiles,
          dependencyGraph: graph,
          beforeContracts: baseContract,
          afterContracts: changedContract,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(changed.contracts.hashChanged, true);
        assert.equal(changed.counts.changedCrossModuleInterfaces, 1);
        assert.equal(changed.tier, 'architecture');

        // 未知契约比较（重复键）-> large + needsCompletion
        const unknownContract = classifyProjectPlan({
          draft,
          baselineFiles,
          dependencyGraph: graph,
          beforeContracts: [...baseContract, ...baseContract],
          afterContracts: baseContract,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(unknownContract.contracts.known, false);
        assert.equal(unknownContract.tier, 'large');
        assert.equal(unknownContract.needsCompletion, true);
        assert.equal(unknownContract.dispatchAllowed, false);
      },
    });
  });

  await test('R11-B 无法核实按大项目展示并禁派工，已定位不透明依赖可派工但禁直通', () => {
    const files = {
      'src/a/index.js': 'exports.a = 1;',
      'src/cli/dyn.js': 'require(process.argv[2]);',
      'src/unscanned.js': 'exports.u = 1;',
    };
    makeBaseContext({ 'src/a/index.js': files['src/a/index.js'], 'src/cli/dyn.js': files['src/cli/dyn.js'] }, {
      run: ({ graph, baselineFiles }) => {
        const adapter = makeAdapter();
        const validDraft = {
          acceptanceItems: [{ id: 'AC-1', text: '修复' }],
          tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/index.js'] }],
        };

        // 缺少图 / 未扫描根节点 / 不支持适配器 / 无归属路径 / glob 路径 -> large + needsCompletion + !dispatchAllowed
        const noGraph = classifyProjectPlan({
          draft: validDraft,
          baselineFiles,
          dependencyGraph: null,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(noGraph.tier, 'large');
        assert.equal(noGraph.needsCompletion, true);
        assert.equal(noGraph.dispatchAllowed, false);

        const unscanned = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '未扫描文件' }],
            tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/unscanned.js'], writes: ['src/a/index.js'] }],
          },
          baselineFiles: [...baselineFiles, 'src/unscanned.js'],
          dependencyGraph: graph,
          adapter: makeAdapter({ modules: [{ id: 'mod-a', dir: 'src', entries: ['src/a/index.js', 'src/unscanned.js'], kind: 'lib' }] }),
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(unscanned.tier, 'large');
        assert.equal(unscanned.needsCompletion, true);
        assert.equal(unscanned.dispatchAllowed, false);

        const unsupportedAdapter = classifyProjectPlan({
          draft: validDraft,
          baselineFiles,
          dependencyGraph: graph,
          adapter: makeAdapter({ supported: false }),
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(unsupportedAdapter.tier, 'large');
        assert.equal(unsupportedAdapter.needsCompletion, true);
        assert.equal(unsupportedAdapter.dispatchAllowed, false);

        const globWrite = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: 'glob' }],
            tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/*.js'] }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(globWrite.tier, 'large');
        assert.equal(globWrite.needsCompletion, true);
        assert.equal(globWrite.dispatchAllowed, false);

        // 已定位动态 require：图覆盖完整，不标待补齐、可派工，但禁走直通
        const locatedOpaque = classifyProjectPlan({
          draft: {
            acceptanceItems: [{ id: 'AC-1', text: '动态 CLI' }],
            tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/cli/dyn.js'], writes: ['src/cli/dyn.js'] }],
          },
          baselineFiles,
          dependencyGraph: graph,
          adapter,
          testFingerprint: makeTestFingerprint(),
        });
        assert.equal(locatedOpaque.needsCompletion, false);
        assert.equal(locatedOpaque.dispatchAllowed, true);
        assert.equal(locatedOpaque.requiresSerialByOpaqueDependency, true);
        assert.equal(locatedOpaque.tier, 'architecture');
      },
    });
  });

  await test('R11-B 缺失或未支持测试指纹 / 候选依赖新增边阻断小任务直通', () => {
    makeBaseContext(
      { 'src/a/index.js': 'exports.a = 1;', 'src/a/helper.js': 'exports.h = 1;' },
      {
        candidateFiles: { 'src/a/index.js': "const h = require('./helper'); exports.a = h;" },
        run: ({ graph, candidateGraph, baselineFiles }) => {
          const adapter = makeAdapter();
          const draft = {
            acceptanceItems: [{ id: 'AC-1', text: '修改单文件' }],
            tasks: [{ id: 't1', writer: 'qoder', acceptanceId: 'AC-1', entries: ['src/a/index.js'], writes: ['src/a/index.js'] }],
          };

          const noTestFp = classifyProjectPlan({
            draft,
            baselineFiles,
            dependencyGraph: graph,
            adapter,
            testFingerprint: { supportedCommand: false, command: 'custom-unknown' },
          });
          assert.equal(noTestFp.tier, 'architecture');

          const newDepEdge = classifyProjectPlan({
            draft,
            baselineFiles,
            dependencyGraph: graph,
            candidateGraph,
            adapter,
            testFingerprint: makeTestFingerprint(),
          });
          assert.equal(newDepEdge.graphSummary.hasGraphEdgeDelta, true);
          assert.equal(newDepEdge.risks.hasDependencyOrLockfileChange, true);
          assert.equal(newDepEdge.tier, 'architecture');
        },
      }
    );
  });

  await test('R11-I5A6 P2-3（残余套件转正）：纯 deletes 任务（writes 为空）分类写集纳入 deletes 且允许派发、阻断小任务直通', () => {
    makeBaseContext(
      { 'src/a/keep.js': 'exports.k = 1;', 'src/a/obsolete.js': 'exports.old = 1;' },
      {
        run: ({ graph, baselineFiles }) => {
          const adapter = makeAdapter();
          const draft = {
            acceptanceItems: [{ id: 'AC-DEL', text: '删除废弃模块 obsolete.js' }],
            tasks: [{ id: 't-del', writer: 'qoder', acceptanceIds: ['AC-DEL'], writes: [], deletes: ['src/a/obsolete.js'] }],
          };
          const res = classifyProjectPlan({
            draft,
            baselineFiles,
            dependencyGraph: graph,
            adapter,
            testFingerprint: makeTestFingerprint(),
          });
          assert.equal(res.needsCompletion, false, `纯 deletes 任务不应被判缺失写集：${JSON.stringify(res.unverifiableIssues)}`);
          assert.equal(res.dispatchAllowed, true);
          assert.equal(res.risks.hasDelete, true);
          assert.deepEqual(res.writePaths, ['src/a/obsolete.js']);
          assert.equal(res.tier, 'architecture', '含删除的任务绝不走小任务直通');
        },
      }
    );
  });
}

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runRolePlanTests(async (name, fn) => {
      try {
        await fn();
        passed++;
        console.log('  ok  ' + name);
      } catch (err) {
        failed++;
        console.error('FAIL  ' + name, err);
      }
    });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  })();
}

module.exports = { runRolePlanTests };
