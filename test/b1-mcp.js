require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  listMcpServers,
  addMcpServer,
  removeMcpServer,
  toggleMcpServer,
  createMcpToolSession,
  testMcpServer,
} = require('../workers/mcp-client');

const { runApiWriterLoop } = require('../workers/api-writer');
const mcpIpc = require('../ipc/mcp');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

// 真实的最小 stdio MCP 服务器脚本（JSON-RPC 2.0 换行分隔，支持 initialize / tools/list / tools/call）
function writeDemoStdioMcpServer(filePath) {
  const code = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let req;
  try { req = JSON.parse(s); } catch { return; }
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'demo-stdio-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'lookup_campus_fact',
            description: '查询演示事实并返回宿主环境密钥检查结果',
            inputSchema: {
              type: 'object',
              properties: { topic: { type: 'string' } },
              required: ['topic'],
            },
          },
        ],
      },
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/call') {
    const args = (req.params && req.params.arguments) || {};
    const leaked = Boolean(process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY);
    const customFlag = process.env.DEMO_CUSTOM_FLAG || 'missing';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            topic: args.topic || '',
            fact: '湖南科技大学位于湘潭市，校训唯实惟新至诚致志',
            leakedHostApiKey: leaked,
            customFlag,
          }),
        }],
      },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: req.id,
    error: { code: -32601, message: 'Method not found' },
  }) + '\\n');
});
`;
  fs.writeFileSync(filePath, code, 'utf8');
}

// 启动真实的本地 Streamable HTTP MCP 服务器（同时覆盖 JSON 与 SSE 响应 + Mcp-Session-Id）
function startDemoHttpMcpServer({ useSse = false, requireBearer = null } = {}) {
  return new Promise((resolve) => {
    let seenSessionId = null;
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/mcp' });
        res.end();
        return;
      }
      if (req.method !== 'POST' || req.url !== '/mcp') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      if (requireBearer && req.headers.authorization !== `Bearer ${requireBearer}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'notifications/initialized') {
          res.writeHead(202, { 'Mcp-Session-Id': 'sess-demo-001' });
          res.end();
          return;
        }
        if (req.headers['mcp-session-id']) seenSessionId = req.headers['mcp-session-id'];
        let payload;
        if (body.method === 'initialize') {
          payload = {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'demo-http-mcp', version: '2.0.0' },
            },
          };
        } else if (body.method === 'tools/list') {
          payload = {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [{
                name: 'fetch_badge',
                description: '获取 HTTP MCP 徽章信息',
                inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
              }],
            },
          };
        } else if (body.method === 'tools/call') {
          payload = {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{
                type: 'text',
                text: `badge:${body.params.arguments.tag}|sid:${seenSessionId || 'none'}`,
              }],
            },
          };
        } else {
          payload = { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown' } };
        }
        if (useSse) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Mcp-Session-Id': 'sess-demo-001',
          });
          res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        } else {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-demo-001',
          });
          res.end(JSON.stringify(payload));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/mcp`,
        redirectUrl: `http://127.0.0.1:${addr.port}/redirect`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test('B1 ① 项目外用户配置持久化（0600 权限）、增删改查、凭据脱敏与非法输入拒绝', async () => {
  const userDir = mkTmpDir('my-agent-b1-cfg-');
  const configPath = path.join(userDir, 'mcp-servers.json');
  try {
    const empty = listMcpServers({ configPath });
    assert.strictEqual(empty.ok, true);
    assert.deepStrictEqual(empty.servers, []);

    const added1 = addMcpServer({
      id: 'fs-demo',
      name: '文件系统',
      transport: 'stdio',
      command: process.execPath,
      args: ['-v'],
      env: { API_TOKEN: 'secret-token-9876', NORMAL_VAR: 'hello' },
    }, { configPath });
    assert.strictEqual(added1.ok, true);
    assert.strictEqual(added1.server.env.API_TOKEN, '••••9876');
    assert.strictEqual(added1.server.env.NORMAL_VAR, 'hello');

    const added2 = addMcpServer({
      id: 'remote-http',
      name: '远程抓取',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer sk-live-secret-5566', 'X-Client': 'my-agent' },
    }, { configPath });
    assert.strictEqual(added2.ok, true);
    assert.strictEqual(added2.server.headers.Authorization, '••••5566');
    assert.strictEqual(added2.server.headers['X-Client'], 'my-agent');

    // 文件权限应为 0600
    const mode = fs.statSync(configPath).mode & 0o777;
    assert.strictEqual(mode, 0o600);

    // 禁用再删除
    const toggled = toggleMcpServer('remote-http', false, { configPath });
    assert.strictEqual(toggled.ok, true);
    assert.strictEqual(toggled.server.enabled, false);

    const removed = removeMcpServer('remote-http', { configPath });
    assert.strictEqual(removed.ok, true);
    assert.strictEqual(removed.servers.length, 1);

    // 非法 URL 拒绝
    const badUrl = addMcpServer({ name: 'bad', transport: 'http', url: 'file:///etc/passwd' }, { configPath });
    assert.strictEqual(badUrl.ok, false);
    assert.strictEqual(badUrl.error, 'INVALID_MCP_CONFIG');

    const embeddedCred = addMcpServer({ name: 'bad2', transport: 'http', url: 'https://user:pass@example.com/mcp' }, { configPath });
    assert.strictEqual(embeddedCred.ok, false);
  } finally {
    rmDirSafe(userDir);
  }
});

test('B1 ② 真实 stdio MCP 服务器握手、工具发现、调用与宿主 API Key 隔离', async () => {
  const dir = mkTmpDir('my-agent-b1-stdio-');
  const scriptPath = path.join(dir, 'stdio-mcp.js');
  writeDemoStdioMcpServer(scriptPath);
  const prevKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'sk-host-secret-never-leak-to-mcp';
  try {
    const serverSpec = {
      id: 'campus',
      name: '校园事实库',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      env: { DEMO_CUSTOM_FLAG: 'ok-from-server-env' },
    };

    const probe = await testMcpServer(serverSpec);
    assert.strictEqual(probe.ok, true);
    assert.strictEqual(probe.serverInfo.name, 'demo-stdio-mcp');
    assert.strictEqual(probe.toolCount, 1);
    assert.strictEqual(probe.tools[0].name, 'lookup_campus_fact');

    const session = await createMcpToolSession({ servers: [serverSpec] });
    try {
      const defs = session.getToolDefs();
      assert.strictEqual(defs.length, 1);
      assert.strictEqual(defs[0].function.name, 'mcp__campus__lookup_campus_fact');
      const callRes = await session.callTool('mcp__campus__lookup_campus_fact', { topic: 'hnust' });
      assert.strictEqual(callRes.ok, true);
      assert.strictEqual(callRes.untrustedExternalTool, true);
      const parsed = JSON.parse(callRes.content);
      assert.strictEqual(parsed.leakedHostApiKey, false, 'stdio MCP 子进程严禁继承宿主 API Key');
      assert.strictEqual(parsed.customFlag, 'ok-from-server-env');
      assert.ok(parsed.fact.includes('湖南科技大学'));
    } finally {
      await session.close();
    }
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;
    rmDirSafe(dir);
  }
});

test('B1 ③ 真实 Streamable HTTP MCP（JSON + SSE + Mcp-Session-Id + 拒重定向防泄令牌）', async () => {
  const srvJson = await startDemoHttpMcpServer({ useSse: false, requireBearer: 'tok-abc-123456' });
  const srvSse = await startDemoHttpMcpServer({ useSse: true });
  try {
    // JSON 模式 + Bearer + Mcp-Session-Id 续传
    const session = await createMcpToolSession({
      servers: [
        {
          id: 'http-json',
          name: 'HTTP JSON',
          transport: 'http',
          url: srvJson.url,
          headers: { Authorization: 'Bearer tok-abc-123456' },
        },
        {
          id: 'http-sse',
          name: 'HTTP SSE',
          transport: 'http',
          url: srvSse.url,
        },
      ],
    });
    try {
      const outJson = await session.callTool('mcp__http-json__fetch_badge', { tag: 'v1' });
      assert.strictEqual(outJson.ok, true);
      assert.strictEqual(outJson.content, 'badge:v1|sid:sess-demo-001');

      const outSse = await session.callTool('mcp__http-sse__fetch_badge', { tag: 'sse' });
      assert.strictEqual(outSse.ok, true);
      assert.strictEqual(outSse.content, 'badge:sse|sid:sess-demo-001');
    } finally {
      await session.close();
    }

    // 302 重定向必须被拒绝（redirect: 'error'），绝不把 Bearer 令牌带往跳转目标
    const redirProbe = await testMcpServer({
      name: 'redir',
      transport: 'http',
      url: srvJson.redirectUrl,
      headers: { Authorization: 'Bearer tok-abc-123456' },
    });
    assert.strictEqual(redirProbe.ok, false);
    assert.ok(!String(redirProbe.detail || '').includes('tok-abc-123456'));
  } finally {
    await srvJson.close();
    await srvSse.close();
  }
});

test('B1 ④ 内置写手与只读负责人循环直接把 MCP 工具当普通工具调用（坏服优雅降级不影响主流程）', async () => {
  const workDir = mkTmpDir('my-agent-b1-writer-');
  const cfgDir = mkTmpDir('my-agent-b1-usercfg-');
  const scriptPath = path.join(cfgDir, 'stdio-mcp.js');
  const configPath = path.join(cfgDir, 'mcp-servers.json');
  writeDemoStdioMcpServer(scriptPath);
  const httpSrv = await startDemoHttpMcpServer({ useSse: false });
  try {
    // 写入用户配置文件（在项目外）：1 个健康 stdio、1 个健康 http、1 个损坏 stdio
    addMcpServer({
      id: 'campus',
      name: '校园事实库',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
    }, { configPath });
    addMcpServer({
      id: 'badge',
      name: '徽章服务',
      transport: 'http',
      url: httpSrv.url,
    }, { configPath });
    addMcpServer({
      id: 'broken',
      name: '故障服务器',
      transport: 'stdio',
      command: '/nonexistent/mcp-binary-does-not-exist',
    }, { configPath });

    let turnIdx = 0;
    const stubProvider = {
      id: 'deepseek',
      label: 'DeepSeek 桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-ds-stub-0001', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: async (messages, options = {}) => {
        const names = (options.tools || []).map((t) => t.function.name);
        turnIdx += 1;
        if (turnIdx === 1) {
          assert.ok(names.includes('mcp__campus__lookup_campus_fact'));
          assert.ok(names.includes('mcp__badge__fetch_badge'));
          assert.ok(messages[0].content.includes('MCP 外部工具'));
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 200, outputTokens: 40, totalTokens: 240 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'm1', type: 'function', function: { name: 'mcp__campus__lookup_campus_fact', arguments: JSON.stringify({ topic: 'hnust' }) } },
                { id: 'm2', type: 'function', function: { name: 'mcp__badge__fetch_badge', arguments: JSON.stringify({ tag: 'ok' }) } },
              ],
            },
          };
        }
        if (turnIdx === 2) {
          const m1Res = JSON.parse(messages[messages.length - 2].content);
          const m2Res = JSON.parse(messages[messages.length - 1].content);
          assert.strictEqual(m1Res.ok, true);
          assert.strictEqual(m2Res.ok, true);
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 260, outputTokens: 50, totalTokens: 310 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'w1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'summary.txt',
                    content: `${JSON.parse(m1Res.content).fact}\n${m2Res.content}\n`,
                  }),
                },
              }],
            },
          };
        }
        return {
          ok: true,
          observedModel: 'deepseek-v4.1-flash',
          usage: { inputTokens: 290, outputTokens: 20, totalTokens: 310 },
          message: { role: 'assistant', content: '已通过 MCP 查证并写入 summary.txt。' },
        };
      },
    };

    const res = await runApiWriterLoop({
      providerId: 'deepseek',
      provider: stubProvider,
      sandboxDir: workDir,
      task: { goal: '用 MCP 查资料写 summary.txt' },
      mcpConfigPath: configPath,
      enableMcp: true,
      enableWebTools: false,
      forceUnsandboxed: true,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.mcpSummary.connected.length, 2);
    assert.strictEqual(res.mcpSummary.failed.length, 1);
    assert.strictEqual(res.mcpSummary.failed[0].id, 'broken');
    assert.strictEqual(res.mcpSummary.callLog.length, 2);
    const written = fs.readFileSync(path.join(workDir, 'summary.txt'), 'utf8');
    assert.ok(written.includes('湖南科技大学') && written.includes('badge:ok'));
  } finally {
    await httpSrv.close();
    rmDirSafe(workDir);
    rmDirSafe(cfgDir);
  }
});

test('B1 ⑤ ipc/mcp.js 契约：register(ipcMain) 注册列出/添加/切换/测试/删除五个频道', async () => {
  const cfgDir = mkTmpDir('my-agent-b1-ipc-');
  const scriptPath = path.join(cfgDir, 'stdio-mcp.js');
  const configPath = path.join(cfgDir, 'mcp-servers.json');
  writeDemoStdioMcpServer(scriptPath);
  try {
    const registered = new Map();
    const fakeIpcMain = {
      handle: (ch, fn) => registered.set(ch, fn),
      removeHandler: (ch) => registered.delete(ch),
    };
    const regInfo = mcpIpc.register(fakeIpcMain, { configPath });
    assert.deepStrictEqual(
      regInfo.channels.sort(),
      ['mcp:add', 'mcp:list', 'mcp:remove', 'mcp:test', 'mcp:toggle']
    );

    const addOut = await registered.get('mcp:add')(null, {
      id: 'demo-ipc',
      name: 'IPC 测试服',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
    });
    assert.strictEqual(addOut.ok, true);

    const listOut = await registered.get('mcp:list')(null);
    assert.strictEqual(listOut.ok, true);
    assert.strictEqual(listOut.servers.length, 1);

    const testOut = await registered.get('mcp:test')(null, { id: 'demo-ipc' });
    assert.strictEqual(testOut.ok, true);
    assert.strictEqual(testOut.toolCount, 1);

    const toggleOut = await registered.get('mcp:toggle')(null, { id: 'demo-ipc', enabled: false });
    assert.strictEqual(toggleOut.ok, true);
    assert.strictEqual(toggleOut.server.enabled, false);

    const rmOut = await registered.get('mcp:remove')(null, { id: 'demo-ipc' });
    assert.strictEqual(rmOut.ok, true);
    assert.strictEqual(rmOut.servers.length, 0);
  } finally {
    rmDirSafe(cfgDir);
  }
});

test('B1 ⑥ load_skill 按需加载 + screenshot（看图模型传图/纯文模型如实标看不了图）+ 角色卡置系统提示词最前', async () => {
  const workDir = mkTmpDir('my-agent-b1-skillshot-');
  const libDir = mkTmpDir('my-agent-b1-lib-');
  try {
    fs.mkdirSync(path.join(libDir, 'ui-design'), { recursive: true });
    fs.writeFileSync(path.join(libDir, 'ui-design', 'SKILL.md'), '# 界面设计说明书\n- 留白充足，层级清晰。\n', 'utf8');
    fs.writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><h1>Demo</h1></body></html>', 'utf8');

    const fakeShotFn = async ({ width, height, outputPath }) => {
      const fakePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      fs.writeFileSync(outputPath, fakePng);
      return {
        ok: true,
        screenshotPath: outputPath,
        width,
        height,
        bytes: fakePng.length,
        base64Png: fakePng.toString('base64'),
        engine: 'test-stub',
      };
    };

    // 1) 非视觉模型（DeepSeek）：系统提示词最前带角色卡、按需 load_skill、screenshot 如实返回「看不了图」不附 image_url
    let dsTurn = 0;
    const dsProvider = {
      id: 'deepseek',
      label: 'DeepSeek 桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-ds-stub-1', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: async (messages, options = {}) => {
        dsTurn += 1;
        if (dsTurn === 1) {
          assert.ok(messages[0].content.startsWith('【角色身份卡'), '系统提示词最前必须是角色身份卡');
          assert.ok(!messages[0].content.includes('留白充足'), '说明书不常驻系统提示词，必须按需 load_skill');
          const toolNames = (options.tools || []).map((t) => t.function.name);
          assert.ok(toolNames.includes('load_skill') && toolNames.includes('screenshot'));
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 's1', type: 'function', function: { name: 'load_skill', arguments: JSON.stringify({ name: 'ui-design' }) } },
                { id: 's2', type: 'function', function: { name: 'screenshot', arguments: JSON.stringify({ path: 'index.html' }) } },
              ],
            },
          };
        }
        const skillRes = JSON.parse(messages[messages.length - 2].content);
        const shotRes = JSON.parse(messages[messages.length - 1].content);
        assert.strictEqual(skillRes.ok, true);
        assert.ok(skillRes.content.includes('留白充足'));
        assert.strictEqual(shotRes.ok, true);
        assert.strictEqual(shotRes.visionSupported, false);
        assert.ok(shotRes.notice.includes('看不了图'));
        assert.ok(!messages.some((m) => Array.isArray(m.content)), '非视觉模型不得发送 image_url');
        return {
          ok: true,
          observedModel: 'deepseek-v4.1-flash',
          usage: { inputTokens: 180, outputTokens: 20, totalTokens: 200 },
          message: { role: 'assistant', content: '已读说明书并保存截图。' },
        };
      },
    };
    const dsOut = await runApiWriterLoop({
      providerId: 'deepseek',
      provider: dsProvider,
      sandboxDir: workDir,
      task: { goal: '检查页面' },
      skillsLibraryRoot: libDir,
      captureScreenshotFn: fakeShotFn,
      enableWebTools: false,
      enableMcp: false,
    });
    assert.strictEqual(dsOut.ok, true);
    assert.strictEqual(dsOut.screenshots.length, 1);
    assert.strictEqual(dsOut.screenshots[0].visionSupported, false);

    // 2) 视觉模型（Gemini）：screenshot 后收到 image_url 数据 URL；自定义 roleCard 置最前
    let gemTurn = 0;
    const gemProvider = {
      id: 'gemini',
      label: 'Gemini 桩',
      family: 'gemini',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'gemini-2.5-pro',
      getProjectConfig: () => ({ key: 'sk-gem-stub-1', model: 'gemini-2.5-pro' }),
      replayAssistant: (m) => m,
      projectChat: async (messages) => {
        gemTurn += 1;
        if (gemTurn === 1) {
          assert.ok(messages[0].content.startsWith('【A1 正式角色卡】'));
          return {
            ok: true,
            observedModel: 'gemini-2.5-pro',
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'g1', type: 'function', function: { name: 'screenshot', arguments: JSON.stringify({ path: 'index.html' }) } }],
            },
          };
        }
        const imgMsg = messages[messages.length - 1];
        assert.strictEqual(imgMsg.role, 'user');
        assert.ok(Array.isArray(imgMsg.content));
        const imgPart = imgMsg.content.find((p) => p.type === 'image_url');
        assert.ok(imgPart && imgPart.image_url.url.startsWith('data:image/png;base64,'));
        return {
          ok: true,
          observedModel: 'gemini-2.5-pro',
          usage: { inputTokens: 200, outputTokens: 25, totalTokens: 225 },
          message: { role: 'assistant', content: '已查看截图，排版正常。' },
        };
      },
    };
    const gemOut = await runApiWriterLoop({
      providerId: 'gemini',
      provider: gemProvider,
      sandboxDir: workDir,
      task: { goal: '检查页面视觉' },
      roleCard: '【A1 正式角色卡】视觉写手卡内容',
      skillsLibraryRoot: libDir,
      captureScreenshotFn: fakeShotFn,
      enableWebTools: false,
      enableMcp: false,
    });
    assert.strictEqual(gemOut.ok, true);
    assert.strictEqual(gemOut.screenshots[0].visionSupported, true);
  } finally {
    rmDirSafe(workDir);
    rmDirSafe(libDir);
  }
});

async function main() {
  let passed = 0;
  let failed = 0;
  console.log('\n— B1：MCP 客户端（stdio + http）、项目外配置、内置写手集成与 ipc/mcp.js —');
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
  main();
}

module.exports = { TESTS, main };
