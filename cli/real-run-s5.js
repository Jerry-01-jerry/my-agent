#!/usr/bin/env node
'use strict';
// S5 真跑脚本（B1 MCP + S5F-B 三项修复 + BX 对标改进 + B2 用户自接 API 与官方/估算余额）
// 不打开/打印 .env；凭据走产品正常配置读法（providers/secret-store + providers/index）。
// 老板在终端执行：cd ~/Desktop/my-agent && node cli/real-run-s5.js
// 输出写入 docs/real-run-s5.log。
//
// S5F-B 三段走正式入口，不再看临时空账本：
// ① 用量记账：用生产请求层（providers/chat-completions）打一次本地假上游，先记账，再从账本读回；
// ② 项目写手 MCP：经 project/feature-members 的 write() 开真 MCP 服务器，由写手循环实际调用工具；
// ③ 大改规划 + 只读子任务：同一笔 write() 跨三个文件，自动进方案规划并派只读子任务。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { testMcpServer, createMcpToolSession } = require('../workers/mcp-client');
const { createBalanceService } = require('../ipc/balance');
const { defaultSecretStore, PROVIDER_ONBOARDING_GUIDE } = require('../providers/secret-store');
const { runApiWriterLoop } = require('../workers/api-writer');
const { createFeatureMembers } = require('../project/feature-members');
const { chatCompletions, flushUsageRecords } = require('../providers/chat-completions');
const providersIndex = require('../providers');

const DEFAULT_LOG_PATH = path.resolve(__dirname, '..', 'docs', 'real-run-s5.log');
const FIXTURE_MODEL = 'deepseek-v4.1-flash';
const LOCAL_MCP_SERVER = path.join(__dirname, '..', 'test', 'fixtures', 's5f-mcp-server.js');

function sseResponse(frames) {
  const body = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      for (const frame of frames) controller.enqueue(enc.encode(frame));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function okStream() {
  return sseResponse([
    'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":900,"completion_tokens":120,"total_tokens":1020}}\n\n',
    'data: [DONE]\n\n',
  ]);
}

// 写手桩：方案阶段出方案，主循环先调 MCP 工具、再派只读子任务、最后收尾。
function createWriterStub({ mcpToolArgs, expectMarker }) {
  const seen = [];
  let searched = false;
  let subtaskCalled = false;
  return {
    seen,
    id: 'deepseek',
    label: 'DeepSeek 桩',
    family: 'deepseek',
    supportsToolCalls: true,
    DEFAULT_MODEL: FIXTURE_MODEL,
    replayAssistant: (m) => m,
    async projectChat(messages, options = {}) {
      const texts = messages.map((m) => String(m && m.content ? m.content : ''));
      for (const m of messages) {
        if (m && m.role === 'tool') seen.push(String(m.content || ''));
      }
      const reply = (content, toolCalls) => ({
        ok: true,
        observedModel: FIXTURE_MODEL,
        usage: { inputTokens: 160, outputTokens: 40, totalTokens: 200 },
        message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
      });
      if (texts.some((t) => t.includes('只读模式下快速查看'))) {
        return reply('方案：改 a.js、b.js、c.js 三处调用点，最后跑 node test.js 验证。');
      }
      if (texts.some((t) => t.includes('独立只读排查子任务'))) {
        return reply('a.js:1 是入口，改名后 b.js、c.js 同步。');
      }
      const defs = Array.isArray(options.tools) ? options.tools : [];
      const names = defs.map((d) => (d && d.function ? String(d.function.name) : ''));
      // 只认 MCP 工具（名字以 mcp__ 开头），避免误撞内置同名工具（如 read_file）
      const mcpTool = defs.find((d) => d && d.function && /^mcp__/.test(String(d.function.name)));
      const hasSubtask = names.includes('spawn_subtask');
      const toolResults = messages.filter((m) => m && m.role === 'tool').length;
      const mcpDone = messages.some((m) => m && m.role === 'tool' && String(m.content || '').includes(expectMarker));
      // MCP 工具超过阈值会被折叠进 search_tools，先按需加载再调用
      if (!mcpTool && !searched && names.includes('search_tools')) {
        searched = true;
        return reply('', [{
          id: 's5fb_search_1',
          type: 'function',
          function: { name: 'search_tools', arguments: JSON.stringify({ query: '*' }) },
        }]);
      }
      if (mcpTool && !mcpDone && toolResults <= 1) {
        return reply('', [{
          id: 's5fb_mcp_1',
          type: 'function',
          function: { name: mcpTool.function.name, arguments: JSON.stringify(mcpToolArgs) },
        }]);
      }
      if (hasSubtask && mcpDone && !subtaskCalled) {
        subtaskCalled = true;
        return reply('', [{
          id: 's5fb_sub_1',
          type: 'function',
          function: { name: 'spawn_subtask', arguments: JSON.stringify({ prompt: '定位 a.js 的入口函数' }) },
        }]);
      }
      return reply('已完成三文件改造（桩）。');
    },
  };
}

async function runRealRunS5({ stub = false, logPath = DEFAULT_LOG_PATH } = {}) {
  const startedAt = Date.now();
  const sections = [];

  // 1) B1：真机连接公开官方 MCP（@modelcontextprotocol/server-filesystem）
  const mcpTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-s5-mcp-'));
  let mcpOk = false;
  let mcpDetail = '';
  try {
    fs.writeFileSync(path.join(mcpTmp, 's5-check.txt'), 'S5_MCP_FILESYSTEM_OK', 'utf8');
    if (stub) {
      mcpOk = true;
      mcpDetail = '[stub] 模拟连接 official-filesystem MCP，发现 16 个工具并读回 S5_MCP_FILESYSTEM_OK';
    } else {
      const spec = {
        id: 'official-fs',
        name: 'Official Filesystem MCP',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', mcpTmp],
      };
      const probe = await testMcpServer(spec, { connectTimeoutMs: 25000 });
      if (probe.ok) {
        const sess = await createMcpToolSession({ servers: [spec], connectTimeoutMs: 25000 });
        try {
          const readDef = sess.getToolDefs().find((d) => d.function.name.includes('read_file'));
          const callRes = readDef ? await sess.callTool(readDef.function.name, { path: path.join(mcpTmp, 's5-check.txt') }) : null;
          mcpOk = Boolean(callRes && callRes.ok && String(callRes.content || '').includes('S5_MCP_FILESYSTEM_OK'));
          mcpDetail = `server=${probe.serverInfo?.name}@${probe.serverInfo?.version}, tools=${probe.toolCount}, readResult=${callRes ? callRes.content : 'none'}`;
        } finally {
          await sess.close();
        }
      } else {
        mcpDetail = `连接失败: ${probe.error} (${probe.detail || ''})`;
      }
    }
  } finally {
    try { fs.rmSync(mcpTmp, { recursive: true, force: true }); } catch (_) {}
  }
  sections.push({ id: 'B1-MCP', ok: mcpOk, detail: mcpDetail });

  // 2) S5F-B：项目写手走 feature-members.write()，真开 MCP、跨三文件自动先规划、派只读子任务
  const writerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-s5fb-writer-'));
  let writerOk = false;
  let writerDetail = '';
  try {
    fs.writeFileSync(path.join(writerDir, 's5fb-check.txt'), 'S5FB_WRITER_MCP_OK', 'utf8');
    for (const name of ['a.js', 'b.js', 'c.js']) {
      fs.writeFileSync(path.join(writerDir, name), 'function main() { return 1; }\nmodule.exports = { main };\n', 'utf8');
    }
    const serverSpec = stub
      ? {
          id: 's5fb-local',
          name: 'S5F-B 本地 MCP',
          transport: 'stdio',
          command: process.execPath,
          args: [LOCAL_MCP_SERVER],
        }
      : {
          id: 'official-fs',
          name: 'Official Filesystem MCP',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', writerDir],
        };
    const mcpToolArgs = stub
      ? { text: 'writer' }
      : { path: path.join(writerDir, 's5fb-check.txt') };
    const expectMarker = stub ? 'S5_MCP_OK' : 'S5FB_WRITER_MCP_OK';
    const provider = createWriterStub({ mcpToolArgs, expectMarker });
    const run = { signal: null, testCommand: null, featureEvidence: { calls: [] } };
    const members = createFeatureMembers({
      getRoster: () => [{
        id: 'deepseek', model: FIXTURE_MODEL, vendor: 'deepseek',
        roles: ['writer', 'reviewer'], enabled: true, ready: true, provider,
      }],
      getProvider: () => provider,
      getExecutor: () => null,
      config: { deepseek: { apiKey: 'sk-s5fb-local' } },
      invoke: async (_selection, fn) => fn(),
      run,
      reviewer: () => null,
      redact: (text) => text,
      mcp: { servers: [serverSpec], connectTimeoutMs: 25000, callTimeoutMs: 25000 },
    });
    const res = await members.write({
      id: 'T-S5FB',
      title: '把三个文件的入口函数统一改名',
      providerId: 'deepseek',
      model: FIXTURE_MODEL,
      capability: 'projectWrite',
      writeScope: ['a.js', 'b.js', 'c.js'],
      instruction: '把 a.js、b.js、c.js 的入口函数统一改名并补注释',
    }, { realPath: writerDir }, [], []);
    const mcpCalls = (res.toolCalls || []).filter((c) => /^mcp__/.test(String(c.name)));
    const mcpCallOk = mcpCalls.some((c) => c.ok);
    const markerSeen = provider.seen.some((text) => text.includes(expectMarker));
    const connected = res.mcpSummary && Array.isArray(res.mcpSummary.connected) ? res.mcpSummary.connected.length : 0;
    const planned = Boolean(res.planPhase && res.planPhase.enabled && String(res.planPhase.planText || '').trim());
    const subtasks = (res.subtaskRuns || []).length;
    writerOk = Boolean(res.ok && mcpCallOk && markerSeen && connected >= 1 && planned && subtasks >= 1);
    writerDetail = `model=${res.observedModel || '(无)'}, mcpConnected=${connected}, mcpTools=${connected ? res.mcpSummary.connected.map((c) => `${c.id}(${c.toolCount})`).join('+') : 'none'}`
      + `, mcpCalls=${mcpCalls.map((c) => c.name).join(',') || 'none'}/${mcpCallOk ? 'ok' : 'fail'}, marker=${markerSeen ? expectMarker : 'missing'}`
      + `, planPhase=${planned ? `on(${res.planPhase.architectModel || 'same-model'},${res.planPhase.turns}轮)` : 'off'}`
      + `, subtaskRuns=${subtasks}, turns=${res.turns}`
      + `${res.ok ? '' : `, err=${res.error}:${res.detail || ''}`}`;
  } finally {
    try { fs.rmSync(writerDir, { recursive: true, force: true }); } catch (_) {}
  }
  sections.push({ id: 'S5F-B-Writer', ok: writerOk, detail: writerDetail });

  // 3) BX：项目地图 + todo_write + 精简提示词（用 DeepSeek 真跑或桩跑）
  const bxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-s5-bx-'));
  let bxOk = false;
  let bxDetail = '';
  try {
    fs.mkdirSync(path.join(bxDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(bxDir, 'src', 'calc.js'), 'function double(x) { return x * 2; }\nmodule.exports = { double };\n', 'utf8');
    fs.writeFileSync(path.join(bxDir, 'test.js'), 'const assert=require("assert");const {double,triple}=require("./src/calc");assert.strictEqual(double(3),6);assert.strictEqual(triple(3),9);console.log("BX_OK");\n', 'utf8');
    const hostMap = stub ? {} : providersIndex.loadHostReviewerConfig();
    const stubProv = {
      id: 'deepseek',
      label: 'DeepSeek 桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-s5-stub-1', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: (() => {
        let t = 0;
        return async () => {
          t += 1;
          if (t === 1) {
            return {
              ok: true,
              observedModel: 'deepseek-v4.1-flash',
              usage: { inputTokens: 160, outputTokens: 50, totalTokens: 210 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  { id: 't1', type: 'function', function: { name: 'todo_write', arguments: JSON.stringify({ todos: [{ id: '1', content: '加 triple 函数', status: 'in_progress' }] }) } },
                  { id: 't2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src/calc.js', old_text: 'module.exports = { double };', new_text: 'function triple(x) { return x * 3; }\nmodule.exports = { double, triple };' }) } },
                ],
              },
            };
          }
          if (t === 2) {
            return {
              ok: true,
              observedModel: 'deepseek-v4.1-flash',
              usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 't3', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node test.js' }) } }],
              },
            };
          }
          return { ok: true, observedModel: 'deepseek-v4.1-flash', usage: { inputTokens: 220, outputTokens: 20, totalTokens: 240 }, message: { role: 'assistant', content: '已完成 triple 并测通。' } };
        };
      })(),
    };
    const res = await runApiWriterLoop({
      providerId: 'deepseek',
      provider: stub ? stubProv : providersIndex.getApiWriterProvider('deepseek'),
      hostConfig: stub ? { apiKey: 'sk-s5-stub-1' } : (hostMap.deepseek || null),
      sandboxDir: bxDir,
      task: { goal: '在 src/calc.js 增加 triple(x) 并导出，先用 todo_write 列步骤，改完跑 node test.js 确认退出码为 0。', testCommand: 'node test.js' },
      enableWebTools: false,
      enableMcp: false,
      maxTurns: 8,
    });
    const passedCmd = (res.commandRuns || []).some((c) => c.passed);
    bxOk = Boolean(res.ok && res.projectMapIncluded && passedCmd);
    bxDetail = `model=${res.observedModel || '(无)'}, projectMap=${res.projectMapIncluded}, todos=${(res.todos || []).length}, turns=${res.turns}, testPassed=${passedCmd}${res.ok ? '' : `, err=${res.error}`}`;
  } finally {
    try { fs.rmSync(bxDir, { recursive: true, force: true }); } catch (_) {}
  }
  sections.push({ id: 'BX-Harness', ok: bxOk, detail: bxDetail });

  // 4) B2：安全列表脱敏 + 接入向导 + 官方/估算余额；S5F-B ① 先记账再读账本
  const balTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-s5-bal-'));
  const ledgerPath = path.join(balTmp, 'balance-estimates.json');
  const prevBalancePath = process.env.MY_AGENT_BALANCE_PATH;
  let b2Ok = false;
  let b2Detail = '';
  try {
    process.env.MY_AGENT_BALANCE_PATH = ledgerPath;
    const keysView = defaultSecretStore.listConfiguredKeys();
    const balSvc = createBalanceService({
      secretStore: defaultSecretStore,
      estimateStorePath: ledgerPath,
      ...(stub
        ? {
            httpGet: async (url) => url.includes('deepseek')
              ? { ok: true, status: 200, json: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '10.00' }] } }
              : { ok: true, status: 200, json: { code: 0, status: true, data: { available_balance: 20.0 } } },
          }
        : {}),
    });

    // 生产请求层打一次本地假上游（豆包走本地估算，不花钱、不联网），成功后 usage 应自动进账本
    const recorded = await chatCompletions({
      providerId: 'doubao',
      channel: 'doubao',
      url: 'http://127.0.0.1:9/v1/chat/completions',
      key: 'sk-s5fb-local',
      model: 'doubao-seed-2.0',
      fetchFn: async () => okStream(),
    }, [{ role: 'user', content: '只回复 OK' }]);
    await flushUsageRecords();
    let estEntry = null;
    try {
      const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      estEntry = ledger.entries && ledger.entries.doubao ? ledger.entries.doubao : null;
    } catch (_) {}

    const bal = await balSvc.getBalances();
    const summary = bal.items.map((i) => `${i.providerId}:${i.displayText}`).join(' | ');
    const doubaoItem = bal.items.find((i) => i.providerId === 'doubao') || null;
    b2Ok = Boolean(keysView.ok && bal.ok && PROVIDER_ONBOARDING_GUIDE.length >= 6
      && recorded.ok && estEntry && estEntry.calls >= 1 && estEntry.estimatedFen > 0);
    b2Detail = `guides=${PROVIDER_ONBOARDING_GUIDE.length}, call=${recorded.ok ? 'ok' : recorded.error}, `
      + `recorded[doubao: calls=${estEntry ? estEntry.calls : 0}, in=${estEntry ? estEntry.inputTokens : 0}, `
      + `out=${estEntry ? estEntry.outputTokens : 0}, fen=${estEntry ? estEntry.estimatedFen : 0}], `
      + `doubaoReadBack=${doubaoItem ? doubaoItem.displayText : 'none'}, balances=[${summary}]`;
  } finally {
    if (prevBalancePath === undefined) delete process.env.MY_AGENT_BALANCE_PATH;
    else process.env.MY_AGENT_BALANCE_PATH = prevBalancePath;
    try { fs.rmSync(balTmp, { recursive: true, force: true }); } catch (_) {}
  }
  sections.push({ id: 'B2-Keys-Balance', ok: b2Ok, detail: b2Detail });

  const finishedAt = Date.now();
  const lines = [
    `# S5 真跑日志（B1 MCP + S5F-B 记账/写手 MCP/自动规划 + BX 对标改进 + B2 自接 API 与余额${stub ? ' · 桩自证' : ''}）`,
    `Node 版本：${process.version}`,
    `耗时：${((finishedAt - startedAt) / 1000).toFixed(1)}s`,
    '',
    ...sections.map((s) => `- [${s.ok ? 'PASS' : 'FAIL'}] ${s.id}: ${s.detail}`),
    '',
  ];
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, lines.join('\n'), 'utf8');
  return { ok: sections.every((s) => s.ok), logPath, sections };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const stub = argv.includes('--stub');
  const logIdx = argv.indexOf('--log');
  const logPath = logIdx >= 0 && argv[logIdx + 1] ? path.resolve(argv[logIdx + 1]) : DEFAULT_LOG_PATH;
  runRealRunS5({ stub, logPath }).then((out) => {
    for (const s of out.sections) console.log(`  ${s.ok ? 'PASS' : 'FAIL'} ${s.id}: ${s.detail}`);
    console.log(`日志已写入：${out.logPath}`);
    if (!out.ok) process.exit(1);
  });
}

module.exports = { runRealRunS5 };
