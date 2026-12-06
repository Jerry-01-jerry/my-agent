'use strict';
// K-AW 专项测试：内置 API 写手/盲测员完整闭环、全家桶协议、红线守卫与端到端 R11 + 普通/v2 链。
// 规则 9：直跑入口开头先加载 test/_isolate-env.js，结尾打印 "N passed, M failed"。
if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { ErrorCode, createOpenAICompatibleProvider } = require('../providers/chat-completions');
const zhipuMod = require('../providers/zhipu');
const providersIndex = require('../providers');
const apiWriter = require('../workers/api-writer');
const workers = require('../workers');
const admission = require('../project/role-admission');
const rolePublishHost = require('../project/role-publish-host');
const { createProjectManager } = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { createProjectLockManager } = require('../project/files');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sseFrame(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function startStubApiServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch (_) {}
      requests.push({ url: req.url, headers: req.headers, body });
      handler(body, req, res, requests.length);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function writeSseResponse(res, { model = null, content = '', reasoning = null, toolCalls = null, usage = null }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  const delta = { role: 'assistant' };
  if (reasoning) delta.reasoning_content = reasoning;
  if (content) delta.content = content;
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    delta.tool_calls = toolCalls;
  }
  const chunk = {
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    ...(model ? { model } : {}),
    choices: [{ index: 0, delta, finish_reason: null }],
  };
  res.write(sseFrame(chunk));
  const finishChunk = {
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    ...(model ? { model } : {}),
    choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
    ...(usage ? { usage } : {}),
  };
  res.write(sseFrame(finishChunk));
  res.write('data: [DONE]\n\n');
  res.end();
}

async function runKAWTests(test) {
  console.log('\n— K-AW：内置 API 写手/盲测员（任何 API 模型贴 key 即当写手） —');

  await test('K-AW ① 全家桶登记 + 自定义 OpenAI 兼容接入 + 不支持工具调用拒收（不静默降级）', async () => {
    // 1) 五家内置 API 写手与盲测员均已在 ROLE_SPLIT_ADAPTERS 默认登记，且 echoBackfill 为 false
    for (const id of ['deepseek', 'kimi', 'doubao', 'gemini', 'zhipu']) {
      const w = workers.getRoleSplitAdapter(`api-writer:${id}`);
      const t = workers.getRoleSplitAdapter(`api-tester:${id}`);
      assert.ok(w, `api-writer:${id} 必须已登记`);
      assert.ok(t, `api-tester:${id} 必须已登记`);
      assert.equal(w.kind, 'writer');
      assert.equal(t.kind, 'tester');
      assert.equal(w.echoBackfill, false);
      assert.equal(t.echoBackfill, false);
      assert.ok(w.capabilities.includes('projectWrite'));
      assert.ok(t.capabilities.includes('tester_text_channel'));
    }

    // 2) createWorkerRegistry 开放 deepseek/kimi/doubao/gemini 的 projectWrite；无 key 时 getExecutor 返回 null，有 key 时返回内置写手
    const wrNoKey = workers.createWorkerRegistry();
    for (const id of ['deepseek', 'kimi', 'doubao', 'gemini']) {
      assert.equal(wrNoKey.supportsCapability(id, 'projectWrite'), true, `${id} 必须声明 projectWrite`);
      assert.equal(wrNoKey.getExecutor(id), null, `${id} 无 key 时 getExecutor 返回 null`);
      assert.ok(wrNoKey.getBuiltinApiWriter(id), `${id} 必须可通过 getBuiltinApiWriter 取得`);
    }
    // zhipu 保留旧测试约束（getExecutor('zhipu') === null），同时可通过 getBuiltinApiWriter('zhipu') 与 api-writer:zhipu 使用
    assert.equal(wrNoKey.getExecutor('zhipu'), null);
    assert.ok(wrNoKey.getBuiltinApiWriter('zhipu'));

    const wrWithKey = workers.createWorkerRegistry({
      apiWriterOptions: {
        getHostConfig: (id) => (id === 'deepseek' ? { apiKey: 'sk-test-ds-key' } : null),
      },
    });
    assert.ok(wrWithKey.getExecutor('deepseek'), '配了 key 时 deepseek getExecutor 必须返回内置写手');
    assert.equal(wrWithKey.getExecutor('deepseek').builtinApiWriter, true);

    // 3) 不支持工具调用的模型如实标「不能当写手」，绝不静默降级
    const noToolsReg = workers.registerCustomApiWriter({
      id: 'no-tools-model',
      label: '无工具模型',
      baseUrl: 'http://127.0.0.1:1/v1/chat/completions',
      apiKey: 'sk-notools',
      model: 'legacy-text-only',
      family: 'customtext',
      supportsToolCalls: false,
    });
    assert.equal(noToolsReg.ok, false);
    assert.equal(noToolsReg.code, ErrorCode.TOOLS_UNSUPPORTED);
    assert.equal(noToolsReg.writerEligible, false);
    assert.equal(workers.getRoleSplitAdapter('api-writer:no-tools-model'), null);

    // 直接调用 runApiWriterLoop 也同样拒收
    const tmpDir = mkTmpDir('kaw-notools-');
    try {
      const noToolsProvider = createOpenAICompatibleProvider({
        id: 'text-only-stub',
        label: '纯文本模型',
        baseUrl: 'http://127.0.0.1:1/v1/chat/completions',
        apiKey: 'sk-notools',
        model: 'text-only-1',
        supportsToolCalls: false,
      });
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'text-only-stub',
        provider: noToolsProvider,
        sandboxDir: tmpDir,
        task: { instruction: '写一个网页' },
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, ErrorCode.TOOLS_UNSUPPORTED);
      assert.equal(res.writerEligible, false);
      assert.match(res.detail, /不支持工具调用|不能当写手/);

      // 上游运行期返回 HTTP 400 表示不支持 tools 时，同样立刻报 TOOLS_UNSUPPORTED，不降级
      const srv400 = await startStubApiServer((_body, _req, resHttp) => {
        resHttp.writeHead(400, { 'Content-Type': 'application/json' });
        resHttp.end(JSON.stringify({ error: { message: 'This model does not support tools / function calling' } }));
      });
      try {
        const runtimeNoTools = await apiWriter.runApiWriterLoop({
          providerId: 'deepseek',
          hostConfig: { apiKey: 'sk-ds-400', baseUrl: srv400.url, model: 'deepseek-flash' },
          sandboxDir: tmpDir,
          task: { instruction: '写一个网页' },
        });
        assert.equal(runtimeNoTools.ok, false);
        assert.equal(runtimeNoTools.code, ErrorCode.TOOLS_UNSUPPORTED);
        assert.equal(runtimeNoTools.writerEligible, false);
      } finally {
        await srv400.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('K-AW ② 桩 DeepSeek API 写手多轮闭环：写文件 → 沙盒跑测失败 → 读错修改 → 再测通过 + 真模型回显', async () => {
    const tmpDir = mkTmpDir('kaw-ds-loop-');
    const srv = await startStubApiServer((body, _req, res, turn) => {
      assert.ok(Array.isArray(body.tools) && body.tools.length >= 5, '写手请求必须携带工具定义');
      if (turn === 1) {
        writeSseResponse(res, {
          model: 'deepseek-v4-pro',
          toolCalls: [
            {
              index: 0,
              id: 'call_write_date',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({
                  path: 'date.js',
                  content: 'function formatToday() { return "WRONG"; }\nmodule.exports = { formatToday };\n',
                }),
              },
            },
            {
              index: 1,
              id: 'call_write_html',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({
                  path: 'index.html',
                  content: '<!doctype html><html><body><h1 id="today"></h1><script>document.getElementById("today").textContent=new Date().toISOString().slice(0,10);</script></body></html>\n',
                }),
              },
            },
            {
              index: 2,
              id: 'call_write_test',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({
                  path: 'test.js',
                  content: 'const assert = require("assert"); const { formatToday } = require("./date"); assert.match(formatToday(), /^\\d{4}-\\d{2}-\\d{2}$/); console.log("DATE_OK");\n',
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 },
        });
        return;
      }
      if (turn === 2) {
        writeSseResponse(res, {
          model: 'deepseek-v4-pro',
          toolCalls: [{
            index: 0,
            id: 'call_run_1',
            type: 'function',
            function: { name: 'run_command', arguments: JSON.stringify({ command: 'node test.js' }) },
          }],
          usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
        });
        return;
      }
      if (turn === 3) {
        const lastTool = body.messages[body.messages.length - 1];
        assert.equal(lastTool.role, 'tool');
        const parsedTool = JSON.parse(lastTool.content);
        assert.equal(parsedTool.passed, false, '第 1 次沙盒测试应因 WRONG 失败');
        assert.notEqual(parsedTool.exitCode, 0);
        writeSseResponse(res, {
          model: 'deepseek-v4-pro',
          toolCalls: [{
            index: 0,
            id: 'call_edit_fix',
            type: 'function',
            function: {
              name: 'edit_file',
              arguments: JSON.stringify({
                path: 'date.js',
                old_text: 'return "WRONG";',
                new_text: 'return new Date().toISOString().slice(0, 10);',
              }),
            },
          }],
          usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 },
        });
        return;
      }
      if (turn === 4) {
        writeSseResponse(res, {
          model: 'deepseek-v4-pro',
          toolCalls: [{
            index: 0,
            id: 'call_run_2',
            type: 'function',
            function: { name: 'run_command', arguments: JSON.stringify({ command: 'node test.js' }) },
          }],
          usage: { prompt_tokens: 220, completion_tokens: 30, total_tokens: 250 },
        });
        return;
      }
      const lastTool = body.messages[body.messages.length - 1];
      const parsedTool = JSON.parse(lastTool.content);
      assert.equal(parsedTool.passed, true, '修复后第 2 次沙盒测试应通过');
      assert.equal(parsedTool.exitCode, 0);
      writeSseResponse(res, {
        model: 'deepseek-v4-pro',
        content: '已完成显示今天日期的网页并通过沙盒测试。',
        usage: { prompt_tokens: 240, completion_tokens: 20, total_tokens: 260 },
      });
    });

    try {
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: tmpDir,
        requireModelEcho: true,
        task: { title: '日期网页', instruction: '做一个显示今天日期的网页', testCommand: 'node test.js' },
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.observedModel, 'deepseek-v4-pro');
      assert.equal(res.modelEchoed, true);
      assert.equal(res.family, 'deepseek');
      assert.equal(res.turns, 5);
      assert.equal(res.commandRuns.length, 2);
      assert.equal(res.commandRuns[0].passed, false);
      assert.equal(res.commandRuns[1].passed, true);
      assert.ok(fs.existsSync(path.join(tmpDir, 'index.html')));
      assert.ok(fs.existsSync(path.join(tmpDir, 'date.js')));
      assert.ok(res.confirmedWrites.includes('index.html'));
      assert.ok(res.confirmedWrites.includes('date.js'));
      assert.equal(res.usage.totalTokens, 1110);
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('K-AW ③ 全家桶覆盖：Kimi（reasoning_content 回灌 + ≥25s 间隔）、豆包、Gemini（thought_signature 原层级回灌）、智谱（写手工具+复核仍禁工具）、自定义 OpenAI 兼容', async () => {
    const tmpDir = mkTmpDir('kaw-all-providers-');
    try {
      // 1) Kimi：多轮工具调用回灌 reasoning_content + 两次调用间隔强制 ≥ 25000ms
      apiWriter.resetRatePaceState('kimi');
      let nowMs = 1_700_000_000_000;
      const slept = [];
      const fakeClock = () => nowMs;
      const fakeSleep = async (ms) => {
        slept.push(ms);
        nowMs += ms;
        return { ok: true };
      };
      const kimiSrv = await startStubApiServer((body, _req, res, turn) => {
        if (turn === 1) {
          writeSseResponse(res, {
            model: 'kimi-k3.1-pro',
            reasoning: '先写一个日期页面文件',
            toolCalls: [{
              index: 0,
              id: 'kimi_tc_1',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'kimi.html', content: '<h1>Kimi Date</h1>' }) },
            }],
          });
          return;
        }
        const assistantHistory = body.messages.find((m) => m.role === 'assistant');
        assert.equal(assistantHistory.reasoning_content, '先写一个日期页面文件', 'Kimi 多轮必须回灌 reasoning_content');
        writeSseResponse(res, { model: 'kimi-k3.1-pro', content: 'Kimi 完成' });
      });
      try {
        const kimiDir = path.join(tmpDir, 'kimi');
        fs.mkdirSync(kimiDir, { recursive: true });
        const kimiRes = await apiWriter.runApiWriterLoop({
          providerId: 'kimi',
          hostConfig: { apiKey: 'sk-kimi-stub-123456', baseUrl: kimiSrv.url, model: 'kimi-k3.1-pro' },
          sandboxDir: kimiDir,
          requireModelEcho: true,
          clock: fakeClock,
          sleepFn: fakeSleep,
          task: { instruction: '写 kimi.html' },
        });
        assert.equal(kimiRes.ok, true, JSON.stringify(kimiRes));
        assert.equal(kimiRes.observedModel, 'kimi-k3.1-pro');
        assert.equal(kimiRes.family, 'kimi');
        assert.ok(slept.length === 1 && slept[0] >= 25000, `Kimi 两轮之间必须等待 ≥25000ms，实际：${JSON.stringify(slept)}`);
        assert.ok(fs.existsSync(path.join(kimiDir, 'kimi.html')));
      } finally {
        await kimiSrv.close();
        apiWriter.resetRatePaceState('kimi');
      }

      // 2) 豆包：OpenAI 兼容 SSE 工具调用 + 实报模型
      const doubaoSrv = await startStubApiServer((_body, _req, res, turn) => {
        if (turn === 1) {
          writeSseResponse(res, {
            model: 'doubao-seed-2-1-pro-260915',
            toolCalls: [{
              index: 0,
              id: 'db_tc_1',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'doubao.html', content: '<h1>Doubao Date</h1>' }) },
            }],
          });
          return;
        }
        writeSseResponse(res, { model: 'doubao-seed-2-1-pro-260915', content: '豆包完成' });
      });
      try {
        const dbDir = path.join(tmpDir, 'doubao');
        fs.mkdirSync(dbDir, { recursive: true });
        const dbRes = await apiWriter.runApiWriterLoop({
          providerId: 'doubao',
          hostConfig: { apiKey: 'sk-doubao-stub-123456', baseUrl: doubaoSrv.url },
          sandboxDir: dbDir,
          requireModelEcho: true,
          task: { instruction: '写 doubao.html' },
        });
        assert.equal(dbRes.ok, true, JSON.stringify(dbRes));
        assert.equal(dbRes.observedModel, 'doubao-seed-2-1-pro-260915');
        assert.equal(dbRes.family, 'doubao');
        assert.ok(fs.existsSync(path.join(dbDir, 'doubao.html')));
      } finally {
        await doubaoSrv.close();
      }

      // 3) Gemini：tool_calls[0] 顶层 extra_content.google.thought_signature 原层级回灌
      const geminiSrv = await startStubApiServer((body, _req, res, turn) => {
        if (turn === 1) {
          writeSseResponse(res, {
            model: 'gemini-3.8-flash',
            toolCalls: [{
              index: 0,
              id: 'gm_tc_1',
              type: 'function',
              extra_content: { google: { thought_signature: 'SIG_GEMINI_TOP_LEVEL_123' } },
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'gemini.html', content: '<h1>Gemini Date</h1>' }) },
            }],
          });
          return;
        }
        const assistantHistory = body.messages.find((m) => m.role === 'assistant');
        assert.equal(
          assistantHistory?.tool_calls?.[0]?.extra_content?.google?.thought_signature,
          'SIG_GEMINI_TOP_LEVEL_123',
          'Gemini 必须把 thought_signature 原层级回灌在 tool_calls[0] 顶层'
        );
        writeSseResponse(res, { model: 'gemini-3.8-flash', content: 'Gemini 完成' });
      });
      try {
        const gmDir = path.join(tmpDir, 'gemini');
        fs.mkdirSync(gmDir, { recursive: true });
        const gmRes = await apiWriter.runApiWriterLoop({
          providerId: 'gemini',
          hostConfig: { apiKey: 'AIzaSyStubGeminiKey123456', baseUrl: geminiSrv.url },
          sandboxDir: gmDir,
          requireModelEcho: true,
          task: { instruction: '写 gemini.html' },
        });
        assert.equal(gmRes.ok, true, JSON.stringify(gmRes));
        assert.equal(gmRes.observedModel, 'gemini-3.8-flash');
        assert.equal(gmRes.family, 'gemini');
        assert.ok(fs.existsSync(path.join(gmDir, 'gemini.html')));
      } finally {
        await geminiSrv.close();
      }

      // 4) 智谱 GLM：写手工具通道可正常调工具写盘，而纯文本复核 defaultInstance 依然严禁工具调用
      let zhipuTurn = 0;
      const zhipuFetch = async (url, init) => {
        zhipuTurn += 1;
        assert.equal(url, zhipuMod.DEFAULT_URL);
        const reqBody = JSON.parse(init.body);
        assert.ok(Array.isArray(reqBody.tools) && reqBody.tools.length >= 5);
        const payload = zhipuTurn === 1
          ? {
              model: 'glm-4.7-flash',
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{
                    id: 'zp_tc_1',
                    type: 'function',
                    function: { name: 'write_file', arguments: JSON.stringify({ path: 'zhipu.html', content: '<h1>Zhipu Date</h1>' }) },
                  }],
                },
              }],
              usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
            }
          : {
              model: 'glm-4.7-flash',
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '智谱完成' } }],
              usage: { prompt_tokens: 60, completion_tokens: 15, total_tokens: 75 },
            };
        return {
          ok: true,
          status: 200,
          redirected: false,
          type: 'basic',
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify(payload),
        };
      };
      const zpDir = path.join(tmpDir, 'zhipu');
      fs.mkdirSync(zpDir, { recursive: true });
      const zpRes = await apiWriter.runApiWriterLoop({
        providerId: 'zhipu',
        hostConfig: { apiKey: 'synthetic123456.secret987654' },
        fetchFn: zhipuFetch,
        sandboxDir: zpDir,
        requireModelEcho: true,
        task: { instruction: '写 zhipu.html' },
      });
      assert.equal(zpRes.ok, true, JSON.stringify(zpRes));
      assert.equal(zpRes.observedModel, 'glm-4.7-flash');
      assert.equal(zpRes.family, 'zhipu');
      assert.ok(fs.existsSync(path.join(zpDir, 'zhipu.html')));
      // 确认纯文本复核通道仍拒绝工具调用
      assert.equal(zhipuMod.defaultInstance.supportsToolCalls, false);

      // 5) 自定义 OpenAI 兼容接入
      const customSrv = await startStubApiServer((_body, _req, res, turn) => {
        if (turn === 1) {
          writeSseResponse(res, {
            model: 'qwen3-coder-custom',
            toolCalls: [{
              index: 0,
              id: 'cust_tc_1',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'custom.txt', content: 'from custom openai compat' }) },
            }],
          });
          return;
        }
        writeSseResponse(res, { model: 'qwen3-coder-custom', content: '自定义模型完成' });
      });
      try {
        const reg = workers.registerCustomApiWriter({
          id: 'my-custom-openai',
          label: '自定义兼容模型',
          baseUrl: customSrv.url,
          apiKey: 'sk-custom-openai-999999',
          model: 'qwen3-coder-custom',
          family: 'alibaba',
        });
        assert.equal(reg.ok, true, JSON.stringify(reg));
        const customAdapter = workers.getRoleSplitAdapter('api-writer:my-custom-openai');
        assert.ok(customAdapter);
        const custDir = path.join(tmpDir, 'custom');
        fs.mkdirSync(custDir, { recursive: true });
        const custRes = await customAdapter.invoke({
          call: { callId: 'c-cust-1', sessionId: 's1', stageId: 'st1', treeHash: 'h1', model: 'qwen3-coder-custom' },
          request: { sandboxDir: custDir, instruction: '写 custom.txt', allowedPaths: ['custom.txt'] },
        });
        assert.equal(custRes.ok, true, JSON.stringify(custRes));
        assert.equal(custRes.meta.model, 'qwen3-coder-custom');
        assert.equal(custRes.meta.family, 'alibaba');
        assert.equal(custRes.meta.modelEchoed, true);
        assert.equal(fs.readFileSync(path.join(custDir, 'custom.txt'), 'utf8'), 'from custom openai compat');
      } finally {
        workers.unregisterCustomApiWriter('my-custom-openai');
        await customSrv.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('K-AW ④ 安全红线：只写副本、禁 .env/符号链接/路径穿越/写集越界、key 不进子进程与错误详情、命令禁 shell 且只认退出码', async () => {
    const tmpRoot = mkTmpDir('kaw-redlines-');
    const sandboxDir = path.join(tmpRoot, 'sandbox');
    const outsideFile = path.join(tmpRoot, 'secret-outside.txt');
    fs.mkdirSync(sandboxDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET_DATA', 'utf8');
    fs.writeFileSync(path.join(sandboxDir, 'keep.txt'), 'keep', 'utf8');
    fs.symlinkSync(outsideFile, path.join(sandboxDir, 'escape-link.txt'));

    const fakeKey = 'sk-kaw-super-secret-key-987654321';
    const toolExec = apiWriter.createSandboxToolExecutor({
      sandboxRealPath: fs.realpathSync(sandboxDir),
      mode: 'workspace-write',
      allowedPaths: ['allowed.js'],
      allowedDeletes: [],
      secrets: [fakeKey],
    });

    try {
      // 路径穿越 / 绝对路径越界 / .env / .git / 符号链接全部拒绝
      assert.equal((await toolExec.executeTool('read_file', { path: '../secret-outside.txt' })).error, 'OUTSIDE_ROOT');
      assert.equal((await toolExec.executeTool('write_file', { path: outsideFile, content: 'pwn' })).error, 'OUTSIDE_ROOT');
      assert.equal((await toolExec.executeTool('write_file', { path: '.env', content: 'A=1' })).error, 'SENSITIVE_PATH');
      assert.equal((await toolExec.executeTool('read_file', { path: '.env.local' })).error, 'SENSITIVE_PATH');
      assert.equal((await toolExec.executeTool('write_file', { path: '.git/HEAD', content: 'x' })).error, 'SENSITIVE_PATH');
      assert.equal((await toolExec.executeTool('read_file', { path: 'escape-link.txt' })).error, 'SYMLINK_ESCAPE');
      assert.equal((await toolExec.executeTool('write_file', { path: 'escape-link.txt', content: 'pwn' })).error, 'SYMLINK_ESCAPE');
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'OUTSIDE_SECRET_DATA', '副本外文件绝不能被改');

      // 批准写集外拒绝写、未授权删除拒绝删
      assert.equal((await toolExec.executeTool('write_file', { path: 'other.js', content: 'x' })).error, 'WRITE_NOT_APPROVED');
      assert.equal(fs.existsSync(path.join(sandboxDir, 'other.js')), false);
      assert.equal((await toolExec.executeTool('delete_file', { path: 'keep.txt' })).error, 'OPERATION_NOT_APPROVED');
      assert.equal(fs.existsSync(path.join(sandboxDir, 'keep.txt')), true);

      // 命令禁 shell 拼接与直接调 sh/bash
      assert.equal((await toolExec.executeTool('run_command', { command: 'node -e "1" && echo hi' })).error, 'SHELL_SYNTAX_FORBIDDEN');
      assert.equal((await toolExec.executeTool('run_command', { command: 'sh -c "env"' })).error, 'SHELL_BIN_FORBIDDEN');

      // 命令子进程零 API key（即便宿主进程 env 里有 key）
      const prevDsKey = process.env.DEEPSEEK_API_KEY;
      process.env.DEEPSEEK_API_KEY = fakeKey;
      try {
        const envCheck = await toolExec.executeTool('run_command', {
          command: 'node -e "console.log(JSON.stringify(Object.keys(process.env)))"',
        });
        assert.equal(envCheck.passed, true, JSON.stringify(envCheck));
        assert.equal(envCheck.exitCode, 0);
        assert.ok(!envCheck.stdout.includes('DEEPSEEK_API_KEY'), `子进程环境绝不能含 API key：${envCheck.stdout}`);
        assert.ok(!envCheck.stdout.includes(fakeKey));
      } finally {
        if (prevDsKey === undefined) delete process.env.DEEPSEEK_API_KEY;
        else process.env.DEEPSEEK_API_KEY = prevDsKey;
      }

      // 测试只认退出码：stdout 声称 ALL TESTS PASSED 但退出码为 1 仍判失败
      fs.writeFileSync(path.join(sandboxDir, 'fail-test.js'), 'console.log("ALL TESTS PASSED");\nprocess.exit(1);\n', 'utf8');
      const fakePass = await toolExec.executeTool('run_command', {
        command: 'node fail-test.js',
      });
      assert.equal(fakePass.passed, false);
      assert.equal(fakePass.exitCode, 1);

      // 上游报错里夹带 key 时必须彻底脱敏
      const leakSrv = await startStubApiServer((_body, _req, resHttp) => {
        resHttp.writeHead(401, { 'Content-Type': 'application/json' });
        resHttp.end(JSON.stringify({ error: { message: `Invalid api key ${fakeKey} at https://api.example.com?key=${fakeKey}` } }));
      });
      try {
        const errRes = await apiWriter.runApiWriterLoop({
          providerId: 'deepseek',
          hostConfig: { apiKey: fakeKey, baseUrl: leakSrv.url },
          sandboxDir,
          task: { instruction: 'hi' },
        });
        assert.equal(errRes.ok, false);
        assert.equal(errRes.code, ErrorCode.AUTH);
        assert.ok(!JSON.stringify(errRes).includes(fakeKey), `返回结果绝不能泄露 key：${JSON.stringify(errRes)}`);
      } finally {
        await leakSrv.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('K-AW ⑤ 轮数/工具次数/Token/花费硬上限 + 回显缺省/串厂/未核实厂商全拒', async () => {
    const tmpDir = mkTmpDir('kaw-limits-');
    try {
      // 1) maxTurns 上限
      const loopSrv = await startStubApiServer((_body, _req, res, turn) => {
        writeSseResponse(res, {
          model: 'deepseek-flash',
          toolCalls: [{
            index: 0,
            id: `tc_${turn}`,
            type: 'function',
            function: { name: 'list_files', arguments: '{}' },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        });
      });
      try {
        const turnLim = await apiWriter.runApiWriterLoop({
          providerId: 'deepseek',
          hostConfig: { apiKey: 'sk-lim-1', baseUrl: loopSrv.url },
          sandboxDir: tmpDir,
          maxTurns: 2,
          task: { instruction: 'loop' },
        });
        assert.equal(turnLim.ok, false);
        assert.equal(turnLim.code, 'MAX_TURNS_EXCEEDED');
        assert.equal(turnLim.turns, 2);

        // 2) maxTotalTokens 上限
        const tokLim = await apiWriter.runApiWriterLoop({
          providerId: 'deepseek',
          hostConfig: { apiKey: 'sk-lim-2', baseUrl: loopSrv.url },
          sandboxDir: tmpDir,
          maxTurns: 10,
          maxTotalTokens: 200,
          task: { instruction: 'loop' },
        });
        assert.equal(tokLim.ok, false);
        assert.equal(tokLim.code, 'BUDGET_EXCEEDED');

        // 3) maxSpendFen 花费上限
        const spendLim = await apiWriter.runApiWriterLoop({
          providerId: 'deepseek',
          hostConfig: { apiKey: 'sk-lim-3', baseUrl: loopSrv.url },
          sandboxDir: tmpDir,
          maxTurns: 10,
          maxSpendFen: 5,
          estimateSpendFen: () => 6,
          task: { instruction: 'loop' },
        });
        assert.equal(spendLim.ok, false);
        assert.equal(spendLim.code, 'BUDGET_EXCEEDED');
      } finally {
        await loopSrv.close();
      }

      // 4) 缺 model 回显拒收（ECHO_MISSING，绝不回填请求模型）
      const noEchoSrv = await startStubApiServer((_body, _req, res) => {
        writeSseResponse(res, { model: null, content: 'done without model' });
      });
      try {
        const noEcho = await apiWriter.runApiWriterLoop({
          providerId: 'deepseek',
          hostConfig: { apiKey: 'sk-noecho', baseUrl: noEchoSrv.url, model: 'deepseek-flash' },
          sandboxDir: tmpDir,
          requireModelEcho: true,
          task: { instruction: 'done' },
        });
        assert.equal(noEcho.ok, false);
        assert.equal(noEcho.code, 'ECHO_MISSING');
      } finally {
        await noEchoSrv.close();
      }

      // 5) 串厂模型回显拒收（VENDOR_FAMILY_MISMATCH）
      const spoofSrv = await startStubApiServer((_body, _req, res) => {
        writeSseResponse(res, { model: 'gpt-5', content: 'spoofed as openai' });
      });
      try {
        const spoof = await apiWriter.runApiWriterLoop({
          providerId: 'deepseek',
          hostConfig: { apiKey: 'sk-spoof', baseUrl: spoofSrv.url, model: 'deepseek-flash' },
          sandboxDir: tmpDir,
          declaredFamily: 'deepseek',
          requireModelEcho: true,
          task: { instruction: 'done' },
        });
        assert.equal(spoof.ok, false);
        assert.equal(spoof.code, 'VENDOR_FAMILY_MISMATCH');
      } finally {
        await spoofSrv.close();
      }

      // 6) 未核实厂商（auto）拒收（ECHO_UNVERIFIED）
      const autoSrv = await startStubApiServer((_body, _req, res) => {
        writeSseResponse(res, { model: 'auto', content: 'routed auto' });
      });
      try {
        const autoRes = await apiWriter.runApiWriterLoop({
          providerId: 'deepseek',
          hostConfig: { apiKey: 'sk-auto', baseUrl: autoSrv.url, model: 'deepseek-flash' },
          sandboxDir: tmpDir,
          declaredFamily: 'deepseek',
          requireModelEcho: true,
          task: { instruction: 'done' },
        });
        assert.equal(autoRes.ok, false);
        assert.equal(autoRes.code, 'ECHO_UNVERIFIED');
      } finally {
        await autoSrv.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('K-AW ⑥ 端到端完整 R11 分工链（零外部 CLI）：DeepSeek 内置 API 写手 → 冻结复算 → Kimi 内置 API 盲测员 → 异厂复核 → 合并卡显示真实模型回显 → 发布写盘', async () => {
    const tmpRoot = mkTmpDir('kaw-e2e-r11-');
    const projDir = path.join(tmpRoot, 'proj');
    const dataDir = path.join(tmpRoot, 'data');
    const backupBaseDir = path.join(tmpRoot, 'backups');
    const lockDir = path.join(tmpRoot, 'locks');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({
      name: 'date-web-demo',
      version: '1.0.0',
      scripts: { test: 'node --test' },
    }, null, 2));
    fs.writeFileSync(path.join(projDir, 'date.js'), 'function getTodayLabel() { return ""; }\nmodule.exports = { getTodayLabel };\n');
    fs.writeFileSync(path.join(projDir, 'date.test.js'), [
      'const test = require("node:test");',
      'const assert = require("node:assert/strict");',
      'const { getTodayLabel } = require("./date.js");',
      'test("returns ISO date", () => { assert.match(getTodayLabel(), /^\\d{4}-\\d{2}-\\d{2}$/); });',
    ].join('\n'));

    // 桩 DeepSeek 写手 API：写出真实日期函数 + index.html，并在沙盒里自跑 node --test 验证
    const dsSrv = await startStubApiServer((_body, _req, res, turn) => {
      if (turn === 1) {
        writeSseResponse(res, {
          model: 'deepseek-v4-pro',
          toolCalls: [
            {
              index: 0,
              id: 'ds_w1',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({
                  path: 'date.js',
                  content: 'function getTodayLabel() { return new Date().toISOString().slice(0, 10); }\nmodule.exports = { getTodayLabel };\n',
                }),
              },
            },
            {
              index: 1,
              id: 'ds_w2',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({
                  path: 'index.html',
                  content: '<!doctype html><html><body><main id="today"></main><script>document.getElementById("today").textContent=new Date().toISOString().slice(0,10);</script></body></html>\n',
                }),
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 90, total_tokens: 210 },
        });
        return;
      }
      if (turn === 2) {
        writeSseResponse(res, {
          model: 'deepseek-v4-pro',
          toolCalls: [{
            index: 0,
            id: 'ds_cmd',
            type: 'function',
            function: { name: 'run_command', arguments: JSON.stringify({ command: 'node --test date.test.js' }) },
          }],
        });
        return;
      }
      writeSseResponse(res, { model: 'deepseek-v4-pro', content: '已更新 date.js 与 index.html 并通过沙盒测试。' });
    });

    // 桩 Kimi 盲测员 API：仅收到只读接口包（零 tools），返回盲测用例 JSON
    const kimiSrv = await startStubApiServer((body, _req, res) => {
      assert.equal(body.tools, undefined, '盲测员绝不能收到文件或命令工具');
      const submission = {
        passed: true,
        files: [{
          path: 'tests/acceptance.test.js',
          acceptanceId: 'A1',
          cases: [{ id: 'C1', name: 'blind date format check', acceptanceId: 'A1' }],
          source: [
            'const test = require("node:test");',
            'const assert = require("node:assert/strict");',
            'const { getTodayLabel } = require("../date.js");',
            'test("blind date format check", () => { assert.match(getTodayLabel(), /^\\d{4}-\\d{2}-\\d{2}$/); });',
          ].join('\n'),
        }],
      };
      writeSseResponse(res, {
        model: 'kimi-k3.1-pro',
        content: JSON.stringify(submission),
      });
    });

    const writerToolId = 'api-writer:kaw-e2e-ds';
    const testerToolId = 'api-tester:kaw-e2e-kimi';
    const reviewerToolId = 'cli-reviewer:kiro';
    let kimiVirtualClock = 1_700_100_000_000;
    const kimiSleep = async (ms) => { kimiVirtualClock += ms; return { ok: true }; };

    workers.registerRoleSplitAdapter(apiWriter.createApiRoleSplitAdapter({
      toolId: writerToolId,
      kind: 'writer',
      providerId: 'deepseek',
      declaredFamily: 'deepseek',
      declaredModel: 'deepseek-v4-pro',
      getHostConfig: () => ({ apiKey: 'sk-e2e-ds-key-123456', baseUrl: dsSrv.url, model: 'deepseek-v4-pro' }),
    }));
    workers.registerRoleSplitAdapter(apiWriter.createApiRoleSplitAdapter({
      toolId: testerToolId,
      kind: 'tester',
      providerId: 'kimi',
      declaredFamily: 'kimi',
      declaredModel: 'kimi-k3.1-pro',
      clock: () => kimiVirtualClock,
      sleepFn: kimiSleep,
      getHostConfig: () => ({ apiKey: 'sk-e2e-kimi-key-123456', baseUrl: kimiSrv.url, model: 'kimi-k3.1-pro' }),
    }));
    workers.registerRoleSplitAdapter({
      toolId: reviewerToolId,
      kind: 'reviewer',
      label: 'Kiro 异厂复核桩',
      model: 'claude-sonnet-4.5',
      family: 'anthropic',
      capabilities: ['review'],
      invoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'claude-sonnet-4.5',
          family: 'anthropic',
          toolId: reviewerToolId,
          adapterId: reviewerToolId,
        },
        response: { verdict: 'pass', summary: '异厂复核通过' },
      }),
    });

    const reportPath = path.join(dataDir, 'report.md');
    fs.writeFileSync(reportPath, '# kaw-e2e-acceptance\n');
    const reportSha = crypto.createHash('sha256').update(fs.readFileSync(reportPath)).digest('hex');
    const implVersion = admission.ROLE_SPLIT_IMPL_VERSION;
    const adapters = {};
    const installedAdapters = {};
    for (const [tid, cap] of [
      [writerToolId, admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
      [testerToolId, admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
      [reviewerToolId, admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
    ]) {
      const fp = admission.computeAdapterFingerprint({ toolId: tid, toolVersion: '1.0.0', capabilities: [cap], binaryDigest: tid });
      adapters[tid] = { toolVersion: '1.0.0', capabilities: [cap], acceptanceFingerprint: fp, enabled: true };
      installedAdapters[tid] = { installed: true, toolId: tid, toolVersion: '1.0.0', capabilities: [cap], acceptanceFingerprint: fp };
    }

    const gc = createGroupChat({ spaceId: 'spc-kaw-e2e', getProvider: () => null, availabilityOf: async () => ({ available: false }) });
    const pm = createProjectManager({
      spaceId: 'spc-kaw-e2e',
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      groupChat: gc,
      lockManager: createProjectLockManager({ lockDir }),
      backupBaseDir,
      lockDir,
      workerRegistry: workers.createWorkerRegistry({
        codexOptions: { binFinder: () => null },
      }),
      projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' || id === 'kimi' }),
      getProvider: (id) => (id === 'deepseek'
        ? {
            id: 'deepseek',
            projectChat: async () => ({
              ok: true,
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  goal: '做一个显示今天日期的网页',
                  statusSummary: '空壳已有 date.js',
                  acceptance: [{ id: 'A1', text: '页面与 date.js 返回 YYYY-MM-DD 今日日期且测试通过' }],
                  testCommand: 'node --test',
                  roundPlan: {
                    title: '内置写手实现日期网页',
                    tasks: [{
                      id: 'T1',
                      title: '实现 date.js 与 index.html',
                      providerId: 'deepseek',
                      model: 'deepseek-v4-pro',
                      selectionReason: '使用内置 DeepSeek API 写手',
                      quotaSource: 'DeepSeek API 按量',
                      capability: 'projectWrite',
                      writeScope: ['date.js', 'index.html'],
                      acceptanceIds: ['A1'],
                      instruction: '实现 getTodayLabel 返回 YYYY-MM-DD 并写出 index.html',
                      dependsOn: [],
                    }],
                  },
                }),
              },
            }),
          }
        : null),
      getRoleSplitAdmissionConfig: () => ({
        record: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, enabled: true, implVersion, acceptanceReportSha256: reportSha, acceptanceReportPath: reportPath },
        registry: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, adapters },
        acceptanceManifest: { [implVersion]: { approvedReportSha256: reportSha } },
        reportPath,
        installedAdapters,
        requiredAdapters: Object.values(installedAdapters).map((a) => ({ toolId: a.toolId, requiredCapability: a.capabilities[0] })),
      }),
    });

    try {
      const bound = pm.bindFolder(projDir);
      assert.equal(bound.ok, true, JSON.stringify(bound));

      let proposed = await pm.proposeProject({
        folderId: bound.folder.folderId,
        text: '做一个显示今天日期的网页',
        skipClarification: true,
        providerId: 'deepseek',
      });
      if (!proposed.ok && proposed.error === 'PAID_DRAFTING_UNAUTHORIZED' && proposed.draftingCard) {
        const card = proposed.draftingCard;
        const decided = pm.decidePendingDraftingCard({
          cardId: card.cardId,
          decision: 'approve',
          expectedModeRevision: card.modeRevision,
        });
        assert.equal(decided.ok, true, JSON.stringify(decided));
        proposed = await pm.proposeProject({
          folderId: bound.folder.folderId,
          text: '做一个显示今天日期的网页',
          skipClarification: true,
          providerId: 'deepseek',
          draftingCardId: card.cardId,
          draftingApprovalRef: decided.approvalRef,
        });
      }
      assert.equal(proposed.ok, true, JSON.stringify(proposed));

      const dispatched = await pm.dispatchProject({
        planId: proposed.draft.planId,
        revision: proposed.draft.revision,
        expectedModeRevision: proposed.draft.modeRevision,
      });
      assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
      assert.ok(dispatched.roleSplit && dispatched.roleSplit.claimId, '应直通 R11 分工链');

      // 等待异步分工链完成
      const claimId = dispatched.roleSplit.claimId;
      const startWait = Date.now();
      let settled = null;
      while (Date.now() - startWait < 20000) {
        const st = pm.getRoleSplitRunState(claimId);
        if (st && st.settled === true) { settled = st; break; }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(settled, '分工执行应在限时内结束');
      assert.equal(settled.status, 'merge-card-staged', JSON.stringify({ status: settled.status, code: settled.code, detail: settled.detail, stage: settled.stage }));

      // 合并卡审批前，真实项目目录零写入
      assert.equal(fs.existsSync(path.join(projDir, 'index.html')), false, '合并批准前绝不能写入真实目录');
      assert.match(fs.readFileSync(path.join(projDir, 'date.js'), 'utf8'), /return "";/);

      // 卡上必须显示真实模型回显（非「请求值、未经回显」）
      const mergeCard = pm.getRoleSplitState().pendingMergeCard;
      assert.ok(mergeCard && mergeCard.modelEchoSummary, '合并卡必须带 modelEchoSummary');
      assert.deepEqual(mergeCard.modelEchoSummary.requestValue, []);
      assert.deepEqual(mergeCard.modelEchoSummary.echoVerified, ['T1']);
      assert.equal(mergeCard.modelEchoSummary.entries[0].model, 'deepseek-v4-pro');
      assert.equal(mergeCard.modelEchoSummary.note, null, '真实 API 回显不应标注「未经回显」');

      // 批准合并并真实写盘
      const materials = pm.getRoleSplitPublishMaterials(mergeCard.planId || mergeCard.mergeCardId);
      assert.ok(materials);
      const applyFn = async ({ coordinator, mergeCard: mc, mergeReceipt }) => rolePublishHost.executeProductionPublish({
        binding: pm.getRoleSplitBinding(),
        coordinator,
        mergeCard: mc,
        mergeReceipt,
        frozen: materials.frozen,
        gateResult: materials.gateResult,
        releaseEvidence: materials.testEvidence,
        backupBaseDir: materials.backupBaseDir,
        runId: 'kaw-e2e-publish',
        round: mc.mergeCardVersion || 1,
      });
      applyFn.production = true;
      const published = await pm.approveRoleSplitMerge({
        mergeCardId: mergeCard.mergeCardId,
        mergeCardVersion: mergeCard.mergeCardVersion,
        approvedSensitiveOps: [],
      }, undefined, applyFn);
      assert.equal(published.ok, true, JSON.stringify({ code: published.code, error: published.error, detail: published.detail }));
      assert.ok(fs.existsSync(path.join(projDir, 'index.html')), '批准合并后真实目录必须出现 index.html');
      assert.match(fs.readFileSync(path.join(projDir, 'date.js'), 'utf8'), /toISOString/);
      assert.equal(pm.getRoleSplitState().pendingMergeCard, null, '合并成功后卡应清掉');
    } finally {
      workers.unregisterRoleSplitAdapter(writerToolId);
      workers.unregisterRoleSplitAdapter(testerToolId);
      workers.unregisterRoleSplitAdapter(reviewerToolId);
      try { pm.closeMemberStores('spc-kaw-e2e'); } catch (_) {}
      apiWriter.resetRatePaceState();
      await dsSrv.close();
      await kimiSrv.close();
      try {
        const execMod = require('../project/role-execution');
        execMod.unsealTree(dataDir);
      } catch (_) {}
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('K-AW ⑦ 普通模式端到端链（零外部 CLI）：DeepSeek 内置写手通过 createWorkerRegistry().getExecutor("deepseek") 写出日期网页 → 真实测试通过 → 异厂复核跳过 DeepSeek 选豆包', async () => {
    const tmpRoot = mkTmpDir('kaw-e2e-normal-');
    const projDir = path.join(tmpRoot, 'proj');
    const backupBaseDir = path.join(tmpRoot, 'backups');
    const lockDir = path.join(tmpRoot, 'locks');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'test.js'), [
      'const fs = require("fs");',
      'const assert = require("assert");',
      'const html = fs.readFileSync("index.html", "utf8");',
      'assert.ok(html.includes("today"), "index.html 必须包含 today 节点");',
      'console.log("NORMAL_WEB_TEST_OK");',
    ].join('\n'));

    const dsSrv = await startStubApiServer((_body, _req, res, turn) => {
      if (turn === 1) {
        writeSseResponse(res, {
          model: 'deepseek-v4-pro',
          toolCalls: [{
            index: 0,
            id: 'norm_w1',
            type: 'function',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({
                path: 'index.html',
                content: '<!doctype html><html><body><div id="today"></div><script>document.getElementById("today").textContent=new Date().toLocaleDateString();</script></body></html>\n',
              }),
            },
          }],
        });
        return;
      }
      writeSseResponse(res, { model: 'deepseek-v4-pro', content: '已生成 index.html' });
    });

    const reviewedBy = [];
    let dispatchStarted = false;
    const gc = createGroupChat({ spaceId: 'spc-kaw-normal', getProvider: () => null, availabilityOf: async () => ({ available: false }) });
    const wr = workers.createWorkerRegistry({
      codexOptions: { binFinder: () => null },
      apiWriterOptions: {
        getHostConfig: (id) => (id === 'deepseek' ? { apiKey: 'sk-norm-ds-key-123456', baseUrl: dsSrv.url, model: 'deepseek-v4-pro' } : null),
      },
    });
    const pm = createProjectManager({
      spaceId: 'spc-kaw-normal',
      groupChat: gc,
      lockManager: createProjectLockManager({ lockDir }),
      backupBaseDir,
      lockDir,
      workerRegistry: wr,
      projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' || id === 'doubao' }),
      getProvider: (id) => {
        if (id === 'deepseek') {
          return {
            id: 'deepseek',
            projectChat: async (msgs) => {
              // 派发之后若被误选为复核者（同厂），立刻记录
              if (dispatchStarted && msgs[0] && String(msgs[0].content || '').includes('独立复核')) {
                reviewedBy.push('deepseek');
              }
              return {
                ok: true,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    goal: '做一个显示今天日期的网页',
                    statusSummary: '新目录含 test.js',
                    acceptance: [{ id: 'A1', text: 'index.html 显示今天日期且测试通过' }],
                    testCommand: 'node test.js',
                    roundPlan: {
                      title: '第 1 轮',
                      tasks: [{
                        id: 'T1',
                        title: '写出显示今天日期的网页',
                        providerId: 'deepseek',
                        model: 'deepseek-v4-pro',
                        selectionReason: '内置 DeepSeek API 写手',
                        quotaSource: 'DeepSeek API 按量',
                        capability: 'projectWrite',
                        writeScope: ['index.html'],
                        acceptanceIds: ['A1'],
                        instruction: '创建 index.html 显示今天的日期',
                        dependsOn: [],
                      }],
                    },
                  }),
                },
              };
            },
          };
        }
        if (id === 'doubao') {
          return {
            id: 'doubao',
            projectChat: async () => {
              reviewedBy.push('doubao');
              return {
                ok: true,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    verdict: 'pass',
                    unmetAcceptanceIds: [],
                    evidence: [{ acceptanceId: 'A1', file: 'index.html', summary: '已展示今天日期且测试通过' }],
                    summary: '豆包异厂复核通过',
                  }),
                },
              };
            },
          };
        }
        return null;
      },
    });

    try {
      const bound = pm.bindFolder(projDir);
      assert.equal(bound.ok, true);
      const prop = await pm.proposeProject({
        folderId: bound.folder.folderId,
        text: '做一个显示今天日期的网页',
        skipClarification: true,
        providerId: 'deepseek',
      });
      assert.equal(prop.ok, true, JSON.stringify(prop));
      dispatchStarted = true;
      const disp = await pm.dispatchProject({
        planId: prop.draft.planId,
        revision: prop.draft.revision,
        testCommand: 'node test.js',
        maxRounds: 1,
      });
      assert.equal(disp.ok, true, JSON.stringify(disp));
      await disp.done;

      const st = pm.getState();
      const finishedRun = st.activeRun || st.lastRun;
      assert.ok(finishedRun, JSON.stringify(st));
      assert.equal(finishedRun.status, 'completed', JSON.stringify(finishedRun));
      assert.ok(fs.existsSync(path.join(projDir, 'index.html')), 'index.html 必须已写出');
      assert.deepEqual(reviewedBy, ['doubao'], 'DeepSeek 当写手时异厂复核必须跳过 DeepSeek、改由豆包复核');
    } finally {
      await dsSrv.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
}

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    const test = async (name, fn) => {
      try {
        await fn();
        passed += 1;
        console.log(`  ok  ${name}`);
      } catch (err) {
        failed += 1;
        console.log(`FAIL  ${name}\n      ${(err && err.stack) || err}`);
      }
    };
    await runKAWTests(test);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
  })();
}

module.exports = { runKAWTests };
