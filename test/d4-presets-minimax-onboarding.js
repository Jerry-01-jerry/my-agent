'use strict';
require('./_isolate-env');

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const providersIndex = require('../providers');
const {
  CUSTOM_PROVIDER_PRESETS,
  listCustomProviderPresets,
  getCustomProviderPreset,
  inferVendorFromBaseUrl,
  resolveCustomProviderPresetInput,
} = require('../providers/custom-presets');
const {
  createSecretStore,
  classifyCustomVendorEndpoint,
  OFFICIAL_VENDOR_DOMAINS,
} = require('../providers/secret-store');
const {
  createOpenAICompatibleProvider,
  deriveChatCompletionsUrl,
  replayAssistantMessage,
  makeChatAccumulator,
} = require('../providers/chat-completions');
const keysIpc = require('../ipc/keys');
const { runApiWriterLoop } = require('../workers/api-writer');
const onboarding = require('../ui/onboarding');
const writerExam = require('../evals/writer-exam/run.cjs');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function sseFrame(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

// 构造真实 SSE 流式响应的桩 fetchFn（按小字节块切分，走完整 chatCompletions + SSE 解码 + replayAssistant 链路，无需绑定本地端口）
function createStubSseFetch(handler) {
  const requests = [];
  const fetchFn = async (url, init = {}) => {
    let body = {};
    try { body = JSON.parse(init.body || '{}'); } catch (_) {}
    requests.push({ url, method: init.method || 'POST', headers: init.headers || {}, redirect: init.redirect, body });
    const sseText = handler(body, url, requests.length);
    const buf = Buffer.from(sseText, 'utf8');
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name) => (String(name || '').toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null),
      },
      body: (async function* () {
        for (let i = 0; i < buf.length; i += 23) {
          yield buf.subarray(i, i + 23);
        }
      })(),
    };
  };
  return { fetchFn, requests };
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test('D4 ① 厂商预设表覆盖 MiniMax/千问/智谱/硅基流动/OpenRouter 官方地址与模型，并通过 keys:presets 提供给设置页', async () => {
  const presets = listCustomProviderPresets();
  assert.strictEqual(presets.length, CUSTOM_PROVIDER_PRESETS.length);
  assert.strictEqual(typeof providersIndex.listCustomProviderPresets, 'function');

  const ids = presets.map((p) => p.id);
  for (const id of ['minimax', 'qwen', 'zhipu', 'siliconflow', 'openrouter']) {
    assert.ok(ids.includes(id), `预设表缺少 ${id}`);
  }

  const mm = getCustomProviderPreset('minimax');
  assert.strictEqual(mm.declaredVendor, 'minimax');
  assert.strictEqual(mm.defaultBaseUrl, 'https://api.minimaxi.com/v1');
  assert.strictEqual(mm.defaultModel, 'MiniMax-M4');
  assert.deepStrictEqual(
    mm.endpoints.map((e) => e.baseUrl),
    ['https://api.minimaxi.com/v1', 'https://api.minimax.io/v1']
  );
  assert.deepStrictEqual(
    mm.models.map((m) => m.id),
    ['MiniMax-M4', 'MiniMax-M3.1-Flash']
  );

  // 核对官方海外域名也已纳入白名单（支持异厂核实）
  assert.ok(OFFICIAL_VENDOR_DOMAINS.minimax.includes('api.minimax.io'));
  assert.ok(OFFICIAL_VENDOR_DOMAINS.zhipu.includes('api.z.ai'));
  assert.strictEqual(inferVendorFromBaseUrl('https://api.minimax.io/v1'), 'minimax');
  assert.strictEqual(inferVendorFromBaseUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1'), 'alibaba');

  // 通过 ipc/keys.js 提供的 keys:presets 频道读取预设
  const handlers = new Map();
  keysIpc.register({
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: (ch) => handlers.delete(ch),
  }, { syncCustomOnRegister: false });
  assert.ok(handlers.has('keys:presets'), 'ipc/keys 必须注册 keys:presets');
  const ipcRes = await handlers.get('keys:presets')(null);
  assert.strictEqual(ipcRes.ok, true);
  assert.strictEqual(ipcRes.presets.length, presets.length);

  // 选预设自动补全名称、地址、模型和 declaredVendor（只贴 key）
  const dir = mkTmpDir('d4-preset-store-');
  try {
    const store = createSecretStore({ storePath: path.join(dir, 'secrets.enc.json'), envMod: { get: () => '' } });
    const added = store.addCustomProvider({
      presetId: 'minimax',
      endpointId: 'intl',
      apiKey: 'sk-mm-intl-9988',
    });
    assert.strictEqual(added.ok, true, JSON.stringify(added));
    assert.strictEqual(added.customProvider.name, 'MiniMax');
    assert.strictEqual(added.customProvider.baseUrl, 'https://api.minimax.io/v1');
    assert.strictEqual(added.customProvider.model, 'MiniMax-M4');
    assert.strictEqual(added.customProvider.declaredVendor, 'minimax');
    assert.strictEqual(added.customProvider.vendorVerified, true);
    assert.strictEqual(added.customProvider.countsAsCrossVendor, true);

    // 地址报错说人话
    const emptyErr = classifyCustomVendorEndpoint('', 'minimax');
    assert.strictEqual(emptyErr.ok, false);
    assert.strictEqual(emptyErr.error, 'INVALID_URL');
    assert.ok(emptyErr.detail.includes('预设') && !emptyErr.detail.includes('baseUrl'));

    const badErr = classifyCustomVendorEndpoint('not-a-url', 'minimax');
    assert.strictEqual(badErr.ok, false);
    assert.strictEqual(badErr.error, 'INVALID_URL');
    assert.ok(badErr.detail.includes('https://') && !badErr.detail.includes('baseUrl'));

    // resolveCustomProviderPresetInput 在未填 presetId 但填了官方域名时自动推断 declaredVendor
    const inferred = resolveCustomProviderPresetInput({
      name: 'My MiniMax',
      baseUrl: 'https://api.minimaxi.com/v1',
      model: 'MiniMax-M4',
      apiKey: 'sk-test-1234',
    });
    assert.strictEqual(inferred.declaredVendor, 'minimax');
  } finally {
    rmSafe(dir);
  }
});

test('D4 ② deriveChatCompletionsUrl 与 replayAssistantMessage 完整保留思考内容与工具调用', () => {
  assert.strictEqual(
    deriveChatCompletionsUrl('https://api.minimaxi.com/v1'),
    'https://api.minimaxi.com/v1/chat/completions'
  );
  assert.strictEqual(
    deriveChatCompletionsUrl('https://api.minimax.io/v1/'),
    'https://api.minimax.io/v1/chat/completions'
  );
  assert.strictEqual(
    deriveChatCompletionsUrl('https://api.minimaxi.com/v1/chat/completions'),
    'https://api.minimaxi.com/v1/chat/completions'
  );

  // 流式拆分 reasoning_content + reasoning_details + tool_calls 后完整聚合与回灌
  const acc = makeChatAccumulator();
  acc.push({ role: 'assistant', reasoning_content: '第一段思考，', reasoning_details: [{ type: 'reasoning.text', id: 'r1', text: 'A' }] });
  acc.push({ reasoning_content: '第二段思考。', reasoning_details: [{ type: 'reasoning.text', id: 'r1', text: 'B' }] });
  acc.push({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] });
  const { message, meta, protocolError } = acc.result();
  assert.strictEqual(protocolError, null);
  assert.strictEqual(meta.reasoning, '第一段思考，第二段思考。');
  assert.deepStrictEqual(meta.extra.reasoning_details, [{ type: 'reasoning.text', id: 'r1', text: 'AB' }]);

  const replayed = replayAssistantMessage(message, meta);
  assert.strictEqual(replayed.reasoning_content, '第一段思考，第二段思考。');
  assert.deepStrictEqual(replayed.reasoning_details, [{ type: 'reasoning.text', id: 'r1', text: 'AB' }]);
  assert.strictEqual(replayed.tool_calls.length, 1);
  assert.strictEqual(replayed.tool_calls[0].id, 'call_1');
});

test('D4 ②③ 桩数据端到端证明：MiniMax-M4 两轮工具调用完整回灌 reasoning_content、reasoning_details 与 tool_calls 不丢思考内容', async () => {
  const sandboxDir = mkTmpDir('d4-minimax-writer-');
  fs.writeFileSync(path.join(sandboxDir, 'hello.txt'), 'old-value\n', 'utf8');

  const { fetchFn, requests } = createStubSseFetch((body, url, turnIndex) => {
    assert.strictEqual(url, 'https://api.minimaxi.com/v1/chat/completions', '基础地址 /v1 应自动补全为 /v1/chat/completions');

    if (turnIndex === 1) {
      return (
        sseFrame({ model: 'MiniMax-M4', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '第1轮思考：先读 hello.txt', reasoning_details: [{ type: 'reasoning.text', id: 't1', text: 'step1' }] } }] }) +
        sseFrame({ model: 'MiniMax-M4', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_mm_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"hello.txt"}' } }] }, finish_reason: 'tool_calls' }] }) +
        sseFrame({ model: 'MiniMax-M4', choices: [], usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 } }) +
        'data: [DONE]\n\n'
      );
    }

    if (turnIndex === 2) {
      const assistantMsgs = body.messages.filter((m) => m.role === 'assistant');
      assert.strictEqual(assistantMsgs.length, 1, '第 2 轮应包含第 1 轮 assistant 消息');
      assert.strictEqual(assistantMsgs[0].reasoning_content, '第1轮思考：先读 hello.txt', '第 1 轮 reasoning_content 不能丢失');
      assert.deepStrictEqual(assistantMsgs[0].reasoning_details, [{ type: 'reasoning.text', id: 't1', text: 'step1' }], '第 1 轮 reasoning_details 不能丢失');
      assert.strictEqual(assistantMsgs[0].tool_calls[0].id, 'call_mm_1');

      return (
        sseFrame({ model: 'MiniMax-M4', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '第2轮思考：把 old-value 改成 new-value', reasoning_details: [{ type: 'reasoning.text', id: 't2', text: 'step2' }] } }] }) +
        sseFrame({ model: 'MiniMax-M4', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_mm_2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'hello.txt', old_text: 'old-value', new_text: 'new-value' }) } }] }, finish_reason: 'tool_calls' }] }) +
        sseFrame({ model: 'MiniMax-M4', choices: [], usage: { prompt_tokens: 220, completion_tokens: 55, total_tokens: 275 } }) +
        'data: [DONE]\n\n'
      );
    }

    const assistantMsgs = body.messages.filter((m) => m.role === 'assistant');
    assert.strictEqual(assistantMsgs.length, 2, '第 3 轮应包含前两轮 assistant 消息');
    assert.strictEqual(assistantMsgs[0].reasoning_content, '第1轮思考：先读 hello.txt', '第 1 轮 reasoning_content 在第 3 轮仍须保留');
    assert.strictEqual(assistantMsgs[1].reasoning_content, '第2轮思考：把 old-value 改成 new-value', '第 2 轮 reasoning_content 不能丢失');
    assert.deepStrictEqual(assistantMsgs[1].reasoning_details, [{ type: 'reasoning.text', id: 't2', text: 'step2' }]);
    assert.strictEqual(assistantMsgs[1].tool_calls[0].id, 'call_mm_2');

    return (
      sseFrame({ model: 'MiniMax-M4', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '第3轮思考：已修改完成', content: '已将 hello.txt 更新为 new-value。' }, finish_reason: 'stop' }] }) +
      sseFrame({ model: 'MiniMax-M4', choices: [], usage: { prompt_tokens: 310, completion_tokens: 30, total_tokens: 340 } }) +
      'data: [DONE]\n\n'
    );
  });

  try {
    const mmProvider = createOpenAICompatibleProvider({
      id: 'minimax-custom',
      label: 'MiniMax',
      family: 'minimax',
      baseUrl: 'https://api.minimaxi.com/v1',
      model: 'MiniMax-M4',
      apiKey: 'sk-mm-stub-1234',
      vendorVerified: true,
      countsAsCrossVendor: true,
      fetchFn,
    });

    const res = await runApiWriterLoop({
      providerId: 'minimax-custom',
      provider: mmProvider,
      sandboxDir,
      mode: 'workspace-write',
      task: { goal: '把 hello.txt 里的 old-value 改成 new-value', instruction: '读取并修改 hello.txt' },
      enableWebTools: false,
      enableMcp: false,
      enableToolbox: false,
      forceUnsandboxed: true,
    });

    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.turns, 3);
    assert.strictEqual(res.observedModel, 'MiniMax-M4');
    assert.strictEqual(res.family, 'minimax');
    assert.strictEqual(fs.readFileSync(path.join(sandboxDir, 'hello.txt'), 'utf8').trim(), 'new-value');
    assert.strictEqual(requests.length, 3);
    assert.strictEqual(requests[0].redirect, 'error');
  } finally {
    rmSafe(sandboxDir);
  }
});

test('D4 ③ 写手考卷 run.cjs 支持读取设置里保存的 minimax 自定义服务并跑通 t01-slugify', async () => {
  const tmpDir = mkTmpDir('d4-exam-minimax-');
  const secretsPath = path.join(tmpDir, 'secrets.enc.json');
  const prevSecrets = process.env.MY_AGENT_SECRETS_PATH;

  try {
    const store = createSecretStore({ storePath: secretsPath, envMod: { get: () => '' } });
    const added = store.addCustomProvider({
      presetId: 'minimax',
      endpointId: 'cn',
      apiKey: 'sk-mm-exam-stub',
    });
    assert.strictEqual(added.ok, true);

    process.env.MY_AGENT_SECRETS_PATH = secretsPath;
    const resolved = writerExam.resolveStoredCustomProvider('minimax');
    assert.ok(resolved && resolved.ok, `应从设置里读出 minimax 服务: ${JSON.stringify(resolved)}`);
    assert.strictEqual(resolved.cred.model, 'MiniMax-M4');
    assert.strictEqual(resolved.cred.baseUrl, 'https://api.minimaxi.com/v1');

    // 用桩 fetchFn 跑通 t01-slugify 并验证两轮工具调用不丢 reasoning_content
    const { fetchFn } = createStubSseFetch((body, url, turnIndex) => {
      assert.strictEqual(url, 'https://api.minimaxi.com/v1/chat/completions');
      if (turnIndex === 1) {
        return (
          sseFrame({ model: 'MiniMax-M4', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '先读 lib/text.js', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"lib/text.js"}' } }] }, finish_reason: 'tool_calls' }] }) +
          sseFrame({ model: 'MiniMax-M4', choices: [], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } }) +
          'data: [DONE]\n\n'
        );
      }
      if (turnIndex === 2) {
        const a0 = body.messages.find((m) => m.role === 'assistant');
        assert.strictEqual(a0 && a0.reasoning_content, '先读 lib/text.js');
        const updated = [
          'function trimTitle(s) {',
          '  return String(s == null ? "" : s).trim().replace(/\\s+/g, " ");',
          '}',
          'function slugify(title) {',
          '  return String(title == null ? "" : title).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");',
          '}',
          'module.exports = { trimTitle, slugify };',
          '',
        ].join('\n');
        return (
          sseFrame({ model: 'MiniMax-M4', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '写入 slugify 实现', tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'lib/text.js', content: updated }) } }] }, finish_reason: 'tool_calls' }] }) +
          sseFrame({ model: 'MiniMax-M4', choices: [], usage: { prompt_tokens: 180, completion_tokens: 60, total_tokens: 240 } }) +
          'data: [DONE]\n\n'
        );
      }
      const aMsgs = body.messages.filter((m) => m.role === 'assistant');
      assert.strictEqual(aMsgs.length, 2);
      assert.strictEqual(aMsgs[0].reasoning_content, '先读 lib/text.js');
      assert.strictEqual(aMsgs[1].reasoning_content, '写入 slugify 实现');
      return (
        sseFrame({ model: 'MiniMax-M4', choices: [{ index: 0, delta: { role: 'assistant', content: '已完成 slugify 并保留 trimTitle。' }, finish_reason: 'stop' }] }) +
        sseFrame({ model: 'MiniMax-M4', choices: [], usage: { prompt_tokens: 220, completion_tokens: 20, total_tokens: 240 } }) +
        'data: [DONE]\n\n'
      );
    });

    const stubProvider = createOpenAICompatibleProvider({
      id: resolved.cred.id,
      label: resolved.cred.name,
      family: resolved.cred.declaredVendor,
      baseUrl: resolved.cred.baseUrl,
      model: resolved.cred.model,
      apiKey: resolved.cred.apiKey,
      vendorVerified: resolved.cred.vendorVerified,
      countsAsCrossVendor: resolved.cred.countsAsCrossVendor,
      fetchFn,
    });
    const tasks = writerExam.loadTasks(['t01-slugify'], 'default');
    const row = await writerExam.runOne(tasks[0], {
      stub: false,
      provider: 'minimax',
      model: resolved.cred.model,
      providerInstance: stubProvider,
      hostConfig: { apiKey: resolved.cred.apiKey, baseUrl: resolved.cred.baseUrl, model: resolved.cred.model },
      set: 'default',
    });
    assert.strictEqual(row.pass, true, JSON.stringify(row));
    assert.strictEqual(row.turns, 3);
  } finally {
    if (prevSecrets === undefined) delete process.env.MY_AGENT_SECRETS_PATH;
    else process.env.MY_AGENT_SECRETS_PATH = prevSecrets;
    rmSafe(tmpDir);
  }
});

test('D4 ④ bugs-boss 第 22 条引导页 4 处小改全部到位', () => {
  const html = fs.readFileSync(onboarding.getOnboardingHtmlPath(), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'ui', 'onboarding', 'onboarding.js'), 'utf8');

  // 1) 评审专家卡片文案去术语
  assert.ok(html.includes('换一家 AI 逐条核对'), '评审专家卡片应改为「换一家 AI 逐条核对」');
  assert.ok(!html.includes('异厂逐条验收'), '不应残留「异厂逐条验收」');

  // 2) 场景 3 提问对口评审专家职责
  assert.ok(html.includes('这页的数字有来源吗？'), '场景 3 应问「@评审专家 这页的数字有来源吗？」');
  assert.ok(!html.includes('配色看着舒服吗'), '不应残留「配色看着舒服吗」');

  // 3) 底部进度点与第 1..4 / 4 步一致（4 个点）
  const dotsMatch = html.match(/<div class="dots[^"]*" id="dots"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(dotsMatch, '存在底部进度点容器');
  assert.strictEqual((dotsMatch[1].match(/<i\b/g) || []).length, 4, '底部进度点应为 4 个');
  assert.ok(js.includes('isSetupStep && k === clamped - 1'), '第 1–4 步点亮对应第 0–3 个点');

  // 4) 演示头像统一使用正式成员图标（data-logo + logo-plate），不再用「经/工/评」单字头像
  assert.ok(!/>经<\/span>|>工<\/span>|>评<\/span>/.test(html), '不应残留「经/工/评」单字头像');
  assert.ok(html.includes('data-logo="deepseek"') && html.includes('data-logo="gemini"') && html.includes('data-logo="openai"'), '演示头像绑定正式成员 logo');
  assert.ok(js.includes('hydrateHowtoAvatars'), 'onboarding.js 应调用 hydrateHowtoAvatars 注入正式图标');
});

async function main() {
  let passed = 0;
  let failed = 0;
  console.log('\n— D4：自定义厂商预设 + MiniMax-M4 多轮思考回灌 + 引导页第 22 条修复 —');
  for (const t of TESTS) {
    try {
      await t.fn();
      console.log(`  ok  ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`  FAIL ${t.name}`);
      console.error('      ', err && err.stack ? err.stack : err);
      failed += 1;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { TESTS, main };
