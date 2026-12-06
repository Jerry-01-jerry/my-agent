'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { chatCompletions, flushUsageRecords } = require('../providers/chat-completions');
const { createBalanceService } = require('../ipc/balance');
const { createFeatureMembers } = require('../project/feature-members');

const FIXTURE_MODEL = 'deepseek-v4.1-flash';
const MCP_SERVER = path.join(__dirname, 'fixtures', 's5f-mcp-server.js');

function makeTempDir(prefix = 's5f-b-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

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
    'data: {"model":"doubao-seed-2.0","choices":[{"delta":{"content":"好的"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":500,"total_tokens":1500}}\n\n',
    'data: [DONE]\n\n',
  ]);
}

function fakeSecretStore() {
  return {
    getProviderCredential: () => ({ apiKey: 'sk-s5fb-test' }),
    getCustomProviderCredential: () => null,
    listConfiguredKeys: () => ({ ok: true, customProviders: [] }),
  };
}

// 一个自述为 DeepSeek 的本地桩模型：先看方案、再调 MCP 工具、再派只读子任务、最后收尾。
function createStubProvider({ mcpToolArgs = { text: 'trace' } } = {}) {
  return {
    id: 'deepseek',
    family: 'deepseek',
    supportsToolCalls: true,
    replayAssistant: (msg) => msg,
    async projectChat(messages, options = {}) {
      const texts = messages.map((m) => String(m && m.content ? m.content : ''));
      const reply = (content, toolCalls) => ({
        ok: true,
        message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
        observedModel: FIXTURE_MODEL,
        usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
        usageReported: true,
      });
      if (texts.some((t) => t.includes('只读模式下快速查看'))) {
        return reply('方案：改 a.js、b.js、c.js 三处调用点，最后跑 node --test 验证。');
      }
      if (texts.some((t) => t.includes('独立只读排查子任务'))) {
        return reply('a.js:1 处是入口，改名后 b.js、c.js 同步即可。');
      }
      const defs = Array.isArray(options.tools) ? options.tools : [];
      const mcpTool = defs.find((d) => d && d.function && /lookup/.test(String(d.function.name)));
      const hasSubtaskTool = defs.some((d) => d && d.function && d.function.name === 'spawn_subtask');
      const toolResults = messages.filter((m) => m && m.role === 'tool').length;
      if (mcpTool && toolResults === 0) {
        return reply('', [{
          id: 'call_mcp_1',
          type: 'function',
          function: { name: mcpTool.function.name, arguments: JSON.stringify(mcpToolArgs) },
        }]);
      }
      if (hasSubtaskTool && toolResults <= 1) {
        return reply('', [{
          id: 'call_sub_1',
          type: 'function',
          function: { name: 'spawn_subtask', arguments: JSON.stringify({ prompt: '找一下 a.js 里的入口函数在哪' }) },
        }]);
      }
      return reply('已完成三文件改造（桩）。');
    },
  };
}

function featureMembersFor(provider, extras = {}) {
  const run = { signal: null, testCommand: null, featureEvidence: { calls: [] } };
  const members = createFeatureMembers({
    getRoster: () => [{
      id: 'deepseek',
      model: FIXTURE_MODEL,
      vendor: 'deepseek',
      roles: ['writer', 'reviewer'],
      enabled: true,
      ready: true,
      provider,
    }],
    getProvider: () => provider,
    getExecutor: () => null,
    config: { deepseek: { apiKey: 'sk-s5fb-test' } },
    invoke: async (_selection, fn) => fn(),
    run,
    reviewer: () => null,
    redact: (text) => text,
    ...extras,
  });
  return { members, run };
}

async function runS5fbTests(test) {
  await test('S5F-B ① 成功响应的 usage 记账进本机账本（豆包本地估算可读回）', async () => {
    const dir = makeTempDir();
    const ledger = path.join(dir, 'balance-estimates.json');
    const prevPath = process.env.MY_AGENT_BALANCE_PATH;
    const prevMode = process.env.MY_AGENT_BALANCE_RECORD;
    process.env.MY_AGENT_BALANCE_PATH = ledger;
    delete process.env.MY_AGENT_BALANCE_RECORD;
    try {
      const res = await chatCompletions({
        providerId: 'doubao',
        url: 'http://127.0.0.1:1/chat/completions',
        key: 'sk-s5fb',
        model: 'doubao-seed-2.0',
        fetchFn: async () => okStream(),
      }, [{ role: 'user', content: 'hi' }]);
      assert.equal(res.ok, true);
      await flushUsageRecords();

      const svc = createBalanceService({ estimateStorePath: ledger, secretStore: fakeSecretStore() });
      const bal = await svc.getBalances({ providerId: 'doubao' });
      const item = bal.items[0];
      assert.equal(bal.ok, true);
      assert.equal(item.calls, 1);
      assert.equal(item.inputTokens, 1000);
      assert.equal(item.outputTokens, 500);
      const ledgerJson = JSON.parse(fs.readFileSync(ledger, 'utf8'));
      assert.ok(ledgerJson.entries.doubao.estimatedFen > 0, '账本里应有大于 0 的估算花费');
      assert.match(item.displayText, /1 次调用/);

      // 失败响应不记账
      const bad = await chatCompletions({
        providerId: 'doubao',
        url: 'http://127.0.0.1:1/chat/completions',
        key: 'sk-s5fb',
        model: 'doubao-seed-2.0',
        fetchFn: async () => new Response('{"error":{"message":"bad"}}', { status: 400, headers: { 'content-type': 'application/json' } }),
      }, [{ role: 'user', content: 'hi' }]);
      assert.equal(bad.ok, false);
      await flushUsageRecords();
      const bal2 = await svc.getBalances({ providerId: 'doubao' });
      assert.equal(bal2.items[0].calls, 1);
    } finally {
      if (prevPath === undefined) delete process.env.MY_AGENT_BALANCE_PATH;
      else process.env.MY_AGENT_BALANCE_PATH = prevPath;
      if (prevMode === undefined) delete process.env.MY_AGENT_BALANCE_RECORD;
      else process.env.MY_AGENT_BALANCE_RECORD = prevMode;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('S5F-B ②③ 项目写手接入用户 MCP、大改自动先规划、允许只读子任务', async () => {
    const root = makeTempDir('s5f-b-proj-');
    try {
      fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = 1;\n');
      const provider = createStubProvider();
      const { members, run } = featureMembersFor(provider, {
        mcp: {
          servers: [{
            id: 's5fdemo',
            name: 's5fdemo',
            transport: 'stdio',
            command: process.execPath,
            args: [MCP_SERVER],
            enabled: true,
          }],
          connectTimeoutMs: 8000,
          callTimeoutMs: 8000,
        },
      });
      const task = {
        id: 'T1',
        title: '把三个文件的入口函数统一改名',
        providerId: 'deepseek',
        model: FIXTURE_MODEL,
        capability: 'projectWrite',
        writeScope: ['a.js', 'b.js', 'c.js'],
        instruction: '把 a.js、b.js、c.js 的入口函数统一改名并加注释',
      };
      const res = await members.write(task, { realPath: root }, [], []);
      assert.equal(res.ok, true, res.detail || res.error || '写手应成功');
      assert.ok(res.planPhase && res.planPhase.enabled === true, '跨三个文件应自动进入方案规划');
      assert.match(String(res.planPhase.planText), /方案/);

      const mcpCall = (res.toolCalls || []).find((c) => /lookup/.test(String(c.name)));
      assert.ok(mcpCall, '应调用一次 MCP 工具');
      assert.equal(mcpCall.ok, true);
      assert.ok(res.mcpSummary && res.mcpSummary.connected.length === 1, 'MCP 服务器应连上');
      assert.equal(res.mcpSummary.callLog.length >= 1, true);

      assert.equal((res.subtaskRuns || []).length, 1, '只读子任务应可用且被调用');
      assert.ok(run.featureEvidence.calls.length >= 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('S5F-B ③ 单文件小改不触发方案规划', async () => {
    const root = makeTempDir('s5f-b-small-');
    try {
      fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = 1;\n');
      const provider = {
        id: 'deepseek',
        family: 'deepseek',
        supportsToolCalls: true,
        replayAssistant: (msg) => msg,
        async projectChat() {
          return {
            ok: true,
            message: { role: 'assistant', content: '改好了。' },
            observedModel: FIXTURE_MODEL,
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            usageReported: true,
          };
        },
      };
      const { members } = featureMembersFor(provider);
      const res = await members.write({
        id: 'T2',
        title: '改一行文案',
        providerId: 'deepseek',
        model: FIXTURE_MODEL,
        capability: 'projectWrite',
        writeScope: ['a.js'],
        instruction: '把 a.js 的一行文案改短',
      }, { realPath: root }, [], []);
      assert.equal(res.ok, true, res.detail || res.error);
      assert.equal(res.planPhase, null, '单文件小改不应先规划');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

module.exports = { runS5fbTests };

if (require.main === module) {
  (async () => {
    const tests = [];
    const test = (name, fn) => tests.push({ name, fn });
    await runS5fbTests(test);
    let passed = 0;
    const failed = [];
    for (const t of tests) {
      try {
        await t.fn();
        passed++;
      } catch (err) {
        failed.push(`${t.name}: ${err && err.message}`);
      }
    }
    console.log(`${passed} passed, ${failed.length} failed`);
    for (const f of failed) console.log(`FAIL ${f}`);
    process.exitCode = failed.length ? 1 : 0;
  })();
}
