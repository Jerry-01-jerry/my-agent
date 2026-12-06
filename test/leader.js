// 阶段② 负责人窗口后端单元测试（纯 Node，无真实网络/真实 Codex 调用，不读写 .env）。
// 覆盖 docs/group-chat.md「阶段②验收」全部单测项及 R3-C 交接的 bodyCostOf 同步维护验证。
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  createGroupChat,
  buildGroupMessages,
  bodyCostOf,
} = require('../group-chat');
const {
  loadLeaderConfig,
  parseStrictJson,
  validatePlanSchema,
  selectCandidatesForTask,
  validatePlanEligibility,
  validateReviewJson,
  validateFinalReviewJson,
  createLeader,
} = require('../leader');
const { runFixedProviderToolLoop } = require('../agent-tools');
const deepseek = require('../providers/deepseek');
const openai = require('../providers/openai');
const { selectProvider } = require('../router');

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function frame(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\n';
}

function deltaFrame(delta, finish) {
  return frame({ choices: [{ index: 0, delta, finish_reason: finish || null }] });
}

function startLocalServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch (_) {}
      requests.push({ body, headers: req.headers, url: req.url });
      handler(body, req, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port + '/chat/completions',
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// 构造可控测试环境（注入假 provider、可控可用性表、真 groupChat 共享运行槽）
// X14（按 X9 决定）：旧阶段②单测专测 GPT Codex CLI 负责人与回退行为，harness 显式指定 getDefaultLeader='openai'（X9 默认 auto 顺序由 test/x9-leader-picker.js 专项覆盖）
function createHarness({
  readyMap = { deepseek: true, openai: true, kimi: true, gemini: true, doubao: true },
  gptCliAvail = { authKind: 'cli', available: true },
  handlers = {},
  gptCliHandler = null,
  runToolFn = null,
  configOverride = null,
  defaultLeader = 'openai',
} = {}) {
  const labels = {
    deepseek: 'DeepSeek',
    openai: 'GPT',
    kimi: 'Kimi',
    gemini: 'Gemini',
    doubao: '豆包',
  };
  const calls = [];
  const groupEvents = [];
  const leaderEvents = [];

  function makeProv(id) {
    const prov = {
      id,
      label: labels[id],
      supportsToolCalls: id === 'openai' ? false : true,
      async chat(messages, options = {}) {
        calls.push({ id, entry: 'chat', messages, options });
        if (handlers[id]) return handlers[id](messages, options);
        return { ok: true, message: { role: 'assistant', content: `${labels[id]} 完成结果` } };
      },
    };
    if (id === 'kimi') {
      prov.replayAssistant = (msg, meta) =>
        meta && meta.reasoning ? { ...msg, reasoning_content: meta.reasoning } : msg;
    }
    if (id === 'openai') {
      prov.getCliAvailability = async () =>
        typeof gptCliAvail === 'function' ? gptCliAvail() : { ...gptCliAvail };
      prov.chatCli = async (messages, options = {}) => {
        calls.push({ id: 'openai', entry: 'chatCli', messages, options });
        if (gptCliHandler) return gptCliHandler(messages, options);
        if (handlers.openai) return handlers.openai(messages, options);
        return { ok: true, message: { role: 'assistant', content: 'GPT CLI 响应' } };
      };
    }
    return prov;
  }

  const provMap = {
    deepseek: makeProv('deepseek'),
    openai: makeProv('openai'),
    kimi: makeProv('kimi'),
    gemini: makeProv('gemini'),
    doubao: makeProv('doubao'),
  };

  const availabilityOf = async (id) => {
    const val = readyMap[id];
    if (typeof val === 'object' && val !== null) return val;
    return {
      authKind: id === 'openai' ? 'cli' : 'apiKey',
      available: Boolean(val),
      ...(val ? {} : { error: id === 'openai' ? 'AUTH' : 'NO_KEY' }),
    };
  };

  const getProviderStatus = async () => {
    const out = [];
    for (const id of ['deepseek', 'openai', 'kimi', 'gemini', 'doubao']) {
      const a = await availabilityOf(id);
      out.push({
        id,
        label: labels[id],
        authKind: a.authKind,
        availability: a.available === true ? 'ready' : a.available === false ? 'unavailable' : 'unknown',
        hasKey: a.available === true,
        ...(a.error ? { error: a.error } : {}),
      });
    }
    return out;
  };

  const groupChat = createGroupChat({
    getProvider: (id) => provMap[id],
    getProviderStatus,
    availabilityOf,
    onEvent: (ev) => groupEvents.push(ev),
  });

  const leader = createLeader({
    groupChat,
    getProvider: (id) => provMap[id],
    getProviderStatus,
    availabilityOf,
    getDefaultLeader: () => defaultLeader,
    loadLeaderConfig: configOverride ? () => configOverride : loadLeaderConfig,
    runFixedProviderToolLoop: runToolFn
      ? (opts) => runFixedProviderToolLoop({ ...opts, runToolFn })
      : runFixedProviderToolLoop,
    onEvent: (ev) => leaderEvents.push(ev),
  });

  return { groupChat, leader, readyMap, calls, groupEvents, leaderEvents, provMap };
}

async function runLeaderTests(test) {
  console.log('— 负责人（阶段②）：计划 JSON 校验、能力与偏好 —');

  await test('负责人：草案 JSON 严格校验（非法 JSON、未知字段、任务数上限、未知/重复/自依赖、环）', async () => {
    assert.strictEqual(parseStrictJson('好的，计划如下：{"schemaVersion":1}').ok, false, '夹带说明文字应拒绝');
    assert.strictEqual(parseStrictJson('[1,2,3]').ok, false, '数组顶层应拒绝');
    assert.strictEqual(parseStrictJson('```json\n{"a":1}\n```').ok, true, '纯单个 fenced JSON 允许');

    const baseTask = (id, extra = {}) => ({
      id,
      title: '任务 ' + id,
      providerId: 'deepseek',
      instruction: '执行 ' + id,
      kind: 'code',
      capability: 'text',
      dependsOn: [],
      ...extra,
    });

    // 未知顶层字段
    assert.strictEqual(
      validatePlanSchema({ schemaVersion: 1, title: 'x', tasks: [baseTask('T1')], extra: 1 }).error,
      'UNKNOWN_FIELD'
    );
    // 未知任务字段
    assert.strictEqual(
      validatePlanSchema({ schemaVersion: 1, title: 'x', tasks: [baseTask('T1', { foo: 'bar' })] }).error,
      'UNKNOWN_FIELD'
    );
    // 非法枚举
    assert.strictEqual(
      validatePlanSchema({ schemaVersion: 1, title: 'x', tasks: [baseTask('T1', { kind: 'magic' })] }).error,
      'INVALID_KIND'
    );
    assert.strictEqual(
      validatePlanSchema({ schemaVersion: 1, title: 'x', tasks: [baseTask('T1', { capability: 'shell' })] }).error,
      'INVALID_CAPABILITY'
    );
    // 0 个与 7 个任务均拒绝；6 个通过
    assert.strictEqual(
      validatePlanSchema({ schemaVersion: 1, title: 'x', tasks: [] }).error,
      'INVALID_TASK_COUNT'
    );
    assert.strictEqual(
      validatePlanSchema({
        schemaVersion: 1,
        title: 'x',
        tasks: ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].map((id) => baseTask(id)),
      }).error,
      'INVALID_TASK_COUNT'
    );
    const sixOk = validatePlanSchema({
      schemaVersion: 1,
      title: '满额计划',
      tasks: ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'].map((id) => baseTask(id)),
    });
    assert.strictEqual(sixOk.ok, true);
    assert.deepStrictEqual(sixOk.topoOrder, ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);

    // 重复任务 ID / 未知依赖 / 重复依赖 / 自依赖 / 环
    assert.strictEqual(
      validatePlanSchema({ schemaVersion: 1, title: 'x', tasks: [baseTask('T1'), baseTask('T1')] }).error,
      'DUPLICATE_TASK_ID'
    );
    assert.strictEqual(
      validatePlanSchema({ schemaVersion: 1, title: 'x', tasks: [baseTask('T1', { dependsOn: ['T99'] })] }).error,
      'UNKNOWN_DEPENDENCY'
    );
    assert.strictEqual(
      validatePlanSchema({
        schemaVersion: 1,
        title: 'x',
        tasks: [baseTask('T1'), baseTask('T2', { dependsOn: ['T1', 'T1'] })],
      }).error,
      'DUPLICATE_DEPENDENCY'
    );
    assert.strictEqual(
      validatePlanSchema({ schemaVersion: 1, title: 'x', tasks: [baseTask('T1', { dependsOn: ['T1'] })] }).error,
      'SELF_DEPENDENCY'
    );
    assert.strictEqual(
      validatePlanSchema({
        schemaVersion: 1,
        title: 'x',
        tasks: [
          baseTask('T1', { dependsOn: ['T2'] }),
          baseTask('T2', { dependsOn: ['T1'] }),
        ],
      }).error,
      'PLAN_CYCLE'
    );
  });

  await test('负责人：config.json 偏好、能力过滤、无合格人选及 localFiles → publicWeb 数据流禁止', async () => {
    const cfg = loadLeaderConfig();
    assert.strictEqual(cfg.deepseekModel, 'deepseek-v4-pro');
    assert.strictEqual(cfg.preferences.code[0], 'deepseek');
    assert.strictEqual(cfg.preferences.review[0], 'openai');
    assert.strictEqual(cfg.preferences.longDocument[0], 'kimi');
    assert.strictEqual(cfg.preferences.research[0], 'openai');
    assert.strictEqual(cfg.preferences.research[1], 'gemini');
    assert.strictEqual(cfg.preferences.chineseChat[0], 'doubao');

    const allReady = ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'];
    assert.deepStrictEqual(
      selectCandidatesForTask('longDocument', 'localFiles', allReady, cfg.preferences),
      ['kimi', 'deepseek'],
      'localFiles 仅允许 deepseek/kimi 且保留 longDocument 偏好顺序'
    );
    assert.deepStrictEqual(
      selectCandidatesForTask('research', 'publicWeb', allReady, cfg.preferences),
      ['openai', 'gemini'],
      'publicWeb 允许 openai（首选）与 gemini'
    );
    assert.deepStrictEqual(
      selectCandidatesForTask('research', 'publicWeb', ['deepseek', 'doubao'], cfg.preferences),
      [],
      '无 openai 且无 gemini 时 publicWeb 无合格人选'
    );

    // 能力违规 + 不可用 + localFiles -> text -> publicWeb 传递链拒绝（对 gemini 和 openai 同样生效）
    for (const webProvider of ['gemini', 'openai']) {
      const checked = validatePlanSchema({
        schemaVersion: 1,
        title: '数据流检查-' + webProvider,
        tasks: [
          { id: 'T1', title: '读文件', providerId: 'kimi', instruction: '读文件', kind: 'longDocument', capability: 'localFiles', dependsOn: [] },
          { id: 'T2', title: '整理', providerId: 'deepseek', instruction: '整理', kind: 'code', capability: 'text', dependsOn: ['T1'] },
          { id: 'T3', title: '联网查', providerId: webProvider, instruction: '搜一下', kind: 'research', capability: 'publicWeb', dependsOn: ['T2'] },
        ],
      });
      assert.strictEqual(checked.ok, true);
      const elig = validatePlanEligibility(checked.plan, allReady, cfg.preferences);
      assert.strictEqual(elig.ok, false);
      assert.ok(
        elig.issues.some((i) => i.code === 'LOCAL_TO_WEB_FORBIDDEN' && i.taskId === 'T3'),
        `LOCAL_TO_WEB_FORBIDDEN 必须对 ${webProvider} 生效`
      );
    }

    // 把 localFiles 派给 GPT -> CAPABILITY_VIOLATION
    const badCap = validatePlanSchema({
      schemaVersion: 1,
      title: '越权能力',
      tasks: [
        { id: 'T1', title: '读文件', providerId: 'openai', instruction: '读文件', kind: 'review', capability: 'localFiles', dependsOn: [] },
      ],
    });
    const badCapElig = validatePlanEligibility(badCap.plan, allReady, cfg.preferences);
    assert.strictEqual(badCapElig.ok, false);
    assert.strictEqual(badCapElig.issues[0].code, 'CAPABILITY_VIOLATION');
  });

  console.log('— 负责人（阶段②）：模型默认/回退、手动切换与旧 Flash 分类隔离 —');

  await test('负责人：GPT CLI 不可用自动回退 DeepSeek Pro（deepseek-v4-pro），运行中仅对 AUTH/CLI_NOT_FOUND 切一次；手动切换不回退；旧 Flash 分类不变', async () => {
    // 1) 真实 deepseek.js + router.js 验证调用级 Pro 覆盖不污染旧 Flash 分类
    const srv = await startLocalServer((body, _req, res) => {
      if (body.response_format && body.response_format.type === 'json_object') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(deltaFrame({ content: '{"category":"daily","provider":"deepseek","reason":"ok"}' }, 'stop') + 'data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(deltaFrame({ content: 'ok' }, 'stop') + 'data: [DONE]\n\n');
    });
    const savedKey = process.env.DEEPSEEK_API_KEY;
    const savedUrl = process.env.DEEPSEEK_BASE_URL;
    const savedTransport = process.env.OPENAI_TRANSPORT;
    const savedCodexBin = process.env.CODEX_BIN;
    try {
      process.env.DEEPSEEK_API_KEY = 'test-key';
      process.env.DEEPSEEK_BASE_URL = srv.url;
      process.env.OPENAI_TRANSPORT = 'api';
      process.env.CODEX_BIN = '/nonexistent/codex-bin';

      // openai.getCliAvailability 不受 OPENAI_TRANSPORT=api 影响
      const cliAvail = await openai.getCliAvailability();
      assert.strictEqual(cliAvail.authKind, 'cli');
      assert.strictEqual(cliAvail.available, false);
      assert.strictEqual(cliAvail.error, 'CLI_NOT_FOUND');

      // DeepSeek Pro 负责人调用
      await deepseek.chat([{ role: 'user', content: 'hi' }], { model: 'deepseek-v4-pro', leaderMode: true });
      assert.strictEqual(srv.requests[0].body.model, 'deepseek-v4-pro');
      assert.deepStrictEqual(srv.requests[0].body.thinking, { type: 'enabled' });

      // 旧 Flash 分类与普通单聊保持 deepseek-flash + thinking disabled
      await selectProvider('今天吃什么');
      assert.strictEqual(srv.requests[1].body.model, 'deepseek-flash');
      assert.deepStrictEqual(srv.requests[1].body.thinking, { type: 'disabled' });
    } finally {
      if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = savedKey;
      if (savedUrl === undefined) delete process.env.DEEPSEEK_BASE_URL; else process.env.DEEPSEEK_BASE_URL = savedUrl;
      if (savedTransport === undefined) delete process.env.OPENAI_TRANSPORT; else process.env.OPENAI_TRANSPORT = savedTransport;
      if (savedCodexBin === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = savedCodexBin;
      await srv.close();
    }

    // 2) GPT CLI 预检不可用 -> 自动回退 DeepSeek Pro
    const validPlanJson = JSON.stringify({
      schemaVersion: 1,
      title: '简单计划',
      tasks: [{ id: 'T1', title: '写代码', providerId: 'deepseek', instruction: '写函数', kind: 'code', capability: 'text', dependsOn: [] }],
    });
    const h1 = createHarness({
      gptCliAvail: { authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' },
      handlers: { deepseek: async () => ({ ok: true, message: { role: 'assistant', content: validPlanJson } }) },
    });
    const r1 = await h1.leader.propose({ text: '写个工具函数' });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.leaderRuntime.providerId, 'deepseek');
    assert.strictEqual(r1.leaderRuntime.model, 'deepseek-v4-pro');
    assert.strictEqual(r1.leaderRuntime.fallback.from, 'openai');
    assert.strictEqual(r1.leaderRuntime.fallback.error, 'CLI_NOT_FOUND');
    assert.strictEqual(h1.calls[0].id, 'deepseek');
    assert.strictEqual(h1.calls[0].options.model, 'deepseek-v4-pro');
    assert.strictEqual(h1.calls[0].options.leaderMode, true);
    assert.strictEqual(h1.calls[0].options.tools, undefined, '负责人调用始终关闭工具');

    // 3) GPT CLI 运行中遇到 AUTH -> 切一次 DeepSeek Pro；遇到 TIMEOUT / RATE_LIMIT / 坏 JSON -> 不切
    let gptMode = 'AUTH';
    const h2 = createHarness({
      gptCliAvail: { authKind: 'cli', available: true },
      gptCliHandler: async () => {
        if (gptMode === 'AUTH') return { ok: false, error: 'AUTH', detail: 'session expired' };
        if (gptMode === 'TIMEOUT') return { ok: false, error: 'TIMEOUT' };
        if (gptMode === 'BAD_JSON') return { ok: true, message: { role: 'assistant', content: '不是 JSON' } };
        return { ok: true, message: { role: 'assistant', content: validPlanJson } };
      },
      handlers: { deepseek: async () => ({ ok: true, message: { role: 'assistant', content: validPlanJson } }) },
    });
    const rAuth = await h2.leader.propose({ text: '需求 1' });
    assert.strictEqual(rAuth.ok, true);
    assert.strictEqual(rAuth.leaderRuntime.providerId, 'deepseek');
    assert.strictEqual(rAuth.leaderRuntime.fallback.error, 'AUTH');

    gptMode = 'TIMEOUT';
    const beforeTimeout = h2.calls.length;
    const rTo = await h2.leader.propose({ text: '需求 2' });
    assert.strictEqual(rTo.ok, false);
    assert.strictEqual(rTo.error, 'TIMEOUT');
    assert.strictEqual(h2.calls.slice(beforeTimeout).filter((c) => c.id === 'deepseek').length, 0, '超时不得自动切 DeepSeek');

    gptMode = 'BAD_JSON';
    const beforeBad = h2.calls.length;
    const rBad = await h2.leader.propose({ text: '需求 3' });
    assert.strictEqual(rBad.ok, false);
    assert.strictEqual(rBad.error, 'INVALID_JSON');
    assert.strictEqual(h2.calls.slice(beforeBad).filter((c) => c.id === 'deepseek').length, 0, '坏 JSON 不得自动切 DeepSeek');

    // 4) 手动选择 GPT CLI 遇到 AUTH -> 不自动切换，交给用户重新选择
    gptMode = 'AUTH';
    const beforeManual = h2.calls.length;
    const rManual = await h2.leader.propose({ text: '需求 4', providerId: 'openai' });
    assert.strictEqual(rManual.ok, false);
    assert.strictEqual(rManual.error, 'AUTH');
    assert.strictEqual(h2.calls.slice(beforeManual).filter((c) => c.id === 'deepseek').length, 0, '手动选择失败不得自动切换');
  });

  await test('负责人：非法 providerId 不污染 selectedLeaderProvider，缺省起草/派发不被锁死（R3-F 回归）', async () => {
    const plan = {
      schemaVersion: 1,
      title: '污染回归',
      tasks: [{ id: 'T1', title: 'a', providerId: 'deepseek', instruction: 'do', kind: 'code', capability: 'text', dependsOn: [] }],
    };
    const h = createHarness({
      gptCliHandler: async () => ({ ok: true, message: { role: 'assistant', content: JSON.stringify(plan) } }),
      handlers: {
        deepseek: async (msgs, opts) =>
          opts.leaderMode
            ? { ok: true, message: { role: 'assistant', content: JSON.stringify(plan) } }
            : { ok: true, message: { role: 'assistant', content: '工人结果' } },
      },
    });

    // 1) 非法 providerId 起草：拒绝，但不得把选择状态污染成非法值
    const bad = await h.leader.propose({ text: '需求', providerId: 'bogus' });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.error, 'INVALID_LEADER_PROVIDER');
    assert.strictEqual(h.leader.getState().selectedLeaderProvider, 'auto', '非法 providerId 不得持久化');

    // 2) 随后缺省起草（不带 providerId）应正常走 auto，不被前一次非法输入锁死
    const ok = await h.leader.propose({ text: '需求' });
    assert.strictEqual(ok.ok, true, '非法输入后缺省起草应恢复');
    assert.strictEqual(h.leader.getState().selectedLeaderProvider, 'auto');

    // 3) 非法 providerId 派发：拒绝、运行槽释放、草案可重派、选择状态不被污染
    const badDispatch = await h.leader.dispatch({ planId: ok.draft.planId, revision: ok.draft.revision, providerId: 'bogus' });
    assert.strictEqual(badDispatch.ok, false);
    assert.strictEqual(badDispatch.error, 'INVALID_LEADER_PROVIDER');
    assert.strictEqual(h.groupChat.getActiveRun(), null, '派发失败必须释放运行槽');
    assert.strictEqual(h.leader.getState().draft.dispatched, false);
    assert.strictEqual(h.leader.getState().selectedLeaderProvider, 'auto');

    // 4) 缺省重派应成功并完成
    const re = await h.leader.dispatch({ planId: ok.draft.planId, revision: ok.draft.revision });
    assert.strictEqual(re.ok, true, '非法输入后缺省派发应恢复');
    await re.done;
    assert.strictEqual(h.leader.getState().lastPlanRun.status, 'complete');

    // 5) 合法显式选择仍应正常持久化
    const sel = await h.leader.propose({ text: '换个模型', providerId: 'deepseek' });
    assert.strictEqual(sel.ok, true);
    assert.strictEqual(h.leader.getState().selectedLeaderProvider, 'deepseek', '合法选择应持久化');
  });

  console.log('— 负责人（阶段②）：派发门槛、并发互斥与拓扑执行 —');

  await test('负责人：确认前零工人调用、旧版本与重复派发拒绝、派发时 availability 变化拦截', async () => {
    let draftNum = 0;
    const h = createHarness({
      gptCliHandler: async () => {
        draftNum++;
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '计划 v' + draftNum,
              tasks: [
                { id: 'T1', title: '任务 1', providerId: 'kimi', instruction: '指令 v' + draftNum, kind: 'longDocument', capability: 'text', dependsOn: [] },
              ],
            }),
          },
        };
      },
    });

    const p1 = await h.leader.propose({ text: '初版需求' });
    assert.strictEqual(p1.ok, true);
    const p2 = await h.leader.propose({ text: '请改一下', baseRevision: p1.draft.revision });
    assert.strictEqual(p2.ok, true);
    assert.strictEqual(p2.draft.revision, p1.draft.revision + 1);

    // 零工人调用
    assert.strictEqual(h.calls.filter((c) => c.id !== 'openai').length, 0, '未确认派发前必须零工人调用');

    // 旧版本派发拒绝
    const stale = await h.leader.dispatch({ planId: p1.draft.planId, revision: p1.draft.revision });
    assert.strictEqual(stale.ok, false);
    assert.strictEqual(stale.error, 'STALE_REVISION');

    // 派发前成员掉线 -> 预检拒绝，零工人调用
    h.readyMap.kimi = false;
    const offlineRes = await h.leader.dispatch({ planId: p2.draft.planId, revision: p2.draft.revision });
    assert.strictEqual(offlineRes.ok, false);
    assert.strictEqual(offlineRes.error, 'PROVIDER_UNAVAILABLE');
    assert.strictEqual(h.calls.filter((c) => c.id === 'kimi').length, 0);

    // 恢复可用后双击并发派发：只有一次成功，另一次被同步拦截
    h.readyMap.kimi = true;
    const workerGate = makeDeferred();
    h.provMap.kimi.chat = async () => {
      await workerGate.promise;
      return { ok: true, message: { role: 'assistant', content: 'Kimi 完成' } };
    };
    let leaderStep = 0;
    h.provMap.openai.chatCli = async () => {
      leaderStep++;
      if (leaderStep === 1) {
        return { ok: true, message: { role: 'assistant', content: '{"reviews":[{"taskId":"T1","verdict":"pass","reason":"很好"}]}' } };
      }
      return { ok: true, message: { role: 'assistant', content: '最终汇总正文' } };
    };

    const [d1, d2] = await Promise.all([
      h.leader.dispatch({ planId: p2.draft.planId, revision: p2.draft.revision }),
      h.leader.dispatch({ planId: p2.draft.planId, revision: p2.draft.revision }),
    ]);
    assert.strictEqual(d1.ok, true);
    assert.strictEqual(d2.ok, false);
    assert.ok(['BUSY', 'ALREADY_DISPATCHED'].includes(d2.error));
    workerGate.resolve();
    await d1.done;

    // 完成后再次派发同一已派发版本 -> 拒绝
    const dup = await h.leader.dispatch({ planId: p2.draft.planId, revision: p2.draft.revision });
    assert.strictEqual(dup.ok, false);
    assert.strictEqual(dup.error, 'ALREADY_DISPATCHED');
  });

  await test('负责人：群聊与计划共用运行槽并发互斥；草案生成独立于群聊；关闭负责人窗只停草案不停计划', async () => {
    const groupGate = makeDeferred();
    const planGate = makeDeferred();
    let mode = 'group';

    const h = createHarness({
      handlers: {
        deepseek: async () => {
          if (mode === 'group') await groupGate.promise;
          else await planGate.promise;
          return { ok: true, message: { role: 'assistant', content: 'DeepSeek 输出' } };
        },
      },
      gptCliHandler: async () => ({
        ok: true,
        message: {
          role: 'assistant',
          content: JSON.stringify({
            schemaVersion: 1,
            title: '互斥测试计划',
            tasks: [{ id: 'T1', title: '任务1', providerId: 'deepseek', instruction: '做任务1', kind: 'code', capability: 'text', dependsOn: [] }],
          }),
        },
      }),
    });

    // 1) 群聊运行中：负责人可独立起草草案，但派发必须 BUSY
    const gs = await h.groupChat.send({ text: '群聊进行中', memberIds: ['deepseek'] });
    assert.strictEqual(gs.ok, true);

    const draftRes = await h.leader.propose({ text: '同时起草计划' });
    assert.strictEqual(draftRes.ok, true, '群聊运行中应允许负责人独立起草草案');

    const busyDispatch = await h.leader.dispatch({ planId: draftRes.draft.planId, revision: draftRes.draft.revision });
    assert.strictEqual(busyDispatch.ok, false);
    assert.strictEqual(busyDispatch.error, 'BUSY');

    groupGate.resolve();
    await gs.done;

    // 2) 计划运行中：群聊 send/continue 必须 BUSY；stopDraft 不影响已派发计划
    mode = 'plan';
    let revCalls = 0;
    h.provMap.openai.chatCli = async () => {
      revCalls++;
      if (revCalls === 1) return { ok: true, message: { role: 'assistant', content: '{"reviews":[{"taskId":"T1","verdict":"pass","reason":"ok"}]}' } };
      return { ok: true, message: { role: 'assistant', content: '汇总' } };
    };
    const disp = await h.leader.dispatch({ planId: draftRes.draft.planId, revision: draftRes.draft.revision });
    assert.strictEqual(disp.ok, true);

    const gBusy = await h.groupChat.send({ text: '插队群聊', memberIds: ['deepseek'] });
    assert.strictEqual(gBusy.ok, false);
    assert.strictEqual(gBusy.error, 'BUSY');

    const cBusy = await h.groupChat.continueRound({ memberIds: ['deepseek'] });
    assert.strictEqual(cBusy.ok, false);
    assert.strictEqual(cBusy.error, 'BUSY');

    // 模拟关闭负责人窗（stopDraft）不会停掉已派发计划
    const sd = h.leader.stopDraft();
    assert.strictEqual(sd.stopped, false);
    assert.ok(h.leader.getState().activePlanRun, 'stopDraft 不应停止已派发计划');

    planGate.resolve();
    await disp.done;
    assert.strictEqual(h.leader.getState().activePlanRun, null);
    assert.strictEqual(h.leader.getState().lastPlanRun.status, 'complete');
  });

  await test('负责人：稳定拓扑顺序、前置失败跳过依赖分支、独立分支继续、限流与固定指派、不转发无关群聊上下文', async () => {
    const execOrder = [];
    const receivedPrompts = {};

    const h = createHarness({
      handlers: {
        deepseek: async (msgs) => {
          execOrder.push('deepseek');
          receivedPrompts.deepseek = JSON.stringify(msgs);
          return { ok: true, message: { role: 'assistant', content: 'T1_RESULT' } };
        },
        kimi: async () => {
          execOrder.push('kimi');
          return { ok: false, error: 'RATE_LIMIT', detail: '429' };
        },
        doubao: async (msgs) => {
          execOrder.push('doubao');
          receivedPrompts.doubao = JSON.stringify(msgs);
          return { ok: true, message: { role: 'assistant', content: 'T4_RESULT' } };
        },
        gemini: async () => {
          execOrder.push('gemini');
          return { ok: true, message: { role: 'assistant', content: 'SHOULD_NOT_RUN' } };
        },
      },
    });

    // 先产生一条无关群聊记录
    const gPre = await h.groupChat.send({ text: '无关闲聊秘密词XYZ', memberIds: ['doubao'] });
    await gPre.done;
    execOrder.length = 0;

    let leaderStep = 0;
    h.provMap.openai.chatCli = async () => {
      leaderStep++;
      if (leaderStep === 1) {
        // T3 依赖 T2（kimi 会限流失败）；T4 依赖 T1（deepseek 成功）；T1 和 T2 同时就绪，按 JSON 顺序 T1 先于 T2
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '分支拓扑测试',
              tasks: [
                { id: 'T1', title: '独立前置', providerId: 'deepseek', instruction: '做T1', kind: 'code', capability: 'text', dependsOn: [] },
                { id: 'T2', title: '会限流任务', providerId: 'kimi', instruction: '做T2', kind: 'longDocument', capability: 'text', dependsOn: [] },
                { id: 'T3', title: '依赖T2的任务', providerId: 'gemini', instruction: '做T3', kind: 'research', capability: 'text', dependsOn: ['T2'] },
                { id: 'T4', title: '依赖T1的任务', providerId: 'doubao', instruction: '做T4', kind: 'chineseChat', capability: 'text', dependsOn: ['T1'] },
              ],
            }),
          },
        };
      }
      if (leaderStep === 2) {
        // 审核只包含成功的 T1 和 T4
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              reviews: [
                { taskId: 'T1', verdict: 'pass', reason: '通过' },
                { taskId: 'T4', verdict: 'pass', reason: '通过' },
              ],
            }),
          },
        };
      }
      return { ok: true, message: { role: 'assistant', content: '总结：T1/T4完成，T2限流，T3跳过。' } };
    };

    const p = await h.leader.propose({ text: '测试多分支拓扑' });
    assert.strictEqual(p.ok, true);
    const d = await h.leader.dispatch({ planId: p.draft.planId, revision: p.draft.revision });
    await d.done;

    // 验证顺序：T1 先于 T2，T2 失败跳过 T3（gemini 零调用），T4 照常执行
    assert.deepStrictEqual(execOrder, ['deepseek', 'kimi', 'doubao']);
    assert.strictEqual(receivedPrompts.deepseek.includes('无关闲聊秘密词XYZ'), false, '无关群聊不得转发进计划');
    assert.ok(receivedPrompts.doubao.includes('T1_RESULT'), 'T4 应收到依赖 T1 的结果');
    assert.ok(receivedPrompts.doubao.includes('第 1 版'), '依赖结果应带版本标注');

    const finalRun = h.leader.getState().lastPlanRun;
    assert.strictEqual(finalRun.tasks.find((t) => t.id === 'T2').status, 'failed');
    assert.strictEqual(finalRun.tasks.find((t) => t.id === 'T2').errorCode, 'RATE_LIMIT');
    assert.strictEqual(finalRun.tasks.find((t) => t.id === 'T3').status, 'skipped');
    assert.deepStrictEqual(finalRun.tasks.find((t) => t.id === 'T3').blockedBy, ['T2']);
    assert.strictEqual(finalRun.tasks.find((t) => t.id === 'T4').status, 'succeeded');
  });

  console.log('— 负责人（阶段②）：返工上限、依赖版本变更、无效审查与汇总降级 —');

  await test('负责人：最多一次返工、上游版本变更标「基于旧版依赖，需复核」、上游返工失败保留 v1 并跳过下游返工', async () => {
    // 场景 A：T1(revise→v2)，T2 依赖 T1(pass→停在 v1→标需复核)，T3 依赖 T1(revise→拿到 T1@v2→不标过期)
    let t1Calls = 0;
    let t3Attempt2Prompt = '';
    const hA = createHarness({
      handlers: {
        deepseek: async () => {
          t1Calls++;
          return { ok: true, message: { role: 'assistant', content: `T1_V${t1Calls}` } };
        },
        doubao: async () => ({ ok: true, message: { role: 'assistant', content: 'T2_BASED_ON_V1' } }),
        kimi: async (msgs) => {
          const text = JSON.stringify(msgs);
          if (text.includes('第 2 次')) t3Attempt2Prompt = text;
          return { ok: true, message: { role: 'assistant', content: text.includes('T1_V2') ? 'T3_V2_WITH_T1V2' : 'T3_V1' } };
        },
      },
    });

    let stepA = 0;
    hA.provMap.openai.chatCli = async () => {
      stepA++;
      if (stepA === 1) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '版本差异计划',
              tasks: [
                { id: 'T1', title: '上游', providerId: 'deepseek', instruction: '上游产出', kind: 'code', capability: 'text', dependsOn: [] },
                { id: 'T2', title: '下游不返工', providerId: 'doubao', instruction: '用上游', kind: 'chineseChat', capability: 'text', dependsOn: ['T1'] },
                { id: 'T3', title: '下游也返工', providerId: 'kimi', instruction: '用上游', kind: 'longDocument', capability: 'text', dependsOn: ['T1'] },
              ],
            }),
          },
        };
      }
      if (stepA === 2) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              reviews: [
                { taskId: 'T1', verdict: 'revise', reason: '补充细节' },
                { taskId: 'T2', verdict: 'pass', reason: '结构合格' },
                { taskId: 'T3', verdict: 'revise', reason: '需要同步上游更新' },
              ],
            }),
          },
        };
      }
      return {
        ok: true,
        message: {
          role: 'assistant',
          content: JSON.stringify({
            finalReviews: [
              { taskId: 'T1', verdict: 'pass', reason: '已补全' },
              { taskId: 'T3', verdict: 'pass', reason: '已按新版更新' },
            ],
            summary: 'T1 和 T3 返工通过，T2 需人工复核。',
          }),
        },
      };
    };

    const pA = await hA.leader.propose({ text: '测试版本差异' });
    const dA = await hA.leader.dispatch({ planId: pA.draft.planId, revision: pA.draft.revision });
    await dA.done;

    const runA = hA.leader.getState().lastPlanRun;
    const t1 = runA.tasks.find((t) => t.id === 'T1');
    const t2 = runA.tasks.find((t) => t.id === 'T2');
    const t3 = runA.tasks.find((t) => t.id === 'T3');
    assert.strictEqual(t1.attempts, 2);
    assert.strictEqual(t1.version, 2);
    assert.strictEqual(t2.attempts, 1, '未判返工的下游不隐式重跑');
    assert.strictEqual(t2.needsReview, true);
    assert.ok(t2.needsReviewReason.includes('基于旧版依赖') && t2.needsReviewReason.includes('需复核'));
    assert.strictEqual(t3.attempts, 2);
    assert.strictEqual(t3.version, 2);
    assert.strictEqual(t3.usedDepVersions.T1, 2);
    assert.strictEqual(t3.needsReview, false);
    assert.ok(t3Attempt2Prompt.includes('T1_V2'), '返工下游应拿到上游最新 v2 结果');
    assert.ok(runA.summary.includes('需复核'), '汇总事实清单应注明需复核项');

    // 场景 B：T1 与 T2 均判返工，T1 返工失败 -> 保留 T1 v1，T2 返工跳过且标需复核
    let t1B = 0;
    let t2B = 0;
    const hB = createHarness({
      handlers: {
        deepseek: async () => {
          t1B++;
          if (t1B === 2) return { ok: false, error: 'TIMEOUT' };
          return { ok: true, message: { role: 'assistant', content: 'T1_ORIG_V1' } };
        },
        doubao: async () => {
          t2B++;
          return { ok: true, message: { role: 'assistant', content: 'T2_ORIG_V1' } };
        },
      },
    });
    let stepB = 0;
    hB.provMap.openai.chatCli = async () => {
      stepB++;
      if (stepB === 1) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '上游返工失败测试',
              tasks: [
                { id: 'T1', title: '上游', providerId: 'deepseek', instruction: '上游', kind: 'code', capability: 'text', dependsOn: [] },
                { id: 'T2', title: '下游', providerId: 'doubao', instruction: '下游', kind: 'chineseChat', capability: 'text', dependsOn: ['T1'] },
              ],
            }),
          },
        };
      }
      if (stepB === 2) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              reviews: [
                { taskId: 'T1', verdict: 'revise', reason: '重写' },
                { taskId: 'T2', verdict: 'revise', reason: '跟随更新' },
              ],
            }),
          },
        };
      }
      return { ok: true, message: { role: 'assistant', content: '上游返工失败，保留首版结果。' } };
    };

    const pB = await hB.leader.propose({ text: '测试上游返工失败' });
    const dB = await hB.leader.dispatch({ planId: pB.draft.planId, revision: pB.draft.revision });
    await dB.done;

    const runB = hB.leader.getState().lastPlanRun;
    assert.strictEqual(t2B, 1, '上游返工失败时，返工队列中的下游应跳过，不再执行第 2 次');
    assert.strictEqual(runB.tasks.find((t) => t.id === 'T1').reworkStatus, 'failed');
    assert.strictEqual(runB.tasks.find((t) => t.id === 'T1').retainedResult, 'T1_ORIG_V1');
    assert.strictEqual(runB.tasks.find((t) => t.id === 'T2').reworkStatus, 'skipped');
    assert.strictEqual(runB.tasks.find((t) => t.id === 'T2').needsReview, true);
  });

  await test('负责人：无效审核输出零自动返工；最终汇总生成失败降级为事实清单；两窗汇总文本一致且只结算一次', async () => {
    let workerRuns = 0;
    const h = createHarness({
      handlers: {
        deepseek: async () => {
          workerRuns++;
          return { ok: true, message: { role: 'assistant', content: '工人完成内容' } };
        },
      },
    });

    let step = 0;
    h.provMap.openai.chatCli = async () => {
      step++;
      if (step === 1) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '审核无效与汇总降级',
              tasks: [{ id: 'T1', title: '写报告', providerId: 'deepseek', instruction: '写报告', kind: 'code', capability: 'text', dependsOn: [] }],
            }),
          },
        };
      }
      if (step === 2) {
        // 无效审核 JSON
        return { ok: true, message: { role: 'assistant', content: '{"reviews":[{"taskId":"T999","verdict":"revise","reason":"乱写"}]}' } };
      }
      // 最终汇总失败 -> 降级为事实清单
      return { ok: false, error: 'HTTP', detail: '502' };
    };

    const p = await h.leader.propose({ text: '测试无效审核' });
    const d = await h.leader.dispatch({ planId: p.draft.planId, revision: p.draft.revision });
    await d.done;

    assert.strictEqual(workerRuns, 1, '无效审核必须零自动返工');
    const run = h.leader.getState().lastPlanRun;
    assert.strictEqual(run.review.status, 'invalid');
    assert.ok(run.summary.includes('【执行事实清单】'));
    assert.ok(run.summary.includes('首轮审核未完成'));
    assert.ok(run.summary.includes('负责人总结生成失败'));

    const groupSummaries = h.groupChat.getState().messages.filter((m) => m.kind === 'summary');
    assert.strictEqual(groupSummaries.length, 1, '主进程只结算一次汇总');
    assert.strictEqual(groupSummaries[0].text, run.summary, '群聊与负责人窗口的汇总正文必须完全一致');
    assert.strictEqual(groupSummaries[0].runId, run.runId);
  });

  await test('负责人：本地文件工具循环（Kimi 内部回灌不泄露 + 6 轮上限）与公开检索（Gemini web）', async () => {
    let kimiRound = 0;
    let kimiSecondMsgs = null;
    let geminiWebOpts = null;
    const h = createHarness({
      runToolFn: async (name, args) => {
        if (name === 'read_file') return { ok: true, real: args.path, size: 12, text: '绝密工具原始输出_RAW_TOOL' };
        return { ok: false, reason: 'UNKNOWN_TOOL' };
      },
      handlers: {
        kimi: async (msgs, opts) => {
          kimiRound++;
          if (kimiRound === 1) {
            assert.ok(Array.isArray(opts.tools) && opts.tools.length > 0, 'localFiles 任务应传 tools');
            assert.strictEqual(opts.enforceRateLimit, true, 'Kimi 计划任务应启用滑窗限流');
            return {
              ok: true,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{"path":"~/Desktop/a.txt"}' } }],
              },
              meta: { reasoning: 'KIMI_PRIVATE_REASONING_XYZ' },
            };
          }
          kimiSecondMsgs = msgs;
          return {
            ok: true,
            message: { role: 'assistant', content: '提取完成：行动项 1 条。' },
            meta: { reasoning: 'KIMI_FINAL_REASONING' },
          };
        },
        gemini: async (msgs, opts) => {
          geminiWebOpts = opts;
          assert.strictEqual(opts.mode, 'web', 'publicWeb 必须走 Gemini mode:web');
          assert.strictEqual(opts.tools, undefined, 'publicWeb 不传本地 tools');
          return {
            ok: true,
            message: { role: 'assistant', content: '公开资料结论：最新版本 v2。' },
            meta: { sources: [{ title: '官方发布页', url: 'https://example.com/v2' }] },
          };
        },
      },
    });

    let step = 0;
    h.provMap.openai.chatCli = async () => {
      step++;
      if (step === 1) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '本地与公搜隔离计划',
              tasks: [
                { id: 'T1', title: '读本地纪要', providerId: 'kimi', instruction: '读 ~/Desktop/a.txt', kind: 'longDocument', capability: 'localFiles', dependsOn: [] },
                { id: 'T2', title: '查公开资料', providerId: 'gemini', instruction: '查公开版本', kind: 'research', capability: 'publicWeb', dependsOn: [] },
              ],
            }),
          },
        };
      }
      if (step === 2) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              reviews: [
                { taskId: 'T1', verdict: 'pass', reason: 'ok' },
                { taskId: 'T2', verdict: 'pass', reason: 'ok' },
              ],
            }),
          },
        };
      }
      return { ok: true, message: { role: 'assistant', content: '全部完成。' } };
    };

    const p = await h.leader.propose({ text: '分别读文件和查公开资料' });
    const d = await h.leader.dispatch({ planId: p.draft.planId, revision: p.draft.revision });
    await d.done;

    assert.ok(kimiSecondMsgs.some((m) => m.role === 'assistant' && m.reasoning_content === 'KIMI_PRIVATE_REASONING_XYZ'), 'Kimi 内部工具循环应回灌 reasoning_content');
    assert.strictEqual(geminiWebOpts.mode, 'web');

    // 验证原始工具输出和 Kimi reasoning 未泄露到群聊快照和负责人快照
    const groupSnapStr = JSON.stringify(h.groupChat.getState());
    const leaderSnapStr = JSON.stringify(h.leader.getState());
    assert.strictEqual(groupSnapStr.includes('KIMI_PRIVATE_REASONING_XYZ'), false);
    assert.strictEqual(leaderSnapStr.includes('KIMI_PRIVATE_REASONING_XYZ'), false);
    assert.strictEqual(groupSnapStr.includes('绝密工具原始输出_RAW_TOOL'), false);
    assert.strictEqual(leaderSnapStr.includes('绝密工具原始输出_RAW_TOOL'), false);

    // 验证 Gemini 来源保留在群聊和任务状态中
    const t2State = h.leader.getState().lastPlanRun.tasks.find((t) => t.id === 'T2');
    assert.strictEqual(t2State.sources.length, 1);
    assert.strictEqual(t2State.sources[0].url, 'https://example.com/v2');
  });

  await test('R5 负责人：publicWeb 派给 openai 走 mode:web、无 tools 且保留 sources', async () => {
    let openaiWebOpts = null;
    const h = createHarness({
      handlers: {
        openai: async (_msgs, opts) => {
          openaiWebOpts = opts;
          return {
            ok: true,
            message: { role: 'assistant', content: 'GPT 联网检索结论。' },
            meta: { sources: [{ title: 'Tech News', url: 'https://news.example.com/tech' }] },
          };
        },
      },
    });
    let step = 0;
    h.provMap.openai.chatCli = async () => {
      step++;
      if (step === 1) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: 'GPT 联网检索计划',
              tasks: [
                { id: 'T1', title: '检索科技新闻', providerId: 'openai', instruction: '查今天科技新闻', kind: 'research', capability: 'publicWeb', dependsOn: [] },
              ],
            }),
          },
        };
      }
      if (step === 2) {
        return { ok: true, message: { role: 'assistant', content: '{"reviews":[{"taskId":"T1","verdict":"pass","reason":"ok"}]}' } };
      }
      return { ok: true, message: { role: 'assistant', content: '完成。' } };
    };
    const p = await h.leader.propose({ text: '查今天科技新闻' });
    assert.strictEqual(p.ok, true);
    assert.strictEqual(p.draft.dispatchable, true);
    const d = await h.leader.dispatch({ planId: p.draft.planId, revision: p.draft.revision });
    assert.strictEqual(d.ok, true);
    await d.done;
    assert.ok(openaiWebOpts);
    assert.strictEqual(openaiWebOpts.mode, 'web');
    assert.strictEqual(openaiWebOpts.tools, undefined);
    const t1 = h.leader.getState().lastPlanRun.tasks.find((t) => t.id === 'T1');
    assert.strictEqual(t1.status, 'succeeded');
    assert.deepStrictEqual(t1.sources, [{ title: 'Tech News', url: 'https://news.example.com/tech' }]);
  });

  await test('负责人：阶段② assignment/summary 接入群聊历史投影时 bodyCostOf 与预算裁剪严格守恒', async () => {
    const msgs = [
      { id: 'm1', seq: 1, runId: 'prun-1', kind: 'assignment', authorId: 'leader', text: '负责人 · T1 · 第 1 次 · @DeepSeek 整理方案' + '甲'.repeat(60), status: 'complete', planId: 'plan-1', taskId: 'T1', attempt: 1 },
      { id: 'm2', seq: 2, runId: 'prun-1', kind: 'reply', authorId: 'deepseek', text: 'DeepSeek 任务产出：' + '乙'.repeat(60), status: 'complete', planId: 'plan-1', taskId: 'T1', attempt: 1 },
      { id: 'm3', seq: 3, runId: 'prun-1', kind: 'summary', authorId: 'leader', text: '【执行事实清单】已完成全部任务' + '丙'.repeat(60), status: 'complete', planId: 'plan-1' },
      { id: 'm4', seq: 4, runId: 'grun-2', kind: 'user', authorId: 'user', text: '基于上面的汇总继续讨论', status: 'complete' },
    ];

    // 大预算：assignment / summary 都以 [负责人] 署名纳入历史
    const full = buildGroupMessages({
      targetId: 'kimi',
      messages: msgs,
      currentRunId: 'grun-2',
      historyBudget: 5000,
    });
    const combinedUser = full.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    assert.ok(combinedUser.includes('[负责人] 负责人 · T1'), 'assignment 应带 [负责人] 署名');
    assert.ok(combinedUser.includes('[负责人] 【执行事实清单】'), 'summary 应带 [负责人] 署名');
    assert.ok(combinedUser.includes('[用户] 基于上面的汇总继续讨论'));

    // 小预算：测试多档预算下正文总长度恒 <= budget 且署名前缀不被截坏
    for (const budget of [80, 120, 200]) {
      const out = buildGroupMessages({
        targetId: 'kimi',
        messages: msgs,
        currentRunId: 'grun-2',
        historyBudget: budget,
      });
      const bodyLen = out
        .filter((m) => m.role !== 'system')
        .reduce((acc, m) => acc + (m.content || '').length + (m.reasoning_content || '').length, 0);
      assert.ok(bodyLen <= budget, `budget=${budget} 时正文实际 ${bodyLen} 超出预算`);
      const textAll = out.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
      assert.ok(textAll.includes('[用户] 基于上面的汇总继续讨论'), `budget=${budget} 应优先保留当前议题`);
      // 不允许出现被截断的半截 [负责人] 署名（例如 [负…[已截断]）
      assert.strictEqual(/\[[^\]]*…\[已截断\]/.test(textAll), false, `budget=${budget} 署名前缀不得被截坏`);
    }

    // 直接核对 bodyCostOf 对相邻 user（assignment/summary）合并换行的精确计费
    const sampleEntries = [
      { role: 'user', text: '[负责人] AAAA', isKimiReplay: false },
      { role: 'user', text: '[负责人] BBBB', isKimiReplay: false },
    ];
    // 10 + 1(\n) + 10 + 1(尾部 cue \n) = 22
    assert.strictEqual(bodyCostOf(sampleEntries), 22);
  });

  await test('负责人：审核校验函数严格性（缺任务、重复任务、未知字段、非法 verdict）', async () => {
    assert.strictEqual(validateReviewJson('{"reviews":[{"taskId":"T1","verdict":"pass","reason":"ok"}]}', ['T1']).ok, true);
    assert.strictEqual(validateReviewJson('{"reviews":[{"taskId":"T1","verdict":"pass","reason":"ok"}]}', ['T1', 'T2']).ok, false);
    assert.strictEqual(validateReviewJson('{"reviews":[{"taskId":"T1","verdict":"pass","reason":"ok"},{"taskId":"T1","verdict":"revise","reason":"x"}]}', ['T1']).ok, false);
    assert.strictEqual(validateReviewJson('{"reviews":[{"taskId":"T1","verdict":"skip","reason":"ok"}]}', ['T1']).ok, false);
    assert.strictEqual(validateReviewJson('{"reviews":[{"taskId":"T1","verdict":"pass","reason":"ok"}],"extra":1}', ['T1']).ok, false);

    assert.strictEqual(
      validateFinalReviewJson('{"finalReviews":[{"taskId":"T1","verdict":"pass","reason":"好了"}],"summary":"完成"}', ['T1']).ok,
      true
    );
    assert.strictEqual(
      validateFinalReviewJson('{"finalReviews":[],"summary":"完成"}', ['T1']).ok,
      false
    );
  });

  await test('负责人：计划运行中停止 → 中止在途任务、剩余标 cancelled、零审核与模型汇总调用、事实清单结算一次', async () => {
    const taskStarted = makeDeferred();
    let t2Called = false;
    let leaderExtraCalls = 0;

    const h = createHarness({
      handlers: {
        deepseek: async (_msgs, opts) => {
          taskStarted.resolve();
          return new Promise((resolve) => {
            opts.signal.addEventListener('abort', () => resolve({ ok: false, error: 'CANCELLED' }), { once: true });
          });
        },
        doubao: async () => {
          t2Called = true;
          return { ok: true, message: { role: 'assistant', content: '不应运行' } };
        },
      },
    });

    let step = 0;
    h.provMap.openai.chatCli = async () => {
      step++;
      if (step === 1) {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '停止测试计划',
              tasks: [
                { id: 'T1', title: '慢任务', providerId: 'deepseek', instruction: '慢慢做', kind: 'code', capability: 'text', dependsOn: [] },
                { id: 'T2', title: '后续任务', providerId: 'doubao', instruction: '等T1', kind: 'chineseChat', capability: 'text', dependsOn: ['T1'] },
              ],
            }),
          },
        };
      }
      leaderExtraCalls++;
      return { ok: true, message: { role: 'assistant', content: '不应调用审核或汇总' } };
    };

    const p = await h.leader.propose({ text: '测试中途停止' });
    const d = await h.leader.dispatch({ planId: p.draft.planId, revision: p.draft.revision });
    await taskStarted.promise;

    const stopRes = h.leader.stop({ runId: d.runId });
    assert.strictEqual(stopRes.ok, true);
    assert.strictEqual(stopRes.stopped, true);
    await d.done;

    assert.strictEqual(t2Called, false, '停止后剩余任务不得启动');
    assert.strictEqual(leaderExtraCalls, 0, '停止后不得再发审核或模型汇总请求');

    const run = h.leader.getState().lastPlanRun;
    assert.strictEqual(run.status, 'cancelled');
    assert.strictEqual(run.tasks[0].status, 'cancelled');
    assert.strictEqual(run.tasks[1].status, 'cancelled');
    assert.ok(run.summary.includes('【执行事实清单】'));
    assert.ok(run.summary.includes('用户已停止执行'));
    const groupSums = h.groupChat.getState().messages.filter((m) => m.kind === 'summary');
    assert.strictEqual(groupSums.length, 1);
    assert.strictEqual(groupSums[0].text, run.summary);
  });

  await test('agent-tools：固定 provider 工具循环支持 6 轮封顶与工具执行前 signal 取消', async () => {
    // 1) 6 轮封顶（failOnMaxRounds: true）
    let rounds = 0;
    const loopProv = {
      id: 'deepseek',
      supportsToolCalls: true,
      async chat() {
        rounds++;
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc-' + rounds, type: 'function', function: { name: 'list_dir', arguments: '{"path":"~/Desktop"}' } }],
          },
        };
      },
    };
    const rMax = await runFixedProviderToolLoop({
      provider: loopProv,
      providerId: 'deepseek',
      messages: [{ role: 'user', content: '查目录' }],
      runToolFn: async () => ({ ok: true, real: '/tmp', entries: [] }),
      failOnMaxRounds: true,
    });
    assert.strictEqual(rMax.ok, false);
    assert.strictEqual(rMax.error, 'MAX_ROUNDS');
    assert.strictEqual(rounds, 6);

    // 2) 工具执行前 signal 已取消 -> 不再调用后续工具
    const ac = new AbortController();
    let toolCallsExecuted = 0;
    const twoCallProv = {
      id: 'deepseek',
      supportsToolCalls: true,
      async chat() {
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"~/Desktop/1.txt"}' } },
              { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"~/Desktop/2.txt"}' } },
            ],
          },
        };
      },
    };
    const rAbort = await runFixedProviderToolLoop({
      provider: twoCallProv,
      providerId: 'deepseek',
      messages: [{ role: 'user', content: '读两个文件' }],
      signal: ac.signal,
      runToolFn: async () => {
        toolCallsExecuted++;
        ac.abort();
        return { ok: true, real: '/tmp/1.txt', size: 1, text: 'a' };
      },
    });
    assert.strictEqual(rAbort.ok, false);
    assert.strictEqual(rAbort.error, 'CANCELLED');
    assert.strictEqual(toolCallsExecuted, 1, '取消后不得继续执行第二个工具调用');
  });
}

module.exports = { runLeaderTests };

if (require.main === module) {
  const { test } = require('node:test');
  runLeaderTests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
