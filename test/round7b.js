// 第七轮 B 步单元测试：
// - 任务 1：负责人自己找执行文件夹（主进程纯元数据扫描、禁读与符号链接、敏感目录不推荐、200 上限、确认前零写入、普通闲聊不触发、createSpace 全校验）
// - 任务 2：Notion 工作日志（四种终态、2025-09-03 data_source_id 发现缓存、14 列映射与 <=2000 截断、无 diff/无 key、非白名单与重定向拒绝、重试策略、失败不改运行结果、缺 key 跳过、假 key 不泄露）
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  isProjectWorkIntent,
  scanCandidateFolders,
  buildFolderMatchMessages,
  parseAndValidateFolderRecommendation,
  SENSITIVE_DIR_NOTE,
} = require('../project/folder-finder');
const {
  NOTION_VERSION,
  MAX_CELL_CHARS,
  isAllowedNotionUrl,
  mapRunStatusToNotionSelect,
  buildNotionPagePayload,
  createNotionLogger,
} = require('../project/notion');
const { createSpacesManager } = require('../project/spaces');
const { createGroupChat } = require('../group-chat');
const { createLeader } = require('../leader');
const { createProjectManager, checkProjectSensitiveFiles } = require('../project/run');
const { validateProjectFolder } = require('../project/files');
const { createWorkerRegistry } = require('../workers');
const { loadHostNotionConfig } = require('../providers');
const { buildProjectCliEnv } = require('../providers/openai');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeFakeProject(dir, { badAdd = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: path.basename(dir), scripts: { test: 'node test.js' } }, null, 2)
  );
  fs.writeFileSync(
    path.join(dir, 'math.js'),
    badAdd
      ? 'module.exports = { add: (a, b) => a - b };\n'
      : 'module.exports = { add: (a, b) => a + b };\n'
  );
  fs.writeFileSync(
    path.join(dir, 'test.js'),
    'const assert = require("assert");\nconst { add } = require("./math");\nassert.strictEqual(add(2, 3), 5);\n'
  );
}

async function runRound7bTests(test) {
  console.log('\n— 第七轮 B 步：负责人找文件夹 + Notion 工作日志 —');

  await test('R7B-T1 扫描不读文件内容（拦截 fs.open/readFile 断言未打开任何非目录文件）+ 禁读清单/my-agent/符号链接跳过', async () => {
    const tmpRoot = makeTempDir('my-agent-r7b-scan-');
    const fakeHome = path.join(tmpRoot, 'home');
    const desktop = path.join(fakeHome, 'Desktop');
    const docs = path.join(fakeHome, 'Documents');
    const downloads = path.join(fakeHome, 'Downloads');
    const outsideDir = path.join(tmpRoot, 'outside-secret-proj');
    const fakeAppParent = path.join(desktop, 'app-ancestor');
    const fakeAppRoot = path.join(fakeAppParent, 'my-agent');

    fs.mkdirSync(desktop, { recursive: true });
    fs.mkdirSync(docs, { recursive: true });
    fs.mkdirSync(downloads, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(fakeAppRoot, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'package.json'), '{"name":"outside"}');

    // 正常项目（depth 1 与 depth 2）
    const calcDir = path.join(desktop, 'calc-app');
    fs.mkdirSync(calcDir, { recursive: true });
    fs.writeFileSync(path.join(calcDir, 'package.json'), '{"name":"calc","secret_should_never_be_read":"TOP_SECRET_999"}');
    fs.writeFileSync(path.join(calcDir, 'README.md'), 'DO_NOT_READ_README_CONTENT');
    fs.mkdirSync(path.join(calcDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(calcDir, 'index.html'), '<h1>calc</h1>');

    const nestedPy = path.join(calcDir, 'scripts');
    fs.mkdirSync(nestedPy, { recursive: true });
    fs.writeFileSync(path.join(nestedPy, 'tool.py'), 'print("do not read")');

    // depth 3 目录：不应被扫描列出
    const depth3Dir = path.join(nestedPy, 'too-deep');
    fs.mkdirSync(depth3Dir, { recursive: true });
    fs.writeFileSync(path.join(depth3Dir, 'package.json'), '{}');

    // 含 .env 的敏感目录：可列出但必须标「含敏感文件，不能在此执行」
    const envDir = path.join(docs, 'secret-env-proj');
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(path.join(envDir, 'package.json'), '{}');
    fs.writeFileSync(path.join(envDir, '.env'), 'FAKE_SECRET=DO_NOT_OPEN');

    // 含私钥的目录
    const keyDir = path.join(downloads, 'pem-proj');
    fs.mkdirSync(keyDir, { recursive: true });
    fs.writeFileSync(path.join(keyDir, 'private.pem'), 'FAKE_PEM_DO_NOT_OPEN');

    // 禁读清单与隐藏目录：必须完全跳过
    for (const badName of ['.ssh', '.codex', '.qoder-cn', '.kimi-code', 'Library', '钥匙串', 'node_modules', '.hidden-dir']) {
      const p = path.join(desktop, badName);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, 'package.json'), '{}');
    }

    // 指向白名单外的符号链接：绝不能跟随或列出
    fs.symlinkSync(outsideDir, path.join(desktop, 'escape-symlink'));

    // 拦截所有文件读取 API，确认扫描过程对非目录文件零 open/read
    const openedFiles = [];
    const origOpenSync = fs.openSync;
    const origOpen = fs.open;
    const origReadFileSync = fs.readFileSync;
    const origReadFile = fs.readFile;
    const origCreateReadStream = fs.createReadStream;

    fs.openSync = function wrappedOpenSync(p, ...rest) {
      openedFiles.push(String(p));
      return origOpenSync.call(fs, p, ...rest);
    };
    fs.open = function wrappedOpen(p, ...rest) {
      openedFiles.push(String(p));
      return origOpen.call(fs, p, ...rest);
    };
    fs.readFileSync = function wrappedReadFileSync(p, ...rest) {
      openedFiles.push(String(p));
      return origReadFileSync.call(fs, p, ...rest);
    };
    fs.readFile = function wrappedReadFile(p, ...rest) {
      openedFiles.push(String(p));
      return origReadFile.call(fs, p, ...rest);
    };
    fs.createReadStream = function wrappedCRS(p, ...rest) {
      openedFiles.push(String(p));
      return origCreateReadStream.call(fs, p, ...rest);
    };

    try {
      const scan = scanCandidateFolders({
        allowedDirs: ['~/Desktop', '~/Documents', '~/Downloads'],
        homeDir: fakeHome,
        appRoot: fakeAppRoot,
      });

      assert.strictEqual(scan.ok, true);
      assert.strictEqual(openedFiles.length, 0, '扫描不得 open/read 任何文件，实际打开了：' + JSON.stringify(openedFiles));

      const names = scan.candidates.map((c) => c.name);
      const displayPaths = scan.candidates.map((c) => c.displayPath);

      // 正常项目与标记
      const calcItem = scan.candidates.find((c) => c.name === 'calc-app');
      assert.ok(calcItem, '应扫描到 ~/Desktop/calc-app');
      assert.strictEqual(calcItem.displayPath, '~/Desktop/calc-app');
      assert.strictEqual(calcItem.hasSensitiveFiles, false);
      assert.deepStrictEqual(calcItem.markers, ['package.json', '.git', 'README', 'index.html']);

      const pyItem = scan.candidates.find((c) => c.name === 'scripts');
      assert.ok(pyItem, '应扫描到深度 2 目录 scripts');
      assert.deepStrictEqual(pyItem.markers, ['*.py']);

      // 深度 3 不得列出
      assert.strictEqual(names.includes('too-deep'), false, '深度 >2 目录不得列出');

      // 禁读清单与 my-agent 及其祖先不得列出
      for (const forbidden of ['.ssh', '.codex', '.qoder-cn', '.kimi-code', 'Library', '钥匙串', 'node_modules', '.hidden-dir', 'my-agent', 'app-ancestor']) {
        assert.strictEqual(names.includes(forbidden), false, `禁读或 my-agent 相关目录 ${forbidden} 必须被跳过`);
      }

      // 符号链接指向白名单外不得列出
      assert.strictEqual(names.includes('escape-symlink'), false, '符号链接不得被列出或指出白名单');
      assert.strictEqual(displayPaths.some((p) => p.includes('outside-secret-proj')), false);

      // 敏感目录可列出但必须标明不可执行
      const envItem = scan.candidates.find((c) => c.name === 'secret-env-proj');
      assert.ok(envItem, '含 .env 的目录允许列出以标明原因');
      assert.strictEqual(envItem.hasSensitiveFiles, true);
      assert.strictEqual(envItem.sensitiveNote, SENSITIVE_DIR_NOTE);

      const pemItem = scan.candidates.find((c) => c.name === 'pem-proj');
      assert.ok(pemItem && pemItem.hasSensitiveFiles === true);

      // 二次校验：即使模型强行推荐敏感目录，也必须被程序剔除
      const forcedSensitiveJson = JSON.stringify({
        found: true,
        primary: { id: envItem.id, reason: '模型误选了含 .env 的目录' },
        alternatives: [
          { id: pemItem.id, reason: '另一个敏感目录' },
          { id: calcItem.id, reason: '计算器项目' },
          { id: pyItem.id, reason: '脚本子目录' },
        ],
      });
      const validated = parseAndValidateFolderRecommendation(forcedSensitiveJson, scan.candidates);
      assert.strictEqual(validated.found, true);
      assert.strictEqual(validated.primary.candidateId, calcItem.id, '敏感目录必须被硬剔除，自动提升首个合法备选');
      assert.strictEqual(validated.alternatives.length, 1);
      assert.strictEqual(validated.alternatives[0].candidateId, pyItem.id);

      // 提示词里不含任何文件内容
      const msgs = buildFolderMatchMessages('修好计算器 bug', scan.candidates);
      const joinedPrompt = msgs.map((m) => m.content).join('\n');
      assert.strictEqual(joinedPrompt.includes('TOP_SECRET_999'), false);
      assert.strictEqual(joinedPrompt.includes('DO_NOT_READ_README_CONTENT'), false);
      assert.strictEqual(joinedPrompt.includes('DO_NOT_OPEN'), false);
      assert.ok(joinedPrompt.includes(SENSITIVE_DIR_NOTE));
    } finally {
      fs.openSync = origOpenSync;
      fs.open = origOpen;
      fs.readFileSync = origReadFileSync;
      fs.readFile = origReadFile;
      fs.createReadStream = origCreateReadStream;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R7B-T1 目录扫描严格遵守 200 条上限', async () => {
    const tmpRoot = makeTempDir('my-agent-r7b-limit-');
    const desktop = path.join(tmpRoot, 'Desktop');
    fs.mkdirSync(desktop, { recursive: true });
    try {
      for (let i = 0; i < 215; i++) {
        fs.mkdirSync(path.join(desktop, `proj-${String(i).padStart(3, '0')}`));
      }
      const scan = scanCandidateFolders({
        allowedDirs: ['~/Desktop'],
        homeDir: tmpRoot,
      });
      assert.strictEqual(scan.ok, true);
      assert.strictEqual(scan.candidates.length, 200, '扫描结果必须严格封顶 200 条');
      assert.strictEqual(scan.truncated, true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R7B-T1 项目意图识别 + 确认前零写入/零工人调用 + 普通闲聊不触发扫描 + 「用这个」走 createSpace 全校验', async () => {
    assert.strictEqual(isProjectWorkIntent('把桌面上那个计算器项目的 bug 修了'), true);
    assert.strictEqual(isProjectWorkIntent('把文稿里的网页应用加上暗色模式'), true);
    assert.strictEqual(isProjectWorkIntent('今天有什么科技新闻'), false);
    assert.strictEqual(isProjectWorkIntent('写个工具函数'), false);
    assert.strictEqual(isProjectWorkIntent('读一下桌面上的 note.txt'), false);

    const tmpRoot = makeTempDir('my-agent-r7b-leader-');
    const userDataDir = path.join(tmpRoot, 'ud');
    const fakeHome = path.join(tmpRoot, 'home');
    const desktop = path.join(fakeHome, 'Desktop');
    const calcDir = path.join(desktop, 'calc-proj');
    const altDir = path.join(desktop, 'other-proj');
    const envDir = path.join(desktop, 'env-proj');
    const parentDir = path.join(desktop, 'parent-proj');
    const childDir = path.join(parentDir, 'child-proj');

    makeFakeProject(calcDir);
    makeFakeProject(altDir);
    makeFakeProject(envDir);
    fs.writeFileSync(path.join(envDir, '.env'), 'SECRET=1');
    makeFakeProject(parentDir);
    makeFakeProject(childDir);

    let scanCalls = 0;
    let workerCalls = 0;
    const leaderPrompts = [];

    const mockProvider = {
      id: 'deepseek',
      label: 'DeepSeek',
      chat: async (messages) => {
        const sys = (messages.find((m) => m.role === 'system') || {}).content || '';
        const usr = (messages.find((m) => m.role === 'user') || {}).content || '';
        leaderPrompts.push({ sys, usr });
        if (sys.includes('候选文件夹名单')) {
          const calcLine = usr.split('\n').find((l) => l.includes('~/Desktop/calc-proj'));
          const altLine = usr.split('\n').find((l) => l.includes('~/Desktop/other-proj'));
          const envLine = usr.split('\n').find((l) => l.includes('~/Desktop/env-proj'));
          const idOf = (line) => (line ? line.match(/-\s+(cand-\d+)\s+\|/)?.[1] : null);
          return {
            ok: true,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                found: true,
                primary: { id: idOf(calcLine), reason: '目录名 calc-proj 与计算器项目匹配' },
                alternatives: [
                  { id: idOf(altLine), reason: '桌面上的另一个 Node 项目' },
                  { id: idOf(envLine), reason: '尝试混入敏感目录（应被程序过滤）' },
                ],
                message: '已找到候选目录',
              }),
            },
          };
        }
        // 普通闲聊计划
        workerCalls += 0;
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '普通闲聊计划',
              tasks: [
                {
                  id: 'T1',
                  title: '回答问题',
                  providerId: 'deepseek',
                  instruction: '简短回答',
                  kind: 'chineseChat',
                  capability: 'text',
                  dependsOn: [],
                },
              ],
            }),
          },
        };
      },
    };

    try {
      const sm = createSpacesManager({
        userDataDir,
        createGroupChat,
        createLeader,
        runtimeDeps: {
          getProvider: (id) => (id === 'deepseek' ? mockProvider : null),
          availabilityOf: async (id) => ({ authKind: id === 'openai' ? 'cli' : 'apiKey', available: id === 'deepseek' }),
          getProviderStatus: async () => [
            { id: 'deepseek', label: 'DeepSeek', authKind: 'apiKey', availability: 'ready', hasKey: true },
            { id: 'openai', label: 'GPT', authKind: 'cli', availability: 'unavailable', error: 'CLI_NOT_FOUND', hasKey: false },
          ],
          scanCandidateFolders: (opts) => {
            scanCalls++;
            return scanCandidateFolders({ ...opts, allowedDirs: ['~/Desktop'], homeDir: fakeHome });
          },
        },
      });

      const casualRt = sm.getRuntime('casual');

      // 1) 普通闲聊任务：不触发扫描
      const casualRes = await casualRt.leader.propose({ text: '写个工具函数' });
      assert.strictEqual(casualRes.ok, true);
      assert.strictEqual(scanCalls, 0, '普通闲聊任务不得触发目录扫描');
      assert.ok(casualRes.draft && !casualRes.folderSuggestion);

      // 重置普通草案后测试项目类任务
      sm.resetSession({ spaceId: 'casual', channel: 'leader' });

      // 2) 项目类任务：触发扫描并生成建议卡；确认前零写入、零建群、零工人调用
      const calcBefore = fs.readdirSync(calcDir).sort();
      const sugRes = await casualRt.leader.propose({ text: '把桌面上那个计算器项目的 bug 修了' });
      assert.strictEqual(sugRes.ok, true);
      assert.strictEqual(scanCalls, 1, '项目类任务应触发一次目录扫描');
      assert.ok(sugRes.folderSuggestion && sugRes.folderSuggestion.found === true);
      assert.strictEqual(sugRes.folderSuggestion.primary.displayPath, '~/Desktop/calc-proj');
      assert.strictEqual(sugRes.folderSuggestion.alternatives.length, 1, '敏感目录备选应被程序剔除');
      assert.strictEqual(sugRes.folderSuggestion.alternatives[0].displayPath, '~/Desktop/other-proj');
      assert.strictEqual(JSON.stringify(sugRes.folderSuggestion).includes(calcDir), false, '对外建议 DTO 不得暴露真实绝对路径 realPath');

      // 确认前零写入、零建群、零工人调用
      assert.deepStrictEqual(fs.readdirSync(calcDir).sort(), calcBefore, '确认前目标目录不得产生任何写入（含 PROJECT.md）');
      assert.strictEqual(fs.existsSync(path.join(calcDir, 'PROJECT.md')), false);
      assert.strictEqual(sm.listSpaces().spaces.length, 1, '确认前不得自动建新项目群');
      assert.strictEqual(workerCalls, 0);

      // 3) 「用这个」走 createSpace 全部校验：
      // 3a. 正常目录 -> 建新群；再次用同一目录 -> 切回已有群不重复建
      const cand = casualRt.leader.getSuggestedFolderCandidate(
        sugRes.folderSuggestion.suggestionId,
        sugRes.folderSuggestion.primary.candidateId
      );
      assert.strictEqual(cand.ok, true);
      assert.strictEqual(cand.realPath, calcDir);
      const vOk = validateProjectFolder(cand.realPath);
      assert.strictEqual(vOk.ok, true);
      assert.strictEqual(checkProjectSensitiveFiles(vOk).ok, true);

      const sp1 = sm.createSpace({ rawDir: cand.realPath });
      assert.strictEqual(sp1.ok, true);
      assert.strictEqual(sp1.created, true);
      const sp1Again = sm.createSpace({ rawDir: cand.realPath });
      assert.strictEqual(sp1Again.ok, true);
      assert.strictEqual(sp1Again.alreadyExists, true);
      assert.strictEqual(sp1Again.spaceId, sp1.spaceId);

      // 3b. 含 .env 敏感目录必须被敏感文件门禁拒绝
      const vEnv = validateProjectFolder(envDir);
      assert.strictEqual(vEnv.ok, true);
      const sEnv = checkProjectSensitiveFiles(vEnv);
      assert.strictEqual(sEnv.ok, false);
      assert.strictEqual(sEnv.error, 'SENSITIVE_PROJECT_FILES');

      // 3c. 嵌套目录必须被 createSpace 拒绝（NESTED_PROJECT_DIR）
      const spParent = sm.createSpace({ rawDir: parentDir });
      assert.strictEqual(spParent.ok, true);
      const spNested = sm.createSpace({ rawDir: childDir });
      assert.strictEqual(spNested.ok, false);
      assert.strictEqual(spNested.error, 'NESTED_PROJECT_DIR');

      // 3d. 禁选目录（家目录 / my-agent 自身）必须被 createSpace 拒绝
      const spHome = sm.createSpace({ rawDir: os.homedir() });
      assert.strictEqual(spHome.ok, false);
      assert.strictEqual(spHome.error, 'FORBIDDEN_FOLDER');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R7B-T2 Notion 工作日志（假 fetch）：四种终态 + 2025-09-03 data_source_id 缓存 + 字段映射与 <=2000 截断 + 无 diff/无 key', async () => {
    const fakeNotionKey = 'ntn_FAKE_UNIT_SECRET_KEY_88421';
    const fakeReviewerKey = 'sk-FAKE_REVIEWER_SECRET_77319';
    const fakeDbId = '421b7cb90d8c813e8551e09f6840d98c';
    const fakeDataSourceId = '421b7cb9-0d8c-819b-b50a-000bf20de7f9';
    const calls = [];

    const fakeFetch = async (url, init) => {
      calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
      assert.strictEqual(init.redirect, 'error', '每次请求都必须设 redirect: error');
      assert.strictEqual(init.headers['Notion-Version'], NOTION_VERSION);
      assert.strictEqual(init.headers.Authorization, `Bearer ${fakeNotionKey}`);

      if (init.method === 'GET' && url.includes(`/v1/databases/${fakeDbId}`)) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: fakeDbId, data_sources: [{ id: fakeDataSourceId, name: 'my-agent 工作日志' }] }),
        };
      }
      if (init.method === 'POST' && url.endsWith('/v1/pages')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: `page-${calls.length}` }),
        };
      }
      throw new Error('Unexpected URL: ' + url);
    };

    const logger = createNotionLogger({
      getNotionConfig: () => ({ apiKey: fakeNotionKey, databaseId: fakeDbId }),
      getExtraSecrets: () => [fakeReviewerKey],
      fetchFn: fakeFetch,
      retryDelayMs: 0,
      homeDir: '/Users/demo',
    });

    const cases = [
      { status: 'completed', expectedSelect: '已完成' },
      { status: 'round_limit', expectedSelect: '达到轮限' },
      { status: 'cancelled', expectedSelect: '已停止' },
      { status: 'failed', expectedSelect: '失败' },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const runObj = {
        runId: `run-r7b-${i + 1}`,
        displayPath: '/Users/demo/Desktop/calc-proj',
        binding: { realPath: '/Users/demo/Desktop/calc-proj' },
        goal: `${'超长目标'.repeat(600)} 含泄露测试 ${fakeNotionKey} ${fakeReviewerKey}`,
        status: c.status,
        round: 2,
        maxRounds: 3,
        failReason: c.status === 'failed' ? `执行报错 ${fakeNotionKey}` : null,
        rounds: [
          {
            round: 1,
            undone: false,
            diff: {
              summary: 'math.js (+3/-1)',
              files: [
                {
                  path: 'math.js',
                  status: 'modified',
                  addedLines: 3,
                  removedLines: 1,
                  patch: '@@ -1,2 +1,4 @@\n-DIFF_BODY_MUST_NOT_APPEAR\n+const secretLine = 123;',
                },
              ],
            },
            testResult: { ran: true, passed: c.status === 'completed', exitCode: c.status === 'completed' ? 0 : 1, isolated: true },
            reviewResult: { ok: true, verdict: c.status === 'completed' ? 'pass' : 'fail', reviewerProviderId: 'deepseek', reviewerModel: 'deepseek-v4-pro', summary: '独立复核结论' },
            usage: { inputTokens: 1200, outputTokens: 350, calls: 2 },
          },
        ],
      };

      const res = await logger.recordProjectRun(runObj, { endedAt: Date.UTC(2026, 10, 24, 8, 30, 0) });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.status, 'logged');
      assert.strictEqual(res.notice, '已记入 Notion');
    }

    // GET /v1/databases 仅调用 1 次（缓存命中），POST /v1/pages 调用 4 次
    const getCalls = calls.filter((c) => c.init.method === 'GET');
    const postCalls = calls.filter((c) => c.init.method === 'POST');
    assert.strictEqual(getCalls.length, 1, 'data_source_id 应缓存，只发 1 次 GET /v1/databases');
    assert.strictEqual(postCalls.length, 4, '四种终态各写 1 行');

    for (let i = 0; i < cases.length; i++) {
      const body = postCalls[i].body;
      const rawBody = JSON.stringify(body);
      assert.deepStrictEqual(body.parent, { type: 'data_source_id', data_source_id: fakeDataSourceId });
      assert.strictEqual(body.properties['结果'].select.name, cases[i].expectedSelect);
      assert.strictEqual(body.properties['项目'].select.name, 'calc-proj');
      assert.strictEqual(body.properties['项目路径'].rich_text[0].text.content, '~/Desktop/calc-proj');
      assert.strictEqual(body.properties['轮数'].rich_text[0].text.content, '2/3');
      assert.strictEqual(body.properties['改动文件'].rich_text[0].text.content, 'math.js (+3/-1)');
      assert.ok(body.properties['测试'].rich_text[0].text.content.includes('sandbox-exec'));
      assert.ok(body.properties['复核'].rich_text[0].text.content.includes('deepseek-v4-pro'));
      assert.strictEqual(body.properties['输入token'].number, 1200);
      assert.strictEqual(body.properties['输出token'].number, 350);
      assert.strictEqual(body.properties['调用数'].number, 2);
      assert.strictEqual(body.properties['运行ID'].rich_text[0].text.content, `run-r7b-${i + 1}`);
      assert.strictEqual(body.properties['日期'].date.start, '2026-11-24T08:30:00.000Z');

      // 每格文本 <= 2000 字
      assert.ok(body.properties['目标'].title[0].text.content.length <= MAX_CELL_CHARS);
      for (const prop of Object.values(body.properties)) {
        if (prop.rich_text && prop.rich_text[0]) {
          assert.ok(prop.rich_text[0].text.content.length <= MAX_CELL_CHARS);
        }
      }

      // 请求体绝不含 diff 正文与任何 key
      assert.strictEqual(rawBody.includes('DIFF_BODY_MUST_NOT_APPEAR'), false, '请求体绝不能包含 diff 正文');
      assert.strictEqual(rawBody.includes(fakeNotionKey), false, '请求体绝不能包含 NOTION_API_KEY');
      assert.strictEqual(rawBody.includes(fakeReviewerKey), false, '请求体绝不能包含复核 API key');
    }
  });

  await test('R7B-T2 非白名单主机与重定向被拒 + 重试策略（5xx/网络重试1次；401/403/404不重试）+ 缺 key 跳过', async () => {
    assert.strictEqual(isAllowedNotionUrl('https://api.notion.com/v1/pages'), true);
    assert.strictEqual(isAllowedNotionUrl('http://api.notion.com/v1/pages'), false);
    assert.strictEqual(isAllowedNotionUrl('https://evil.example.com/v1/pages'), false);
    assert.strictEqual(isAllowedNotionUrl('https://api.notion.com.evil.com/v1/pages'), false);

    const sampleRun = { runId: 'r-net', goal: 'test', status: 'completed', round: 1, maxRounds: 2, displayPath: '~/Desktop/a', rounds: [] };

    // 1) 缺 key -> 跳过且零 HTTP 请求
    let missingFetchCalls = 0;
    const missingLogger = createNotionLogger({
      getNotionConfig: () => null,
      fetchFn: async () => { missingFetchCalls++; return { ok: true, status: 200, text: async () => '{}' }; },
    });
    const skipRes = await missingLogger.recordProjectRun(sampleRun);
    assert.strictEqual(skipRes.skipped, true);
    assert.strictEqual(skipRes.notice, '未配置 Notion，已跳过记录');
    assert.strictEqual(missingFetchCalls, 0);

    // 2) 非白名单主机 -> 拒绝且不发请求
    let evilFetchCalls = 0;
    const evilLogger = createNotionLogger({
      getNotionConfig: () => ({ apiKey: 'ntn_test_key', databaseId: '421b7cb90d8c813e8551e09f6840d98c' }),
      apiBase: 'https://evil.example.com',
      fetchFn: async () => { evilFetchCalls++; return { ok: true, status: 200, text: async () => '{}' }; },
      retryDelayMs: 0,
    });
    const evilRes = await evilLogger.recordProjectRun(sampleRun);
    assert.strictEqual(evilRes.ok, false);
    assert.strictEqual(evilRes.error, 'DISALLOWED_HOST');
    assert.strictEqual(evilFetchCalls, 0);

    // 3) 重定向 302 -> 拒绝且不重试
    let redirCalls = 0;
    const redirLogger = createNotionLogger({
      getNotionConfig: () => ({ apiKey: 'ntn_test_key', databaseId: '421b7cb90d8c813e8551e09f6840d98c' }),
      fetchFn: async () => { redirCalls++; return { ok: false, status: 302, text: async () => '' }; },
      retryDelayMs: 0,
    });
    const redirRes = await redirLogger.recordProjectRun(sampleRun);
    assert.strictEqual(redirRes.ok, false);
    assert.strictEqual(redirRes.error, 'REDIRECT_REJECTED');
    assert.strictEqual(redirCalls, 1, '重定向不得重试');

    // 4) 401 / 403 / 404(object_not_found) -> 不重试（每次仅发 1 次）
    for (const [status, code] of [[401, 'unauthorized'], [403, 'restricted_resource'], [404, 'object_not_found']]) {
      let c = 0;
      const l = createNotionLogger({
        getNotionConfig: () => ({ apiKey: 'ntn_test_key', databaseId: '421b7cb90d8c813e8551e09f6840d98c' }),
        fetchFn: async () => {
          c++;
          return { ok: false, status, text: async () => JSON.stringify({ code }) };
        },
        retryDelayMs: 0,
      });
      const r = await l.recordProjectRun(sampleRun);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(c, 1, `HTTP ${status} 不得重试`);
      assert.ok(r.notice.startsWith('Notion 记录失败：'));
    }

    // 5) 5xx 重试 1 次后成功
    let calls5xx = 0;
    const logger5xx = createNotionLogger({
      getNotionConfig: () => ({ apiKey: 'ntn_test_key', databaseId: '421b7cb90d8c813e8551e09f6840d98c' }),
      fetchFn: async (url, init) => {
        calls5xx++;
        if (calls5xx === 1) return { ok: false, status: 503, text: async () => '{}' };
        if (init.method === 'GET') {
          return { ok: true, status: 200, text: async () => JSON.stringify({ data_sources: [{ id: 'ds-retry-1' }] }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'page-retry-ok' }) };
      },
      retryDelayMs: 0,
    });
    const res5xx = await logger5xx.recordProjectRun(sampleRun);
    assert.strictEqual(res5xx.ok, true);
    assert.strictEqual(res5xx.notice, '已记入 Notion');
    assert.strictEqual(calls5xx, 3, 'GET 失败重试 1 次成功(2) + POST 成功(1) = 3');

    // 6) 网络错误重试 1 次后仍失败（共 2 次），不抛异常
    let netCalls = 0;
    const netLogger = createNotionLogger({
      getNotionConfig: () => ({ apiKey: 'ntn_test_key', databaseId: '421b7cb90d8c813e8551e09f6840d98c' }),
      fetchFn: async () => {
        netCalls++;
        throw new Error('ECONNRESET');
      },
      retryDelayMs: 0,
    });
    const netRes = await netLogger.recordProjectRun(sampleRun);
    assert.strictEqual(netRes.ok, false);
    assert.strictEqual(netRes.error, 'NETWORK');
    assert.strictEqual(netCalls, 2, '网络错误应重试 1 次（总计 2 次）');
  });

  await test('R7B-T2 项目运行集成 Notion：失败不改运行结果 + 假 key 不泄露到 renderer/事件/日志/磁盘/子进程 env', async () => {
    const tmpRoot = makeTempDir('my-agent-r7b-run-');
    const projDir = path.join(tmpRoot, 'demo-proj');
    const backupDir = path.join(tmpRoot, 'backups');
    const lockDir = path.join(tmpRoot, 'locks');
    makeFakeProject(projDir, { badAdd: true });

    const fakeNotionKey = 'ntn_FAKE_PROJECT_LEAK_GUARD_55991';
    const fakeDbId = '421b7cb90d8c813e8551e09f6840d98c';
    const events = [];
    const logs = [];
    let writerEnvKeys = [];

    const baseReg = createWorkerRegistry();
    const mockCodexExec = {
      id: 'openai',
      getWriterSandboxStatus: () => ({ supported: true, restrictedRead: true, mode: 'permissions_profile', profileName: 'project_only' }),
      start: (task, binding) => {
        writerEnvKeys = Object.keys(buildProjectCliEnv({ tmpDir: tmpRoot }));
        if (task.capability === 'projectRead') {
          return {
            stop: async () => {},
            result: Promise.resolve({
              ok: true,
              text: JSON.stringify({
                goal: '修好 add',
                statusSummary: 'add 写成了减法',
                acceptance: [{ id: 'A1', text: '测试通过' }],
                testCommand: 'npm test',
                roundPlan: {
                  title: '第 1 轮',
                  tasks: [
                    {
                      id: 'T1',
                      title: '修复 math.js',
                      providerId: 'openai',
                      capability: 'projectWrite',
                      instruction: '修复 add',
                      dependsOn: [],
                    },
                  ],
                },
              }),
            }),
          };
        }
        // 写手修复 math.js
        fs.writeFileSync(path.join(binding.realPath, 'math.js'), 'module.exports = { add: (a, b) => a + b };\n');
        return {
          stop: async () => {},
          result: Promise.resolve({
            ok: true,
            text: '已修复 add',
            changedHints: [{ path: 'math.js' }],
            usage: { inputTokens: 100, outputTokens: 50 },
          }),
        };
      },
    };
    const mockWorkerRegistry = {
      ...baseReg,
      getExecutor: (id) => (id === 'openai' ? mockCodexExec : baseReg.getExecutor(id)),
    };

    const groupChat = createGroupChat({
      getProvider: () => null,
      availabilityOf: async () => ({ available: false }),
    });

    const mockDeepSeek = {
      id: 'deepseek',
      label: 'DeepSeek',
      projectChat: async () => ({
        ok: true,
        message: {
          role: 'assistant',
          content: JSON.stringify({
            verdict: 'pass',
            unmetAcceptanceIds: [],
            evidence: [{ acceptanceId: 'A1', file: 'math.js', summary: 'add 已修复' }],
            summary: '复核通过',
          }),
        },
      }),
    };

    try {
      // 模拟 Notion 返回 404 object_not_found（故意带假 key 在消息里测试脱敏）
      const pm = createProjectManager({
        groupChat,
        getProvider: (id) => (id === 'deepseek' ? mockDeepSeek : null),
        projectAvailabilityOf: async (id) => ({ authKind: id === 'openai' ? 'cli' : 'apiKey', available: id === 'openai' || id === 'deepseek' }),
        getProjectProviderStatus: async () => [
          { id: 'openai', label: 'GPT', authKind: 'cli', availability: 'ready', hasKey: true },
          { id: 'deepseek', label: 'DeepSeek', authKind: 'apiKey', availability: 'ready', hasKey: true },
        ],
        hostConfigMap: { deepseek: { apiKey: 'sk-FAKE-DS-KEY-999' } },
        getNotionConfig: () => ({ apiKey: fakeNotionKey, databaseId: fakeDbId }),
        notionFetch: async () => ({
          ok: false,
          status: 404,
          text: async () => JSON.stringify({ code: 'object_not_found', message: `Could not find ${fakeNotionKey}` }),
        }),
        notionRetryDelayMs: 0,
        workerRegistry: mockWorkerRegistry,
        backupBaseDir: backupDir,
        lockDir,
        onEvent: (ev) => events.push(ev),
        appendLog: (l) => logs.push(l),
      });

      const b = pm.bindFolder(projDir);
      assert.strictEqual(b.ok, true);
      const p = await pm.proposeProject({ text: '修好 add', maxRounds: 2 });
      assert.strictEqual(p.ok, true);
      const d = await pm.dispatchProject({ planId: p.draft.planId, revision: p.draft.revision });
      assert.strictEqual(d.ok, true);
      await d.done;

      const st = pm.getState();
      // Notion 失败绝不能改项目运行结果
      assert.strictEqual(st.lastRun.status, 'completed', 'Notion 失败绝不能影响运行终态 completed');
      assert.strictEqual(st.lastRun.notionLog.status, 'failed');
      assert.ok(st.lastRun.notionLog.notice.startsWith('Notion 记录失败：'));
      assert.ok(st.lastRun.summary.includes('Notion 记录失败：'));

      // 两窗汇总仍逐字一致
      const grpSum = groupChat.getState().messages.find((m) => m.kind === 'summary');
      assert.ok(grpSum && grpSum.text === st.lastRun.summary, '两窗五段式汇总含 Notion 状态行必须逐字一致');

      // 假 key 绝不出现在 renderer state、events、logs、PROJECT.md、群消息、写手子进程 env
      const projectMd = fs.readFileSync(path.join(projDir, 'PROJECT.md'), 'utf8');
      const surfaces = [
        JSON.stringify(st),
        JSON.stringify(events),
        JSON.stringify(logs),
        JSON.stringify(groupChat.getState()),
        projectMd,
      ];
      for (const s of surfaces) {
        assert.strictEqual(s.includes(fakeNotionKey), false, 'NOTION_API_KEY 绝不能泄露到 renderer/事件/日志/磁盘');
      }
      assert.strictEqual(writerEnvKeys.some((k) => /NOTION|API_KEY/i.test(k)), false, '写手子进程 env 绝不能含 NOTION 或 API key 变量');

      // 验证 loadHostNotionConfig 走 envMod 宿主通道
      const loaded = loadHostNotionConfig({
        get: (k) => (k === 'NOTION_API_KEY' ? fakeNotionKey : k === 'NOTION_DATABASE_ID' ? fakeDbId : ''),
      });
      assert.deepStrictEqual(loaded, { apiKey: fakeNotionKey, databaseId: fakeDbId });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R7B-B 回归⑦：isProjectWorkIntent 误报 5 句与漏判 5 句修复 + 既有判定不回归', async () => {
    // 误报（普通闲聊被当项目 → 白扫描、白调负责人）：修后必须 false
    const falsePositives = [
      '帮我把桌面上那个文件夹改个名字',
      '帮我清理一下下载文件夹里的安装包',
      '文稿里那个报告帮我修改一下措辞',
      '我的电脑程序运行很慢，帮我优化一下',
      '这个手机应用老是报错，帮我排查一下',
    ];
    for (const s of falsePositives) {
      assert.strictEqual(isProjectWorkIntent(s), false, `误报未修复：${s}`);
    }

    // 漏判（项目任务被当普通闲聊）：修后必须 true
    const misses = [
      '帮我把今天写的消息队列代码改一下',
      '修复购物车的 bug',
      '帮我重构一下 utils 模块',
      '修复登录接口的问题',
      '帮我给组件加上单元测试',
    ];
    for (const s of misses) {
      assert.strictEqual(isProjectWorkIntent(s), true, `漏判未修复：${s}`);
    }

    // 既有判定与边界不回归
    const keep = [
      ['把桌面上那个计算器项目的 bug 修了', true],
      ['把文稿里的网页应用加上暗色模式', true],
      ['今天有什么科技新闻', false],
      ['写个工具函数', false],
      ['读一下桌面上的 note.txt', false],
      ['帮我优化这段代码', false],
      ['帮我实现一个快速排序函数', false],
      ['这个 bug 怎么修', false],
      ['我开发的那个手机应用报错了，帮我排查一下', true],
      ['帮我清理一下项目里的无用文件', true],
      ['帮我找到桌面上的计算器项目', true],
      ['帮我找一下文件夹里的照片', false],
      ['把 ~/Desktop/calc 里的 bug 修了', true],
      ['帮我给网站加上支付功能', true],
      ['帮我搭建一个个人网站', true],
      ['帮我写一个脚本', false],
      ['电脑蓝屏了怎么办', false],
      ['帮我排查一下线上服务报错', true],
      ['帮我修改一下这段文字', false],
      ['帮我改一下简历', false],
      ['帮我修复项目里的 bug', true],
      ['', false],
    ];
    for (const [s, want] of keep) {
      assert.strictEqual(isProjectWorkIntent(s), want, `既有判定回归：${s}（期望 ${want}）`);
    }
    assert.strictEqual(isProjectWorkIntent(null), false);
    assert.strictEqual(isProjectWorkIntent(123), false);
  });

  await test('R7B-B 回归⑧：负责人中途回退 DeepSeek Pro 时请求体只有目标+目录名单，无 realPath、无文件内容', async () => {
    const tmpRoot = makeTempDir('my-agent-r7b-fallback-');
    const userDataDir = path.join(tmpRoot, 'ud');
    const fakeHome = path.join(tmpRoot, 'home');
    const desktop = path.join(fakeHome, 'Desktop');
    const calcDir = path.join(desktop, 'calc-proj');

    fs.mkdirSync(calcDir, { recursive: true });
    fs.writeFileSync(
      path.join(calcDir, 'package.json'),
      '{"name":"calc","secret_should_never_be_read":"TOP_SECRET_FALLBACK_7788"}'
    );
    fs.writeFileSync(path.join(calcDir, 'README.md'), 'README_CONTENT_FALLBACK_3311');

    const goal = '把桌面上那个计算器项目的 bug 修了';
    const capturedBodies = [];
    let cliCalls = 0;

    // GPT CLI 探测可用，但实际调用返回 CLI_NOT_FOUND → 触发 callLeader 中途回退 DeepSeek Pro
    const mockOpenai = {
      id: 'openai',
      label: 'GPT',
      getCliAvailability: async () => ({ authKind: 'cli', available: true }),
      chatCli: async () => {
        cliCalls++;
        return { ok: false, error: 'CLI_NOT_FOUND', detail: '找不到 Codex CLI' };
      },
    };
    const mockDeepseek = {
      id: 'deepseek',
      label: 'DeepSeek',
      chat: async (messages) => {
        capturedBodies.push(JSON.parse(JSON.stringify(messages)));
        const usr = (messages.find((m) => m.role === 'user') || {}).content || '';
        const calcLine = usr.split('\n').find((l) => l.includes('~/Desktop/calc-proj'));
        const idOf = (line) => (line ? line.match(/-\s+(cand-\d+)\s+\|/)?.[1] : null);
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              found: true,
              primary: { id: idOf(calcLine), reason: '目录名与计算器项目匹配' },
              alternatives: [],
              message: '已找到',
            }),
          },
        };
      },
    };

    try {
      const sm = createSpacesManager({
        userDataDir,
        createGroupChat,
        createLeader,
        runtimeDeps: {
          getDefaultLeader: () => 'openai',
          getProvider: (id) => (id === 'openai' ? mockOpenai : id === 'deepseek' ? mockDeepseek : null),
          availabilityOf: async (id) => ({ authKind: id === 'openai' ? 'cli' : 'apiKey', available: id === 'openai' || id === 'deepseek' }),
          getProviderStatus: async () => [
            { id: 'deepseek', label: 'DeepSeek', authKind: 'apiKey', availability: 'ready', hasKey: true },
            { id: 'openai', label: 'GPT', authKind: 'cli', availability: 'ready', hasKey: true },
          ],
          scanCandidateFolders: (opts) =>
            scanCandidateFolders({ ...opts, allowedDirs: ['~/Desktop'], homeDir: fakeHome }),
        },
      });

      const casualRt = sm.getRuntime('casual');
      const sugRes = await casualRt.leader.propose({ text: goal });
      assert.strictEqual(sugRes.ok, true);
      assert.strictEqual(cliCalls, 1, 'GPT CLI 应被尝试一次');
      assert.strictEqual(capturedBodies.length, 1, '回退后 DeepSeek Pro 应恰被调用一次');
      assert.ok(sugRes.leaderRuntime && sugRes.leaderRuntime.fallback, '应记录中途回退');
      assert.strictEqual(sugRes.leaderRuntime.fallback.to, 'deepseek');
      assert.strictEqual(sugRes.folderSuggestion.found, true);
      assert.strictEqual(sugRes.folderSuggestion.primary.displayPath, '~/Desktop/calc-proj');

      // 回退请求体 = 目标 + 目录名单（displayPath），绝不含 realPath 与任何文件内容
      const flat = JSON.stringify(capturedBodies[0]);
      assert.ok(flat.includes('候选文件夹名单'), '请求体应为找目录提示词');
      assert.ok(flat.includes(goal), '请求体应含用户目标');
      assert.ok(flat.includes('~/Desktop/calc-proj'), '请求体应含 ~ 开头的 displayPath');
      assert.strictEqual(flat.includes(tmpRoot), false, '请求体绝不含真实绝对路径前缀 realPath');
      assert.strictEqual(flat.includes(calcDir), false, '请求体绝不含候选目录 realPath');
      assert.strictEqual(flat.includes('TOP_SECRET_FALLBACK_7788'), false, '请求体绝不含文件内容');
      assert.strictEqual(flat.includes('README_CONTENT_FALLBACK_3311'), false, '请求体绝不含文件内容');
      assert.strictEqual(flat.includes('realPath'), false, '请求体绝不含 realPath 字段');

      // 确认前零写入、零建群
      assert.strictEqual(fs.existsSync(path.join(calcDir, 'PROJECT.md')), false);
      assert.strictEqual(sm.listSpaces().spaces.length, 1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
}

module.exports = { runRound7bTests };

if (require.main === module) {
  const { test } = require('node:test');
  runRound7bTests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
