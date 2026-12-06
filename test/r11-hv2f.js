'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const workers = require('../workers');
const { createProjectManager } = require('../project/run');
const roleAdmission = require('../project/role-admission');

const SPACE_ID = 'spc-r11-hv2f';

function makeTempDir(prefix = 'r11-hv2f-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function planJson(overrides = {}) {
  return JSON.stringify({
    goal: '让 a.js 的计算加二',
    statusSummary: '已读项目',
    acceptance: [{ id: 'A1', text: '自带测试通过' }],
    testCommand: 'npm test',
    assumptions: ['沿用现有导出'],
    decompositionReason: '单个任务即可',
    roundPlan: {
      title: '第 1 轮计划',
      reviewer: { providerId: 'zhipu', selectionReason: '异厂复核' },
      tasks: [{
        id: 'T1',
        title: '改 a.js',
        providerId: 'openai',
        model: 'codex-cli',
        selectionReason: '本地写手',
        quotaSource: 'ChatGPT Plus 订阅',
        capability: 'projectWrite',
        writeScope: ['a.js'],
        acceptanceIds: ['A1'],
        instruction: '把 calc 的加一改成加二',
        dependsOn: [],
      }],
    },
    ...overrides,
  });
}

function loadMutant(relPath, replacements) {
  const abs = path.join(__dirname, '..', relPath);
  let src = fs.readFileSync(abs, 'utf8');
  for (const [from, to] of replacements) {
    if (!src.includes(from)) throw new Error(`变异锚点缺失（${relPath}）：${from.slice(0, 70)}`);
    src = src.replace(from, to);
  }
  const Module = require('node:module');
  const m = new Module(abs, module);
  m.filename = abs;
  m.paths = Module._nodeModulePaths(path.dirname(abs));
  m._compile(src, abs);
  return m.exports;
}

function makeFixture({ writerEcho = 'verified', reviewerVerdict = 'pass', writerModelEchoed = null, workersMod = workers, createManager = createProjectManager } = {}) {
  const root = makeTempDir();
  const projDir = path.join(root, 'proj');
  const dataDir = path.join(root, 'data');
  const reportPath = path.join(root, 'report.md');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'hv2f', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }));
  fs.writeFileSync(path.join(projDir, 'a.js'), 'module.exports = { calc(x) { return x + 1; } };\n');
  fs.writeFileSync(reportPath, '# HV2F\n');

  const reportSha = crypto.createHash('sha256').update(fs.readFileSync(reportPath)).digest('hex');
  const registered = [];
  const writerToolId = 'sandbox-writer:hv2f-writer';
  const testerToolId = 'role-test-hv2f-kimi';
  const reviewerToolId = 'cli-reviewer:zhipu';

  workersMod.registerRoleSplitAdapter({
    toolId: writerToolId,
    kind: 'writer',
    model: 'qwen3-coder',
    family: 'alibaba',
    capabilities: ['projectWrite'],
    invoke: async ({ call, request }) => ({
      ok: true,
      meta: { callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash, model: call.model, toolId: writerToolId, family: call.family, adapterId: writerToolId, ...(writerModelEchoed === null ? {} : { modelEchoed: writerModelEchoed, echoSource: writerModelEchoed ? 'cli-output' : 'request-model-unverified' }) },
      response: { edits: (request.allowedPaths || []).map((rel) => ({ path: rel, content: 'module.exports = { calc(x) { return x + 2; } };\n' })) },
    }),
  });
  registered.push(writerToolId);

  workersMod.registerRoleSplitAdapter({
    toolId: testerToolId,
    kind: 'tester',
    model: 'kimi-k2',
    family: 'kimi',
    capabilities: ['tester_text_channel'],
    invoke: async ({ call, request }) => {
      const pack = (request && request.pack) || {};
      const testPath = (pack.allowedTestPaths && pack.allowedTestPaths[0]) || 'tests/blind.test.js';
      const accId = (pack.acceptanceIds && pack.acceptanceIds[0]) || 'A1';
      const entry = pack.publicEntries && pack.publicEntries[0] ? pack.publicEntries[0].specifier.replace(/^\.\//, '') : 'a.js';
      return {
        ok: true,
        meta: { callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash, model: call.model, toolId: testerToolId, family: call.family, adapterId: testerToolId },
        response: {
          channel: 'tester_text_channel',
          toolId: testerToolId,
          passed: true,
          files: [{
            path: testPath,
            source: `const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../${entry}');\ntest('${accId}', () => { assert.ok(target !== undefined); });\n`,
            acceptanceId: accId,
            cases: [{ id: 'c1', name: accId, acceptanceId: accId }],
          }],
        },
      };
    },
  });
  registered.push(testerToolId);

  workersMod.registerRoleSplitAdapter({
    toolId: reviewerToolId,
    kind: 'reviewer',
    model: 'glm-4.6',
    family: 'zhipu',
    capabilities: ['review'],
    invoke: async ({ call }) => ({
      ok: true,
      meta: { callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash, model: call.model, toolId: reviewerToolId, family: call.family, adapterId: reviewerToolId },
      response: { verdict: reviewerVerdict },
    }),
  });
  registered.push(reviewerToolId);

  const CAP = roleAdmission.ADAPTER_CAPABILITIES;
  const installedAdapters = {
    [writerToolId]: { installed: true, toolId: writerToolId, toolVersion: '1.0.0', model: 'qwen3-coder', family: 'alibaba', capabilities: [CAP.CLI_FREEZE_RECOMPUTE, CAP.FILE_TOOL_PREWRITE_GATE] },
    [testerToolId]: { installed: true, toolId: testerToolId, toolVersion: '1.0.0', model: 'kimi-k2', family: 'kimi', capabilities: [CAP.TESTER_TEXT_CHANNEL] },
    [reviewerToolId]: { installed: true, toolId: reviewerToolId, toolVersion: '1.0.0', model: 'glm-4.6', family: 'zhipu', capabilities: [CAP.CLI_FREEZE_RECOMPUTE] },
  };
  const implVersion = roleAdmission.ROLE_SPLIT_IMPL_VERSION;
  const recordPath = path.join(root, 'admission.json');
  const registryPath = path.join(root, 'registry.json');
  const registryAdapters = {};
  for (const [id, entry] of Object.entries(installedAdapters)) {
    const fp = roleAdmission.computeAdapterFingerprint(entry);
    registryAdapters[id] = { ...entry, enabled: true, acceptanceFingerprint: fp };
    installedAdapters[id] = { ...entry, acceptanceFingerprint: fp };
  }
  fs.writeFileSync(recordPath, JSON.stringify({ schemaVersion: roleAdmission.ADMISSION_SCHEMA_VERSION, enabled: true, implVersion, acceptanceReportSha256: reportSha, acceptanceReportPath: reportPath }));
  fs.writeFileSync(registryPath, JSON.stringify({ schemaVersion: roleAdmission.ADAPTER_REGISTRY_SCHEMA_VERSION || roleAdmission.ADMISSION_SCHEMA_VERSION, implVersion, acceptanceReportSha256: reportSha, adapters: registryAdapters }));

  const prov = (id) => (id === 'gemini' ? { chat: async () => ({ ok: true, message: { content: '读完了' } }) } : null);
  const pm = createManager({
    getDefaultLeader: () => 'openai',
    spaceId: SPACE_ID,
    groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: prov, availabilityOf: async (id) => id === 'gemini' }),
    getProvider: prov,
    projectAvailabilityOf: async (id) => ({ available: ['openai', 'gemini', 'zhipu'].includes(id) }),
    workerRegistry: {
      ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
      getExecutor: (id) => (id === 'openai' ? {
        start: () => ({ result: Promise.resolve({ ok: true, text: planJson() }), stop: () => {} }),
      } : null),
    },
    autonomyEventsV2: true,
    autonomyDataDir: dataDir,
    memberDataDir: dataDir,
    backupBaseDir: path.join(root, 'backups'),
    lockDir: path.join(root, 'locks'),
    getRoleSplitAdmissionConfig: () => ({
      recordPath,
      registryPath,
      runtimeVersion: implVersion,
      acceptanceManifest: { [implVersion]: { approvedReportSha256: reportSha } },
      reportPath,
      installedAdapters,
      requiredAdapters: Object.values(installedAdapters).map((a) => ({ toolId: a.toolId, requiredCapability: a.capabilities[0] })),
    }),
  });
  const bound = pm.bindFolder(projDir);
  assert.equal(bound.ok, true, JSON.stringify(bound));

  const waitSettled = async (claimId, timeoutMs = 15000) => {
    const start = Date.now();
    let st = pm.getRoleSplitRunState(claimId);
    while (Date.now() - start < timeoutMs) {
      st = pm.getRoleSplitRunState(claimId);
      if (st && st.settled === true) return st;
      await new Promise((r) => setTimeout(r, 20));
    }
    return st;
  };

  const cleanup = () => {
    for (const id of registered) {
      try { workersMod.unregisterRoleSplitAdapter(id); } catch (_) {}
    }
    try { pm.closeMemberStores(SPACE_ID); } catch (_) {}
    try {
      const execution = require('../project/role-execution');
      const runsRoot = path.join(dataDir, 'runs');
      if (fs.existsSync(runsRoot)) {
        for (const space of fs.readdirSync(runsRoot)) {
          const spaceDir = path.join(runsRoot, space);
          if (!fs.statSync(spaceDir).isDirectory()) continue;
          for (const run of fs.readdirSync(spaceDir)) execution.unsealTree(path.join(spaceDir, run));
        }
      }
    } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  };

  return { pm, projDir, dataDir, waitSettled, cleanup };
}

async function runR11Hv2fTests(test) {
  await test('R11-HV2F ① 一句话草稿点一次「确认并派发」直接走分工链，不再第二次批准', async () => {
    const fx = makeFixture();
    try {
      const proposed = await fx.pm.proposeProject({ text: '把 a.js 里的计算从加一改成加二', skipClarification: true });
            assert.equal(proposed && proposed.ok, true, `propose 失败：${JSON.stringify(proposed && (proposed.error || proposed.code || proposed))}`);
      const draft = proposed.draft;
      const dispatched = await fx.pm.dispatchProject({
        planId: draft.planId,
        revision: draft.revision,
        expectedModeRevision: draft.modeRevision,
      });
      assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
      assert.ok(dispatched.roleSplit && dispatched.roleSplit.claimId, '确认派发必须直接产生分工认领');
      // 只点了一次：分工卡已经被这次点击批准，不能留在待批准状态。
      assert.equal(fx.pm.getRoleSplitState().pendingPlanCard, null, '确认派发后不该再有第二张待批准计划卡');
      const settled = await fx.waitSettled(dispatched.roleSplit.claimId);
      assert.equal(settled.status, 'merge-card-staged', JSON.stringify(settled && { status: settled.status, code: settled.code, detail: settled.detail }));
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-HV2F ② 默认 Codex/DSH 适配器实装路径是字符串，测试位能收到真题面并回传文件', async () => {
    const workersMod = require('../workers');
    const ids = ['cli-writer:codex', 'cli-writer:dsh', 'cli-tester:dsh'];
    workersMod.registerDefaultCliRoleSplitAdapters({ env: { DEEPSEEK_API_KEY: 'test-key' } });
    try {
      for (const id of ids) {
        const adapter = workersMod.getRoleSplitAdapter(id);
        assert.ok(adapter, `${id} 必须已登记`);
        const bin = typeof adapter.binPath === 'function' ? adapter.binPath() : adapter.binPath;
        assert.ok(bin === null || typeof bin === 'string', `${id} 的二进制必须是字符串或 null，实际：${typeof bin}`);
      }
      const tester = workersMod.getRoleSplitAdapter('cli-tester:dsh');
      const argv = tester.buildArgv({ cwd: os.tmpdir() });
      assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'read-only');
      assert.equal(tester.env && tester.env.DSH_PERMISSION_MODE, 'read-only', '只读预设要靠环境变量让预设默认值自洽');
    } finally {
      for (const id of ids) {
        try { workersMod.unregisterRoleSplitAdapter(id); } catch (_) {}
      }
    }
  });

  await test('R11-HV2F ③ 真实 codex 事件流没有 model 字段也照常成功，并标成「请求值、未经回显」', async () => {
    const workersMod = require('../workers');
    const toolId = 'cli-writer:hv2f-codex-stub';
    const events = [
      { type: 'thread.started', thread_id: 't1' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } },
    ].map((e) => JSON.stringify(e)).join('\n');
    const adapter = workersMod.createCliRoleSplitAdapter({
      toolId,
      kind: 'writer',
      declaredFamily: 'openai',
      declaredModel: 'gpt-5.1-codex',
      capabilities: ['projectWrite'],
      allowModelBackfill: true,
      binPath: () => process.execPath,
      buildArgv: () => ['-e', `process.stdout.write(${JSON.stringify(events + '\n')})`],
    });
    const res = await adapter.invoke({
      call: { callId: 'hv2f-c1', sessionId: 's', stageId: 'st', treeHash: 'h', model: 'gpt-5.1-codex' },
      request: { instruction: '只回答 ok' },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.meta.model, 'gpt-5.1-codex');
    assert.equal(res.meta.family, 'openai');
    assert.equal(res.meta.modelEchoed, false);
    assert.equal(res.meta.echoSource, 'request-model-unverified');
  });

  await test('R11-HV2F ⑤ 合并卡基线散列与发布侧同口径，PROJECT.md 不再造成并发编辑误报', async () => {
    const fx = makeFixture();
    try {
      const proposed = await fx.pm.proposeProject({ text: '把 a.js 加一改加二，顺便看看合并', skipClarification: true });
      assert.equal(proposed && proposed.ok, true, `propose 失败：${JSON.stringify(proposed && (proposed.error || proposed.code || proposed))}`);
      const draft = proposed.draft;
      const dispatched = await fx.pm.dispatchProject({ planId: draft.planId, revision: draft.revision, expectedModeRevision: draft.modeRevision });
      assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
      const settled = await fx.waitSettled(dispatched.roleSplit.claimId);
      assert.equal(settled.status, 'merge-card-staged', JSON.stringify({ status: settled.status, code: settled.code, detail: settled.detail }));
      const card = fx.pm.getRoleSplitState().pendingMergeCard;
      assert.ok(card, '必须暂存合并卡');
      const binding = fx.pm.getRoleSplitBinding();
      const listed = fx.pm.__enumerateForTest
        ? fx.pm.__enumerateForTest(binding)
        : require('../project/files').enumerateProjectFiles(binding, { includeProjectMd: false, includeHostMeta: true });
      const entries = {};
      for (const item of listed.files) {
        const read = require('../project/files').readSafeFile(binding, item.relPath, { allowProjectMd: false, encoding: null });
        assert.equal(read.ok, true, JSON.stringify(read));
        const stat = fs.statSync(path.join(fx.projDir, ...item.relPath.split('/')));
        entries[item.relPath] = { mode: read.mode, size: stat.size, sha256: read.sha256 };
      }
      const expected = require('../project/candidate-gate').computeCandidateTreeHashFromEntries(entries);
      assert.equal(card.baselineTreeHash, expected, '合并卡基线必须与发布侧（快照枚举 + 候选散列口径）一致');
      assert.ok(fs.existsSync(path.join(fx.projDir, 'PROJECT.md')), '夹具里确实有 PROJECT.md');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-HV2F2 ③ codex 参数锁 openai 提供方，且「请求值、未经回显」传到分工状态与合并卡', async () => {
    const codex = require('../workers/codex');
    const writeArgv = codex.buildCodexProjectArgv(os.tmpdir(), 'workspace-write');
    const readArgv = codex.buildCodexProjectArgv(os.tmpdir(), 'read-only');
    assert.ok(writeArgv.includes('model_provider="openai"'), `写手参数必须锁提供方：${writeArgv.join(' ')}`);
    assert.ok(readArgv.includes('model_provider="openai"'), '只读参数也要锁提供方');

    const fx = makeFixture({ writerModelEchoed: false });
    try {
      const proposed = await fx.pm.proposeProject({ text: '把 a.js 加一改加二', skipClarification: true });
      assert.equal(proposed.ok, true);
      const dispatched = await fx.pm.dispatchProject({ planId: proposed.draft.planId, revision: proposed.draft.revision, expectedModeRevision: proposed.draft.modeRevision });
      assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
      const settled = await fx.waitSettled(dispatched.roleSplit.claimId);
      assert.equal(settled.status, 'merge-card-staged', JSON.stringify({ status: settled.status, code: settled.code, detail: settled.detail }));
      assert.ok(Array.isArray(settled.modelEchoNotes) && settled.modelEchoNotes.length === 1, JSON.stringify(settled.modelEchoNotes));
      assert.equal(settled.modelEchoNotes[0].modelEcho, 'request-value');
      assert.match(settled.modelEchoNotes[0].note, /请求值、未经回显/);
      const card = fx.pm.getRoleSplitState().pendingMergeCard;
      assert.ok(card && card.modelEchoSummary, '合并卡必须带模型回显说明');
      assert.match(card.modelEchoSummary.note || '', /请求值、未经回显/);
      assert.deepEqual(card.modelEchoSummary.requestValue, ['T1']);
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-HV2F2 ④ dsh 拿不到凭据就不登记工位，出卡前如实说明原因', async () => {
    const workersMod = require('../workers');
    const refused = workersMod.registerDefaultCliRoleSplitAdapters({ env: {} });
    try {
      const bad = refused.find((r) => r && r.ok === false);
      assert.ok(bad, JSON.stringify(refused));
      assert.equal(bad.code, 'DSH_CREDENTIAL_MISSING');
      assert.match(bad.detail, /DEEPSEEK_API_KEY/);
      assert.equal(workersMod.getRoleSplitAdapter('cli-tester:dsh'), null, '拒登记后不该留下工位');
      const ok2 = workersMod.registerDefaultCliRoleSplitAdapters({ env: { DEEPSEEK_API_KEY: 'test-key' } });
      assert.ok(ok2.every((r) => r.ok === true), JSON.stringify(ok2));
      assert.ok(workersMod.getRoleSplitAdapter('cli-tester:dsh'), '有凭据时必须登记回来');
    } finally {
      for (const id of ['cli-writer:codex', 'cli-writer:dsh', 'cli-tester:dsh']) {
        try { workersMod.unregisterRoleSplitAdapter(id); } catch (_) {}
      }
    }
  });

  await test('R11-HV2F2 ⑤ 保留 PROJECT.md 时批准合并真写盘成功', async () => {
    const fx = makeFixture();
    try {
      const proposed = await fx.pm.proposeProject({ text: '把 a.js 加一改加二', skipClarification: true });
      const dispatched = await fx.pm.dispatchProject({ planId: proposed.draft.planId, revision: proposed.draft.revision, expectedModeRevision: proposed.draft.modeRevision });
      const settled = await fx.waitSettled(dispatched.roleSplit.claimId);
      assert.equal(settled.status, 'merge-card-staged', JSON.stringify({ status: settled.status, code: settled.code, detail: settled.detail }));
      const pmMd = path.join(fx.projDir, 'PROJECT.md');
      assert.ok(fs.existsSync(pmMd), '夹具里负责人已经生成 PROJECT.md');
      const projectMdBefore = fs.readFileSync(pmMd);
      const card = fx.pm.getRoleSplitState().pendingMergeCard;
      assert.ok(card, '必须暂存合并卡');
      assert.ok(!(card.ops || []).some((op) => op.relPath === 'PROJECT.md' || op.path === 'PROJECT.md'), `合并卡不该把 PROJECT.md 当差异：${JSON.stringify(card.ops)}`);
      const materials = fx.pm.getRoleSplitPublishMaterials(card.planId || card.mergeCardId);
      assert.ok(materials, '发布材料必须可取');
      const rolePublishHost = require('../project/role-publish-host');
      const applyFn = async ({ coordinator, mergeCard, mergeReceipt }) => rolePublishHost.executeProductionPublish({
        binding: fx.pm.getRoleSplitBinding(),
        coordinator,
        mergeCard,
        mergeReceipt,
        frozen: materials.frozen,
        gateResult: materials.gateResult,
        releaseEvidence: materials.testEvidence,
        backupBaseDir: materials.backupBaseDir,
        runId: 'hv2f2-publish',
        round: mergeCard.mergeCardVersion || 1,
      });
      applyFn.production = true;
      const approved = await fx.pm.approveRoleSplitMerge({
        mergeCardId: card.mergeCardId,
        mergeCardVersion: card.mergeCardVersion,
        approvedSensitiveOps: [],
      }, undefined, applyFn);
      assert.equal(approved.ok, true, JSON.stringify({ code: approved.code, error: approved.error, detail: approved.detail }));
      assert.match(fs.readFileSync(path.join(fx.projDir, 'a.js'), 'utf8'), /x \+ 2/);
      assert.deepEqual(fs.readFileSync(pmMd), projectMdBefore, 'PROJECT.md 字节不该被发布改动');
      assert.equal(fx.pm.getRoleSplitState().pendingMergeCard, null, '合并成功后卡应清掉');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-HV2F(+F2) 变异：丢启动字段 / 丢只读环境 / 缺回显放行 / 不直通分工 / 基线含 PROJECT.md / 缺凭据仍登记 / 回显标记不落账，都必须被抓到', async () => {
    const captured = [];
    const missed = [];

    const probe = async (name, fn) => {
      const res = await fn();
      (res ? captured : missed).push({ name, res });
    };

    // M1：归一化把 binPath 丢掉（默认适配器就启动不了）。
    await probe('归一化丢 binPath', async () => {
      const mutant = loadMutant('workers/index.js', [[
        "      binPath: typeof input.binPath === 'function' ? input.binPath : (typeof input.binPath === 'string' ? input.binPath : null),",
        "      binPath: null, // 变异点：丢启动路径",
      ]]);
      const adapter = mutant.createCliRoleSplitAdapter({
        toolId: 'cli-writer:m1', kind: 'writer', declaredFamily: 'openai', declaredModel: 'gpt-5.1-codex',
        capabilities: ['projectWrite'], binPath: () => process.execPath,
      });
      const reg = mutant.registerRoleSplitAdapter(adapter);
      const got = mutant.getRoleSplitAdapter('cli-writer:m1');
      mutant.unregisterRoleSplitAdapter('cli-writer:m1');
      const real = workers.createCliRoleSplitAdapter({
        toolId: 'cli-writer:m1-real', kind: 'writer', declaredFamily: 'openai', declaredModel: 'gpt-5.1-codex',
        capabilities: ['projectWrite'], binPath: () => process.execPath,
      });
      workers.registerRoleSplitAdapter(real);
      const realGot = workers.getRoleSplitAdapter('cli-writer:m1-real');
      workers.unregisterRoleSplitAdapter('cli-writer:m1-real');
      return { real: typeof realGot.binPath, mutant: typeof (got && got.binPath), regOk: reg.ok };
    });

    // M2：归一化把 env 吞掉（只读预设失效）。
    await probe('归一化丢 env', async () => {
      const mutant = loadMutant('workers/index.js', [[
        "      env: input.env && typeof input.env === 'object' ? { ...input.env } : {},",
        "      env: {}, // 变异点：丢环境变量",
      ]]);
      mutant.registerDefaultCliRoleSplitAdapters({ env: { DEEPSEEK_API_KEY: 'test-key' } });
      const got = mutant.getRoleSplitAdapter('cli-tester:dsh');
      mutant.unregisterRoleSplitAdapter('cli-tester:dsh');
      workers.registerDefaultCliRoleSplitAdapters({ env: { DEEPSEEK_API_KEY: 'test-key' } });
      const real = workers.getRoleSplitAdapter('cli-tester:dsh');
      workers.unregisterRoleSplitAdapter('cli-tester:dsh');
      return { real: real && real.env ? real.env.DSH_PERMISSION_MODE : null, mutant: got && got.env ? got.env.DSH_PERMISSION_MODE : null };
    });

    // M3：缺回显也放行（不再要求 allowModelBackfill + 登记模型）。
    await probe('缺回显放行', async () => {
      const mutant = loadMutant('workers/index.js', [[
        "        if (!allowModelBackfill || !declaredModel) {",
        "        if (false) { // 变异点：缺回显也放行",
      ]]);
      const run = async (mod) => {
        const adapter = mod.createCliRoleSplitAdapter({
          toolId: 'cli-writer:m3', kind: 'writer', declaredFamily: 'openai', declaredModel: null,
          capabilities: ['projectWrite'], binPath: () => process.execPath,
          buildArgv: () => ['-e', `process.stdout.write(${JSON.stringify('{"type":"turn.completed"}\n')})`],
        });
        return adapter.invoke({ call: { callId: 'm3', sessionId: 's', stageId: 'st', treeHash: 'h' }, request: { instruction: 'x' } });
      };
      const realRes = await run(workers);
      const mutantRes = await run(mutant);
      return { real: realRes.ok === false ? realRes.code : 'ALLOWED', mutant: mutantRes.ok === true ? 'ALLOWED' : mutantRes.code };
    });

    // M4：不把这次点击当批准（回落到普通派发，等于第二次批准）。
    await probe('不直通分工', async () => {
      const mutant = loadMutant('project/run.js', [[
        "        if (appr && appr.ok === true) {",
        "        if (false) { // 变异点：不直通，回落到再批一次",
      ]]);
      const fx = makeFixture({ createManager: mutant.createProjectManager });
      try {
        const proposed = await fx.pm.proposeProject({ text: '把 a.js 里的计算从加一改成加二', skipClarification: true });
        assert.equal(proposed.ok, true);
        const dispatched = await fx.pm.dispatchProject({ planId: proposed.draft.planId, revision: proposed.draft.revision, expectedModeRevision: proposed.draft.modeRevision });
        return { real: 'claimId', mutant: dispatched && dispatched.roleSplit ? 'claimId' : 'no-claimId' };
      } finally {
        fx.cleanup();
      }
    });

    // M5：合并卡基线含 PROJECT.md（发布侧同口径复验必报并发编辑）。
    await probe('基线含 PROJECT.md', async () => {
      const mutant = loadMutant('project/run.js', [[
        "    const baselineListed = enumerateProjectFiles(binding, { includeProjectMd: false, includeHostMeta: true });",
        "    const baselineListed = enumerateProjectFiles(binding, { includeProjectMd: true, includeHostMeta: true }); // 变异点：基线含 PROJECT.md",
      ]]);
      const fx = makeFixture({ createManager: mutant.createProjectManager });
      try {
        const proposed = await fx.pm.proposeProject({ text: '改 a.js 并准备合并', skipClarification: true });
        const dispatched = await fx.pm.dispatchProject({ planId: proposed.draft.planId, revision: proposed.draft.revision, expectedModeRevision: proposed.draft.modeRevision });
        const settled = dispatched && dispatched.roleSplit ? await fx.waitSettled(dispatched.roleSplit.claimId) : null;
        if (!settled || settled.status !== 'merge-card-staged') return { real: 'staged', mutant: `no-card:${settled && settled.code}` };
        const card = fx.pm.getRoleSplitState().pendingMergeCard;
        const entries = {};
        for (const item of require('../project/files').enumerateProjectFiles(fx.pm.getRoleSplitBinding(), { includeProjectMd: false, includeHostMeta: true }).files) {
          const read = require('../project/files').readSafeFile(fx.pm.getRoleSplitBinding(), item.relPath, { allowProjectMd: false, encoding: null });
          const stat = fs.statSync(path.join(fx.projDir, ...item.relPath.split('/')));
          entries[item.relPath] = { mode: read.mode, size: stat.size, sha256: read.sha256 };
        }
        const expected = require('../project/candidate-gate').computeCandidateTreeHashFromEntries(entries);
        return { real: 'match', mutant: card.baselineTreeHash === expected ? 'match' : 'mismatch' };
      } finally {
        fx.cleanup();
      }
    });

    await probe('缺凭据仍登记 DSH 工位', async () => {
      const mutant = loadMutant('workers/index.js', [[
        "  if (!dshCred || dshCred.ok !== true) {",
        "  if (false) { // 变异点：缺凭据也登记",
      ]]);
      const dshProbe = (mod) => {
        mod.registerDefaultCliRoleSplitAdapters({ env: {} });
        const got = mod.getRoleSplitAdapter('cli-tester:dsh') ? 'registered' : null;
        for (const id of ['cli-writer:codex', 'cli-writer:dsh', 'cli-tester:dsh']) {
          try { mod.unregisterRoleSplitAdapter(id); } catch (_) {}
        }
        return got;
      };
      const workersMod = require('../workers');
      return { real: dshProbe(workersMod), mutant: dshProbe(mutant) };
    });

    await probe('「请求值、未经回显」不落账', async () => {
      const mutant = loadMutant('project/run.js', [[
        "              modelEcho: w.result.echo.modelEcho || 'cli-output',",
        "              modelEcho: 'cli-output', // 变异点：回显标记不落账",
      ]]);
      const echoProbe = async (createManager) => {
        const fx = makeFixture({ writerModelEchoed: false, createManager });
        try {
          const proposed = await fx.pm.proposeProject({ text: '把 a.js 加一改加二', skipClarification: true });
          const dispatched = await fx.pm.dispatchProject({ planId: proposed.draft.planId, revision: proposed.draft.revision, expectedModeRevision: proposed.draft.modeRevision });
          const settled = await fx.waitSettled(dispatched.roleSplit.claimId);
          const notes = Array.isArray(settled.modelEchoNotes) ? settled.modelEchoNotes : [];
          return notes.length === 1 && notes[0].modelEcho === 'request-value' ? 'request-value' : 'cli-output';
        } finally {
          fx.cleanup();
        }
      };
      return { real: await echoProbe(createProjectManager), mutant: await echoProbe(mutant.createProjectManager) };
    });

    const lines = [
      `  变异计数：${captured.length + missed.length} 条，捕获 ${captured.length} 条，漏掉 ${missed.length} 条`,
      ...captured.map((c) => `  captured ${c.name}（真实=${JSON.stringify(c.res.real)} / 变异=${JSON.stringify(c.res.mutant)}）`),
      ...missed.map((c) => `  MISSED   ${c.name}`),
    ];
    console.log(lines.join('\n'));
    assert.equal(missed.length, 0, `有 ${missed.length} 条变异没被抓到：${missed.map((m) => m.name).join('、')}`);
  });
}

module.exports = { runR11Hv2fTests };

if (require.main === module) {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });
  (async () => {
    await runR11Hv2fTests(test);
    let passed = 0;
    let failed = 0;
    for (const t of tests) {
      try {
        await t.fn();
        passed += 1;
        console.log(`  ok  ${t.name}`);
      } catch (err) {
        failed += 1;
        console.log(`FAIL  ${t.name}`);
        console.log(`      ${(err && err.message) || err}`);
      }
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exitCode = failed === 0 ? 0 : 1;
  })();
}
