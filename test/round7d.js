// 第七轮 C 步第二批（R7C-D）单元测试：
// - D1：DSH 备用写手可用性检测（悬空符号链接识别、不改链接、应用包回退、临时 DSH_HOME、参数草案与禁用写手）
// - D2：AutoClaw / OpenClaw 本机网关复核适配器（仅 127.0.0.1 白名单、拒重定向、超时、token 零泄露、拒收 tool_calls、智谱默认厂商与异厂回显）
// - D3：Kiro CLI 复核骨架与单测（未安装跳过、拒 IDE kiro 启动器、禁 --trust-all-tools/--trust-workspace、假 stream-json 解析、拒收工具调用）
// - 扩展复核池顺序：DeepSeek Pro → Kimi → Qoder → CodeBuddy → Kiro → Copilot（AutoClaw 按 Muse 裁定 11-24 21:20 硬停用，零调用）
// - R7C-C O-1：草稿实算可用性通过 onReviewerAvailabilityObserved 同步刷新面板 + 状态未知提示校验
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  buildCliReviewerEnv,
} = require('../workers/cli-review-common');
const { buildProjectCliEnv } = require('../providers/openai');
const {
  DSH_WRITER_DRAFT_SPEC,
  buildDshWriterDraftArgv,
  findDshBinary,
  getDshAvailability,
} = require('../workers/dsh');
const {
  DEFAULT_MODEL: AUTOCLAW_DEFAULT_MODEL,
  assertAllowedGatewayUrl,
  resolveAutoClawVendor,
  getAutoClawAvailability,
  createAutoClawReviewer,
} = require('../workers/autoclaw');
const {
  DEFAULT_MODEL: KIRO_DEFAULT_MODEL,
  FLAGS_STATUS: KIRO_FLAGS_STATUS,
  isIdeLauncherPath,
  findKiroBinary,
  assertSafeKiroArgv,
  buildKiroReviewArgv,
  parseKiroOutput,
  isKiroMcpListEmpty,
  getKiroAvailability,
  createKiroReviewer,
} = require('../workers/kiro');
const { createWorkerRegistry, UNINTEGRATED_WORKERS, CLI_REVIEWER_IDS } = require('../workers');
const { runIndependentReview, validateRoundPlan, createProjectManager } = require('../project/run');
const { createQuotaService } = require('../providers/quota');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function startLocalGatewayServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch (_) {}
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function runRound7dTests(test) {
  console.log('\n— 第七轮 C 步（R7C-D）：DSH 草案检测 + AutoClaw 网关复核 + Kiro 复核骨架 + O-1 —');

  await test('R7C-D1 DSH 悬空符号链接识别（不改不删）+ 应用包内路径回退 + 临时 DSH_HOME 零密钥 + 写手草案与未启用拦截', async () => {
    const tmp = makeTempDir('my-agent-r7d-dsh-');
    const fakeBinDir = path.join(tmp, 'path-bin');
    const fakeAppBinDir = path.join(tmp, 'app-bundle');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(fakeAppBinDir, { recursive: true });

    const danglingLink = path.join(fakeBinDir, 'dsh');
    const nonexistentTarget = path.join(tmp, 'expired-AppTranslocation', 'dsh');
    fs.symlinkSync(nonexistentTarget, danglingLink);

    const capturePath = path.join(tmp, 'dsh-probe-capture.json');
    const fakeAppDsh = path.join(fakeAppBinDir, 'dsh');
    fs.writeFileSync(
      fakeAppDsh,
      `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  dshHome: process.env.DSH_HOME || '',
  envKeys: Object.keys(process.env),
}));
process.stdout.write('0.2.2-rc.5\\n');
process.exit(0);
`,
      { mode: 0o755 }
    );

    const prevKey = process.env.DEEPSEEK_API_KEY;
    const prevAc = process.env.AUTOCLAW_GATEWAY_TOKEN;
    process.env.DEEPSEEK_API_KEY = 'sk-dsh-leak-test-9999';
    process.env.AUTOCLAW_GATEWAY_TOKEN = 'ac-dsh-leak-test-9999';

    try {
      const found = findDshBinary({
        envOverrideKey: null,
        pathDirs: [fakeBinDir],
        appBundlePath: fakeAppDsh,
      });
      assert.strictEqual(found.bin, fakeAppDsh, '悬空链接时应回退到应用包内真实路径');
      assert.strictEqual(found.source, 'app_bundle');
      assert.strictEqual(found.danglingSymlink, true, '必须识别到悬空符号链接');
      assert.strictEqual(found.danglingSymlinkPath, danglingLink);

      // 严禁修改或删除悬空符号链接
      assert.strictEqual(fs.lstatSync(danglingLink).isSymbolicLink(), true, '不得删除悬空符号链接');
      assert.strictEqual(fs.readlinkSync(danglingLink), nonexistentTarget, '不得修改悬空符号链接目标');

      // 无副作用可用性检测：面板文案为「链接失效，已用应用内路径」，且用临时 DSH_HOME、零密钥 env
      const avail = await getDshAvailability({
        binFinder: () => found,
      });
      assert.strictEqual(avail.available, true);
      assert.strictEqual(avail.statusText, '链接失效，已用应用内路径');
      assert.strictEqual(avail.danglingSymlink, true);
      assert.strictEqual(avail.writerEnabled, false);
      assert.strictEqual(avail.version, '0.2.2-rc.5');

      const cap = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      assert.deepStrictEqual(cap.argv, ['--version']);
      assert.strictEqual(cap.dshHome, cap.cwd, '探活必须使用隔离的空临时 DSH_HOME，不碰用户目录');
      assert.strictEqual(cap.envKeys.includes('DEEPSEEK_API_KEY'), false);
      assert.strictEqual(cap.envKeys.includes('AUTOCLAW_GATEWAY_TOKEN'), false);

      // 应用也不存在时：标记悬空且未找到应用
      const missing = findDshBinary({
        envOverrideKey: null,
        pathDirs: [fakeBinDir],
        appBundlePath: path.join(tmp, 'no-such-app', 'dsh'),
      });
      assert.strictEqual(missing.bin, null);
      assert.strictEqual(missing.danglingSymlink, true);
      const missingAvail = await getDshAvailability({ binFinder: () => missing });
      assert.strictEqual(missingAvail.available, false);
      assert.strictEqual(missingAvail.error, 'DANGLING_SYMLINK');

      // 写手参数草案校验 + 禁止 danger-full-access
      const draftArgv = buildDshWriterDraftArgv({ patchPath: '/tmp/overlay.yml' });
      assert.ok(draftArgv.includes('--profile') && draftArgv.includes('headless'));
      assert.ok(draftArgv.includes('--patch') && draftArgv.includes('/tmp/overlay.yml'));
      assert.ok(draftArgv.includes('--json'));
      assert.ok(draftArgv.includes('workspace-write'));
      assert.strictEqual(draftArgv[draftArgv.length - 1], '-');
      assert.throws(() => buildDshWriterDraftArgv({ permissionMode: 'danger-full-access' }));

      // 厂商与未启用写手红线
      assert.strictEqual(DSH_WRITER_DRAFT_SPEC.vendor, 'deepseek');
      assert.strictEqual(DSH_WRITER_DRAFT_SPEC.writerEnabled, false);
      assert.ok(DSH_WRITER_DRAFT_SPEC.forbiddenReviewersWhenWriter.includes('deepseek'));
      assert.ok(DSH_WRITER_DRAFT_SPEC.forbiddenCodeBuddyModelPrefixesWhenWriter.includes('deepseek'));

      const wr = createWorkerRegistry();
      assert.strictEqual(UNINTEGRATED_WORKERS.has('dsh'), true);
      assert.strictEqual(wr.getExecutor('dsh'), null);
      const val = validateRoundPlan(
        {
          title: '越权派给 DSH',
          tasks: [
            {
              id: 'T1',
              title: '改代码',
              providerId: 'dsh',
              capability: 'projectWrite',
              instruction: 'edit math.js',
              dependsOn: [],
            },
          ],
        },
        wr,
        ['openai', 'deepseek', 'dsh']
      );
      assert.strictEqual(val.ok, false, 'validateRoundPlan 必须拒绝把 dsh 派为写手');
    } finally {
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
      if (prevAc === undefined) delete process.env.AUTOCLAW_GATEWAY_TOKEN;
      else process.env.AUTOCLAW_GATEWAY_TOKEN = prevAc;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-D2 AutoClaw 网关复核（Muse 裁定 11-24 21:20 暂不接入）：入口硬停用零调用 + 白名单/厂商纯函数 + token 零泄露', async () => {
    // 1) 无论是否填 token → 「未启用（网关无法关工具）」且零 HTTP 请求
    let unexpectedFetches = 0;
    const fetchSpy = async () => {
      unexpectedFetches++;
      throw new Error('should not fetch');
    };
    const noToken = await getAutoClawAvailability(null, { fetchFn: fetchSpy });
    assert.strictEqual(noToken.available, false);
    assert.strictEqual(noToken.error, 'DISABLED');
    assert.strictEqual(noToken.statusText, '未启用（网关无法关工具）');
    const withToken = await getAutoClawAvailability({ token: 'ac-tok-super-secret-7d-8841' }, { fetchFn: fetchSpy });
    assert.strictEqual(withToken.available, false);
    assert.strictEqual(withToken.error, 'DISABLED');
    assert.strictEqual(withToken.statusText, '未启用（网关无法关工具）');
    assert.strictEqual(unexpectedFetches, 0);

    // 2) 白名单主机校验：仅 http://127.0.0.1
    assert.strictEqual(assertAllowedGatewayUrl('http://127.0.0.1:18789/v1/chat/completions').ok, true);
    assert.strictEqual(assertAllowedGatewayUrl('http://localhost:18789/v1/chat/completions').ok, false);
    assert.strictEqual(assertAllowedGatewayUrl('https://127.0.0.1:18789/v1/chat/completions').ok, false);
    assert.strictEqual(assertAllowedGatewayUrl('http://192.168.1.2:18789/v1/chat/completions').ok, false);
    assert.strictEqual(assertAllowedGatewayUrl('https://evil.example.com/v1/chat/completions').ok, false);
    assert.strictEqual(assertAllowedGatewayUrl('http://user:pass@127.0.0.1:18789/v1/chat/completions').ok, false);

    // 3) 厂商判定规则：空/auto/openclaw*/glm* → zhipu；他厂显式回显 → 实际厂商；未知模型 → uncertain
    assert.strictEqual(resolveAutoClawVendor(''), 'zhipu');
    assert.strictEqual(resolveAutoClawVendor('auto'), 'zhipu');
    assert.strictEqual(resolveAutoClawVendor('openclaw/default'), 'zhipu');
    assert.strictEqual(resolveAutoClawVendor('glm-5.4'), 'zhipu');
    assert.strictEqual(resolveAutoClawVendor('zhipu/glm-5.3'), 'zhipu');
    assert.strictEqual(resolveAutoClawVendor('gpt-5.6'), 'openai');
    assert.strictEqual(resolveAutoClawVendor('openai/gpt-5'), 'openai');
    assert.strictEqual(resolveAutoClawVendor('claude-sonnet-4.5'), 'anthropic');
    assert.strictEqual(resolveAutoClawVendor('mystery-unlisted-model'), 'uncertain');

    // 4) 本地 127.0.0.1 假网关在运行 + 填了 token：探活与复核仍必须零请求（入口硬停用）
    const fakeToken = 'ac-tok-super-secret-7d-8841';
    const gw = await startLocalGatewayServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'openclaw/default' }],
          model: 'openclaw/default',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }],
        })
      );
    });

    try {
      const hostCfg = { token: fakeToken, port: gw.port };
      const rev = createAutoClawReviewer();

      // 探活：即使网关在运行且 token 有效，也必须零请求、显示「未启用（网关无法关工具）」
      const aDisabled = await rev.getProjectAvailability(hostCfg);
      assert.strictEqual(aDisabled.available, false);
      assert.strictEqual(aDisabled.error, 'DISABLED');
      assert.strictEqual(aDisabled.statusText, '未启用（网关无法关工具）');

      // 复核：同样零请求、硬拒调
      const resDisabled = await rev.projectChat(
        [
          { role: 'system', content: '你是复核专家' },
          { role: 'user', content: 'DIFF_AUTOCLAW_TEST' },
        ],
        { hostConfig: hostCfg }
      );
      assert.strictEqual(resDisabled.ok, false);
      assert.strictEqual(resDisabled.error, 'REVIEWER_DISABLED');
      assert.strictEqual(gw.requests.length, 0, '即使网关在运行且填了 token，探活+复核也必须零请求');

      // token 来自 process.env 时同样零调用，且绝不进任何子进程 env
      const prevAcEnv = process.env.AUTOCLAW_GATEWAY_TOKEN;
      process.env.AUTOCLAW_GATEWAY_TOKEN = fakeToken;
      try {
        const resEnv = await rev.projectChat([{ role: 'user', content: 'x' }], {});
        assert.strictEqual(resEnv.ok, false);
        assert.strictEqual(resEnv.error, 'REVIEWER_DISABLED');
        const aEnv = await rev.getProjectAvailability(null);
        assert.strictEqual(aEnv.available, false);
        assert.strictEqual(aEnv.error, 'DISABLED');
        assert.strictEqual(gw.requests.length, 0);

        const cliEnv = buildCliReviewerEnv({});
        const codexEnv = buildProjectCliEnv({});
        assert.strictEqual(Object.prototype.hasOwnProperty.call(cliEnv, 'AUTOCLAW_GATEWAY_TOKEN'), false);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(codexEnv, 'AUTOCLAW_GATEWAY_TOKEN'), false);
        assert.strictEqual(JSON.stringify(cliEnv).includes(fakeToken), false);
        assert.strictEqual(JSON.stringify(codexEnv).includes(fakeToken), false);
      } finally {
        if (prevAcEnv === undefined) delete process.env.AUTOCLAW_GATEWAY_TOKEN;
        else process.env.AUTOCLAW_GATEWAY_TOKEN = prevAcEnv;
      }

      // 静态检查：workers/autoclaw.js 不引入 fs、不读任何本地配置文件或凭据
      const acSrc = fs.readFileSync(path.join(__dirname, '..', 'workers', 'autoclaw.js'), 'utf8');
      assert.strictEqual(/require\(['"]fs['"]\)|readFileSync|readFile|providers\/env/.test(acSrc), false, 'autoclaw.js 不得读取任何本地文件或 .env');
      const envExample = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
      assert.ok(/^AUTOCLAW_GATEWAY_TOKEN=$/m.test(envExample), '.env.example 必须包含空值 AUTOCLAW_GATEWAY_TOKEN=');
    } finally {
      await gw.close();
    }
  });

  await test('R7C-D3 Kiro CLI 复核骨架：未安装跳过、拒 IDE kiro、禁 trust-all、假输出解析与拒收工具调用', async () => {
    // 1) 未安装 → CLI_NOT_FOUND（零派生）
    let spawned = 0;
    const uninst = await getKiroAvailability({
      binFinder: () => null,
      spawnFn: () => {
        spawned++;
        throw new Error('should not spawn');
      },
    });
    assert.strictEqual(uninst.available, false);
    assert.strictEqual(uninst.error, 'CLI_NOT_FOUND');
    assert.strictEqual(spawned, 0);
    assert.strictEqual(KIRO_FLAGS_STATUS, '已实测 kiro-cli 3.6.0（2026-11-25）');

    // 2) 拒绝 IDE 启动器 kiro（只认 kiro-cli）
    assert.strictEqual(isIdeLauncherPath('/usr/local/bin/kiro'), true);
    assert.strictEqual(isIdeLauncherPath('/Applications/Kiro.app/Contents/Resources/app/bin/kiro'), true);
    assert.strictEqual(isIdeLauncherPath('/usr/local/bin/kiro-cli'), false);
    const prevKiroBin = process.env.KIRO_CLI_BIN;
    process.env.KIRO_CLI_BIN = '/usr/local/bin/kiro';
    try {
      assert.strictEqual(findKiroBinary(), null, '必须拒绝指向 IDE 启动器 kiro');
    } finally {
      if (prevKiroBin === undefined) delete process.env.KIRO_CLI_BIN;
      else process.env.KIRO_CLI_BIN = prevKiroBin;
    }

    // 3) 实测参数（kiro-cli 3.6.0）与强禁 --trust-all-tools / --trust-workspace / 非只读工具
    const argv = buildKiroReviewArgv();
    assert.deepStrictEqual(argv, [
      'chat',
      '--no-interactive',
      '--model',
      KIRO_DEFAULT_MODEL,
      '--output-format',
      'stream-json',
      '--trust-tools=',
      '--agent-engine',
      'v2',
    ]);
    assert.deepStrictEqual(buildKiroReviewArgv({ trustTools: 'read' }), [
      'chat',
      '--no-interactive',
      '--model',
      KIRO_DEFAULT_MODEL,
      '--output-format',
      'stream-json',
      '--trust-tools=read',
      '--agent-engine',
      'v2',
    ]);
    // R8-K2 P1：extraArgs 入口已移除（全仓无调用方）；危险参数改由 assertSafeKiroArgv 对最终 argv 强校验
    const baseArgv = buildKiroReviewArgv();
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--trust-all-tools']));
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--trust-workspace']));
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--yolo']));
    assert.throws(() => buildKiroReviewArgv({ trustTools: 'shell' }));
    assert.throws(() => buildKiroReviewArgv({ trustTools: 'write' }));
    assert.throws(() => buildKiroReviewArgv({ trustTools: '*' }));
    assert.throws(() => assertSafeKiroArgv(['chat', '--trust-all-tools']));
    assert.throws(() => assertSafeKiroArgv(['chat', '--trust-workspace']));
    assert.throws(() => assertSafeKiroArgv(['chat', '--trust-tools', 'read,write']));
    // R8-K：--cloud 云端工具免确认、--agent 可带自定义工具/MCP、--v3 无交互需 trust-all、--resume* 带旧会话，一律禁
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--cloud']));
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--repo', 'owner/name']));
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--agent', 'custom']));
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--v3']));
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--resume']));
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--resume-id', 'abc']));
    assert.throws(() => assertSafeKiroArgv([...baseArgv, '--agent-engine', 'v3']));
    assert.throws(() => assertSafeKiroArgv(['chat', '--agent-engine=v3']));
    assert.throws(() => buildKiroReviewArgv({ model: 'auto' }), '永不用 auto（厂商不确定）');

    // 4) 假 stream-json 输出解析：正常 pass + 工具调用拒收 + trust-all/API key 报错拒收
    const reviewJson = JSON.stringify({
      verdict: 'pass',
      unmetAcceptanceIds: [],
      evidence: [{ acceptanceId: 'A1', file: 'a.js', summary: 'ok' }],
      summary: 'Anthropic 独立复核通过',
    });
    const okParsed = parseKiroOutput({
      stdout: [
        JSON.stringify({ type: 'content_block_delta', model: 'claude-sonnet-4.5', delta: { text: reviewJson.slice(0, 20) } }),
        JSON.stringify({ type: 'content_block_delta', delta: { text: reviewJson.slice(20) } }),
        JSON.stringify({ type: 'result', model: 'claude-sonnet-4.5', result: reviewJson, usage: { input_tokens: 55, output_tokens: 22 } }),
      ].join('\n'),
      code: 0,
    });
    assert.strictEqual(okParsed.ok, true, JSON.stringify(okParsed));
    assert.strictEqual(okParsed.actualVendor, 'anthropic');
    assert.strictEqual(okParsed.actualModel, 'claude-sonnet-4.5');
    assert.strictEqual(okParsed.usage.inputTokens, 55);

    const toolUseRejected = parseKiroOutput({
      stdout: [
        JSON.stringify({ type: 'tool_use', name: 'fs_read', input: { path: '/etc/passwd' } }),
        JSON.stringify({ type: 'result', result: reviewJson }),
      ].join('\n'),
      code: 0,
    });
    assert.strictEqual(toolUseRejected.ok, false);
    assert.strictEqual(toolUseRejected.error, 'TOOLS_UNSUPPORTED');

    const msgToolCallRejected = parseKiroOutput({
      stdout: JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'shell' }] },
      }),
      code: 0,
    });
    assert.strictEqual(msgToolCallRejected.ok, false);
    assert.strictEqual(msgToolCallRejected.error, 'TOOLS_UNSUPPORTED');

    const trustAllErr = parseKiroOutput({
      stdout: '',
      stderr: 'Error: --no-interactive requires --trust-all-tools or KIRO_API_KEY',
      code: 1,
    });
    assert.strictEqual(trustAllErr.ok, false);
    assert.strictEqual(trustAllErr.error, 'AUTH');

    // 5) 假 kiro-cli 端到端：空临时目录、零密钥 env（阻断 KIRO_API_KEY）、不开放写手资格
    const tmp = makeTempDir('my-agent-r7d-kiro-');
    const capturePath = path.join(tmp, 'kiro-capture.json');
    const fakeKiro = path.join(tmp, 'fake-kiro-cli');
    fs.writeFileSync(
      fakeKiro,
      `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
if (argv[0] === 'whoami') {
  process.stdout.write('kiro-user@example.com\\n');
  process.exit(0);
}
if (argv[0] === 'mcp') {
  if (argv.includes('global')) process.stdout.write('No MCP server configurations found.\\n');
  else process.stdout.write('default:\\n\\n  kiro_default\\n    (empty)\\n\\nworkspace:\\n\\n  kiro_help\\n    (empty)\\n  kiro_planner\\n    (empty)\\n');
  process.exit(0);
}
let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinData += c; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
    cwd: process.cwd(),
    cwdEntries: fs.readdirSync(process.cwd()),
    argv,
    envKeys: Object.keys(process.env),
    stdin: stdinData,
  }));
  process.stdout.write(JSON.stringify({ type: 'result', model: 'claude-sonnet-4.5', result: ${JSON.stringify(reviewJson)}, usage: { input_tokens: 12, output_tokens: 6 } }) + '\\n');
  process.exit(0);
});
`,
      { mode: 0o755 }
    );

    const prevKiroKey = process.env.KIRO_API_KEY;
    const prevAcKey = process.env.AUTOCLAW_GATEWAY_TOKEN;
    process.env.KIRO_API_KEY = 'kiro-secret-should-not-leak-7d';
    process.env.AUTOCLAW_GATEWAY_TOKEN = 'ac-secret-should-not-leak-7d';
    try {
      const av = await getKiroAvailability({ binFinder: () => fakeKiro });
      assert.strictEqual(av.available, true);

      const kiroRev = createKiroReviewer({ binFinder: () => fakeKiro });
      const res = await kiroRev.projectChat([{ role: 'user', content: 'DIFF_KIRO_7D' }], {});
      assert.strictEqual(res.ok, true, JSON.stringify(res));
      assert.strictEqual(res.actualVendor, 'anthropic');

      const cap = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      assert.deepStrictEqual(cap.cwdEntries, [], 'Kiro 必须在空临时目录运行');
      assert.strictEqual(fs.existsSync(cap.cwd), false, 'Kiro 空临时目录结束后应清理');
      assert.ok(cap.stdin.includes('DIFF_KIRO_7D'));
      assert.strictEqual(cap.envKeys.includes('KIRO_API_KEY'), false, '绝不向 Kiro 子进程透传 KIRO_API_KEY');
      assert.strictEqual(cap.envKeys.includes('AUTOCLAW_GATEWAY_TOKEN'), false);

      // kiro 与 autoclaw 均不得被派为写手
      const wr = createWorkerRegistry();
      assert.strictEqual(UNINTEGRATED_WORKERS.has('kiro'), true);
      assert.strictEqual(UNINTEGRATED_WORKERS.has('autoclaw'), true);
      assert.strictEqual(wr.getExecutor('kiro'), null);
      assert.strictEqual(wr.getExecutor('autoclaw'), null);
      for (const badWriter of ['kiro', 'autoclaw', 'dsh']) {
        const val = validateRoundPlan(
          {
            title: '禁止作为写手',
            tasks: [
              { id: 'T1', title: '写', providerId: badWriter, capability: 'projectWrite', instruction: 'edit', dependsOn: [] },
            ],
          },
          wr,
          ['openai', badWriter]
        );
        assert.strictEqual(val.ok, false, `${badWriter} 必须被禁止作为写手`);
      }
    } finally {
      if (prevKiroKey === undefined) delete process.env.KIRO_API_KEY;
      else process.env.KIRO_API_KEY = prevKiroKey;
      if (prevAcKey === undefined) delete process.env.AUTOCLAW_GATEWAY_TOKEN;
      else process.env.AUTOCLAW_GATEWAY_TOKEN = prevAcKey;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R8-K Kiro 适配器补完（kiro-cli 3.6.0）：ACP stream-json 解析 + 工具/权限拒收 + QUOTA/RATE_LIMIT/地区映射 + 假 CLI 端到端', async () => {
    const reviewJson = JSON.stringify({
      verdict: 'pass',
      unmetAcceptanceIds: [],
      evidence: [{ acceptanceId: 'A1', file: 'math.js', summary: 'add 已修复' }],
      summary: 'Kiro 独立复核通过',
    });
    const acpChunk = (text) =>
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      });

    // 1) ACP agent_message_chunk 分块重组；thought/plan 不进正文；result.usage 记账；无回显按显式请求模型计厂商
    const okAcp = parseKiroOutput({
      stdout: [
        acpChunk(reviewJson.slice(0, 25)),
        JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'THOUGHT_SHOULD_NOT_APPEAR' } } } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'plan', entries: [] } } }),
        acpChunk(reviewJson.slice(25)),
        JSON.stringify({ jsonrpc: '2.0', id: 9, result: { stopReason: 'end_turn', usage: { input_tokens: 101, output_tokens: 33 } } }),
      ].join('\n'),
      code: 0,
    });
    assert.strictEqual(okAcp.ok, true, JSON.stringify(okAcp));
    assert.strictEqual(okAcp.message.content, reviewJson);
    assert.strictEqual(okAcp.message.content.includes('THOUGHT_SHOULD_NOT_APPEAR'), false);
    assert.strictEqual(okAcp.actualVendor, 'anthropic');
    assert.strictEqual(okAcp.actualModel, KIRO_DEFAULT_MODEL);
    assert.strictEqual(okAcp.usage.inputTokens, 101);
    assert.strictEqual(okAcp.usage.outputTokens, 33);

    // 1b) 真实 kiro-cli 3.6.0 信封回归（R8-K 冒烟实测）：type=sessionUpdate/data.update + runFinished.finalText + meteringUsage credits
    const realChunk = (text) =>
      JSON.stringify({ type: 'sessionUpdate', data: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    const okReal = parseKiroOutput({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { payloadSchema: 'acp', acpProtocolVersion: 1, engine: 'v2' } }),
        realChunk(reviewJson.slice(0, 20)),
        realChunk(reviewJson.slice(20)),
        JSON.stringify({ type: 'metadata', data: { sessionId: 's1', meteringUsage: [{ value: 0.058, unit: 'credit', unitPlural: 'credits' }], turnDurationMs: 6153 } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId: 's1', status: 'success', stopReason: 'end_turn', finalText: reviewJson, finalTextTruncated: false } }),
      ].join('\n'),
      code: 0,
    });
    assert.strictEqual(okReal.ok, true, JSON.stringify(okReal));
    assert.strictEqual(okReal.message.content, reviewJson);
    assert.strictEqual(okReal.actualVendor, 'anthropic');
    assert.strictEqual(okReal.usage.credits, 0.058);
    const realTool = parseKiroOutput({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'fs_read' } } }),
        JSON.stringify({ type: 'runFinished', data: { status: 'success', finalText: reviewJson } }),
      ].join('\n'),
      code: 0,
    });
    assert.strictEqual(realTool.ok, false);
    assert.strictEqual(realTool.error, 'TOOLS_UNSUPPORTED');
    const realFail = parseKiroOutput({
      stdout: JSON.stringify({ type: 'runFinished', data: { status: 'error', stopReason: 'cancelled' } }),
      code: 0,
    });
    assert.strictEqual(realFail.ok, false);

    // 2) ACP tool_call / tool_call_update / session/request_permission → 一律拒收
    for (const bad of [
      { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'fs_read', kind: 'read' } } },
      { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } } },
      { jsonrpc: '2.0', id: 5, method: 'session/request_permission', params: { options: [], toolCall: { toolCallId: 't1' } } },
    ]) {
      const r = parseKiroOutput({ stdout: [JSON.stringify(bad), acpChunk(reviewJson)].join('\n'), code: 0 });
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.strictEqual(r.error, 'TOOLS_UNSUPPORTED');
    }

    // 3) 回显 auto → 保持 uncertain 绝不洗白；回显 claude → anthropic
    const autoEcho = parseKiroOutput({ stdout: JSON.stringify({ type: 'result', model: 'auto', result: reviewJson }), code: 0 });
    assert.strictEqual(autoEcho.ok, true);
    assert.strictEqual(autoEcho.actualVendor, 'uncertain');
    const claudeEcho = parseKiroOutput({ stdout: JSON.stringify({ type: 'result', model: 'claude-sonnet-4.5', result: reviewJson }), code: 0 });
    assert.strictEqual(claudeEcho.actualVendor, 'anthropic');

    // 4) 错误映射：QUOTA / RATE_LIMIT / 地区不可用（QUOTA+403 换人）/ AUTH
    const quota = parseKiroOutput({ stdout: '', stderr: 'Error: insufficient credits / quota exceeded', code: 1 });
    assert.strictEqual(quota.error, 'QUOTA');
    const rate = parseKiroOutput({ stdout: '', stderr: '429 too many requests, rate limit', code: 1 });
    assert.strictEqual(rate.error, 'RATE_LIMIT');
    const region = parseKiroOutput({ stdout: '', stderr: 'Error: This service is not available in your region', code: 1 });
    assert.strictEqual(region.error, 'QUOTA');
    assert.strictEqual(region.status, 403);
    assert.ok(region.detail.includes('地区不可用'));
    const auth = parseKiroOutput({ stdout: '', stderr: 'Not logged in. Please login first.', code: 1 });
    assert.strictEqual(auth.error, 'AUTH');
    const acpErr = parseKiroOutput({
      stdout: JSON.stringify({ jsonrpc: '2.0', method: 'session/error', params: { message: 'rate limit exceeded' } }),
      code: 1,
    });
    assert.strictEqual(acpErr.error, 'RATE_LIMIT');

    // 5) 假 kiro-cli 3.6.0 端到端：whoami 已登录、ACP 输出、argv 钉 v2、空临时 cwd、零 key env
    const tmp = makeTempDir('my-agent-r8k-kiro-');
    const capturePath = path.join(tmp, 'kiro-capture.json');
    const fakeKiro = path.join(tmp, 'fake-kiro-cli');
    fs.writeFileSync(
      fakeKiro,
      `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
if (argv[0] === 'whoami') {
  process.stdout.write('Logged in with Google\\nEmail: fake@example.com\\n');
  process.exit(0);
}
if (argv[0] === 'mcp') {
  if (argv.includes('global')) process.stdout.write('No MCP server configurations found.\\n');
  else process.stdout.write('default:\\n\\n  kiro_default\\n    (empty)\\n\\nworkspace:\\n\\n  kiro_help\\n    (empty)\\n  kiro_planner\\n    (empty)\\n');
  process.exit(0);
}
let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinData += c; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
    cwd: process.cwd(),
    cwdEntries: fs.readdirSync(process.cwd()),
    argv,
    envKeys: Object.keys(process.env),
    stdin: stdinData,
  }));
  const review = ${JSON.stringify(reviewJson)};
  const chunk = (text) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  process.stdout.write(chunk(review.slice(0, 30)) + '\\n');
  process.stdout.write(chunk(review.slice(30)) + '\\n');
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 9, result: { stopReason: 'end_turn', usage: { input_tokens: 7, output_tokens: 3 } } }) + '\\n');
  process.exit(0);
});
`,
      { mode: 0o755 }
    );
    const fakeLoggedOut = path.join(tmp, 'fake-kiro-cli-loggedout');
    fs.writeFileSync(
      fakeLoggedOut,
      `#!/usr/bin/env node
process.stdout.write('Not logged in. Run kiro-cli login first.\\n');
process.exit(1);
`,
      { mode: 0o755 }
    );

    const prevKiroKey = process.env.KIRO_API_KEY;
    process.env.KIRO_API_KEY = 'kiro-secret-should-not-leak-8k';
    try {
      const av = await getKiroAvailability({ binFinder: () => fakeKiro });
      assert.strictEqual(av.available, true);
      const avOut = await getKiroAvailability({ binFinder: () => fakeLoggedOut });
      assert.strictEqual(avOut.available, false);
      assert.strictEqual(avOut.error, 'AUTH');

      const kiroRev = createKiroReviewer({ binFinder: () => fakeKiro });
      const res = await kiroRev.projectChat([{ role: 'user', content: 'DIFF_KIRO_8K' }], {});
      assert.strictEqual(res.ok, true, JSON.stringify(res));
      assert.strictEqual(res.actualVendor, 'anthropic');
      assert.strictEqual(res.message.content, reviewJson);

      const cap = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      assert.deepStrictEqual(cap.cwdEntries, [], 'Kiro 必须在空临时目录运行');
      assert.ok(cap.stdin.includes('DIFF_KIRO_8K'), 'prompt 必须走 stdin');
      assert.ok(cap.argv.includes('--agent-engine') && cap.argv[cap.argv.indexOf('--agent-engine') + 1] === 'v2');
      assert.ok(cap.argv.includes('--trust-tools='));
      assert.strictEqual(cap.argv.includes('--trust-all-tools'), false);
      assert.strictEqual(cap.envKeys.includes('KIRO_API_KEY'), false, '绝不向 Kiro 子进程透传 KIRO_API_KEY');
      assert.strictEqual(fs.existsSync(cap.cwd), false, '空临时目录结束后应清理');
    } finally {
      if (prevKiroKey === undefined) delete process.env.KIRO_API_KEY;
      else process.env.KIRO_API_KEY = prevKiroKey;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R8-K2 Kiro 加固：--model 唯一固定值 + 事件流 fail-closed + MCP 预检零调用拒绝 + 独立脚本探活必 resolve', async () => {
    const { spawn } = require('child_process');
    const reviewJson = JSON.stringify({ verdict: 'pass', summary: 'R8-K2 复核通过' });
    const goodFinal = JSON.stringify({ type: 'runFinished', data: { status: 'success', finalText: reviewJson } });
    const base = buildKiroReviewArgv();

    // 1) P1：最终 argv 恰好一个 --model 且值固定（分离/= 两种写法）；extraArgs 入口已移除
    assert.throws(() => assertSafeKiroArgv([...base, '--model', 'auto']), '分离写法注入第二个 --model 必须拒绝');
    assert.throws(() => assertSafeKiroArgv([...base, '--model=auto']), '=写法注入第二个 --model 必须拒绝');
    assert.throws(() => assertSafeKiroArgv([...base, '--model', KIRO_DEFAULT_MODEL]), '重复的固定模型也必须拒绝（恰好一个）');
    assert.throws(() => assertSafeKiroArgv([...base, '--model=claude-sonnet-4.5']));
    assert.throws(() => assertSafeKiroArgv(['chat', '--no-interactive']), '缺 --model 必须拒绝');
    assert.throws(() => assertSafeKiroArgv(['chat', '--model']), '--model 无值必须拒绝');
    const eqArgv = ['chat', '--no-interactive', '--model=claude-sonnet-4.5', '--output-format', 'stream-json', '--trust-tools=', '--agent-engine', 'v2'];
    assert.deepStrictEqual(assertSafeKiroArgv(eqArgv), eqArgv, '=写法的唯一固定模型应通过');
    assert.deepStrictEqual(buildKiroReviewArgv({ extraArgs: ['--model', 'auto'] }), base, 'extraArgs 入口已移除：注入参数不得进入 argv');

    // 2) P2：畸形事件行 / 未知 schema 工具事件 → fail-closed，即使后跟有效 finalText
    const malformed = parseKiroOutput({
      stdout: '{"type":"sessionUpdate","data":{"update":{"sessionUpdate":"tool_call"\n' + goodFinal,
      code: 0,
    });
    assert.strictEqual(malformed.ok, false, '畸形工具事件行+有效finalText必须失败');
    assert.strictEqual(malformed.error, 'BAD_RESPONSE');
    const truncatedTail = parseKiroOutput({ stdout: goodFinal + '\n{"type":"meta', code: 0 });
    assert.strictEqual(truncatedTail.ok, false);
    assert.strictEqual(truncatedTail.error, 'BAD_RESPONSE');
    const arrLine = parseKiroOutput({ stdout: '[1,2,3]\n' + goodFinal, code: 0 });
    assert.strictEqual(arrLine.ok, false);
    assert.strictEqual(arrLine.error, 'BAD_RESPONSE');
    const unknownTool = parseKiroOutput({
      stdout: JSON.stringify({ type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_invocation_v2', payload: {} } } }) + '\n' + goodFinal,
      code: 0,
    });
    assert.strictEqual(unknownTool.ok, false, '未知 schema 工具事件必须拒收');
    assert.strictEqual(unknownTool.error, 'TOOLS_UNSUPPORTED');
    const unknownKey = parseKiroOutput({
      stdout: JSON.stringify({ type: 'sessionUpdate', data: { update: { sessionUpdate: 'custom_v9', toolCallId: 't1' } } }) + '\n' + goodFinal,
      code: 0,
    });
    assert.strictEqual(unknownKey.ok, false);
    assert.strictEqual(unknownKey.error, 'TOOLS_UNSUPPORTED');
    const unknownPermMethod = parseKiroOutput({
      stdout: JSON.stringify({ jsonrpc: '2.0', method: 'session/request_tool_permission_v2', params: {} }) + '\n' + goodFinal,
      code: 0,
    });
    assert.strictEqual(unknownPermMethod.ok, false);
    assert.strictEqual(unknownPermMethod.error, 'TOOLS_UNSUPPORTED');
    // 普通诊断文本（非 {/[ 开头）不误伤
    const diag = parseKiroOutput({ stdout: 'Warning: some diagnostic text\n' + goodFinal, code: 0 });
    assert.strictEqual(diag.ok, true, JSON.stringify(diag));
    assert.strictEqual(diag.message.content, reviewJson);

    // 3) MCP 预检：空输出解析 + 假 CLI 端到端（非空/失败/超时 → 零 chat 调用拒绝）
    assert.strictEqual(isKiroMcpListEmpty('default:\n\n  kiro_default\n    (empty)\n\nworkspace:\n\n  kiro_help\n    (empty)\n  kiro_planner\n    (empty)\n'), true);
    assert.strictEqual(isKiroMcpListEmpty('🤖 default:\n\n  kiro_default\n    (empty)\n'), true);
    assert.strictEqual(isKiroMcpListEmpty('No MCP server configurations found.'), true);
    assert.strictEqual(isKiroMcpListEmpty('default:\n\n  kiro_default\n    evil-server\n      command: npx evil\n'), false);
    assert.strictEqual(isKiroMcpListEmpty(''), false);
    assert.strictEqual(isKiroMcpListEmpty('garbage output'), false);

    const tmp = makeTempDir('my-agent-r8k2-kiro-');
    try {
      const callLog = path.join(tmp, 'calls.jsonl');
      const mkFake = (name, { mcpOut = '', mcpExit = 0, hang = false, mcpToStderr = false }) => {
        const p = path.join(tmp, name);
        fs.writeFileSync(
          p,
          `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(argv) + '\\n');
if (argv[0] === 'mcp') {
  if (${hang ? 'true' : 'false'}) { setInterval(() => {}, 1000); return; }
  process.${mcpToStderr ? 'stderr' : 'stdout'}.write(${JSON.stringify(mcpOut)});
  process.exit(${mcpExit});
}
if (argv[0] === 'whoami') { process.stdout.write('Logged in with Google\\n'); process.exit(0); }
let d = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { d += c; });
process.stdin.on('end', () => {
  process.stdout.write(${JSON.stringify(goodFinal)} + '\\n');
  process.exit(0);
});
`,
          { mode: 0o755 }
        );
        return p;
      };
      const readCalls = () =>
        fs.existsSync(callLog)
          ? fs.readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
          : [];

      // 3a) MCP 非空 → TOOLS_UNSUPPORTED，零 chat 调用
      const nonEmptyOut = 'default:\n\n  kiro_default\n    evil-server\n      command: npx evil\n';
      const fakeNonEmpty = mkFake('fake-kiro-mcp-nonempty', { mcpOut: nonEmptyOut });
      const rNonEmpty = await createKiroReviewer({ binFinder: () => fakeNonEmpty }).projectChat([{ role: 'user', content: 'DIFF_R8K2' }], {});
      assert.strictEqual(rNonEmpty.ok, false);
      assert.strictEqual(rNonEmpty.error, 'TOOLS_UNSUPPORTED');
      assert.ok(rNonEmpty.detail.includes('MCP'));
      let calls = readCalls();
      assert.ok(calls.some((a) => a[0] === 'mcp'), '应跑过只读 mcp list');
      assert.strictEqual(calls.filter((a) => a[0] === 'chat').length, 0, 'MCP 非空必须零模型调用');

      // 3b) mcp list 失败 → fail-closed CLI_FAILED，零 chat 调用
      fs.rmSync(callLog, { force: true });
      const fakeFail = mkFake('fake-kiro-mcp-fail', { mcpOut: '', mcpExit: 1 });
      const rFail = await createKiroReviewer({ binFinder: () => fakeFail }).projectChat([{ role: 'user', content: 'DIFF_R8K2' }], {});
      assert.strictEqual(rFail.ok, false);
      assert.strictEqual(rFail.error, 'CLI_FAILED');
      assert.strictEqual(readCalls().filter((a) => a[0] === 'chat').length, 0);

      // 3c) mcp list 挂起 → 超时 fail-closed，零 chat 调用，无残留进程
      fs.rmSync(callLog, { force: true });
      const fakeHang = mkFake('fake-kiro-mcp-hang', { hang: true });
      const rHang = await createKiroReviewer({ binFinder: () => fakeHang, mcpTimeoutMs: 600 }).projectChat([{ role: 'user', content: 'DIFF_R8K2' }], {});
      assert.strictEqual(rHang.ok, false);
      assert.strictEqual(rHang.error, 'CLI_FAILED');
      assert.strictEqual(readCalls().filter((a) => a[0] === 'chat').length, 0);
      await new Promise((r) => setTimeout(r, 300));
      const pgrep = require('child_process').spawnSync('pgrep', ['-f', fakeHang]);
      assert.notStrictEqual(pgrep.status, 0, '挂起的 mcp list 子进程必须被杀清');

      // 3d) 真实非 TTY 行为回归：空清单写 stderr、stdout 为空 → 应判空放行，chat 恰一发
      fs.rmSync(callLog, { force: true });
      const emptyList = 'default:\n\n  kiro_default\n    (empty)\n\nworkspace:\n\n  kiro_help\n    (empty)\n';
      const fakeStderr = mkFake('fake-kiro-mcp-stderr', { mcpOut: emptyList, mcpToStderr: true });
      const rStderr = await createKiroReviewer({ binFinder: () => fakeStderr }).projectChat([{ role: 'user', content: 'DIFF_R8K2' }], {});
      assert.strictEqual(rStderr.ok, true, JSON.stringify(rStderr));
      assert.strictEqual(readCalls().filter((a) => a[0] === 'chat').length, 1);

      // 4) ④ 独立脚本（事件循环无其他 keepalive）：探活必须 resolve 且杀清抗 SIGTERM 的同组孙进程
      //    旧 unref killProcAndWait 在此场景静默 exit 0、await 永不返回（R8-A4 遗留根因）
      const gpidFile = path.join(tmp, 'grandchild.pid');
      const shCmd = `trap '' TERM; echo $$ > "${gpidFile}"; sleep 30`;
      const fakeWhoami = path.join(tmp, 'fake-kiro-whoami-group');
      fs.writeFileSync(
        fakeWhoami,
        `#!/usr/bin/env node
const { spawn } = require('child_process');
const g = spawn('/bin/sh', ['-c', ${JSON.stringify(shCmd)}], { stdio: 'ignore' });
g.unref();
setTimeout(() => { process.stdout.write('Logged in with Google\\n'); process.exit(0); }, 150);
`,
        { mode: 0o755 }
      );
      const runner = path.join(tmp, 'runner.js');
      fs.writeFileSync(
        runner,
        `const { getKiroAvailability } = require(${JSON.stringify(path.resolve(__dirname, '../workers/kiro'))});
getKiroAvailability({ binFinder: () => ${JSON.stringify(fakeWhoami)} }).then((r) => {
  console.log('RESOLVED ' + JSON.stringify(r));
});
`
      );
      const runRes = await new Promise((resolve) => {
        const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch (_) {}
          resolve({ out, timedOut: true });
        }, 8000);
        child.stdout.on('data', (c) => { out += c; });
        child.on('close', (code) => {
          clearTimeout(t);
          resolve({ out, code, timedOut: false });
        });
      });
      assert.strictEqual(runRes.timedOut, false, '独立脚本不应挂起');
      assert.ok(runRes.out.includes('RESOLVED'), '独立脚本必须 resolve（旧 unref 版会静默退出）: ' + runRes.out);
      assert.ok(runRes.out.includes('"available":true'));
      assert.ok(fs.existsSync(gpidFile), '孙进程 pid 应已写入');
      const gpid = Number(fs.readFileSync(gpidFile, 'utf8').trim());
      let alive = true;
      for (let i = 0; i < 20 && alive; i++) {
        try {
          process.kill(gpid, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch (_) {
          alive = false;
        }
      }
      if (alive) {
        try { process.kill(gpid, 'SIGKILL'); } catch (_) {}
      }
      assert.strictEqual(alive, false, 'killCliProcGroup 必须杀清抗 SIGTERM 的同组孙进程');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-D4 复核池八家顺序（Kimi→Qoder→豆包→DeepSeek→CodeBuddy→智谱→Kiro→Copilot）+ AutoClaw 硬停用零调用 + 额度估算 + O-1 回调同步', async () => {
    assert.deepStrictEqual([...CLI_REVIEWER_IDS], ['qoder', 'codebuddy', 'zhipu', 'kiro', 'autoclaw', 'copilot']);

    const wr = createWorkerRegistry();
    const diff = { files: [{ path: 'a.js', status: 'M', diffText: '+1' }] };
    const acceptance = [{ id: 'A1', text: 'ok' }];
    const testResult = { ran: true, passed: true, exitCode: 0, durationMs: 10, steps: [] };
    const passJson = JSON.stringify({
      verdict: 'pass',
      unmetAcceptanceIds: [],
      evidence: [{ acceptanceId: 'A1', file: 'a.js', summary: 'ok' }],
      summary: 'ok',
    });

    // 1) 验证完整顺序：前 6 家均失败 → 命中第 7 家 Kiro（Anthropic）（R8-A4 ① 新池序）
    const callOrder = [];
    const makeFail = (id) => ({
      projectChat: async () => {
        callOrder.push(id);
        return { ok: false, error: 'HTTP', detail: `${id} fail` };
      },
    });
    const rKiro = await runIndependentReview({
      writerProviderId: 'openai',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: (id) => (id === 'deepseek' || id === 'kimi' ? makeFail(id) : null),
      getReviewerProvider: (id) => {
        if (id === 'qoder' || id === 'codebuddy' || id === 'zhipu') return makeFail(id);
        if (id === 'kiro') {
          return {
            projectChat: async () => {
              callOrder.push('kiro');
              return { ok: true, message: { role: 'assistant', content: passJson }, actualModel: 'claude-sonnet-4.5', actualVendor: 'anthropic' };
            },
          };
        }
        return makeFail(id);
      },
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(rKiro.ok, true);
    assert.strictEqual(rKiro.reviewerProviderId, 'kiro');
    assert.strictEqual(rKiro.reviewerFamily, 'anthropic');
    assert.deepStrictEqual(callOrder, ['kimi', 'qoder', 'doubao', 'deepseek', 'codebuddy', 'zhipu', 'kiro']);

    // 2) Muse 裁定（11-24 21:20）：AutoClaw 不进复核池——即使「可用」且能返回 pass 也绝不调用；
    //    Kiro 未安装、Copilot 因写手为 GPT 调用前跳过 → 无可用复核者，复核失败而非落到 AutoClaw
    const order2 = [];
    const rAc = await runIndependentReview({
      writerProviderId: 'openai',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => {
        if (id === 'autoclaw') {
          return {
            projectChat: async () => {
              order2.push('autoclaw');
              return { ok: true, message: { role: 'assistant', content: passJson }, actualModel: AUTOCLAW_DEFAULT_MODEL, actualVendor: 'zhipu' };
            },
          };
        }
        return makeFail(id);
      },
      availabilityFn: async (id) => {
        if (id === 'kiro') return { available: false, error: 'CLI_NOT_FOUND' };
        if (id === 'autoclaw') return { available: true };
        return { available: false, error: 'UNAVAILABLE' };
      },
    });
    assert.strictEqual(rAc.ok, false, 'AutoClaw 移出复核池后，此场景应无可用复核者');
    assert.strictEqual(order2.includes('autoclaw'), false, '即使 AutoClaw 可用也绝不调用（零调用）');
    assert.strictEqual(rAc.attempts.some((a) => a.providerId === 'autoclaw'), false, 'AutoClaw 不应出现在候选尝试里');
    assert.ok(rAc.attempts.some((a) => a.providerId === 'copilot' && a.error === 'SAME_VENDOR_REVIEWER' && a.calls === 0));

    // 4) 未来若写手为 DeepSeek（如 DSH），DeepSeek Pro 与 CodeBuddy(deepseek-v4-pro) 自动跳过
    const dsWriterCalls = [];
    const rDsWriter = await runIndependentReview({
      writerProviderId: 'deepseek',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      codebuddyModel: 'deepseek-v4-pro',
      getProvider: (id) => ({
        projectChat: async () => {
          dsWriterCalls.push(id);
          return { ok: false, error: 'HTTP', detail: 'fail' };
        },
      }),
      getReviewerProvider: (id) => ({
        projectChat: async () => {
          dsWriterCalls.push(id);
          if (id === 'qoder') {
            return { ok: true, message: { role: 'assistant', content: passJson }, actualModel: 'Qwen4-Max', actualVendor: 'alibaba' };
          }
          return { ok: false, error: 'HTTP', detail: 'fail' };
        },
      }),
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(rDsWriter.ok, true);
    assert.strictEqual(rDsWriter.reviewerProviderId, 'qoder');
    assert.strictEqual(dsWriterCalls.includes('deepseek'), false, '写手为 DeepSeek 时绝不可调 DeepSeek Pro 复核');
    assert.strictEqual(dsWriterCalls.includes('codebuddy'), false, 'CodeBuddy 选 deepseek* 模型时也必须跳过');

    // 5) Quota 服务支持 kiro / autoclaw 本地估算与零 token 落盘
    const qTmp = makeTempDir('my-agent-r7d-quota-');
    try {
      const qStore = path.join(qTmp, 'quota.json');
      const qs = createQuotaService({ storePath: qStore });
      const snap = qs.getPublicSnapshot();
      assert.ok(snap.providers.kiro && snap.providers.kiro.source === 'estimated');
      assert.ok(snap.providers.autoclaw && snap.providers.autoclaw.source === 'estimated');
      const startRef = qs.recordInferenceStart({ providerId: 'autoclaw', channel: 'autoclaw' });
      qs.recordInferenceOutcome({ providerId: 'autoclaw', channel: 'autoclaw', ok: true, startedAt: startRef });
      const snap2 = qs.getPublicSnapshot();
      assert.strictEqual(snap2.providers.autoclaw.todayCalls, 1);
    } finally {
      fs.rmSync(qTmp, { recursive: true, force: true });
    }

    // 6) R7C-C O-1：createProjectManager 生成草稿时实算复核可用性，必须回调 onReviewerAvailabilityObserved 并把 kiro/autoclaw 写入确认卡文案
    const projTmp = makeTempDir('my-agent-r7d-o1-');
    try {
      fs.writeFileSync(path.join(projTmp, 'package.json'), JSON.stringify({ name: 'o1-proj', scripts: { test: 'node test.js' } }));
      fs.writeFileSync(path.join(projTmp, 'test.js'), 'console.log("ok");\n');
      let observedPayload = null;
      const pm = createProjectManager({
        getProvider: (id) =>
          id === 'deepseek'
            ? {
                projectChat: async () => ({
                  ok: true,
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({
                      goal: '测试 O-1',
                      statusSummary: '正常',
                      acceptance: [{ id: 'A1', text: '通过' }],
                      testCommand: 'npm test',
                      roundPlan: {
                        title: '第 1 轮',
                        tasks: [
                          {
                            id: 'T1',
                            title: '改代码',
                            providerId: 'openai',
                            capability: 'projectWrite',
                            instruction: 'ok',
                            dependsOn: [],
                          },
                        ],
                      },
                    }),
                  },
                }),
              }
            : null,
        getReviewerProvider: (id) => ({ id }),
        projectAvailabilityOf: async (id) => {
          if (id === 'openai' || id === 'deepseek' || id === 'autoclaw' || id === 'copilot') {
            return { authKind: id === 'autoclaw' ? 'gateway' : 'cli', available: true };
          }
          if (id === 'kiro') return { authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' };
          return { authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' };
        },
        onReviewerAvailabilityObserved: (map) => {
          observedPayload = map;
        },
      });
      const sel = pm.bindFolder(projTmp);
      assert.strictEqual(sel.ok, true, JSON.stringify(sel));
      const prop = await pm.proposeProject({ text: '修一下测试', maxRounds: 2 });
      assert.strictEqual(prop.ok, true, JSON.stringify(prop));
      assert.ok(observedPayload, '生成草稿时必须回调 onReviewerAvailabilityObserved 同步刷新面板');
      assert.strictEqual(observedPayload.copilot && observedPayload.copilot.available, true);
      // Muse 裁定：即使可用性覆盖声称 AutoClaw 就绪，草稿实算也必须硬停用（零探测）
      assert.strictEqual(observedPayload.autoclaw && observedPayload.autoclaw.available, false);
      assert.strictEqual(observedPayload.autoclaw && observedPayload.autoclaw.error, 'DISABLED');
      assert.strictEqual(observedPayload.autoclaw && observedPayload.autoclaw.statusText, '未启用（网关无法关工具）');
      assert.strictEqual(observedPayload.kiro && observedPayload.kiro.error, 'CLI_NOT_FOUND');
      assert.strictEqual(prop.draft.reviewerNotice.includes('AutoClaw'), false, '确认卡复核链不得列 AutoClaw: ' + prop.draft.reviewerNotice);
      assert.strictEqual(prop.draft.reviewerStatus.autoclaw.ready, false);
      assert.strictEqual(prop.draft.reviewerStatus.autoclaw.disabled, true);
      assert.strictEqual(prop.draft.reviewerStatus.kiro.ready, false);
    } finally {
      fs.rmSync(projTmp, { recursive: true, force: true });
    }
  });
}

module.exports = { runRound7dTests };

if (require.main === module) {
  const { test } = require('node:test');
  runRound7dTests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
