// 后端单元测试（纯 Node，不开 Electron）：
//   node test/unit.js
// 用本地假 SSE 服务覆盖：流式拆包、tool_calls 聚合、协议错误、HTTP 错误归一化、
// 超时 / 取消、路由规则、Gemini 签名回灌层级、Interactions 解析、.env 覆盖、工具安全边界。
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const envFixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-unit-env-'));
// S5F-B：成功调用会把 usage 记进本机账本，单元测试指向临时文件，避免污染真实数据。
if (!process.env.MY_AGENT_BALANCE_PATH) {
  process.env.MY_AGENT_BALANCE_PATH = path.join(envFixtureDir, 'balance-estimates.json');
}
process.once('exit', () => fs.rmSync(envFixtureDir, { recursive: true, force: true }));
const fixtureProviders = path.join(envFixtureDir, 'providers');
fs.mkdirSync(fixtureProviders);
const fixtureEnvModule = path.join(fixtureProviders, 'env.js');
fs.copyFileSync(path.join(ROOT, 'providers', 'env.js'), fixtureEnvModule);
// Keep the real parser and precedence rules while redirecting fallback reads.
const fixtureEnv = require(fixtureEnvModule);
Object.assign(require('../providers/env'), { get: fixtureEnv.get, hasKey: fixtureEnv.hasKey });

const { chatCompletions, makeChatAccumulator, sanitizeErrorDetail, normalizeHttpError } = require('../providers/chat-completions');
const { createSSEDecoder } = require('../providers/sse');
const { selectProvider } = require('../router');
const deepseek = require('../providers/deepseek');
const gemini = require('../providers/gemini');
const openai = require('../providers/openai');
const { hasKey, getProviderStatus } = require('../providers');
const { runTool } = require('../tools');
const { runGroupChatTests } = require('./group-chat');
const { runLeaderTests } = require('./leader');
const { runProjectTestsSuite } = require('./project');
const { runRound7aTests } = require('./round7a');
const { runRound7bTests } = require('./round7b');
const { runRound7cTests } = require('./round7c');
const { runRound7dTests } = require('./round7d');
const { runRound7eTests } = require('./round7e');
const { runRound7gTests } = require('./round7g');
const { runRound7iTests } = require('./round7i');
const { runRound8aTests } = require('./round8a');
const { runRound8a4Tests } = require('./round8a4');
const { runRound8e2Tests } = require('./round8e2');

const KEY_ENVS = [
  'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'MOONSHOT_API_KEY', 'GEMINI_API_KEY', 'DOUBAO_API_KEY',
  'ZHIPU_API_KEY', 'ZHIPU_MODEL', 'ZHIPU_BASE_URL',
  'NOTION_API_KEY', 'NOTION_DATABASE_ID',
  'AUTOCLAW_GATEWAY_TOKEN', 'AUTOCLAW_GATEWAY_PORT', 'AUTOCLAW_GATEWAY_MODEL', 'AUTOCLAW_GATEWAY_AGENT_ID',
  'KIRO_CLI_BIN', 'DSH_CLI_BIN',
];
const savedEnv = {};
for (const k of [
  ...KEY_ENVS,
  'DEEPSEEK_BASE_URL', 'DEEPSEEK_MODEL', 'GEMINI_INTERACTIONS_URL',
  'OPENAI_TRANSPORT', 'CODEX_BIN',
]) {
  savedEnv[k] = process.env[k];
  delete process.env[k];
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (err) {
    failed++;
    console.log('FAIL  ' + name + '\n      ' + (err && err.message));
  }
}

// 起一个假服务，返回 { url, close, requests }。handler(body, req, res) 自己写响应。
function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch (_) {}
      requests.push({ body, headers: req.headers });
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

function frame(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\n';
}

// 按字节切块写响应：故意把汉字、JSON、事件边界切碎，模拟真实 TCP 分包。
function writeChunked(res, text, bytesPerChunk = 7) {
  const buf = Buffer.from(text, 'utf8');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let i = 0;
  const tick = () => {
    if (i >= buf.length) { res.end(); return; }
    res.write(buf.subarray(i, i + bytesPerChunk));
    i += bytesPerChunk;
    setImmediate(tick);
  };
  tick();
}

function deltaFrame(delta, finish) {
  return frame({ choices: [{ index: 0, delta, finish_reason: finish || null }] });
}

async function main() {
  console.log('— SSE 解码与 tool_calls 拆包 —');

  await test('汉字跨包 + 两条交错 tool_calls + 用量帧 + CRLF + 注释行', async () => {
    const events = [];
    const dec = createSSEDecoder((ev) => events.push(ev));
    const text =
      ': ping\r\n\r\n' +
      frame({ choices: [{ delta: { content: '你好，世' } }] }).replace(/\n/g, '\r\n') +
      frame({ choices: [], usage: { total_tokens: 5 } }) +
      frame({ choices: [{ delta: { content: '界' }, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n';
    const buf = Buffer.from(text, 'utf8');
    for (let i = 0; i < buf.length; i += 5) dec.push(buf.subarray(i, i + 5));
    dec.end();
    assert.strictEqual(events.length, 4);
    const acc = makeChatAccumulator();
    for (const ev of events) {
      if (ev.data === '[DONE]') continue;
      const j = JSON.parse(ev.data);
      if (j.choices?.[0]?.delta) acc.push(j.choices[0].delta);
    }
    assert.strictEqual(acc.result().message.content, '你好，世界');
    assert.strictEqual(acc.result().protocolError, null);
  });

  await test('两条交错调用按 index 分别拼完整（名字和参数都切碎）', async () => {
    const acc = makeChatAccumulator();
    acc.push({ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_', arguments: '{"pa' } }] });
    acc.push({ tool_calls: [{ index: 1, id: 'call_b', function: { name: 'list_', arguments: '{"path"' } }] });
    acc.push({ tool_calls: [{ index: 0, function: { name: 'file', arguments: 'th":"~/Desktop/a.txt"}' } }] });
    acc.push({ tool_calls: [{ index: 1, function: { name: 'dir', arguments: ':"~/Desktop"}' } }] });
    const { message, protocolError } = acc.result();
    assert.strictEqual(protocolError, null);
    assert.strictEqual(message.tool_calls.length, 2);
    assert.deepStrictEqual(message.tool_calls[0], {
      id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"~/Desktop/a.txt"}' },
    });
    assert.strictEqual(message.tool_calls[1].function.name, 'list_dir');
  });

  await test('缺 index：按已知 ID 归位；无 ID 片段在唯一调用时归位', async () => {
    const acc = makeChatAccumulator();
    acc.push({ tool_calls: [{ id: 'call_x', function: { name: 'read_file', arguments: '{"path":' } }] });
    acc.push({ tool_calls: [{ id: 'call_x', function: { arguments: '"~/a"}' } }] });
    acc.push({ tool_calls: [{ function: { arguments: '' } }] });
    const { message, protocolError } = acc.result();
    assert.strictEqual(protocolError, null);
    assert.strictEqual(message.tool_calls.length, 1);
    assert.strictEqual(message.tool_calls[0].function.arguments, '{"path":"~/a"}');
  });

  await test('缺 index 且多条调用时无 ID 片段 → 协议错误', async () => {
    const acc = makeChatAccumulator();
    acc.push({ tool_calls: [{ id: 'a', function: { name: 'f1', arguments: '{}' } }] });
    acc.push({ tool_calls: [{ id: 'b', function: { name: 'f2', arguments: '{}' } }] });
    acc.push({ tool_calls: [{ function: { arguments: 'x' } }] });
    assert.ok(acc.result().protocolError);
  });

  await test('参数 JSON 截断 / 缺 ID / 索引有洞 → 协议错误', async () => {
    const a1 = makeChatAccumulator();
    a1.push({ tool_calls: [{ index: 0, id: 'a', function: { name: 'f', arguments: '{"pa' } }] });
    assert.ok(a1.result().protocolError);
    const a2 = makeChatAccumulator();
    a2.push({ tool_calls: [{ index: 0, function: { name: 'f', arguments: '{}' } }] });
    assert.ok(a2.result().protocolError);
    const a3 = makeChatAccumulator();
    a3.push({ tool_calls: [{ index: 1, id: 'b', function: { name: 'f', arguments: '{}' } }] });
    assert.ok(a3.result().protocolError);
  });

  console.log('— chatCompletions 协议与错误归一化 —');

  await test('完整流：正文增量只含 content，reasoning 不进正文', async () => {
    const srv = await startServer((body, req, res) => {
      writeChunked(res,
        deltaFrame({ role: 'assistant' }) +
        deltaFrame({ reasoning_content: '内心戏' }) +
        deltaFrame({ content: '答案' }) +
        deltaFrame({}, 'stop') +
        'data: [DONE]\n\n');
    });
    process.env.DEEPSEEK_API_KEY = 'test-key';
    process.env.DEEPSEEK_BASE_URL = srv.url;
    let deltas = '';
    const r = await deepseek.chat([{ role: 'user', content: 'hi' }], { onDelta: (t) => (deltas += t) });
    await srv.close();
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.message.content, '答案');
    assert.strictEqual(deltas, '答案');
    assert.strictEqual(r.meta.reasoning, '内心戏');
    // 思考显式关闭 + key 走 Bearer 头
    assert.deepStrictEqual(srv.requests[0].body.thinking, { type: 'disabled' });
    assert.strictEqual(srv.requests[0].headers.authorization, 'Bearer test-key');
  });

  await test('缺终止信号的断流 → BAD_RESPONSE，半个回答不算成功', async () => {
    const srv = await startServer((body, req, res) => {
      writeChunked(res, deltaFrame({ content: '半句' }));
    });
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const r = await deepseek.chat([{ role: 'user', content: 'hi' }]);
    await srv.close();
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'BAD_RESPONSE');
  });

  await test('完整事件 JSON 损坏 → BAD_RESPONSE', async () => {
    const srv = await startServer((body, req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"x"\n\ndata: [DONE]\n\n');
    });
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const r = await deepseek.chat([{ role: 'user', content: 'hi' }]);
    await srv.close();
    assert.strictEqual(r.error, 'BAD_RESPONSE');
  });

  await test('非 SSE 的成功响应 → BAD_RESPONSE', async () => {
    const srv = await startServer((body, req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>proxy error page</html>');
    });
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const r = await deepseek.chat([{ role: 'user', content: 'hi' }]);
    await srv.close();
    assert.strictEqual(r.error, 'BAD_RESPONSE');
  });

  await test('流内显式错误帧 → 可回退错误', async () => {
    const srv = await startServer((body, req, res) => {
      writeChunked(res, frame({ error: { message: 'upstream exploded' } }));
    });
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const r = await deepseek.chat([{ role: 'user', content: 'hi' }]);
    await srv.close();
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'HTTP');
  });

  await test('401→AUTH 402→QUOTA 429+quota→QUOTA 裸429→RATE_LIMIT 500→HTTP', async () => {
    const cases = [
      [401, {}, 'AUTH'],
      [403, {}, 'AUTH'],
      [402, {}, 'QUOTA'],
      [429, { error: { message: 'insufficient_quota: balance exhausted' } }, 'QUOTA'],
      [429, { error: { message: 'slow down' } }, 'RATE_LIMIT'],
      [500, {}, 'HTTP'],
    ];
    for (const [status, body, expect] of cases) {
      const srv = await startServer((b, req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      process.env.DEEPSEEK_BASE_URL = srv.url;
      const r = await deepseek.chat([{ role: 'user', content: 'hi' }]);
      await srv.close();
      assert.strictEqual(r.error, expect, `status ${status}`);
    }
  });

  await test('P1-2：Gemini 400+INVALID_ARGUMENT+API key → AUTH；数组错误体解包', async () => {
    const cases = [
      // Google 真实形状：数组包一层，key 无效回 400 而不是 401
      [400, [{ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }], 'AUTH'],
      // 对象形状同样认
      [400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }, 'AUTH'],
      // 400 但不是说 key 的 → 仍是 HTTP，detail 要从数组里抠出来
      [400, [{ error: { code: 400, message: 'Invalid JSON payload received.', status: 'INVALID_ARGUMENT' } }], 'HTTP'],
      [400, { error: { message: 'model not found' } }, 'HTTP'],
      // 数组包的额度错误：解包后关键词仍要命中 QUOTA
      [429, [{ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } }], 'QUOTA'],
    ];
    process.env.GEMINI_API_KEY = 'g-test';
    for (const [status, body, expect] of cases) {
      const srv = await startServer((b, req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      process.env.GEMINI_BASE_URL = srv.url;
      const r = await gemini.chat([{ role: 'user', content: 'hi' }]);
      await srv.close();
      assert.strictEqual(r.error, expect, `status ${status} body ${JSON.stringify(body)}`);
      if (status === 400 && expect === 'HTTP' && Array.isArray(body)) {
        assert.ok(r.detail && r.detail.includes('Invalid JSON payload'), '数组错误体的 message 要能取到');
      }
    }
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_BASE_URL;
  });

  await test('无 key → NO_KEY；超时 → TIMEOUT；主动取消 → CANCELLED', async () => {
    delete process.env.DEEPSEEK_API_KEY;
    const noKey = await deepseek.chat([{ role: 'user', content: 'hi' }]);
    assert.strictEqual(noKey.error, 'NO_KEY');
    process.env.DEEPSEEK_API_KEY = 'test-key';

    const srv = await startServer((body, req, res) => {
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(deltaFrame({ content: 'x' })); }, 300);
    });
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const t = await deepseek.chat([{ role: 'user', content: 'hi' }], { timeoutMs: 50 });
    assert.strictEqual(t.error, 'TIMEOUT');

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const c = await deepseek.chat([{ role: 'user', content: 'hi' }], { signal: ac.signal, timeoutMs: 5000 });
    assert.strictEqual(c.error, 'CANCELLED');
    await srv.close();
  });

  await test('R5：503 / UNAVAILABLE → OVERLOADED；429 + quota/exceeded/billing → QUOTA；detail 去 key/链接参数且限 200 字', async () => {
    const cases = [
      [503, [{ error: { code: 503, message: 'This model is currently experiencing high demand.', status: 'UNAVAILABLE' } }], 'OVERLOADED', 503],
      [500, { error: { message: 'Service unavailable now', status: 'UNAVAILABLE' } }, 'OVERLOADED', 500],
      [429, { error: { message: 'You exceeded your current quota for https://api.example.com/v1?key=AIzaSySecret1234567890&alt=sse' } }, 'QUOTA', 429],
      [429, { error: { message: 'Request exceeded plan limit' } }, 'QUOTA', 429],
      [429, { error: { message: 'Billing account not active' } }, 'QUOTA', 429],
      [429, { error: { message: 'Too many requests, retry later' } }, 'RATE_LIMIT', 429],
    ];
    process.env.DEEPSEEK_API_KEY = 'test-key';
    for (const [status, body, expectErr, expectStatus] of cases) {
      const srv = await startServer((b, req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      process.env.DEEPSEEK_BASE_URL = srv.url;
      const r = await deepseek.chat([{ role: 'user', content: 'hi' }]);
      await srv.close();
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.error, expectErr, `status=${status} body=${JSON.stringify(body)}`);
      assert.strictEqual(r.status, expectStatus);
      assert.ok(r.detail && !r.detail.includes('AIzaSySecret') && !r.detail.includes('?key='), 'detail 不得含 key 或查询参数');
    }

    // sanitizeErrorDetail：脱敏多种 key 与长文本截断 <= 200 字
    const dirty = 'Failed https://x.test/a?key=AIzaSy1234567890abcd&foo=1 Bearer sk-proj-999999999999 x-goog-api-key: AIzaSy1234567890abcd ' + 'A'.repeat(260);
    const clean = sanitizeErrorDetail(dirty);
    assert.ok(clean.length <= 200, `detail 应 <= 200 字，实际 ${clean.length}`);
    assert.strictEqual(clean.includes('AIzaSy'), false);
    assert.strictEqual(clean.includes('sk-proj-'), false);
    assert.strictEqual(clean.includes('?key='), false);
    assert.ok(clean.includes('https://x.test/a'), '保留不含查询参数的纯净 URL');
  });

  await test('R5-B 回归：sanitizeErrorDetail 不得被裸 key/token/password/client_secret/access_key/Basic 认证绕过', async () => {
    const secret = 'abcdef1234567890abcd';
    const leaks = [
      'invalid token: ' + secret,
      'token=' + secret,
      'key = ' + secret,
      'key: ' + secret,
      'client_secret=abc123def456ghi789',
      'password=SuperSecret123456',
      'access_key=AKIAIOSFODNN7EXAMPLE1',
      'refresh_token=' + secret,
      'Authorization: Basic dXNlcjpwYXNzd29yZA==',
      'https://x.com/oauth?client_secret=abc123def456ghi789&password=SuperSecret123456',
    ];
    for (const input of leaks) {
      const out = sanitizeErrorDetail(input);
      assert.ok(!out.includes(secret), `泄漏 token/key 明文: ${input} → ${out}`);
      assert.ok(!out.includes('abc123def456ghi789'), `泄漏 client_secret: ${input} → ${out}`);
      assert.ok(!out.includes('SuperSecret123456'), `泄漏 password: ${input} → ${out}`);
      assert.ok(!out.includes('AKIAIOSFODNN7EXAMPLE1'), `泄漏 access_key: ${input} → ${out}`);
      assert.ok(!out.includes('dXNlcjpwYXNzd29yZA=='), `泄漏 Basic 凭证: ${input} → ${out}`);
    }
    // 正常错误文案不被误脱敏
    assert.strictEqual(
      sanitizeErrorDetail('This model is currently experiencing high demand.'),
      'This model is currently experiencing high demand.'
    );
    assert.ok(sanitizeErrorDetail('max_tokens: 4096').includes('4096'), '短数值不应被当成密钥');
  });

  await test('R5-B 回归：429 归类用原始文本，额度关键词只在 URL 参数里也归 QUOTA 且 detail 已脱敏', async () => {
    const r = normalizeHttpError(429, {
      error: { message: 'Request denied. See https://docs.x.com/errors?reason=quota_exceeded&key=AIzaSySecret1234567890 for details.' },
    });
    assert.strictEqual(r.error, 'QUOTA', '关键词在 URL 参数里的 429 仍应归 QUOTA');
    assert.strictEqual(r.status, 429);
    assert.ok(r.detail && !r.detail.includes('AIzaSySecret') && !r.detail.includes('?reason='), 'detail 必须脱敏');
    // 纯限流不受影响
    const rl = normalizeHttpError(429, { error: { message: 'Too many requests, retry later.' } });
    assert.strictEqual(rl.error, 'RATE_LIMIT');
    // 明文 quota 路径不变
    const q = normalizeHttpError(429, { error: { message: 'You exceeded your current quota.' } });
    assert.strictEqual(q.error, 'QUOTA');
  });

  console.log('— .env / 环境变量覆盖 —');

  await test('.env 里的 DEEPSEEK_MODEL / DEEPSEEK_BASE_URL 生效，环境变量优先', async () => {
    const envPath = fixtureEnv.ENV_PATH;
    const srv = await startServer((body, req, res) => {
      writeChunked(res, deltaFrame({ content: 'ok' }, 'stop') + 'data: [DONE]\n\n');
    });
    // 清掉前面测试留在环境变量里的值，否则按「环境变量优先」规则会盖住 .env
    delete process.env.DEEPSEEK_BASE_URL;
    delete process.env.DEEPSEEK_API_KEY;
    try {
      fs.writeFileSync(envPath, 'DEEPSEEK_API_KEY=file-key\nDEEPSEEK_MODEL=model-from-file\nDEEPSEEK_BASE_URL=' + srv.url + '\n');
      const r = await deepseek.chat([{ role: 'user', content: 'hi' }]);
      assert.strictEqual(r.ok, true);
      assert.strictEqual(srv.requests[0].body.model, 'model-from-file');
      assert.strictEqual(srv.requests[0].headers.authorization, 'Bearer file-key');
      process.env.DEEPSEEK_MODEL = 'model-from-proc';
      await deepseek.chat([{ role: 'user', content: 'hi' }]);
      assert.strictEqual(srv.requests[1].body.model, 'model-from-proc');
      delete process.env.DEEPSEEK_MODEL;
    } finally {
      fs.unlinkSync(envPath);
      await srv.close();
    }
  });

  console.log('— 路由 —');

  await test('手动：无效 ID → invalid；GPT/Gemini+联网词 → web；其他家+联网词 → webRequested', async () => {
    const bad = await selectProvider('你好', 'claude');
    assert.strictEqual(bad.invalid, true);
    const g = await selectProvider('帮我搜索一下 Electron 最新版本', 'gemini');
    assert.strictEqual(g.mode, 'web');
    assert.strictEqual(g.provider, 'gemini');
    const o = await selectProvider('帮我搜索一下 Electron 最新版本', 'openai');
    assert.strictEqual(o.mode, 'web');
    assert.strictEqual(o.provider, 'openai');
    const k = await selectProvider('帮我搜索一下 Electron 最新版本', 'kimi');
    assert.strictEqual(k.mode, 'chat');
    assert.strictEqual(k.webRequested, true);
    const d = await selectProvider('今天有什么科技新闻', 'doubao');
    assert.strictEqual(d.mode, 'chat');
    assert.strictEqual(d.webRequested, true);
    const m = await selectProvider('联网查一下最新版本，再读一下 ~/Desktop/a.txt', 'kimi');
    assert.strictEqual(m.mode, 'mixed');
    const plain = await selectProvider('今天吃什么', 'doubao');
    assert.strictEqual(plain.mode, 'chat');
    assert.ok(!plain.webRequested);
  });

  await test('自动：明确联网词直通 openai/web；混合直通 mixed；代码题里的「最新」不误判；research 也派 openai/web', async () => {
    const live = await selectProvider('查一下最新的 Electron 稳定版版本号');
    assert.strictEqual(live.provider, 'openai');
    assert.strictEqual(live.mode, 'web');
    const mixed = await selectProvider('上网查一下 Node LTS 版本，顺便读一下 ~/Desktop/a.txt');
    assert.strictEqual(mixed.mode, 'mixed');

    // 剩下的走分类器：假服务按关键词回 code / research
    const srv = await startServer((body, req, res) => {
      assert.strictEqual(body.response_format.type, 'json_object');
      assert.ok(!body.tools, '分类不带工具');
      const u = body.messages[body.messages.length - 1].content;
      const cat = u.includes('论文出处') ? 'research' : 'code';
      writeChunked(res,
        deltaFrame({ content: `{"category":"${cat}","provider":"openai","reason":"x"}` }, 'stop') +
        'data: [DONE]\n\n');
    });
    process.env.DEEPSEEK_API_KEY = 'test-key';
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const code = await selectProvider('用 JavaScript 写一个获取最新数据的防抖函数');
    assert.strictEqual(code.provider, 'openai');
    assert.strictEqual(code.mode, 'chat');
    const res = await selectProvider('帮我找一下这篇论文出处');
    assert.strictEqual(res.provider, 'openai');
    assert.strictEqual(res.mode, 'web');
    // 命中本地文件意图且分类器回 research → 必须转 mixed，防止本地数据流向联网
    const localResearch = await selectProvider('帮我找一下桌面上的论文出处');
    assert.strictEqual(localResearch.mode, 'mixed');
    await srv.close();
  });

  await test('R5：联网触发词正反例（新词全覆盖，代码题与本地新闻稿不误伤）', async () => {
    const positives = [
      '今天有什么科技新闻',
      '今日有哪些重要消息',
      '最近AI圈有什么动态',
      '刚刚发布了什么新机型',
      '本周有哪些热点资讯',
      '这周发生的大事',
      '昨天的热点新闻汇总',
      '北京天气怎么样',
      '苹果股价怎么样',
      '美元汇率怎么样',
      '昨晚球赛比分怎么样',
      '黄金价格怎么样',
      '现在比特币价格多少',
      '现在上海天气如何',
      '现在日元汇率是多少',
    ];
    for (const q of positives) {
      const r = await selectProvider(q, 'openai');
      assert.strictEqual(r.mode, 'web', `正例应触发联网: ${q}`);
      const g = await selectProvider(q, 'gemini');
      assert.strictEqual(g.mode, 'web', `手动 Gemini 正例应触发联网: ${q}`);
    }

    // 假分类器一律回 daily/code，用于验证反例不命中 WEB_PATTERN
    const srv = await startServer((body, req, res) => {
      writeChunked(res,
        deltaFrame({ content: '{"category":"daily","provider":"deepseek","reason":"x"}' }, 'stop') +
        'data: [DONE]\n\n');
    });
    process.env.DEEPSEEK_API_KEY = 'test-key';
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const negatives = [
      '写一个获取最新数据的函数',
      '读一下桌面上的新闻稿',
      '帮我改一下昨天的新闻稿',
      '总结一下今天写的代码',
      '今日待办事项帮我排个优先级',
      '最近总是睡不好怎么调整',
      '刚刚写的 SQL 报错了帮我看看',
      '本周工作周报模板怎么写',
      '这周学习计划帮我列一下',
      '昨天会议纪要整理一下',
      '帮我写一个查询天气的 Python 接口',
      '股价涨跌的数学期望怎么算',
      '解释一下汇率波动对出口的影响',
      '足球比分牌 UI 怎么排版好看',
      '商品价格表帮我按从低到高排序',
      '现在帮我润色这段自我介绍',
    ];
    for (const q of negatives) {
      const rAuto = await selectProvider(q, 'auto');
      assert.strictEqual(rAuto.mode, 'chat', `反例自动模式不得触发联网: ${q}`);
      const rManual = await selectProvider(q, 'gemini');
      assert.strictEqual(rManual.mode, 'chat', `反例手动模式不得触发联网: ${q}`);
      assert.ok(!rManual.webRequested, `反例不得置 webRequested: ${q}`);
    }
    await srv.close();
  });

  await test('R5-B 回归：「消息队列」「动态规划」编程术语不触发联网，原触发词不受影响', async () => {
    const srv = await startServer((body, req, res) => {
      writeChunked(res,
        deltaFrame({ content: '{"category":"code","provider":"openai","reason":"x"}' }, 'stop') +
        'data: [DONE]\n\n');
    });
    process.env.DEEPSEEK_API_KEY = 'test-key';
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const negatives = [
      '帮我把今天写的消息队列代码改一下',
      '今天的动态规划作业怎么写',
      '最近的消息队列面试题整理一下',
      '最新的动态规划算法有哪些',
    ];
    for (const q of negatives) {
      const rAuto = await selectProvider(q, 'auto');
      assert.strictEqual(rAuto.mode, 'chat', `反例自动模式不得触发联网: ${q}`);
      const rManual = await selectProvider(q, 'openai');
      assert.strictEqual(rManual.mode, 'chat', `反例手动模式不得触发联网: ${q}`);
      assert.ok(!rManual.webRequested, `反例不得置 webRequested: ${q}`);
    }
    await srv.close();
    // 负向前瞻不得误杀真正的联网意图
    const positives = [
      '今天有什么科技新闻',
      '今日有哪些重要消息',
      '最近AI圈有什么动态',
      '今天的消息队列新闻',
    ];
    for (const q of positives) {
      const r = await selectProvider(q, 'openai');
      assert.strictEqual(r.mode, 'web', `正例仍应触发联网: ${q}`);
    }
  });

  await test('分类失败 / 类别不认识 → 回退 deepseek 并带 routeError', async () => {
    const srv = await startServer((body, req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    process.env.DEEPSEEK_BASE_URL = srv.url;
    const r = await selectProvider('随便聊聊');
    assert.strictEqual(r.provider, 'deepseek');
    assert.ok(r.routeError);
    await srv.close();

    const srv2 = await startServer((body, req, res) => {
      writeChunked(res, deltaFrame({ content: '{"category":"banana"}' }, 'stop') + 'data: [DONE]\n\n');
    });
    process.env.DEEPSEEK_BASE_URL = srv2.url;
    const r2 = await selectProvider('随便聊聊');
    assert.strictEqual(r2.provider, 'deepseek');
    assert.strictEqual(r2.routeError, 'UNKNOWN_CATEGORY');
    await srv2.close();
  });

  console.log('— Gemini 签名回灌与 Interactions —');

  await test('extra_content 在 tc 顶层 → 回灌仍在顶层；function 内扩展回 function 内', async () => {
    const acc = makeChatAccumulator();
    acc.push({ tool_calls: [{ index: 0, id: 'g1', extra_content: { google: { thought_signature: 'SIG' } }, function: { name: 'read_file', arguments: '{}', extra_flag: 1 } }] });
    const { message, meta } = acc.result();
    const replayed = gemini.replayAssistant(message, meta);
    assert.deepStrictEqual(replayed.tool_calls[0].extra_content, { google: { thought_signature: 'SIG' } });
    assert.strictEqual(replayed.tool_calls[0].function.extra_flag, 1);
    assert.strictEqual(replayed.tool_calls[0].function.extra_content, undefined);
  });

  await test('Interactions：step.delta 正文 + completed 注解来源；缺 completed → WEB_UNAVAILABLE', async () => {
    const completedStream =
      frame({ type: 'step.start', step: { type: 'google_search' } }) +
      frame({ type: 'step.delta', delta: { type: 'text', text: '最新版本是 ' } }) +
      frame({ type: 'step.delta', delta: { type: 'text', text: '42。' } }) +
      frame({ type: 'interaction.completed', interaction: { status: 'completed', steps: [{ content: [{ annotations: [{ type: 'url_citation', url: 'https://example.com', title: 'Example' }] }] }] } });
    const srv = await startServer((body, req, res) => {
      assert.strictEqual(req.headers['x-goog-api-key'], 'g-test');
      assert.strictEqual(typeof body.input, 'string');
      assert.deepStrictEqual(body.tools, [{ type: 'google_search' }]);
      writeChunked(res, completedStream);
    });
    process.env.GEMINI_API_KEY = 'g-test';
    process.env.GEMINI_INTERACTIONS_URL = srv.url;
    let deltas = '';
    const r = await gemini.chat(
      [{ role: 'system', content: 'sys' }, { role: 'user', content: '查最新版本' }],
      { mode: 'web', onDelta: (t) => (deltas += t) }
    );
    await srv.close();
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.message.content, '最新版本是 42。');
    assert.strictEqual(deltas, '最新版本是 42。');
    assert.deepStrictEqual(r.meta.sources, [{ title: 'Example', url: 'https://example.com' }]);

    const srv2 = await startServer((body, req, res) => {
      writeChunked(res, frame({ type: 'step.delta', delta: { type: 'text', text: '半截' } }));
    });
    process.env.GEMINI_INTERACTIONS_URL = srv2.url;
    const r2 = await gemini.chat([{ role: 'user', content: '查最新版本' }], { mode: 'web' });
    await srv2.close();
    assert.strictEqual(r2.error, 'WEB_UNAVAILABLE');
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_INTERACTIONS_URL;
  });

  await test('R5：Gemini webSearch 非 200 按规则归类并保留 status/detail（429 quota→QUOTA、503→OVERLOADED、不含 key）', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyFakeKeyForUnitTest12345';
    const cases = [
      [429, { error: { code: 429, message: 'You exceeded your current quota on https://generativelanguage.googleapis.com/v1beta/interactions?key=AIzaSyFakeKeyForUnitTest12345', status: 'RESOURCE_EXHAUSTED' } }, 'QUOTA'],
      [503, [{ error: { code: 503, message: 'This model is currently experiencing high demand.', status: 'UNAVAILABLE' } }], 'OVERLOADED'],
      [429, { error: { code: 429, message: 'Rate limit exceeded' } }, 'QUOTA'],
      [429, { error: { code: 429, message: 'Slow down please' } }, 'RATE_LIMIT'],
      [404, { error: { code: 404, message: 'Model no longer available to new users' } }, 'HTTP'],
    ];
    for (const [status, body, expected] of cases) {
      const srv = await startServer((_b, _req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      process.env.GEMINI_INTERACTIONS_URL = srv.url;
      const r = await gemini.chat([{ role: 'user', content: '今天新闻' }], { mode: 'web' });
      await srv.close();
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.error, expected, `status=${status} body=${JSON.stringify(body)}`);
      assert.strictEqual(r.status, status);
      assert.ok(r.detail && r.detail.length > 0);
      assert.strictEqual(r.detail.includes('AIzaSyFakeKeyForUnitTest12345'), false, 'detail 不得包含 key');
      assert.strictEqual(r.detail.includes('?key='), false, 'detail 不得包含查询参数');
    }
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_INTERACTIONS_URL;
  });

  console.log('— 工具安全边界 —');

  await test('.env 原路径 / 符号链接 / 硬链接 / .. 拼接都读不到；白名单外拒绝', async () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-tool-env-'));
    try {
      const envPath = path.join(fixtureRoot, '.env');
      const linkPath = path.join(fixtureRoot, 'env-link');
      const hardPath = path.join(fixtureRoot, 'env-hard');
      const toolFixture = path.join(fixtureRoot, 'tools.js');
      fs.writeFileSync(envPath, 'DEEPSEEK_API_KEY=secret-do-not-leak\n', { flag: 'wx' });
      fs.writeFileSync(path.join(fixtureRoot, 'config.json'), JSON.stringify({ allowedDirs: [fixtureRoot] }));
      fs.copyFileSync(path.join(ROOT, 'tools.js'), toolFixture);
      fs.symlinkSync(path.join(ROOT, 'project'), path.join(fixtureRoot, 'project'), 'junction');
      fs.symlinkSync(envPath, linkPath);
      fs.linkSync(envPath, hardPath);

      const { runTool: runFixtureTool } = require(toolFixture);
      const dotted = fixtureRoot + '/./.env';
      const parent = fixtureRoot + '/../' + path.basename(fixtureRoot) + '/.env';
      for (const target of [envPath, dotted, parent, linkPath, hardPath]) {
        const result = await runFixtureTool('read_file', { path: target });
        assert.strictEqual(result.ok, false, target);
        assert.strictEqual(result.reason, 'PROTECTED', target);
      }
      const out = await runFixtureTool('read_file', { path: '/etc/hosts' });
      assert.strictEqual(out.ok, false);
      assert.strictEqual(out.reason, 'OUT_OF_SCOPE');
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  await test('白名单内正常读；200KB 截断仍生效', async () => {
    const notePath = path.join(os.homedir(), 'Desktop', 'qoder-test-note.txt');
    const bigPath = path.join(os.homedir(), 'Desktop', 'qoder-test-big.txt');
    try {
      fs.writeFileSync(notePath, '测试内容：今天晴。');
      const r = await runTool('read_file', { path: '~/Desktop/qoder-test-note.txt' });
      assert.strictEqual(r.ok, true);
      assert.ok(r.text.includes('今天晴'));
      fs.writeFileSync(bigPath, 'a'.repeat(300 * 1024));
      const b = await runTool('read_file', { path: '~/Desktop/qoder-test-big.txt' });
      assert.strictEqual(b.ok, true);
      assert.strictEqual(b.clipped, true);
      assert.ok(b.text.length < 220 * 1024);
    } finally {
      try { fs.unlinkSync(notePath); } catch (_) {}
      try { fs.unlinkSync(bigPath); } catch (_) {}
    }
  });

  // —— OpenAI Codex CLI（假 codex 二进制） ——
  // 注意：openai.cliEnv() 只透传 PATH/HOME/CODEX_HOME/代理，FAKE_* 环境变量到不了子进程，
  // 所以配置写进「脚本同目录 fake-codex-config.json」，由假 codex 自己读。
  function makeFakeCodex() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-'));
    const script = path.join(dir, 'fake-codex.js');
    const cfgPath = path.join(dir, 'fake-codex-config.json');
    const body = [
      '#!/usr/bin/env node',
      "const fs=require('fs');",
      "const path=require('path');",
      "const C=JSON.parse(fs.readFileSync(path.join(__dirname,'fake-codex-config.json'),'utf8'));",
      "const a=process.argv.slice(2);",
      "if(a[0]==='login'){process.stdout.write((C.loginOut||'Logged in using ChatGPT')+'\\n');process.exit(Number(C.loginExit||0));}",
      "let d='';process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',c=>d+=c);",
      "process.stdin.on('end',()=>{",
      "  if(C.hang){setInterval(()=>{},1000);return;}",
      "  if(C.grandchild){require('child_process').spawn(process.execPath,['-e',C.grandchild],{stdio:'ignore'}).unref();setInterval(()=>{},1000);return;}",
      "  if(C.stdinPath)fs.writeFileSync(C.stdinPath,d);",
      "  if(C.argvPath)fs.writeFileSync(C.argvPath,JSON.stringify(a));",
      "  const out=C.output||'';const chunk=Number(C.chunk||0);const exit=Number(C.exit||0);",
      "  if(chunk>0&&out){let i=0;const next=()=>{if(i>=out.length){process.exit(exit);return;}const p=out.slice(i,i+chunk);i+=chunk;process.stdout.write(p,()=>setImmediate(next));};next();}",
      "  else{if(out)process.stdout.write(out);process.exit(exit);}",
      '});',
      '',
    ].join('\n');
    fs.writeFileSync(script, body);
    fs.chmodSync(script, 0o755);
    fs.writeFileSync(cfgPath, '{}');
    return {
      dir,
      script,
      set(cfg) { fs.writeFileSync(cfgPath, JSON.stringify(cfg)); },
    };
  }

  const fake = makeFakeCodex();

  await test('Codex CLI：成功取最后一条 agent_message，stdin 角色顺序正确，半行 JSONL 正确解析', async () => {
    process.env.OPENAI_TRANSPORT = 'cli';
    process.env.CODEX_BIN = fake.script;
    const stdinPath = path.join(fake.dir, 'stdin.txt');
    fake.set({
      stdinPath,
      output:
        '{"type":"thread.started","thread_id":"t1"}\n' +
        '{"type":"turn.started"}\n' +
        '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"第一段"}}\n' +
        '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"最终答复"}}\n' +
        '{"type":"turn.completed","usage":{"output_tokens":5}}',
      chunk: 7, // 故意把 JSONL 行切碎（含中文跨包）
      exit: 0,
    });
    let delta = '';
    const r = await openai.chat(
      [{ role: 'system', content: 'sys' }, { role: 'user', content: '你好' }],
      { onDelta: (t) => { delta += t; } }
    );
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.message.content, '最终答复');
    assert.strictEqual(delta, '最终答复'); // onDelta 至多一次
    const lines = fs.readFileSync(stdinPath, 'utf8').split('\n');
    assert.ok(lines[0].includes('私人中文助手'), 'stdin 第一行应为固定提示');
    const roles = [];
    for (const ln of lines) {
      const t = ln.trim();
      if (!t || !t.startsWith('{')) continue;
      roles.push(JSON.parse(t).role);
    }
    assert.deepStrictEqual(roles, ['system', 'user']);
  });

  await test('Codex CLI：turn.failed 带 401 → AUTH（退出码 0 也判失败）', async () => {
    fake.set({
      stdinPath: null,
      output:
        '{"type":"thread.started","thread_id":"t1"}\n' +
        '{"type":"error","message":"Reconnecting 1/5: unexpected status 401 Unauthorized"}\n' +
        '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Missing bearer or basic authentication"}}\n',
      chunk: 0,
      exit: 0,
    });
    const r = await openai.chat([{ role: 'user', content: 'hi' }]);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'AUTH');
  });

  await test('Codex CLI：带 tools → TOOLS_UNSUPPORTED（不发请求）', async () => {
    const r = await openai.chat(
      [{ role: 'user', content: '读一下桌面文件' }],
      { tools: [{ type: 'function', function: { name: 'read_file' } }] }
    );
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'TOOLS_UNSUPPORTED');
  });

  await test('Codex CLI：找不到二进制 → CLI_NOT_FOUND', async () => {
    const saved = process.env.CODEX_BIN;
    process.env.CODEX_BIN = '/nonexistent/codex-bin';
    const r = await openai.chat([{ role: 'user', content: 'hi' }]);
    process.env.CODEX_BIN = saved;
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'CLI_NOT_FOUND');
  });

  await test('Codex CLI：超时 → TIMEOUT（进程被回收）', async () => {
    process.env.CODEX_BIN = fake.script;
    fake.set({ hang: true }); // 假 codex 读完 stdin 后不写不退出，模拟卡死
    const t0 = Date.now();
    const r = await openai.chat([{ role: 'user', content: 'hi' }], { timeoutMs: 200 });
    const dt = Date.now() - t0;
    assert.strictEqual(r.ok, false, JSON.stringify(r));
    assert.strictEqual(r.error, 'TIMEOUT');
    assert.ok(dt < 5000, `超时应快速返回，实际 ${dt}ms`);
  });

  await test('Codex CLI：getAvailability 登录态 + index.hasKey/getProviderStatus 异步', async () => {
    process.env.CODEX_BIN = fake.script;
    fake.set({ loginOut: 'Logged in using ChatGPT', loginExit: 0 });
    const ok = await openai.getAvailability();
    assert.deepStrictEqual(ok, { authKind: 'cli', available: true });

    fake.set({ loginOut: 'Not logged in', loginExit: 1 });
    const no = await openai.getAvailability();
    assert.strictEqual(no.authKind, 'cli');
    assert.strictEqual(no.available, false);
    assert.strictEqual(no.error, 'AUTH');

    fake.set({ loginOut: 'Logged in using ChatGPT', loginExit: 0 });
    assert.strictEqual(await hasKey('openai'), true);
    const status = await getProviderStatus();
    const gpt = status.find((p) => p.id === 'openai');
    assert.strictEqual(gpt.authKind, 'cli');
    assert.strictEqual(gpt.availability, 'ready');
    assert.strictEqual(gpt.keyEnv, undefined); // cli 不含 keyEnv
    assert.strictEqual(gpt.hasKey, true);
  });

  await test('C2：login status 输出「Not logged in」且退出码 0 → 仍判未登录（AUTH）', async () => {
    process.env.CODEX_BIN = fake.script;
    fake.set({ loginOut: 'Not logged in', loginExit: 0 });
    const no = await openai.getAvailability();
    assert.strictEqual(no.available, false, JSON.stringify(no));
    assert.strictEqual(no.error, 'AUTH');
    fake.set({ loginOut: 'Not authenticated', loginExit: 0 });
    const no2 = await openai.getAvailability();
    assert.strictEqual(no2.available, false);
    assert.strictEqual(no2.error, 'AUTH');
  });

  await test('C2：CLI 提前退出 + 大 stdin → EPIPE 被接住，正常结算不崩进程', async () => {
    const dieDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-die-'));
    const dieScript = path.join(dieDir, 'die.js');
    fs.writeFileSync(dieScript, '#!/usr/bin/env node\nprocess.exit(1);\n');
    fs.chmodSync(dieScript, 0o755);
    const saved = process.env.CODEX_BIN;
    process.env.CODEX_BIN = dieScript;
    try {
      const r = await openai.chat(
        [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024) }],
        { timeoutMs: 5000 }
      );
      assert.strictEqual(r.ok, false);
      assert.ok(['BAD_RESPONSE', 'CLI_FAILED'].includes(r.error), JSON.stringify(r));
    } finally {
      process.env.CODEX_BIN = saved;
      fs.rmSync(dieDir, { recursive: true, force: true });
    }
  });

  await test('C2：超时按进程组回收，codex 的孙进程一起被杀', async () => {
    process.env.CODEX_BIN = fake.script;
    const marker = path.join(fake.dir, 'grandchild-marker.txt');
    fake.set({
      grandchild: "const fs=require('fs');setInterval(()=>fs.appendFileSync(" + JSON.stringify(marker) + ",'x'),100);",
    });
    const r = await openai.chat([{ role: 'user', content: 'hi' }], { timeoutMs: 200 });
    assert.strictEqual(r.error, 'TIMEOUT');
    await new Promise((res) => setTimeout(res, 500)); // 等 SIGTERM 生效
    const size1 = fs.existsSync(marker) ? fs.statSync(marker).size : 0;
    await new Promise((res) => setTimeout(res, 400));
    const size2 = fs.existsSync(marker) ? fs.statSync(marker).size : 0;
    assert.strictEqual(size2, size1, '孙进程应随进程组一起被杀，不再写文件');
    fake.set({});
  });

  await test('R5：Codex CLI web 模式传 web_search="live" 并保持 read-only/关 shell；普通模式为 disabled；web 带 tools 仍拒', async () => {
    process.env.OPENAI_TRANSPORT = 'cli';
    process.env.CODEX_BIN = fake.script;
    const argvPath = path.join(fake.dir, 'argv.json');
    const stdinPath = path.join(fake.dir, 'stdin-web.txt');

    // 1) 普通模式：web_search="disabled"，不返回 sources
    fake.set({
      argvPath,
      stdinPath,
      output:
        '{"type":"thread.started","thread_id":"t1"}\n' +
        '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"普通回答 https://example.com"}}\n' +
        '{"type":"turn.completed"}\n',
      exit: 0,
    });
    const chatRes = await openai.chat([{ role: 'user', content: '你好' }], { mode: 'chat' });
    assert.strictEqual(chatRes.ok, true);
    assert.strictEqual(chatRes.meta, undefined, '普通模式不提取 sources');
    const chatArgv = JSON.parse(fs.readFileSync(argvPath, 'utf8'));
    assert.ok(chatArgv.includes('web_search="disabled"'), '普通模式必须关闭 web_search');
    assert.strictEqual(chatArgv.includes('web_search="live"'), false, '普通模式不得开启 web_search=live');
    assert.strictEqual(chatArgv[chatArgv.indexOf('--sandbox') + 1], 'read-only');

    // 2) web 模式：web_search="live" + 保持 read-only + 关 shell + 提示词要求先搜索并附来源 + 来源提取去重与 20 条上限
    const manyLinks = Array.from({ length: 25 }, (_, i) => `[来源${i + 1}](https://news.example.com/item/${i + 1})`).join('\n');
    fake.set({
      argvPath,
      stdinPath,
      output:
        '{"type":"thread.started","thread_id":"t2"}\n' +
        '{"type":"item.completed","item":{"id":"w1","type":"web_search","action":{"type":"open_page","url":"https://news.example.com/item/1"},"results":[{"title":"科技头条一","url":"https://news.example.com/item/1","thumbnail":"https://images.openai.com/static-rsc-1/thumb"},{"title":"独立来源","url":"https://extra.example.org/a","icon":"https://extra.example.org/favicon.ico"}]}}\n' +
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'a1',
            type: 'agent_message',
            text: '今日科技新闻：\n参考裸链：https://extra.example.org/a。\n' + manyLinks,
          },
        }) + '\n' +
        '{"type":"turn.completed"}\n',
      exit: 0,
    });
    const webRes = await openai.chat([{ role: 'user', content: '今天有什么科技新闻' }], { mode: 'web' });
    assert.strictEqual(webRes.ok, true, JSON.stringify(webRes));
    const webArgv = JSON.parse(fs.readFileSync(argvPath, 'utf8'));
    assert.ok(webArgv.includes('web_search="live"'), 'web 模式必须传 web_search="live"');
    assert.strictEqual(webArgv.includes('web_search="disabled"'), false);
    assert.strictEqual(webArgv[webArgv.indexOf('--sandbox') + 1], 'read-only', 'web 模式必须保持 --sandbox read-only');
    assert.ok(webArgv.includes('shell_tool') && webArgv.includes('unified_exec'), 'web 模式必须保持 shell 工具关闭');
    const webStdin = fs.readFileSync(stdinPath, 'utf8');
    assert.ok(webStdin.includes('搜索') && webStdin.includes('来源'), 'web 模式提示词应要求先搜索并列出来源');
    assert.ok(webRes.meta && Array.isArray(webRes.meta.sources));
    assert.strictEqual(webRes.meta.sources.length, 20, '来源最多保留 20 条');
    assert.strictEqual(
      webRes.meta.sources.some((s) => s.url.includes('images.openai.com') || s.url.endsWith('.ico')),
      false,
      '静态缩略图/图标链接不得混入来源'
    );
    const extraSrc = webRes.meta.sources.find((s) => s.url === 'https://extra.example.org/a');
    assert.ok(extraSrc && extraSrc.title === '独立来源', '裸链接应能复用 web_search 中的标题');
    assert.deepEqual(openai.extractSources([{ results: [{ url: 'https://extra.example.org/a' }] }], '我在，怎么了？'), [],
      '模型未引用的搜索结果不应进入来源列表');
    assert.strictEqual(
      webRes.meta.sources.filter((s) => s.url === 'https://news.example.com/item/1').length,
      1,
      '同一 URL 必须去重'
    );

    // 3) 即使 OPENAI_TRANSPORT=api，mode==='web' 也走 CLI 联网；且 web 模式带 tools 仍拒 TOOLS_UNSUPPORTED
    process.env.OPENAI_TRANSPORT = 'api';
    const webInApi = await openai.chat([{ role: 'user', content: '查新闻' }], { mode: 'web' });
    assert.strictEqual(webInApi.ok, true);
    const webWithTools = await openai.chat(
      [{ role: 'user', content: '查新闻' }],
      { mode: 'web', tools: [{ type: 'function', function: { name: 'read_file' } }] }
    );
    assert.strictEqual(webWithTools.ok, false);
    assert.strictEqual(webWithTools.error, 'TOOLS_UNSUPPORTED');

    // 4) Codex CLI 503/overloaded 与 key 脱敏
    fake.set({
      output: '{"type":"turn.failed","error":{"message":"unexpected status 503 Service Unavailable at https://api.openai.com/v1?key=sk-secretkey123456"}}\n',
      exit: 1,
    });
    const ov = await openai.chat([{ role: 'user', content: 'hi' }], { mode: 'web' });
    assert.strictEqual(ov.ok, false);
    assert.strictEqual(ov.error, 'OVERLOADED');
    assert.strictEqual(ov.status, 503);
    assert.strictEqual(ov.detail.includes('sk-secretkey'), false);
    assert.strictEqual(ov.detail.includes('?key='), false);
    process.env.OPENAI_TRANSPORT = 'cli';
    fake.set({});
  });

  fs.rmSync(fake.dir, { recursive: true, force: true });

  await runGroupChatTests(test);
  await runLeaderTests(test);
  await runProjectTestsSuite(test);
  await runRound7aTests(test);
  await runRound7bTests(test);
  await runRound7cTests(test);
  await runRound7dTests(test);
  await runRound7eTests(test);
  await runRound7gTests(test);
  await runRound7iTests(test);
  await runRound8aTests(test);
  await runRound8a4Tests(test);
  await runRound8e2Tests(test);
  await require('./round9k')(test);
  await require('./r9-gate').runRound9GateTests(test);
  await require('./r9-launcher')(test);
  await require('./r9-tun').runRound9TunTests(test);
  await require('./r9-wiring').runRound9WiringTests(test);
  await require('./r9-member-events').runMemberEventTests(test);
  await require('./r9-member-notes').runMemberNoteTests(test);
  await require('./r9-member-views').runMemberViewTests(test);
  await require('./r9-member-questions').runMemberQuestionTests(test);
  await require('./r9-dispatch').runDispatchTests(test);
  await require('./r9-member-host-api').runMemberHostApiTests(test);
  await require('./r9-member-host').runMemberHostTests(test);
  await require('./r9-member-ui').runR9MemberUiTests(test);
  await require('./r9-l8rf').runL8rfTests(test);
  await require('./r9-l9rf').runL9rfTests(test);
  await require('./r9-session').runR9SessionTests(test);
  await require('./r9-ui1').runR9Ui1Tests(test);
  await require('./r9-ui2').runR9Ui2Tests(test);
  await require('./r9-ui3').runR9Ui3Tests(test);
  await require('./r9-w6f').runR9W6fTests(test);
  await require('./r9-session-qoder').runR9SessionQoderTests(test);
  await require('./r9-ask-server').runR9AskServerTests(test);
  await require('./r9-del').runR9DelTests(test);
  await require('./r10-contract').runR10ContractTests(test);
  await require('./r10-budget').runR10BudgetTests(test);
  await require('./r10-intent').runR10IntentTests(test);
  await require('./r10-select').runR10SelectTests(test);
  await require('./r10-alternatives').runR10AlternativesTests(test);
  await require('./r10-group').runR10GroupTests(test);

  // R11：角色依赖图 / 计划 / 范围 / 测试归属 / 恢复 / 集成
  await require('./r11-role-dependencies').runRoleDependencyTests(test);
  await require('./r11-role-plan').runRolePlanTests(test);
  await require('./r11-role-scope').runRoleScopeTests(test);
  await require('./r11-role-tests').runRoleTestsSuite(test);
  await require('./r11-role-recovery').runRoleRecoveryTests(test);
  await require('./r11-role-integration').runRoleIntegrationTests(test);
  await require('./r11-role-run').runRoleRunTests(test);
  await require('./r11-lnet').runR11LnetTests(test);
  await require('./a3f').runTests(test);
  await require('./a2').runTests(test);
  await require('./s5f-b').runS5fbTests(test);
  // S6F-B：终端 CLI 验收门控（只认退出码）+ 临时自检脚本隔离 + 外部软件检测落日志
  await require('./s6f-b').runS6fbTests(test);
  // S3F：开思考负责人（DeepSeek 思考 / Kimi 常开）max_tokens 被思考吃光 → 上限按厂商给足 + 截断重试
  await require('./s3f').runS3fTests(test);
  await require('./s3f2').runS3f2Tests(test);
  // W1：写手验收点清单 + 每轮剩余预算播报（70% 转交付）+ 整份重读去重
  await require('./w1-writer-acceptance').runW1Tests(test);
  // X3：结构化交接单压缩 + 窗口占比触发 + 考卷按钱封顶
  await require('./x3-handover-budget').runX3Tests(test);
  // X4：写手稳健（限频重试与备用模型切换 / 写后轻量语法检查 / 任务与读文件图片输入）
  await require('./x4-writer-resilience').runX4Tests(test);
  await require('./x2-writer-resume').runTests(test);
  // X5（纯 Node 部分）、X6（零碎扫除）、X7（MiniMax 定价 / 确认卡调用次数 / 负责人 MCP）
  await require('./x5-restart-images').runX5NodeTests(test);
  await require('./x6-cleanup').runX6Tests(test);
  await require('./x7-backend-cleanup').runX7Tests(test);
  await require('./x17-unit').runX17Tests(test);
  // X9–X13 专项测试并入 npm test 统一回归
  for (const xFile of ['./x9-leader-picker', './x10-ui-polish', './x11-roundtable-view', './x12-leader-roster', './x13-hud-v5']) {
    await test(`专项套：${xFile}`, async () => {
      const { execFileSync } = require('child_process');
      execFileSync(process.execPath, [path.join(__dirname, xFile + '.js')], { stdio: 'pipe', env: process.env });
    });
  }

  // 还原环境变量
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
