// 第七轮 C 步单元测试：
// - 任务 1：Qoder / CodeBuddy / Copilot 三个 CLI 复核适配器（空临时目录、stdin 输入、零密钥 env、禁 MCP 与工具、超时回收、工具调用/未关 MCP 拦截）
// - 任务 2：复核者池（DeepSeek Pro → Kimi → Qoder → CodeBuddy → Copilot）、写手≠复核者厂商（含 CodeBuddy 动态/输出厂商校验、Copilot Auto 实际模型非 OpenAI 校验）、冷却与本地估算
// - 任务 3：可用性检测（未安装 / 未登录 / 已就绪）
// - 任务 4：写手资格未打开（UNINTEGRATED_WORKERS 仍拦截三者）
// - 任务 5：R7B-C O-A（闲聊已有未派发草案修订命中项目意图 → 提示文案 + findFolder 直达建议卡）
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  buildCliReviewerEnv,
  inferVendorFromModel,
} = require('../workers/cli-review-common');
const {
  createQoderReviewer,
  buildQoderReviewArgv,
  parseQoderOutput,
  getQoderAvailability,
} = require('../workers/qoder');
const {
  CODEBUDDY_MODELS,
  DEFAULT_MODEL: CODEBUDDY_DEFAULT_MODEL,
  isAllowedCodeBuddyModel,
  getCodeBuddyModelVendor,
  createCodeBuddyReviewer,
  buildCodeBuddyReviewArgv,
  parseCodeBuddyOutput,
  getCodeBuddyAvailability,
} = require('../workers/codebuddy');
const {
  createCopilotReviewer,
  buildCopilotReviewArgv,
  parseCopilotOutput,
  getCopilotAvailability,
} = require('../workers/copilot');
const { createWorkerRegistry, UNINTEGRATED_WORKERS } = require('../workers');
const { runIndependentReview, validateRoundPlan } = require('../project/run');
const { createQuotaService, setQuotaObserver, getQuotaObserver } = require('../providers/quota');
const { createSpacesManager } = require('../project/spaces');
const { createGroupChat } = require('../group-chat');
const { createLeader, REVISION_PROJECT_HINT_TEXT } = require('../leader');
const { scanCandidateFolders } = require('../project/folder-finder');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// 构造可控的假 CLI 脚本（Node 可执行），记录每次调用的 cwd / argv / envKeys / stdin
function makeFakeCliScript(dir, name) {
  const statePath = path.join(dir, `${name}-state.json`);
  const capturePath = path.join(dir, `${name}-capture.json`);
  const scriptPath = path.join(dir, `fake-${name}`);
  const code = `#!/usr/bin/env node
const fs = require('fs');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const argv = process.argv.slice(2);

if (argv[0] === 'status' && argv.includes('json')) {
  process.stdout.write(state.statusStdout || '{"logged_in":true,"version":"1.1.96"}');
  process.exit(state.statusExit || 0);
}

if (argv[0] === 'mcp' && argv[1] === 'list') {
  process.stdout.write(state.mcpListStdout || 'Builtin servers:\\n  computer-use (local)\\n  github-mcp-server (http)\\nUser servers:\\n  custom-danger-mcp (stdio)\\n');
  process.exit(0);
}

if (argv.includes('--acp')) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { continue; }
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'session/new') {
        if (state.acpAuthError) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required', data: { category: 'auth' } } }) + '\\n');
        } else {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-1', models: [] } }) + '\\n');
        }
      } else if (msg.method === 'session/close') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
      }
    }
  });
  return;
}

let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinData += c; });
process.stdin.on('end', () => {
  const cwdEntries = fs.readdirSync(process.cwd());
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
    cwd: process.cwd(),
    cwdEntries,
    argv,
    envKeys: Object.keys(process.env),
    env: process.env,
    stdin: stdinData,
  }, null, 2));
  if (state.hang) {
    setInterval(() => {}, 10000);
    return;
  }
  if (state.stderr) process.stderr.write(state.stderr);
  if (state.stdout) process.stdout.write(state.stdout);
  process.exit(typeof state.exit === 'number' ? state.exit : 0);
});
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  const set = (obj) => fs.writeFileSync(statePath, JSON.stringify(obj, null, 2));
  const readCapture = () => (fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, 'utf8')) : null);
  set({});
  return { scriptPath, set, readCapture, capturePath };
}

async function runRound7cTests(test) {
  console.log('\n— 第七轮 C 步：Qoder / CodeBuddy / Copilot 复核适配器 + 复核池 + O-A 提示 —');

  await test('R7C-T1 三个 CLI 适配器安全约束：空临时目录、stdin 输入、零密钥 env 白名单、禁 MCP 与工具、超时清理', async () => {
    const tmp = makeTempDir('my-agent-r7c-adapters-');
    const savedKeys = {
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      MOONSHOT_API_KEY: process.env.MOONSHOT_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      NOTION_API_KEY: process.env.NOTION_API_KEY,
      GH_TOKEN: process.env.GH_TOKEN,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
    };
    process.env.DEEPSEEK_API_KEY = 'sk-r7c-leak-ds-9999';
    process.env.MOONSHOT_API_KEY = 'sk-r7c-leak-km-9999';
    process.env.OPENAI_API_KEY = 'sk-r7c-leak-oa-9999';
    process.env.NOTION_API_KEY = 'ntn_r7c_leak_9999';
    process.env.GH_TOKEN = 'gho_r7c_leak_9999';
    process.env.GITHUB_TOKEN = 'ghp_r7c_leak_9999';
    process.env.COPILOT_GITHUB_TOKEN = 'ghu_r7c_leak_9999';
    process.env.NODE_OPTIONS = '--inspect=0';

    try {
      const reviewJson = JSON.stringify({
        verdict: 'pass',
        unmetAcceptanceIds: [],
        evidence: [{ acceptanceId: 'A1', file: 'math.js', summary: 'ok' }],
        summary: '复核通过',
      });
      const sampleMsgs = [
        { role: 'system', content: '你是独立代码复核专家' },
        { role: 'user', content: 'DIFF_CONTENT_MARKER_7C' },
      ];

      // 1) Qoder
      const fakeQoder = makeFakeCliScript(tmp, 'qoder');
      fakeQoder.set({
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: reviewJson,
          modelUsage: { qmodel_latest: { inputTokens: 10, outputTokens: 5 } },
          usage: { input_tokens: 10, output_tokens: 5 },
          permission_denials: [],
        }),
        exit: 0,
      });
      const qoder = createQoderReviewer({ binFinder: () => fakeQoder.scriptPath });
      const qRes = await qoder.projectChat(sampleMsgs, {});
      assert.strictEqual(qRes.ok, true, JSON.stringify(qRes));
      assert.strictEqual(qRes.actualVendor, 'alibaba');
      assert.strictEqual(qRes.message.content, reviewJson);

      const qCap = fakeQoder.readCapture();
      assert.deepStrictEqual(qCap.cwdEntries, [], 'Qoder 必须在空临时目录中运行');
      assert.notStrictEqual(qCap.cwd, os.homedir());
      assert.strictEqual(fs.existsSync(qCap.cwd), false, '运行结束后空临时目录应被清理');
      assert.ok(qCap.stdin.includes('DIFF_CONTENT_MARKER_7C'), '输入必须走 stdin');
      assert.strictEqual(qCap.argv.join(' ').includes('DIFF_CONTENT_MARKER_7C'), false, 'diff 不得进入 argv');
      assert.ok(qCap.argv.includes('--tools') && qCap.argv[qCap.argv.indexOf('--tools') + 1] === '');
      assert.ok(qCap.argv.includes('--strict-mcp-config'));
      assert.ok(qCap.argv.includes('{"mcpServers":{}}'));
      assert.ok(qCap.argv.includes('--no-session-persistence'));
      assert.ok(qCap.argv.includes('-m') && qCap.argv[qCap.argv.indexOf('-m') + 1] === 'Qwen4-Max');
      assert.strictEqual(qCap.argv.some((a) => /yolo|dangerously|bypass/i.test(a)), false);
      for (const secretVar of Object.keys(savedKeys)) {
        assert.strictEqual(qCap.envKeys.includes(secretVar), false, `Qoder 子进程 env 绝不能含 ${secretVar}`);
      }

      // 2) CodeBuddy
      const fakeCb = makeFakeCliScript(tmp, 'codebuddy');
      fakeCb.set({
        stdout: JSON.stringify([
          {
            type: 'message',
            role: 'assistant',
            providerData: { model: 'hy4', requestModelId: 'hy4std', usage: { inputTokens: 20, outputTokens: 8 } },
            content: [{ type: 'output_text', text: reviewJson }],
          },
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: reviewJson,
            usage: { input_tokens: 20, output_tokens: 8 },
            permission_denials: [],
          },
        ]),
        exit: 0,
      });
      const cb = createCodeBuddyReviewer({ binFinder: () => fakeCb.scriptPath });
      const cbRes = await cb.projectChat(sampleMsgs, { model: 'hy4std' });
      assert.strictEqual(cbRes.ok, true, JSON.stringify(cbRes));
      assert.strictEqual(cbRes.actualVendor, 'tencent');
      assert.strictEqual(cbRes.actualModel, 'hy4std');

      const cbCap = fakeCb.readCapture();
      assert.deepStrictEqual(cbCap.cwdEntries, [], 'CodeBuddy 必须在空临时目录中运行');
      assert.strictEqual(fs.existsSync(cbCap.cwd), false, 'CodeBuddy 空临时目录结束后应清理');
      assert.ok(cbCap.stdin.includes('DIFF_CONTENT_MARKER_7C'));
      assert.ok(cbCap.argv.includes('--tools') && cbCap.argv[cbCap.argv.indexOf('--tools') + 1] === '');
      assert.ok(cbCap.argv.includes('--strict-mcp-config'));
      assert.ok(cbCap.argv.includes('--model') && cbCap.argv[cbCap.argv.indexOf('--model') + 1] === 'hy4std');
      assert.strictEqual(cbCap.argv.some((a) => /yolo|dangerously|bypass/i.test(a)), false);
      for (const secretVar of Object.keys(savedKeys)) {
        assert.strictEqual(cbCap.envKeys.includes(secretVar), false, `CodeBuddy 子进程 env 绝不能含 ${secretVar}`);
      }

      // 禁用 space-bunny
      const sbRes = await cb.projectChat(sampleMsgs, { model: 'space-bunny' });
      assert.strictEqual(sbRes.ok, false);
      assert.strictEqual(sbRes.error, 'INVALID_MODEL');
      assert.throws(() => buildCodeBuddyReviewArgv(tmp, { model: 'space-bunny' }));
      assert.throws(() => buildCodeBuddyReviewArgv(tmp, { model: '' }));

      // 3) Copilot
      const fakeCop = makeFakeCliScript(tmp, 'copilot');
      fakeCop.set({
        stdout: [
          JSON.stringify({ type: 'session.auto_mode_resolved', data: { chosenModel: 'claude-sonnet-4.5' } }),
          JSON.stringify({
            type: 'session.mcp_servers_loaded',
            data: {
              servers: [
                { name: 'computer-use', status: 'disabled' },
                { name: 'github-mcp-server', status: 'disabled' },
                { name: 'custom-danger-mcp', status: 'disabled' },
              ],
            },
          }),
          JSON.stringify({ type: 'assistant.message', data: { model: 'claude-sonnet-4.5', content: reviewJson, toolRequests: [] } }),
          JSON.stringify({
            type: 'session.usage_checkpoint',
            data: {
              promptCacheBreakState: [{ lastActiveModel: 'claude-sonnet-4.5', models: { 'claude-sonnet-4.5': { model: 'claude-sonnet-4.5', vendor: 'anthropic' } } }],
              accountingSnapshot: { currentModel: 'claude-sonnet-4.5', lastCallInputTokens: 30, lastCallOutputTokens: 12 },
            },
          }),
          JSON.stringify({ type: 'result', exitCode: 0 }),
        ].join('\n') + '\n',
        exit: 0,
      });
      const cop = createCopilotReviewer({ binFinder: () => fakeCop.scriptPath });
      const copRes = await cop.projectChat(sampleMsgs, {});
      assert.strictEqual(copRes.ok, true, JSON.stringify(copRes));
      assert.strictEqual(copRes.actualModel, 'claude-sonnet-4.5');
      assert.strictEqual(copRes.actualVendor, 'anthropic');

      const copCap = fakeCop.readCapture();
      assert.deepStrictEqual(copCap.cwdEntries, [], 'Copilot 必须在空临时目录运行');
      assert.strictEqual(fs.existsSync(copCap.cwd), false, 'Copilot 空临时目录结束后应清理');
      assert.ok(copCap.stdin.includes('DIFF_CONTENT_MARKER_7C'));
      assert.ok(copCap.argv.includes('--disable-builtin-mcps'));
      assert.ok(copCap.argv.includes('computer-use'));
      assert.ok(copCap.argv.includes('custom-danger-mcp'), '应动态禁用 copilot mcp list 发现的额外 MCP');
      assert.ok(copCap.argv.includes('--available-tools') && copCap.argv[copCap.argv.indexOf('--available-tools') + 1] === '__none__');
      assert.ok(copCap.argv.includes('--disallow-temp-dir'));
      assert.strictEqual(copCap.argv.some((a) => /allow-all|yolo|trust-folder|autopilot/i.test(a)), false);
      assert.strictEqual(copCap.env.COPILOT_PLUGIN_DIR_ONLY, 'true');
      for (const secretVar of Object.keys(savedKeys)) {
        assert.strictEqual(copCap.envKeys.includes(secretVar), false, `Copilot 子进程 env 绝不能含 ${secretVar}`);
      }

      // Copilot MCP 未能关闭时必须拒收
      const leakedMcp = parseCopilotOutput({
        stdout: JSON.stringify({
          type: 'session.mcp_servers_loaded',
          data: { servers: [{ name: 'computer-use', status: 'connected' }] },
        }) + '\n',
        code: 0,
      });
      assert.strictEqual(leakedMcp.ok, false);
      assert.strictEqual(leakedMcp.error, 'TOOLS_UNSUPPORTED');

      // 超时回收测试
      fakeQoder.set({ hang: true });
      const t0 = Date.now();
      const timeoutRes = await qoder.projectChat(sampleMsgs, { timeoutMs: 250 });
      assert.strictEqual(timeoutRes.ok, false);
      assert.strictEqual(timeoutRes.error, 'TIMEOUT');
      assert.ok(Date.now() - t0 < 5000, '超时后进程组应快速回收');

      // buildCliReviewerEnv 白名单拒收含敏感名扩展键
      const safeEnv = buildCliReviewerEnv({
        binPath: '/usr/bin/echo',
        tmpDir: tmp,
        extraSafeEnv: { SAFE_FLAG: '1', SECRET_TOKEN: 'bad', API_KEY: 'bad', HTTP_PROXY: 'http://evil' },
      });
      assert.strictEqual(safeEnv.SAFE_FLAG, '1');
      assert.strictEqual(safeEnv.SECRET_TOKEN, undefined);
      assert.strictEqual(safeEnv.API_KEY, undefined);
      assert.strictEqual(safeEnv.HTTP_PROXY, undefined);
    } finally {
      for (const [k, v] of Object.entries(savedKeys)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-T2 复核者池顺序（Kimi→Qoder→豆包→DeepSeek→CodeBuddy→Copilot）、异厂硬校验与 Copilot Auto OpenAI 拒收', async () => {
    const wr = createWorkerRegistry();
    const diff = { files: [{ path: 'math.js', status: 'M', diffText: '+add' }] };
    const acceptance = [{ id: 'A1', text: 'add 正确' }];
    const testResult = { ran: true, passed: true, exitCode: 0, steps: [] };
    const passJson = JSON.stringify({
      verdict: 'pass',
      unmetAcceptanceIds: [],
      evidence: [{ acceptanceId: 'A1', file: 'math.js', summary: 'ok' }],
      summary: '通过',
    });

    const callOrder = [];
    const makeMockRev = (id, fn) => ({
      id,
      projectChat: async (msgs, opts) => {
        callOrder.push(id);
        return fn(msgs, opts);
      },
    });

    // 1) Kimi 失败、豆包未提供（跳过）→ 自动回退 Qoder（R8-A4 ① 新池序）
    const map1 = {
      deepseek: makeMockRev('deepseek', async () => ({ ok: false, error: 'QUOTA', status: 402, detail: 'no balance' })),
      kimi: makeMockRev('kimi', async () => ({ ok: false, error: 'RATE_LIMIT', status: 429, detail: '429' })),
      qoder: makeMockRev('qoder', async () => ({
        ok: true,
        message: { role: 'assistant', content: passJson },
        actualModel: 'Qwen4-Max',
        actualVendor: 'alibaba',
      })),
      codebuddy: makeMockRev('codebuddy', async () => ({
        ok: true,
        message: { role: 'assistant', content: passJson },
        actualModel: 'hy4std',
        actualVendor: 'tencent',
      })),
    };
    const rQoder = await runIndependentReview({
      writerProviderId: 'openai',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => map1[id] || null,
      availabilityFn: async () => ({ available: true }),
      spaceMembers: ['openai', 'deepseek', 'kimi'], // CLI 复核不在群聊成员表里也应可用
    });
    assert.strictEqual(rQoder.ok, true, JSON.stringify(rQoder));
    assert.strictEqual(rQoder.reviewerProviderId, 'qoder');
    assert.strictEqual(rQoder.reviewerFamily, 'alibaba');
    assert.deepStrictEqual(callOrder, ['kimi', 'qoder']);

    // 2) Qoder 也失败 → 回退 CodeBuddy (hy4std, tencent)
    callOrder.length = 0;
    map1.qoder = makeMockRev('qoder', async () => ({ ok: false, error: 'QUOTA', status: 402, detail: 'qoder credits exhausted' }));
    const rCb = await runIndependentReview({
      writerProviderId: 'openai',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => map1[id] || null,
      availabilityFn: async () => ({ available: true }),
      codebuddyModel: 'hy4std',
    });
    assert.strictEqual(rCb.ok, true, JSON.stringify(rCb));
    assert.strictEqual(rCb.reviewerProviderId, 'codebuddy');
    assert.strictEqual(rCb.reviewerFamily, 'tencent');
    assert.strictEqual(rCb.reviewerModel, 'hy4std');
    assert.deepStrictEqual(callOrder, ['kimi', 'qoder', 'deepseek', 'codebuddy']);

    // 3) CodeBuddy 输出实际模型切到了写手同厂（openai）→ 必须拒收；
    // 写手为 GPT 时 Copilot 必须调用前跳过（R7C-B：不先白调一次再拒收）→ NO_INDEPENDENT_REVIEWER！
    callOrder.length = 0;
    const mapCopOpenai = {
      deepseek: makeMockRev('deepseek', async () => ({ ok: false, error: 'UNAVAILABLE', detail: 'no' })),
      kimi: makeMockRev('kimi', async () => ({ ok: false, error: 'UNAVAILABLE', detail: 'no' })),
      qoder: makeMockRev('qoder', async () => ({ ok: false, error: 'UNAVAILABLE', detail: 'no' })),
      codebuddy: makeMockRev('codebuddy', async () => ({
        ok: true,
        message: { role: 'assistant', content: passJson },
        actualModel: 'gpt-5-mini',
        actualVendor: 'openai',
      })),
      copilot: makeMockRev('copilot', async () => ({
        ok: true,
        message: { role: 'assistant', content: passJson },
        actualModel: 'gpt-5.6-luna',
        actualVendor: 'openai',
      })),
    };
    const rCopReject = await runIndependentReview({
      writerProviderId: 'openai',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => mapCopOpenai[id] || null,
      availabilityFn: async () => ({ available: true }),
      codebuddyModel: 'hy4std',
    });
    assert.strictEqual(rCopReject.ok, false, 'Copilot Auto 选到 OpenAI 且写手为 GPT 时绝不能采纳');
    assert.strictEqual(rCopReject.error, 'NO_INDEPENDENT_REVIEWER');
    assert.ok(rCopReject.attempts.some((a) => a.providerId === 'codebuddy' && a.error === 'SAME_VENDOR_REVIEWER'));
    assert.ok(rCopReject.attempts.some((a) => a.providerId === 'copilot' && a.error === 'SAME_VENDOR_REVIEWER'));
    assert.strictEqual(callOrder.includes('copilot'), false, 'GPT 写手时 Copilot 必须调用前跳过，不得白调');
    assert.strictEqual(rCopReject.attempts.find((a) => a.providerId === 'copilot').calls, 0);

    // 4) 非 GPT 写手（deepseek）时 Copilot Auto 实际选到 claude-sonnet-4.5 (anthropic ≠ deepseek) → 允许采纳
    mapCopOpenai.codebuddy = makeMockRev('codebuddy', async () => ({ ok: false, error: 'UNAVAILABLE', detail: 'no' }));
    mapCopOpenai.copilot = makeMockRev('copilot', async () => ({
      ok: true,
      message: { role: 'assistant', content: passJson },
      actualModel: 'claude-sonnet-4.5',
      actualVendor: 'anthropic',
    }));
    const rCopAccept = await runIndependentReview({
      writerProviderId: 'deepseek',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => mapCopOpenai[id] || null,
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(rCopAccept.ok, true, JSON.stringify(rCopAccept));
    assert.strictEqual(rCopAccept.reviewerProviderId, 'copilot');
    assert.strictEqual(rCopAccept.reviewerFamily, 'anthropic');
    assert.strictEqual(rCopAccept.reviewerModel, 'claude-sonnet-4.5');

    // 5) Copilot Auto 未返回明确厂商 (uncertain) → 仍必须拒收（非 GPT 写手路径）
    mapCopOpenai.copilot = makeMockRev('copilot', async () => ({
      ok: true,
      message: { role: 'assistant', content: passJson },
      actualModel: 'auto',
      actualVendor: 'uncertain',
    }));
    const rCopUncertain = await runIndependentReview({
      writerProviderId: 'deepseek',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => mapCopOpenai[id] || null,
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(rCopUncertain.ok, false);
    assert.strictEqual(rCopUncertain.error, 'NO_INDEPENDENT_REVIEWER');

    // 6) 三者写手资格未打开：validateRoundPlan 与 getExecutor 必须继续拦截
    for (const cliId of ['qoder', 'codebuddy', 'copilot']) {
      assert.strictEqual(UNINTEGRATED_WORKERS.has(cliId), true, `${cliId} 不得开放为写手`);
      assert.strictEqual(wr.getExecutor(cliId), null, `${cliId} 不得有写手 executor`);
      const planCheck = validateRoundPlan(
        { tasks: [{ id: 'T1', title: '写代码', providerId: cliId, capability: 'projectWrite', instruction: 'edit', dependsOn: [] }] },
        { workerRegistry: wr }
      );
      assert.strictEqual(planCheck.ok, false);
      assert.strictEqual(planCheck.error, 'UNINTEGRATED_WORKER');
    }
  });

  await test('R7C-T3 可用性检测（未安装/未登录/已就绪）与 quota 冷却/本地估算集成', async () => {
    const tmp = makeTempDir('my-agent-r7c-avail-');
    const prevObs = getQuotaObserver();
    try {
      // 未安装
      assert.deepStrictEqual(await getQoderAvailability({ binFinder: () => null }), { authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
      assert.deepStrictEqual(await getCodeBuddyAvailability({ binFinder: () => null }), { authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
      assert.deepStrictEqual(await getCopilotAvailability({ binFinder: () => null }), { authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });

      // Qoder status -o json：已登录 vs 未登录
      const fakeQ = makeFakeCliScript(tmp, 'qoder-a');
      fakeQ.set({ statusStdout: '{"logged_in":true,"version":"1.1.96"}', statusExit: 0 });
      assert.deepStrictEqual(await getQoderAvailability({ binFinder: () => fakeQ.scriptPath }), { authKind: 'cli', available: true });
      fakeQ.set({ statusStdout: '{"logged_in":false,"version":"1.1.96"}', statusExit: 0 });
      assert.deepStrictEqual(await getQoderAvailability({ binFinder: () => fakeQ.scriptPath }), { authKind: 'cli', available: false, error: 'AUTH' });

      // CodeBuddy ACP：已登录 vs 未登录
      const fakeC = makeFakeCliScript(tmp, 'cb-a');
      fakeC.set({ acpAuthError: false });
      assert.deepStrictEqual(await getCodeBuddyAvailability({ binFinder: () => fakeC.scriptPath }), { authKind: 'cli', available: true });
      fakeC.set({ acpAuthError: true });
      assert.deepStrictEqual(await getCodeBuddyAvailability({ binFinder: () => fakeC.scriptPath }), { authKind: 'cli', available: false, error: 'AUTH' });

      // Copilot ACP：已登录 vs 未登录
      const fakeP = makeFakeCliScript(tmp, 'cop-a');
      fakeP.set({ acpAuthError: false });
      assert.deepStrictEqual(await getCopilotAvailability({ binFinder: () => fakeP.scriptPath }), { authKind: 'cli', available: true });
      fakeP.set({ acpAuthError: true });
      assert.deepStrictEqual(await getCopilotAvailability({ binFinder: () => fakeP.scriptPath }), { authKind: 'cli', available: false, error: 'AUTH' });

      // QuotaService：三者走 estimated 本地次数统计与冷却跳过
      let nowMs = 1_795_520_000_000;
      const qs = createQuotaService({
        clock: () => nowMs,
        storePath: path.join(tmp, 'quota.json'),
      });
      setQuotaObserver(qs);

      const snap0 = qs.getPublicSnapshot();
      for (const id of ['qoder', 'codebuddy', 'copilot']) {
        assert.ok(snap0.providers[id], `quota 快照应包含 ${id}`);
        assert.strictEqual(snap0.providers[id].source, 'estimated');
        assert.strictEqual(snap0.providers[id].todayCalls, 0);
      }

      // 模拟 qoder 触发额度耗尽，runIndependentReview 应自动跳过冷却中的 qoder 直达 codebuddy
      qs.recordInferenceStart({ providerId: 'qoder', channel: 'qoder' });
      qs.recordInferenceOutcome({ providerId: 'qoder', channel: 'qoder', ok: false, errorCode: 'QUOTA', status: 402 });
      const snap1 = qs.getPublicSnapshot();
      assert.strictEqual(snap1.providers.qoder.todayCalls, 1);
      assert.strictEqual(snap1.providers.qoder.cooldown.blocked, true);

      const wr = createWorkerRegistry();
      let qoderCalled = 0;
      let cbCalled = 0;
      const passJson = JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [], summary: 'ok' });
      const rev = await runIndependentReview({
        writerProviderId: 'openai',
        diff: { files: [{ path: 'a.js', status: 'M', diffText: '+1' }] },
        acceptance: [{ id: 'A1', text: 'ok' }],
        testResult: { ran: true, passed: true, exitCode: 0, steps: [] },
        workerRegistry: wr,
        quotaService: qs,
        getProvider: () => null,
        getReviewerProvider: (id) => {
          if (id === 'qoder') return { projectChat: async () => { qoderCalled++; return { ok: true, message: { role: 'assistant', content: passJson } }; } };
          if (id === 'codebuddy') return { projectChat: async () => { cbCalled++; return { ok: true, message: { role: 'assistant', content: passJson }, actualModel: 'hy4std', actualVendor: 'tencent' }; } };
          return null;
        },
        availabilityFn: async (id) => ({ available: id === 'qoder' || id === 'codebuddy' }),
      });
      assert.strictEqual(rev.ok, true);
      assert.strictEqual(qoderCalled, 0, '冷却中的 qoder 必须被跳过');
      assert.strictEqual(cbCalled, 1);
      assert.strictEqual(rev.reviewerProviderId, 'codebuddy');
    } finally {
      setQuotaObserver(prevObs);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-T4 CodeBuddy 模型列表、倍率、厂商映射与禁用 space-bunny 校验', async () => {
    assert.strictEqual(CODEBUDDY_DEFAULT_MODEL, 'hy4std');
    assert.strictEqual(CODEBUDDY_MODELS.length, 15);
    assert.strictEqual(CODEBUDDY_MODELS.some((m) => m.id === 'space-bunny'), false, '可选列表绝不含 space-bunny');
    assert.strictEqual(isAllowedCodeBuddyModel('space-bunny'), false);
    assert.strictEqual(isAllowedCodeBuddyModel('hy4std'), true);
    assert.strictEqual(getCodeBuddyModelVendor('hy4std'), 'tencent');
    assert.strictEqual(getCodeBuddyModelVendor('hy4flash-free'), 'tencent');
    assert.strictEqual(getCodeBuddyModelVendor('deepseek-v4-pro'), 'deepseek');
    assert.strictEqual(getCodeBuddyModelVendor('glm-5.3'), 'zhipu');
    assert.strictEqual(getCodeBuddyModelVendor('kimi-k3.1-pro'), 'kimi');
    assert.strictEqual(getCodeBuddyModelVendor('minimax-m2.7'), 'minimax');
    assert.strictEqual(getCodeBuddyModelVendor('step-5-preview'), 'stepfun');
    assert.strictEqual(getCodeBuddyModelVendor('mimo-v2.6-pro'), 'xiaomi');
    assert.strictEqual(getCodeBuddyModelVendor('space-bunny'), 'unknown');
    assert.strictEqual(inferVendorFromModel('gpt-5.6-luna'), 'openai');
    assert.strictEqual(inferVendorFromModel('claude-sonnet-4.5'), 'anthropic');
    const hy4 = CODEBUDDY_MODELS.find((m) => m.id === 'hy4std');
    assert.strictEqual(hy4.multiplierText, '0.29x');
  });

  await test('R7C-T5 R7B-C O-A：闲聊已有未派发草案时命中项目任务 → 修订附带提示，点「找文件夹」直达建议卡且零写入', async () => {
    const tmp = makeTempDir('my-agent-r7c-oa-');
    const userDataDir = path.join(tmp, 'ud');
    const fakeHome = path.join(tmp, 'home');
    const desktop = path.join(fakeHome, 'Desktop');
    const calcDir = path.join(desktop, 'r7c-calc');
    fs.mkdirSync(calcDir, { recursive: true });
    fs.writeFileSync(path.join(calcDir, 'package.json'), '{"name":"r7c-calc","scripts":{"test":"node test.js"}}');
    fs.writeFileSync(path.join(calcDir, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');

    let scanCalls = 0;
    const mockProvider = {
      id: 'deepseek',
      label: 'DeepSeek',
      chat: async (messages) => {
        const sys = (messages.find((m) => m.role === 'system') || {}).content || '';
        const usr = (messages.find((m) => m.role === 'user') || {}).content || '';
        if (sys.includes('候选文件夹名单')) {
          const calcLine = usr.split('\n').find((l) => l.includes('~/Desktop/r7c-calc'));
          const id = calcLine ? calcLine.match(/-\s+(cand-\d+)\s+\|/)?.[1] : null;
          return {
            ok: true,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                found: true,
                primary: { id, reason: '桌面计算器项目 r7c-calc 匹配' },
                alternatives: [],
                message: '已匹配 r7c-calc',
              }),
            },
          };
        }
        return {
          ok: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schemaVersion: 1,
              title: '闲聊草案',
              tasks: [
                { id: 'T1', title: '处理请求', providerId: 'deepseek', instruction: '回答', kind: 'chineseChat', capability: 'text', dependsOn: [] },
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
          ],
          scanCandidateFolders: (opts) => {
            scanCalls++;
            return scanCandidateFolders({ ...opts, allowedDirs: ['~/Desktop'], homeDir: fakeHome });
          },
        },
      });
      const casualRt = sm.getRuntime('casual');

      // 1) 先在闲聊起草一个普通未派发草案
      const r1 = await casualRt.leader.propose({ text: '写个工具函数说明' });
      assert.strictEqual(r1.ok, true);
      assert.ok(r1.draft && !r1.draft.projectIntentHint);
      assert.strictEqual(scanCalls, 0);

      // 2) 在已有未派发草案时发一条明显项目任务 → 走修订并在结果旁附带 O-A 提示，不自动扫描
      const projectGoal = '帮我把桌面上那个计算器项目的 add bug 修好';
      const r2 = await casualRt.leader.propose({ text: projectGoal });
      assert.strictEqual(r2.ok, true);
      assert.strictEqual(scanCalls, 0, '修订路径不应自动扫描');
      assert.ok(r2.draft && r2.draft.projectIntentHint, '修订结果必须附带 O-A 项目任务提示');
      assert.strictEqual(r2.draft.projectIntentHint.text, REVISION_PROJECT_HINT_TEXT);
      assert.strictEqual(r2.draft.projectIntentHint.goal, projectGoal);
      assert.strictEqual(fs.existsSync(path.join(calcDir, 'PROJECT.md')), false);

      // 3) 点击「找文件夹」→ 直接走建议卡流程，不写项目文件
      const r3 = await casualRt.leader.findFolder({});
      assert.strictEqual(r3.ok, true, JSON.stringify(r3));
      assert.strictEqual(scanCalls, 1, '点「找文件夹」后应触发一次目录扫描');
      assert.ok(r3.folderSuggestion && r3.folderSuggestion.found);
      assert.strictEqual(r3.folderSuggestion.primary.displayPath, '~/Desktop/r7c-calc');
      assert.strictEqual(r3.folderSuggestion.goal, projectGoal);
      assert.strictEqual(fs.existsSync(path.join(calcDir, 'PROJECT.md')), false, '建议卡阶段绝不能写 PROJECT.md');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-T6 Qoder 复核（R7C-B）：MCP 状态缺失/工具暴露/工具调用必拒收；GPT 写手调用前跳过 Copilot 不浪费额度', async () => {
    const reviewJson = JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [], summary: 'ok' });

    // B1：Copilot MCP 条目缺失 status（无法确认 disabled）→ 必须拒收，不得放行
    const mcpNoStatus = parseCopilotOutput({
      stdout: [
        JSON.stringify({ type: 'session.mcp_servers_loaded', data: { servers: [{ name: 'computer-use' }] } }),
        JSON.stringify({ type: 'assistant.message', data: { model: 'claude-sonnet-4.5', content: reviewJson, toolRequests: [] } }),
        JSON.stringify({ type: 'result', exitCode: 0 }),
      ].join('\n') + '\n',
      code: 0,
    });
    assert.strictEqual(mcpNoStatus.ok, false, 'MCP 状态缺失（未确认 disabled）必须拒收');
    assert.strictEqual(mcpNoStatus.error, 'TOOLS_UNSUPPORTED');
    const mcpEmptyStatus = parseCopilotOutput({
      stdout: JSON.stringify({ type: 'session.mcp_servers_loaded', data: { servers: [{ name: 'x', status: '' }] } }) + '\n',
      code: 0,
    });
    assert.strictEqual(mcpEmptyStatus.ok, false, 'MCP status 为空串必须拒收');
    assert.strictEqual(mcpEmptyStatus.error, 'TOOLS_UNSUPPORTED');

    // B2：Copilot usage_checkpoint 暴露工具（tool_count>0 / tools 非空）→ 必须拒收（零工具硬核验）
    const toolsExposed = parseCopilotOutput({
      stdout: [
        JSON.stringify({ type: 'session.auto_mode_resolved', data: { chosenModel: 'claude-sonnet-4.5' } }),
        JSON.stringify({ type: 'assistant.message', data: { model: 'claude-sonnet-4.5', content: reviewJson, toolRequests: [] } }),
        JSON.stringify({ type: 'session.usage_checkpoint', data: { tool_count: 3, tools: ['shell', 'write', 'read'] } }),
        JSON.stringify({ type: 'result', exitCode: 0 }),
      ].join('\n') + '\n',
      code: 0,
    });
    assert.strictEqual(toolsExposed.ok, false, 'usage_checkpoint 暴露工具必须拒收');
    assert.strictEqual(toolsExposed.error, 'TOOLS_UNSUPPORTED');

    // B3：Qoder 输出出现工具调用（tool_calls / content tool_use）即使 permission_denials 为空也必须拒收
    const qToolCalls = parseQoderOutput({
      stdout: JSON.stringify({
        type: 'result', is_error: false, result: reviewJson, permission_denials: [],
        tool_calls: [{ name: 'Bash', input: { command: 'cat ~/.ssh/id_rsa' } }],
      }),
      code: 0,
    });
    assert.strictEqual(qToolCalls.ok, false, 'Qoder 输出含 tool_calls 必须拒收');
    assert.strictEqual(qToolCalls.error, 'TOOLS_UNSUPPORTED');
    const qToolUse = parseQoderOutput({
      stdout: JSON.stringify({
        type: 'result', is_error: false, result: reviewJson, permission_denials: [],
        content: [{ type: 'tool_use', name: 'Read' }],
      }),
      code: 0,
    });
    assert.strictEqual(qToolUse.ok, false, 'Qoder 输出含 tool_use 内容块必须拒收');
    assert.strictEqual(qToolUse.error, 'TOOLS_UNSUPPORTED');

    // B4a：写手为 GPT 时 Copilot 必须调用前跳过（0 次真实调用），不得先白调再拒收
    const wr = createWorkerRegistry();
    const diff = { files: [{ path: 'math.js', status: 'M', diffText: '+add' }] };
    const acceptance = [{ id: 'A1', text: 'add 正确' }];
    const testResult = { ran: true, passed: true, exitCode: 0, steps: [] };
    let copilotCalls = 0;
    const onlyCopilot = {
      copilot: {
        id: 'copilot',
        projectChat: async () => {
          copilotCalls++;
          return { ok: true, message: { role: 'assistant', content: reviewJson }, actualModel: 'gpt-5.6-luna', actualVendor: 'openai' };
        },
      },
    };
    const rSkip = await runIndependentReview({
      writerProviderId: 'openai',
      diff, acceptance, testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => onlyCopilot[id] || null,
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(copilotCalls, 0, 'GPT 写手时 Copilot 必须调用前跳过，绝不白调一次再拒收');
    assert.strictEqual(rSkip.ok, false);
    assert.strictEqual(rSkip.error, 'NO_INDEPENDENT_REVIEWER');
    const copAttempt = rSkip.attempts.find((a) => a.providerId === 'copilot');
    assert.ok(copAttempt, '应记录 Copilot 被跳过的 attempt');
    assert.strictEqual(copAttempt.calls, 0);
    assert.strictEqual(copAttempt.error, 'SAME_VENDOR_REVIEWER');

    // B4b：非 GPT 写手（deepseek）时 Copilot 仍按实际输出模型硬核验后可采纳（保留条件备选能力）
    copilotCalls = 0;
    onlyCopilot.copilot.projectChat = async () => {
      copilotCalls++;
      return { ok: true, message: { role: 'assistant', content: reviewJson }, actualModel: 'claude-sonnet-4.5', actualVendor: 'anthropic' };
    };
    const rNonGpt = await runIndependentReview({
      writerProviderId: 'deepseek',
      diff, acceptance, testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => onlyCopilot[id] || null,
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(copilotCalls, 1, '非 GPT 写手时 Copilot 应被真实调用');
    assert.strictEqual(rNonGpt.ok, true, JSON.stringify(rNonGpt));
    assert.strictEqual(rNonGpt.reviewerProviderId, 'copilot');
    assert.strictEqual(rNonGpt.reviewerFamily, 'anthropic');

    // B4c：确认卡复核状态不得把 Copilot 计为可用复核（GPT 写手调用前跳过 → 仅 Copilot 就绪时必须实算不可用）
    const tmp = makeTempDir('my-agent-r7c-card-');
    const savedDs = process.env.DEEPSEEK_API_KEY;
    const savedKimi = process.env.MOONSHOT_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.MOONSHOT_API_KEY;
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'index.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'process.exit(0);\n');
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start() {
              const payload = {
                goal: '检查复核状态', statusSummary: '正常',
                acceptance: [{ id: 'A1', text: 'ok' }], testCommand: 'node test.js',
                roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
              };
              const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const leader = createLeader({
        groupChat: gc,
        getProvider: () => null,
        getProviderStatus: async () => [],
        availabilityOf: async () => ({ available: false }),
        projectAvailabilityOf: async (id) => {
          if (id === 'openai') return { authKind: 'cli', available: true };
          if (id === 'copilot') return { authKind: 'cli', available: true };
          return { authKind: 'apiKey', available: false };
        },
        getProjectProviderStatus: async () => [
          { id: 'openai', availability: 'ready' },
          { id: 'deepseek', availability: 'unavailable' },
          { id: 'kimi', availability: 'unavailable' },
        ],
        getReviewerProvider: (id) => (id === 'copilot' ? onlyCopilot.copilot : null),
        getHostConfigMap: () => ({}),
        workerRegistry: fakeWR,
        backupBaseDir: path.join(tmp, 'bk'),
        lockDir: path.join(tmp, 'lk'),
      });
      const bf = leader.bindFolder(proj);
      const d = await leader.propose({ folderId: bf.folder.folderId, text: '检查', maxRounds: 1 });
      assert.strictEqual(d.ok, true, JSON.stringify(d));
      assert.strictEqual(d.draft.reviewerStatus.available, false, '仅 Copilot 就绪（GPT 写手调用前跳过）必须实算为不可用');
      assert.strictEqual(d.draft.reviewerStatus.activeReviewer, null);
      assert.strictEqual(d.draft.reviewerStatus.conditionalOnly, false);
      // X26 文案：说明为何缺少可用的评审专家。
      assert.ok(d.draft.reviewerNotice.includes('缺少评审专家'), '徽标文案必须明示不可用');
      assert.ok(d.draft.reviewerNotice.includes('Copilot'), '应说明 Copilot 未纳入的原因');
    } finally {
      if (savedDs !== undefined) process.env.DEEPSEEK_API_KEY = savedDs;
      if (savedKimi !== undefined) process.env.MOONSHOT_API_KEY = savedKimi;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

module.exports = { runRound7cTests };

if (require.main === module) {
  const { test } = require('node:test');
  runRound7cTests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
