// 第八轮 A4 步（R8-A4）回归测试。全部假适配器/假 CLI/假时钟：
// - 零真实 API / CLI 模型调用；零 .env 读取。
// ③ 适配器层 killProcAndWait 永不 resolve 修复（killCliProcGroup，ref'd 定时器）。
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { killCliProcGroup } = require('../workers/cli-review-common');
const { runIndependentReview, computeReviewTimeoutMs, validateRoundPlan } = require('../project/run');
const { createWorkerRegistry } = require('../workers');
const { createGroupChat } = require('../group-chat');
const { createLeader } = require('../leader');
const { getCopilotAvailability, COPILOT_PROBE_TIMEOUT_MS } = require('../workers/copilot');
const doubao = require('../providers/doubao');
const providersIndex = require('../providers/index');
const http = require('http');

function mkTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// 独立子进程驱动（无 keepalive）：事件循环静默退出只能跨进程观察。
function runChildScript(scriptText, { timeout = 30000 } = {}) {
  const dir = mkTmpDir('my-agent-r8a4-child-');
  const file = path.join(dir, 'child.js');
  fs.writeFileSync(file, scriptText, 'utf8');
  try {
    const stdout = execFileSync(process.execPath, [file], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : -1,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeExecutable(file, body) {
  fs.writeFileSync(file, body, 'utf8');
  fs.chmodSync(file, 0o755);
  return file;
}

// 假 qoderclicn：status 输出已登录，留一个同进程组、stdio ignore 的后台孙进程后退出。
function writeFakeQoderBin(dir) {
  return writeExecutable(
    path.join(dir, 'fake-qoderclicn.js'),
    `#!/usr/bin/env node
const { spawn } = require('child_process');
process.stdout.write(JSON.stringify({ logged_in: true }));
const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
g.unref();
process.exit(0);
`
  );
}

// 假 ACP CLI：应答 initialize / session/new，留同组后台孙进程后退出。
function writeFakeAcpBin(dir) {
  return writeExecutable(
    path.join(dir, 'fake-acp-cli.js'),
    `#!/usr/bin/env node
const { spawn } = require('child_process');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { continue; }
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\\n');
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 's1' } }) + '\\n');
      const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      g.unref();
      setTimeout(() => process.exit(0), 30);
    }
  }
});
`
  );
}

// 假复核 CLI：读完 stdin 输出复核 JSON，留同组后台孙进程后退出。
function writeFakeReviewBin(dir) {
  return writeExecutable(
    path.join(dir, 'fake-review-cli.js'),
    `#!/usr/bin/env node
const { spawn } = require('child_process');
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write('{"verdict":"pass"}');
  const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  g.unref();
  process.exit(0);
});
`
  );
}

async function runRound8a4Tests(test) {
  console.log('\n— 第八轮 A4 步（R8-A4）：复核池/超时/适配器清理/负责人指定复核员 —');

  // ── ③ 适配器层进程组清理：独立脚本（无 keepalive）必须正常 resolve ──

  await test('R8A4-1 ③ Qoder 可用性探测：无 keepalive + 同组后台孙进程，探测必须 resolve（修前静默 exit 0）', async () => {
    const dir = mkTmpDir('my-agent-r8a4-qoder-');
    try {
      const bin = writeFakeQoderBin(dir);
      const r = runChildScript(`
const { getQoderAvailability } = require(${JSON.stringify(path.join(ROOT, 'workers', 'qoder.js'))});
console.log('DRIVER_START');
getQoderAvailability({ binFinder: () => ${JSON.stringify(bin)} })
  .then((res) => { console.log('PROBE_RESOLVED', JSON.stringify(res)); });
`);
      assert.strictEqual(r.status, 0, `驱动应正常退出，stderr=${r.stderr}`);
      assert.ok(r.stdout.includes('PROBE_RESOLVED'), '修复后探测 promise 必须在独立脚本里 resolve');
      assert.ok(r.stdout.includes('"available":true'), '假 CLI 已登录，探测结果应为可用');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('R8A4-2 ③ ACP 登录探测（probeAcpLoginStatus）：无 keepalive + 同组后台孙进程必须 resolve', async () => {
    const dir = mkTmpDir('my-agent-r8a4-acp-');
    try {
      const bin = writeFakeAcpBin(dir);
      const r = runChildScript(`
const { probeAcpLoginStatus } = require(${JSON.stringify(path.join(ROOT, 'workers', 'cli-review-common.js'))});
console.log('DRIVER_START');
probeAcpLoginStatus({ bin: ${JSON.stringify(bin)}, args: [] })
  .then((res) => { console.log('PROBE_RESOLVED', JSON.stringify(res)); });
`);
      assert.strictEqual(r.status, 0, `驱动应正常退出，stderr=${r.stderr}`);
      assert.ok(r.stdout.includes('PROBE_RESOLVED'), 'ACP 探测 promise 必须 resolve');
      assert.ok(r.stdout.includes('"available":true'), 'ACP 握手成功应判可用');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('R8A4-3 ③ CLI 复核 finalize（runCliReviewProcess）：无 keepalive + 同组后台孙进程必须 resolve', async () => {
    const dir = mkTmpDir('my-agent-r8a4-review-');
    try {
      const bin = writeFakeReviewBin(dir);
      const r = runChildScript(`
const { runCliReviewProcess } = require(${JSON.stringify(path.join(ROOT, 'workers', 'cli-review-common.js'))});
console.log('DRIVER_START');
runCliReviewProcess({
  providerId: 'fake',
  bin: ${JSON.stringify(bin)},
  buildArgv: () => [],
  parseOutput: ({ stdout }) => ({ ok: true, text: stdout.trim() }),
  messages: [{ role: 'user', content: 'diff' }],
}).then((res) => { console.log('REVIEW_RESOLVED', JSON.stringify(res)); });
`);
      assert.strictEqual(r.status, 0, `驱动应正常退出，stderr=${r.stderr}`);
      assert.ok(r.stdout.includes('REVIEW_RESOLVED'), '复核 finalize 必须 resolve');
      assert.ok(r.stdout.includes('"ok":true'), '假 CLI 正常输出应判 ok');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('R8A4-4 ③ killCliProcGroup 硬超时保证：进程组永远杀不死也必须在 maxWaitMs 内 resolve', async () => {
    // 用假 child + 桩 process.kill 模拟「组永远存活、信号永远失败」（如 EPERM），
    // 不向任何真实进程发信号。修前 openai 版 hardTimer 被 unref，独立脚本会静默退出。
    const realKill = process.kill;
    const sent = [];
    const fakeChild = {
      pid: 424242,
      exitCode: 0,
      signalCode: null,
      stdin: null,
      once() {},
      removeListener() {},
      kill(sig) {
        sent.push(['child', sig]);
        return true;
      },
    };
    process.kill = (pid, sig) => {
      sent.push([pid, sig]);
      if (sig === 0) return true; // 组永远存活
      const err = new Error('EPERM');
      err.code = 'EPERM';
      throw err; // 组信号永远失败
    };
    try {
      const t0 = Date.now();
      await killCliProcGroup(fakeChild, { graceMs: 60, maxWaitMs: 250 });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 200, `应等到硬超时才 resolve（elapsed=${elapsed}ms）`);
      assert.ok(elapsed < 2000, `必须在 maxWaitMs 附近 resolve，不得挂死（elapsed=${elapsed}ms）`);
      assert.ok(sent.some(([pid, sig]) => pid === -424242 && sig === 'SIGTERM'), '应先 SIGTERM 进程组');
      assert.ok(sent.some(([pid, sig]) => pid === -424242 && sig === 'SIGKILL'), '硬超时应补 SIGKILL');
    } finally {
      process.kill = realKill;
    }
  });
  // ── ② 长 diff 复核超时：按输入长度放宽，硬上限封顶 ──

  await test('R8A4-5 ② computeReviewTimeoutMs：短输入保持基础值，长输入线性放宽，硬上限封顶', async () => {
    assert.strictEqual(computeReviewTimeoutMs(0), 60000, 'API 基础 60s');
    assert.strictEqual(computeReviewTimeoutMs(2000), 60000, '2000 字符内不加时');
    assert.strictEqual(computeReviewTimeoutMs(0, { isCli: true }), 90000, 'CLI 基础 90s');
    assert.strictEqual(computeReviewTimeoutMs(8300), 60000 + 6300 * 6, '8300 字符 API 应为 97.8s');
    assert.strictEqual(computeReviewTimeoutMs(8300, { isCli: true }), 90000 + 6300 * 6, '8300 字符 CLI 应为 127.8s');
    assert.strictEqual(computeReviewTimeoutMs(1e9), 180000, 'API 硬上限 180s');
    assert.strictEqual(computeReviewTimeoutMs(1e9, { isCli: true }), 240000, 'CLI 硬上限 240s');
    assert.strictEqual(computeReviewTimeoutMs(-5), 60000, '非法输入按 0 处理');
    let prev = 0;
    for (const n of [0, 1000, 4000, 8000, 16000, 40000]) {
      const t = computeReviewTimeoutMs(n);
      assert.ok(t >= prev, '超时必须随输入单调不减');
      prev = t;
    }
  });

  await test('R8A4-6 ② 根因回归：延迟随输入增长的假复核器，长 diff 修前撞 60s/90s 固定上限、修后通过', async () => {
    // 假复核器：模拟延迟 = 字符数 × 每字符耗时（对应 bakeoff C6 实测延迟量级），
    // 与 options.timeoutMs（缺省即旧固定上限）比较，零真实等待、零真实调用。
    const makeFake = ({ perCharMs, defaultCap }) => {
      const calls = [];
      return {
        calls,
        async projectChat(messages, options = {}) {
          const chars = messages.reduce((n, m) => n + (m.content || '').length, 0);
          const latencyMs = Math.round(chars * perCharMs);
          const cap = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : defaultCap;
          calls.push({ chars, latencyMs, cap });
          if (latencyMs > cap) {
            return { ok: false, error: 'TIMEOUT', detail: `模拟延迟 ${latencyMs}ms 超过上限 ${cap}ms` };
          }
          return {
            ok: true,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                verdict: 'pass',
                unmetAcceptanceIds: [],
                evidence: [{ acceptanceId: 'A1', file: 'src/a.js', summary: 'ok' }],
                summary: 'ok',
              }),
            },
            actualModel: 'fake-model',
            actualVendor: 'deepseek',
          };
        },
      };
    };

    const workerRegistry = createWorkerRegistry();
    const base = {
      writerProviderId: 'openai',
      acceptance: [{ id: 'A1', text: '功能可用' }],
      testResult: { ran: true, passed: true, exitCode: 0, steps: [] },
      workerRegistry,
      availabilityFn: async () => ({ available: true }),
    };
    const longDiff = { files: [{ path: 'src/a.js', status: 'M', diffText: '+x'.repeat(3904) }] }; // ≈7.8k 字符，同 C6
    const shortDiff = { files: [{ path: 'src/a.js', status: 'M', diffText: '+x'.repeat(200) }] };

    // 1) API 家（deepseek 位）：8ms/char → 长 diff 模拟延迟约 66s，旧 60s 上限必超时
    const api = makeFake({ perCharMs: 8, defaultCap: 60000 });
    const rApi = await runIndependentReview({ ...base, diff: longDiff, getProvider: (id) => (id === 'deepseek' ? api : null) });
    assert.strictEqual(rApi.ok, true, `长 diff API 复核应通过：${JSON.stringify(rApi.attempts || rApi.error)}`);
    assert.strictEqual(rApi.reviewerProviderId, 'deepseek');
    assert.ok(api.calls[0].latencyMs > 60000, '复现前提：模拟延迟须超过旧固定上限');
    assert.ok(api.calls[0].cap > api.calls[0].latencyMs, '修后上限须随输入放宽到延迟之上');
    assert.ok(api.calls[0].cap <= 180000, '不得超过 API 硬上限');

    // 2) CLI 家（qoder 位）：12ms/char → 长 diff 模拟延迟约 100s，旧 90s 上限必超时
    const cli = makeFake({ perCharMs: 12, defaultCap: 90000 });
    const rCli = await runIndependentReview({
      ...base,
      diff: longDiff,
      getProvider: () => null,
      getReviewerProvider: (id) => (id === 'qoder' ? cli : null),
    });
    assert.strictEqual(rCli.ok, true, `长 diff CLI 复核应通过：${JSON.stringify(rCli.attempts || rCli.error)}`);
    assert.strictEqual(rCli.reviewerProviderId, 'qoder');
    assert.ok(cli.calls[0].latencyMs > 90000, '复现前提：模拟延迟须超过旧 CLI 固定上限');
    assert.ok(cli.calls[0].cap > cli.calls[0].latencyMs, '修后 CLI 上限须放宽到延迟之上');
    assert.ok(cli.calls[0].cap <= 240000, '不得超过 CLI 硬上限');

    // 3) 短 diff 不受影响：上限保持基础值，照常通过
    const apiShort = makeFake({ perCharMs: 8, defaultCap: 60000 });
    const rShort = await runIndependentReview({ ...base, diff: shortDiff, getProvider: (id) => (id === 'deepseek' ? apiShort : null) });
    assert.strictEqual(rShort.ok, true);
    assert.strictEqual(apiShort.calls[0].cap, 60000, '短输入不得放宽也不得收紧基础超时');
  });
  // ── ④ Copilot 可用性探测：冷启动超 6s 被误判 UNAVAILABLE ──

  // 假 Copilot ACP CLI：用状态文件计数区分第几次启动（env 白名单不透传自定义变量）。
  function writeFakeCopilotBin(dir, { firstDelayMs = 0, hangFirst = false, authFail = false } = {}) {
    const state = path.join(dir, 'count.txt');
    fs.writeFileSync(state, '0', 'utf8');
    const bin = writeExecutable(
      path.join(dir, 'fake-copilot.js'),
      `#!/usr/bin/env node
const fs = require('fs');
const state = ${JSON.stringify(state)};
const n = Number(fs.readFileSync(state, 'utf8')) + 1;
fs.writeFileSync(state, String(n));
if (${authFail ? 'true' : 'false'}) {
  process.stderr.write('not logged in\\n');
  process.exit(1);
}
if (${hangFirst ? 'true' : 'false'} && n === 1) {
  process.stdin.resume();
  setInterval(() => {}, 1000);
  return;
}
const delay = n === 1 ? ${Number(firstDelayMs) || 0} : 0;
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch (_) { continue; }
    setTimeout(() => {
      if (m.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\\n');
      else if (m.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 's1' } }) + '\\n');
    }, delay);
  }
});
`
    );
    return { bin, state };
  }

  await test('R8A4-7 ④ 默认探测上限容忍冷启动：假 CLI 握手约 6.4s（> 旧 6s 上限）仍判可用', async () => {
    assert.ok(COPILOT_PROBE_TIMEOUT_MS >= 15000, 'Copilot 默认探测上限应显著大于通用 6s');
    const dir = mkTmpDir('my-agent-r8a4-copilot-cold-');
    try {
      // 每条应答延迟 3.2s → initialize + session/new 共约 6.4s，旧 6s 上限必判 null
      const { bin, state } = writeFakeCopilotBin(dir, { firstDelayMs: 3200 });
      const r = await getCopilotAvailability({ binFinder: () => bin });
      assert.strictEqual(r.available, true, `冷启动应被判可用而非 null：${JSON.stringify(r)}`);
      assert.strictEqual(fs.readFileSync(state, 'utf8'), '1', '上限足够时一次探测即可，不必重试');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('R8A4-8 ④ 不确定结果补探一次：首探挂起超时（null）后第二次秒回 → 可用', async () => {
    const dir = mkTmpDir('my-agent-r8a4-copilot-retry-');
    try {
      const { bin, state } = writeFakeCopilotBin(dir, { hangFirst: true });
      // 1500ms 须足够假 CLI 的 node 启动（实测本机可达数百 ms），否则计数竞态
      const r = await getCopilotAvailability({ binFinder: () => bin, timeoutMs: 1500 });
      assert.strictEqual(r.available, true, `补探后应判可用：${JSON.stringify(r)}`);
      assert.strictEqual(fs.readFileSync(state, 'utf8'), '2', 'null 结果应恰好补探一次');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('R8A4-9 ④ 明确结果不重试：未登录（AUTH）与 CLI 不存在都只探一次', async () => {
    const dir = mkTmpDir('my-agent-r8a4-copilot-auth-');
    try {
      const { bin, state } = writeFakeCopilotBin(dir, { authFail: true });
      const r = await getCopilotAvailability({ binFinder: () => bin, timeoutMs: 3000 });
      assert.strictEqual(r.available, false);
      assert.strictEqual(r.error, 'AUTH');
      assert.strictEqual(fs.readFileSync(state, 'utf8'), '1', '明确 false 不得重试');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const rMissing = await getCopilotAvailability({ binFinder: () => null });
    assert.strictEqual(rMissing.available, false);
    assert.strictEqual(rMissing.error, 'CLI_NOT_FOUND');
  });
  // ── ① 豆包入正式复核池：项目路径零 .env 兜底 + hostConfig 注入 + 新池序 ──

  await test('R8A4-10 ① 豆包项目路径：无注入无进程环境变量绝不可用（零 .env 兜底），注入后可用且 key 只进 HTTP', async () => {
    const savedKey = process.env.DOUBAO_API_KEY;
    const savedUrl = process.env.DOUBAO_BASE_URL;
    const savedModel = process.env.DOUBAO_MODEL;
    delete process.env.DOUBAO_API_KEY;
    delete process.env.DOUBAO_BASE_URL;
    delete process.env.DOUBAO_MODEL;
    try {
      // 1) 项目专用可用性绝不触发 .env 兜底
      assert.strictEqual(doubao.getProjectAvailability().available, false, '无注入/无进程环境变量时项目路径不得从 .env 兜底');
      assert.strictEqual((await providersIndex.projectAvailabilityOf('doubao')).available, false);
      assert.strictEqual(doubao.getProjectAvailability({ apiKey: 'injected-doubao-key' }).available, true);
      const noKey = await doubao.projectChat([{ role: 'user', content: 'hi' }], {});
      assert.strictEqual(noKey.ok, false);
      assert.strictEqual(noKey.error, 'NO_KEY');

      // 2) loadHostReviewerConfig 注入豆包配置，且不污染 process.env
      const mockEnv = {
        get: (name) => ({
          DOUBAO_API_KEY: 'SYNTH_DOUBAO_KEY_r8a4',
          DOUBAO_BASE_URL: 'http://127.0.0.1:1/v1/chat/completions',
          DOUBAO_MODEL: 'ep-fake-endpoint',
        }[name] || ''),
      };
      const cfg = providersIndex.loadHostReviewerConfig(mockEnv);
      assert.strictEqual(cfg.doubao.apiKey, 'SYNTH_DOUBAO_KEY_r8a4');
      assert.strictEqual(cfg.doubao.model, 'ep-fake-endpoint');
      assert.strictEqual(process.env.DOUBAO_API_KEY, undefined, 'loadHostReviewerConfig 绝不能污染 process.env');

      // 3) projectChat 用注入 key/url/model 发请求，思考关闭，key 只在 HTTP 头
      const received = [];
      const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          received.push({ auth: req.headers.authorization, body: JSON.parse(body) });
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n');
          res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
          res.end('data: [DONE]\n\n');
        });
      });
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      try {
        const url = `http://127.0.0.1:${srv.address().port}/v1/chat/completions`;
        const r = await doubao.projectChat([{ role: 'user', content: '复核' }], {
          hostConfig: { apiKey: 'SYNTH_DOUBAO_KEY_r8a4', baseUrl: url, model: 'ep-fake-endpoint' },
        });
        assert.strictEqual(r.ok, true, JSON.stringify(r));
        assert.strictEqual(received.length, 1);
        assert.strictEqual(received[0].auth, 'Bearer SYNTH_DOUBAO_KEY_r8a4');
        assert.strictEqual(received[0].body.model, 'ep-fake-endpoint');
        assert.deepStrictEqual(received[0].body.thinking, { type: 'disabled' }, '豆包复核必须显式关闭思考');
        assert.strictEqual(JSON.stringify(received[0].body).includes('tools'), false, '纯文本复核不带工具');
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }

      // 4) 豆包在正式复核池中可被选中（仅豆包就绪时）
      const fakeDoubao = {
        projectChat: async () => ({
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [{ acceptanceId: 'A1', file: 'src/a.js', summary: 'ok' }], summary: 'ok' }),
          },
        }),
      };
      const rPool = await runIndependentReview({
        writerProviderId: 'openai',
        diff: { files: [{ path: 'src/a.js', status: 'M', diffText: '+x' }] },
        acceptance: [{ id: 'A1', text: 'ok' }],
        testResult: { ran: true, passed: true, exitCode: 0, steps: [] },
        workerRegistry: createWorkerRegistry(),
        getProvider: (id) => (id === 'doubao' ? fakeDoubao : null),
        availabilityFn: async (id) => ({ available: id === 'doubao' }),
      });
      assert.strictEqual(rPool.ok, true, JSON.stringify(rPool.attempts || rPool.error));
      assert.strictEqual(rPool.reviewerProviderId, 'doubao');
    } finally {
      if (savedKey !== undefined) process.env.DOUBAO_API_KEY = savedKey;
      if (savedUrl !== undefined) process.env.DOUBAO_BASE_URL = savedUrl;
      if (savedModel !== undefined) process.env.DOUBAO_MODEL = savedModel;
    }
  });

  // ── ⑤ 负责人挑、程序把关：计划可指定复核员，程序校验就绪/异厂/额度，非法回退默认顺序 ──

  const PASS_REVIEW_JSON = JSON.stringify({
    verdict: 'pass',
    unmetAcceptanceIds: [],
    evidence: [{ acceptanceId: 'A1', file: 'src/a.js', summary: 'ok' }],
    summary: 'ok',
  });

  await test('R8A4-11 ⑤ validateRoundPlan：reviewer 规范化（trim/小写/默认理由），池外指定被拒不炸计划', async () => {
    const wr = createWorkerRegistry();
    const base = {
      title: 'r1',
      tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }],
    };
    const opts = { workerRegistry: wr, readyIds: ['openai', 'deepseek'] };

    const okPlan = validateRoundPlan({ ...base, reviewer: { providerId: ' DeepSeek ', selectionReason: ' 长 diff 复核最稳 ' } }, opts);
    assert.strictEqual(okPlan.ok, true, JSON.stringify(okPlan));
    assert.deepStrictEqual(okPlan.plan.reviewerPreference, { providerId: 'deepseek', selectionReason: '长 diff 复核最稳' });
    assert.strictEqual(okPlan.plan.reviewerPreferenceRejected, null);

    const noReason = validateRoundPlan({ ...base, reviewer: { providerId: 'kimi' } }, opts);
    assert.strictEqual(noReason.ok, true);
    assert.deepStrictEqual(noReason.plan.reviewerPreference, { providerId: 'kimi', selectionReason: '负责人指定' });

    for (const bad of ['openai', 'autoclaw', 'gemini', 'nobody', '']) {
      const p = validateRoundPlan({ ...base, reviewer: { providerId: bad } }, opts);
      assert.strictEqual(p.ok, true, `池外指定 ${bad} 不得让整份计划失败`);
      assert.strictEqual(p.plan.reviewerPreference, null);
      assert.ok(p.plan.reviewerPreferenceRejected, `池外指定 ${bad} 必须留痕`);
      assert.strictEqual(p.plan.reviewerPreferenceRejected.providerId, bad || '(空)');
    }
    const nonObj = validateRoundPlan({ ...base, reviewer: 'kimi' }, opts);
    assert.strictEqual(nonObj.ok, true);
    assert.strictEqual(nonObj.plan.reviewerPreference, null);
    assert.ok(nonObj.plan.reviewerPreferenceRejected);

    const none = validateRoundPlan(base, opts);
    assert.strictEqual(none.ok, true);
    assert.strictEqual(none.plan.reviewerPreference, null);
    assert.strictEqual(none.plan.reviewerPreferenceRejected, null);
  });

  await test('R8A4-12 ⑤ runIndependentReview：合法指定置顶；被过滤/运行时失败均回退默认顺序并留痕', async () => {
    const wr = createWorkerRegistry();
    const diff = { files: [{ path: 'src/a.js', status: 'M', diffText: '+x' }] };
    const acceptance = [{ id: 'A1', text: 'ok' }];
    const testResult = { ran: true, passed: true, exitCode: 0, durationMs: 1, steps: [] };
    const mkProv = (id, order, passIds) => ({
      projectChat: async () => {
        order.push(id);
        if (passIds.includes(id)) {
          return { ok: true, message: { role: 'assistant', content: PASS_REVIEW_JSON }, actualModel: 'm', actualVendor: id === 'qoder' ? 'qoder' : id };
        }
        return { ok: false, error: 'HTTP', detail: `${id} fail` };
      },
    });

    // 1) 指定 deepseek → 越过 kimi/qoder/豆包 直接首选
    const order1 = [];
    const r1 = await runIndependentReview({
      writerProviderId: 'openai', diff, acceptance, testResult, workerRegistry: wr,
      getProvider: (id) => (['kimi', 'doubao', 'deepseek'].includes(id) ? mkProv(id, order1, ['deepseek']) : null),
      getReviewerProvider: (id) => mkProv(id, order1, ['deepseek']),
      availabilityFn: async () => ({ available: true }),
      reviewerPreference: { providerId: 'deepseek', selectionReason: '长 diff 最稳' },
    });
    assert.strictEqual(r1.ok, true, JSON.stringify(r1.attempts || r1.error));
    assert.strictEqual(r1.reviewerProviderId, 'deepseek');
    assert.deepStrictEqual(order1, ['deepseek'], '合法指定必须零前置白调');
    assert.strictEqual(r1.attempts.some((a) => a.error === 'REVIEWER_PREFERENCE_REJECTED'), false);

    // 2) 指定 doubao 但被群成员门禁过滤 → 留痕 + 回退默认顺序（qoder 先）
    const order2 = [];
    const r2 = await runIndependentReview({
      writerProviderId: 'openai', diff, acceptance, testResult, workerRegistry: wr,
      spaceMembers: ['openai', 'deepseek'],
      getProvider: (id) => (['kimi', 'doubao', 'deepseek'].includes(id) ? mkProv(id, order2, ['qoder']) : null),
      getReviewerProvider: (id) => mkProv(id, order2, ['qoder']),
      availabilityFn: async () => ({ available: true }),
      reviewerPreference: { providerId: 'doubao', selectionReason: '想试试' },
    });
    assert.strictEqual(r2.ok, true, JSON.stringify(r2.attempts || r2.error));
    assert.strictEqual(r2.reviewerProviderId, 'qoder');
    assert.deepStrictEqual(order2, ['qoder']);
    const rej = r2.attempts.find((a) => a.error === 'REVIEWER_PREFERENCE_REJECTED');
    assert.ok(rej, '被过滤的指定必须留痕');
    assert.strictEqual(rej.providerId, 'doubao');
    assert.strictEqual(rej.calls, 0);

    // 3) 指定 kimi 且通过静态门禁，但运行时失败 → 按默认顺序换下一家
    const order3 = [];
    const r3 = await runIndependentReview({
      writerProviderId: 'openai', diff, acceptance, testResult, workerRegistry: wr,
      getProvider: (id) => (['kimi', 'doubao', 'deepseek'].includes(id) ? mkProv(id, order3, ['qoder']) : null),
      getReviewerProvider: (id) => mkProv(id, order3, ['qoder']),
      availabilityFn: async () => ({ available: true }),
      reviewerPreference: { providerId: 'kimi', selectionReason: '最快' },
    });
    assert.strictEqual(r3.ok, true, JSON.stringify(r3.attempts || r3.error));
    assert.strictEqual(r3.reviewerProviderId, 'qoder');
    assert.deepStrictEqual(order3, ['kimi', 'qoder'], '指定者失败后按默认顺序回退');
    assert.strictEqual(r3.attempts[0].providerId, 'kimi');
    assert.strictEqual(r3.attempts[0].error, 'HTTP');
  });

  await test('R8A4-13 ⑤ 确认卡实算：指定通过→置顶+留痕；未就绪/额度冷却/池外→回退默认顺序+卡上说明', async () => {
    const tmp = mkTmpDir('my-agent-r8a4-pref-');
    const savedDs = process.env.DEEPSEEK_API_KEY;
    const savedKimi = process.env.MOONSHOT_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.MOONSHOT_API_KEY;
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'index.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'process.exit(0);\n');

      const mkLeader = (reviewer, { kimiReady = true, quotaBlocked = false } = {}) => {
        const wr = createWorkerRegistry();
        const fakeWR = {
          ...wr,
          getExecutor(id) {
            if (id !== 'openai') return null;
            return {
              start() {
                const payload = {
                  goal: '检查指定复核员', statusSummary: '正常',
                  acceptance: [{ id: 'A1', text: 'ok' }], testCommand: 'node test.js',
                  roundPlan: {
                    title: 'r1',
                    ...(reviewer ? { reviewer } : {}),
                    tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }],
                  },
                };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              },
            };
          },
        };
        const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
        return createLeader({
          groupChat: gc,
          getProvider: () => null,
          getProviderStatus: async () => [],
          availabilityOf: async () => ({ available: false }),
          projectAvailabilityOf: async (id) => {
            if (id === 'openai' || id === 'deepseek') return { authKind: id === 'openai' ? 'cli' : 'apiKey', available: true };
            if (id === 'kimi') return { authKind: 'apiKey', available: kimiReady };
            return { authKind: 'apiKey', available: false };
          },
          getProjectProviderStatus: async () => [
            { id: 'openai', availability: 'ready' },
            { id: 'deepseek', availability: 'ready' },
            { id: 'kimi', availability: kimiReady ? 'ready' : 'unavailable' },
          ],
          getHostConfigMap: () => ({}),
          workerRegistry: fakeWR,
          quotaService: quotaBlocked
            ? { getCooldownState: () => ({ blocked: true }), getConfirmCardWarnings: () => [] }
            : null,
          backupBaseDir: path.join(tmp, 'bk'),
          lockDir: path.join(tmp, 'lk'),
        });
      };
      const propose = async (leader) => {
        const bf = leader.bindFolder(proj);
        assert.strictEqual(bf.ok, true);
        const d = await leader.propose({ folderId: bf.folder.folderId, text: '检查', maxRounds: 1 });
        assert.strictEqual(d.ok, true, JSON.stringify(d));
        return d.draft;
      };

      // 1) 指定 deepseek 且就绪 → 接受、置顶、确认卡留痕
      const d1 = await propose(mkLeader({ providerId: 'deepseek', selectionReason: '长 diff 复核最稳' }));
      assert.strictEqual(d1.reviewerStatus.preference.accepted, true);
      assert.strictEqual(d1.reviewerStatus.activeReviewer, 'deepseek');
      // X26 文案：确认卡用评审专家并说明优先人选。
      assert.ok(d1.reviewerNotice.includes('优先请 deepseek 评审'), d1.reviewerNotice);
      assert.ok(d1.reviewerNotice.includes('长 diff 复核最稳'));
      assert.ok(d1.reviewerNotice.indexOf('DeepSeek Pro') < d1.reviewerNotice.indexOf('Kimi'), '指定者必须置顶展示');
      assert.deepStrictEqual(d1.roundPlan.reviewerPreference, { providerId: 'deepseek', selectionReason: '长 diff 复核最稳' });

      // 2) 指定 kimi 但未就绪 → 拒绝、回退默认顺序、卡上说明原因
      const d2 = await propose(mkLeader({ providerId: 'kimi', selectionReason: '最快' }, { kimiReady: false }));
      assert.strictEqual(d2.reviewerStatus.preference.accepted, false);
      assert.strictEqual(d2.reviewerStatus.preference.reason, '该复核员未就绪');
      assert.strictEqual(d2.reviewerStatus.activeReviewer, 'deepseek');
      assert.ok(d2.reviewerNotice.includes('原选的评审专家用不了'), d2.reviewerNotice);
      assert.ok(d2.reviewerNotice.includes('会换一家'));

      // 3) 指定 deepseek 但额度冷却中 → 拒绝（此时无任何就绪复核 → 不可用也要留痕）
      const d3 = await propose(mkLeader({ providerId: 'deepseek', selectionReason: '最稳' }, { quotaBlocked: true }));
      assert.strictEqual(d3.reviewerStatus.preference.accepted, false);
      assert.strictEqual(d3.reviewerStatus.preference.reason, '额度冷却期内，暂不可复核');
      assert.ok(d3.reviewerNotice.includes('额度冷却'), d3.reviewerNotice);

      // 4) 指定池外 openai（写手本人）→ 计划校验拒绝，确认卡仍要说明回退
      const d4 = await propose(mkLeader({ providerId: 'openai', selectionReason: '写手复核自己' }));
      assert.strictEqual(d4.roundPlan.reviewerPreference, null);
      assert.ok(d4.roundPlan.reviewerPreferenceRejected);
      assert.strictEqual(d4.reviewerStatus.activeReviewer, 'kimi');
      assert.ok(d4.reviewerNotice.includes('无效'), d4.reviewerNotice);
      assert.ok(d4.reviewerNotice.includes('回退默认顺序'));

      // 5) 未指定 → 默认顺序，preference 为 null
      const d5 = await propose(mkLeader(null));
      assert.strictEqual(d5.reviewerStatus.preference, null);
      assert.strictEqual(d5.reviewerStatus.activeReviewer, 'kimi');
    } finally {
      if (savedDs !== undefined) process.env.DEEPSEEK_API_KEY = savedDs;
      if (savedKimi !== undefined) process.env.MOONSHOT_API_KEY = savedKimi;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

module.exports = { runRound8a4Tests };
if (require.main === module) {
  const { test } = require('node:test');
  runRound8a4Tests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
