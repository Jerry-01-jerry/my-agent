'use strict';
// W1 专项：写手提示的「验收点清单」、工具循环的剩余预算播报与转交付提醒、整份重读去重。
// 规则 9：直跑入口开头先加载 test/_isolate-env.js，结尾打印 "N passed, M failed"。
if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const apiWriter = require('../workers/api-writer');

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

function writeSseResponse(res, { model = 'deepseek-v4-pro', content = '', toolCalls = null, usage = null }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  const delta = { role: 'assistant' };
  if (content) delta.content = content;
  if (Array.isArray(toolCalls) && toolCalls.length > 0) delta.tool_calls = toolCalls;
  res.write(sseFrame({
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  }));
  res.write(sseFrame({
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
    ...(usage ? { usage } : {}),
  }));
  res.write('data: [DONE]\n\n');
  res.end();
}

function makeExecutor(dir) {
  return apiWriter.createSandboxToolExecutor({
    sandboxRealPath: fs.realpathSync(dir),
    mode: 'workspace-write',
    enableWebTools: false,
    enableToolbox: false,
  });
}

async function runW1Tests(test) {
  console.log('\n— W1：写手验收点清单 / 预算播报 / 整份重读去重 —');

  await test('W1 ① 系统提示词包含「先列验收点清单 + 收尾逐条过 + 查不过就改」，且硬预算里给出 token 额度', async () => {
    const prompt = apiWriter.buildWriterSystemPrompt({
      mode: 'workspace-write',
      allowedPaths: [],
      allowedDeletes: [],
      testCommand: 'node test/basic.js',
      enableWebTools: false,
      budget: { maxTurns: 24, maxToolCalls: 28, maxTotalTokens: 340000 },
    });
    assert.match(prompt, /0\. 开工第一件事是把任务单变成验收点清单/, '必须把验收点清单放在工作纪律第 0 条（动手前）');
    assert.match(prompt, /4 的倍数/, '验收点清单必须点名说明书里的硬规则（4 的倍数这类量化约束）');
    assert.match(prompt, /缺参数|缺操作者/, '验收点清单必须要求补规格没写的失败/边界路径');
    assert.match(prompt, /交付前逐条过第 0 条的清单/, '收尾必须逐条过同一份清单');
    assert.match(prompt, /只写「已核对」不算过/, '自查要有证据，不许口头宣称');

    assert.match(prompt, /硬预算：最多 24 轮 \/ 28 次工具调用 \/ 约 340k token/, '硬预算里要写清 token 额度');
    assert.match(prompt, /剩 30%.*转交付/, '第 5 条要写明剩 30% 转交付');
  });

  await test('W1 ② 每批工具结果的最后一条带剩余预算，且到 70% 发一次转交付提醒', async () => {
    const dir = mkTmpDir('w1-budget-');
    const srv = await startStubApiServer((body, _req, res, turn) => {
      if (turn === 1) {
        writeSseResponse(res, {
          toolCalls: [{
            index: 0,
            id: 'call_write',
            type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'hello\n' }) },
          }],
          usage: { prompt_tokens: 180, completion_tokens: 20, total_tokens: 200 },
        });
        return;
      }
      writeSseResponse(res, { content: '完成。', usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } });
    });
    const events = [];
    try {
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '预算播报', instruction: '写一个 a.txt', testCommand: '' },
        // 200/280 = 71%：首轮工具批次后即应进入交付期，第二轮 60 token 不会撞上限
        maxTotalTokens: 280,
        enableWebTools: false,
        enableToolbox: false,
        onEvent: (e) => events.push(e),
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      const secondBody = srv.requests[1].body;
      const lastToolMsg = secondBody.messages[secondBody.messages.length - 1];
      assert.equal(lastToolMsg.role, 'user', '转交付提醒必须在工具结果之后发出');
      assert.match(String(lastToolMsg.content), /【转交付】/);
      const toolMsg = secondBody.messages[secondBody.messages.length - 2];
      assert.equal(toolMsg.role, 'tool');
      const parsed = JSON.parse(toolMsg.content);
      assert.match(String(parsed._budget), /剩 \d+ 轮 \/ \d+ 次工具 \/ 约 \d+ token/);
      assert.match(String(parsed._budget), /已到交付期/);
      assert.equal(events.filter((e) => e && e.type === 'budget_notice' && e.level === 'deliverable').length, 1, '转交付提醒只发一次');
    } finally {
      await srv.close();
    }
  });

  await test('W1 ③ 未到 70% 时只播报预算、不发转交付提醒', async () => {
    const dir = mkTmpDir('w1-budget2-');
    const srv = await startStubApiServer((body, _req, res, turn) => {
      if (turn === 1) {
        writeSseResponse(res, {
          toolCalls: [{
            index: 0,
            id: 'call_write',
            type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ path: 'b.txt', content: 'x\n' }) },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        });
        return;
      }
      writeSseResponse(res, { content: '完成。', usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 } });
    });
    const events = [];
    try {
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '预算播报', instruction: '写一个 b.txt', testCommand: '' },
        maxTotalTokens: 200000,
        enableWebTools: false,
        enableToolbox: false,
        onEvent: (e) => events.push(e),
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(events.filter((e) => e && e.type === 'budget_notice' && e.level === 'deliverable').length, 0);
      const secondBody = srv.requests[1].body;
      const parsed = JSON.parse(secondBody.messages[secondBody.messages.length - 1].content);
      assert.match(String(parsed._budget), /token/);
      assert.doesNotMatch(String(parsed._budget), /已到交付期/);
    } finally {
      await srv.close();
    }
  });

  await test('W1 ④ 同一文件未改动时整份重读只回提示（省 token / 工具次数）', async () => {
    const dir = mkTmpDir('w1-reread-');
    fs.writeFileSync(path.join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\n');
    const exec = makeExecutor(dir);
    const first = await exec.executeTool('read_file', { path: 'app.js' });
    assert.equal(first.ok, true);
    assert.match(first.content, /const a = 1;/);
    const second = await exec.executeTool('read_file', { path: 'app.js' });
    assert.equal(second.ok, true);
    assert.equal(second.deduped, true, '第二次整份读必须被去重');
    assert.equal(second.content, '');
    assert.match(second.note, /已整份读过/);
    // 局部读（带区间）不受影响
    const ranged = await exec.executeTool('read_file', { path: 'app.js', start_line: 1, end_line: 1 });
    assert.equal(ranged.deduped, undefined);
    assert.match(ranged.content, /const a = 1;/);
    // 文件改动后签名变化，允许重新整份读
    fs.writeFileSync(path.join(dir, 'app.js'), 'const a = 9;\nconst b = 2;\n');
    const afterChange = await exec.executeTool('read_file', { path: 'app.js' });
    assert.equal(afterChange.deduped, undefined);
    assert.match(afterChange.content, /const a = 9;/);
    assert.equal(exec.getReadStats().deduped, 1);
  });

  await test('W1 ⑤ 压缩后清空重读登记簿：整份读重新拿回全文，同一文件最多被挡两次', async () => {
    const dir = mkTmpDir('w1-reread2-');
    fs.writeFileSync(path.join(dir, 'big.js'), 'line1\nline2\nline3\n');
    const exec = makeExecutor(dir);
    await exec.executeTool('read_file', { path: 'big.js' });
    assert.equal((await exec.executeTool('read_file', { path: 'big.js' })).deduped, true);
    exec.resetReadCache();
    const afterReset = await exec.executeTool('read_file', { path: 'big.js' });
    assert.equal(afterReset.deduped, undefined, '压缩后必须允许重新整份读');
    assert.match(afterReset.content, /line1/);
    // 连续被挡两次后放行，避免写手卡死
    assert.equal((await exec.executeTool('read_file', { path: 'big.js' })).deduped, true);
    assert.equal((await exec.executeTool('read_file', { path: 'big.js' })).deduped, true);
    const third = await exec.executeTool('read_file', { path: 'big.js' });
    assert.equal(third.deduped, undefined, '第 3 次必须放行全文');
    assert.match(third.content, /line1/);
  });

  await test('W1 ⑥ 历史只追加不回头改（前缀字节稳定）：大结果入库即剪短，旧消息之后一字不动', async () => {
    const dir = mkTmpDir('w1-prefix-');
    const body = Array.from({ length: 400 }, (_, i) => `export const n${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(dir, 'big.js'), body + '\n');
    const snapshots = [];
    let anchor = null;
    const srv = await startStubApiServer((snap, _req, res, turn) => {
      snapshots.push(JSON.parse(JSON.stringify(snap.messages)));
      if (turn === 1) {
        writeSseResponse(res, {
          toolCalls: [{ index: 0, id: 'r1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'big.js' }) } }],
          usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 },
        });
        return;
      }
      if (turn === 2 || turn === 3) {
        writeSseResponse(res, {
          toolCalls: [{ index: 0, id: `c${turn}`, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "process.stdout.write(String(7).repeat(20))"' }) } }],
          usage: { prompt_tokens: 600, completion_tokens: 20, total_tokens: 620 },
        });
        return;
      }
      if (turn === 4) {
        const readMsg = snap.messages.find((m) => m.role === 'tool' && String(m.content).includes('export const n0'));
        assert.ok(readMsg, '读取结果必须已经在上下文里');
        const parsedRead = JSON.parse(readMsg.content);
        const line = String(parsedRead.hashline_content).split('\n').find((l) => l.includes('export const n5 = 5;'));
        assert.ok(line, '剪短后的 hashline_content 头部仍要能取到锚点');
        anchor = line.slice(0, line.indexOf('|'));
        writeSseResponse(res, {
          toolCalls: [{ index: 0, id: 'e1', type: 'function', function: { name: 'hashline_edit', arguments: JSON.stringify({ path: 'big.js', edits: [{ anchor, content: 'export const n5 = 55;' }] }) } }],
          usage: { prompt_tokens: 700, completion_tokens: 30, total_tokens: 730 },
        });
        return;
      }
      writeSseResponse(res, { content: '完成。', usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 } });
    });
    try {
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '剪短不回头改', instruction: '读 big.js 然后改一行', testCommand: '' },
        maxTurns: 8,
        maxToolCalls: 20,
        maxTotalTokens: 200000,
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      // ① 入库即剪短：第 2 个请求里读到的大文件结果已经是剪过的，且仍是合法 JSON
      const firstRead = snapshots[1].find((m) => m.role === 'tool' && String(m.content).includes('export const n0'));
      assert.ok(firstRead, '读取结果必须已经进历史');
      const parsed = JSON.parse(firstRead.content);
      assert.ok(firstRead.content.length < 9000, `入库即剪短，实际 ${firstRead.content.length}`);
      assert.match(String(parsed.hashline_content), /中间 \d+ 字已省略/, '剪短要说明省略了多少');
      assert.match(String(parsed.hashline_content), /(^|\n)\d+:[0-9a-f]+\|/, 'hashline 锚点仍要在');
      const n5line = String(parsed.hashline_content).split('\n').find((l) => l.includes('export const n5 = 5;'));
      assert.ok(n5line, '头部要覆盖到 n5');
      // ② 前缀字节稳定：后一个请求里的旧消息必须与前一个请求完全一致（不回头改 → 厂商缓存能命中）
      for (let i = 2; i < snapshots.length; i += 1) {
        const prev = snapshots[i - 1];
        const cur = snapshots[i];
        const prefix = cur.slice(0, prev.length);
        assert.equal(JSON.stringify(prefix), JSON.stringify(prev), `第 ${i + 1} 个请求里前 ${prev.length} 条消息被改动了`);
      }
      // ③ 剪短不影响后续编辑
      assert.match(fs.readFileSync(path.join(dir, 'big.js'), 'utf8'), /export const n5 = 55;/);
    } finally {
      await srv.close();
    }
  });

  await test('W1 ⑦ 撞上限不算白跑：返回可续跑状态并落盘（做完什么 / 还差什么 / 花了多少）', async () => {
    const dir = mkTmpDir('w1-resume-');
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n');
    const srv = await startStubApiServer((_body, _req, res) => {
      writeSseResponse(res, {
        toolCalls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'app.js' }) } }],
        usage: { prompt_tokens: 5000, completion_tokens: 100, total_tokens: 5100 },
      });
    });
    try {
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '可续跑', instruction: '写一个 app.js', testCommand: 'node app.js' },
        maxTotalTokens: 3000,
        maxTurns: 6,
        maxToolCalls: 10,
        enableWebTools: false,
        enableToolbox: false,
        spinGuard: false,
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'BUDGET_EXCEEDED');
      assert.equal(res.resumable, true, '撞上限必须标成可续跑');
      assert.ok(res.resume && res.resume.version === 1);
      assert.equal(res.resume.stopCode, 'BUDGET_EXCEEDED');
      assert.ok(Array.isArray(res.resume.done) && Array.isArray(res.resume.remaining));
      assert.ok(res.resume.spent.tokens > 0);
      assert.match(String(res.detail), /可续跑/);
      const onDisk = JSON.parse(fs.readFileSync(path.join(dir, '.my-agent-resume.json'), 'utf8'));
      assert.equal(onDisk.stopCode, 'BUDGET_EXCEEDED');
      assert.ok(onDisk.spent.yuan >= 0);
    } finally {
      await srv.close();
    }
  });

  await test('W1 ⑧ 续跑：把上次状态带回去时先给【续跑】简报接着做，跑完清掉状态文件', async () => {
    const dir = mkTmpDir('w1-resume2-');
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n');
    const resumeState = {
      version: 1,
      taskTitle: '可续跑',
      stopCode: 'BUDGET_EXCEEDED',
      stopDetail: '上一轮 token 超限',
      attempts: 1,
      spent: { tokens: 12345, yuan: 0.42, turns: 5, toolCalls: 7 },
      done: ['已改文件：app.js'],
      remaining: ['待办：补 README'],
      filesChanged: ['app.js'],
      lastAssistantText: '改了 app.js 的引号',
    };
    const srv = await startStubApiServer((_body, _req, res, turn) => {
      if (turn === 1) {
        writeSseResponse(res, { content: '补齐完成。', usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
        return;
      }
      writeSseResponse(res, { content: '完成。', usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
    });
    try {
      const events = [];
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '可续跑', instruction: '写一个 app.js', testCommand: '' },
        resumeState,
        maxTurns: 4,
        maxToolCalls: 6,
        maxTotalTokens: 200000,
        enableWebTools: false,
        enableToolbox: false,
        onEvent: (e) => events.push(e),
      });
      const brief = srv.requests[0].body.messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n');
      assert.match(brief, /【续跑】/, '续跑必须先给上次进度简报');
      assert.match(brief, /已改文件：app.js/);
      assert.match(brief, /待办：补 README/);
      assert.match(brief, /12345 token/);
      assert.equal(events.filter((e) => e && e.type === 'resume_started').length, 1);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(fs.existsSync(path.join(dir, '.my-agent-resume.json')), false, '跑完必须清掉续跑状态');
    } finally {
      await srv.close();
    }
  });

  await test('W1 ⑨ 原地打转检测：同一调用连续重复先提醒，继续重复就停并给出可续跑状态', async () => {
    const dir = mkTmpDir('w1-spin-');
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n');
    const srv = await startStubApiServer((_body, _req, res) => {
      writeSseResponse(res, {
        toolCalls: [{ index: 0, id: 'same', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'app.js', start_line: 1, end_line: 1 }) } }],
        usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
      });
    });
    try {
      const events = [];
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '打转', instruction: '别打转', testCommand: '' },
        maxTurns: 14,
        maxToolCalls: 40,
        maxTotalTokens: 400000,
        enableWebTools: false,
        enableToolbox: false,
        onEvent: (e) => events.push(e),
      });
      assert.ok(events.some((e) => e && e.type === 'spin_warning'), '必须有打转提醒事件');
      const allText = srv.requests.map((r) => JSON.stringify(r.body.messages)).join('\n');
      assert.match(allText, /【打转提醒】/);
      assert.equal(res.ok, false);
      assert.equal(res.code, 'WRITER_SPIN_DETECTED');
      assert.equal(res.resumable, true);
    } finally {
      await srv.close();
    }
  });

  await test('W1 ⑩ 超大工具结果按「头 4096＋尾 1024」折叠，仍是合法 JSON 且带说明', async () => {
    const dir = mkTmpDir('w1-clip-');
    const srv = await startStubApiServer((_body, _req, res, turn) => {
      if (turn === 1) {
        writeSseResponse(res, {
          toolCalls: [{
            index: 0,
            id: 'run1',
            type: 'function',
            function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "process.stdout.write(String(7).repeat(20000))"' }) },
          }],
          usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        });
        return;
      }
      writeSseResponse(res, { content: '完成。', usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 } });
    });
    try {
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '截断', instruction: '跑个长命令', testCommand: '' },
        maxTurns: 4,
        maxToolCalls: 6,
        maxTotalTokens: 200000,
        requireModelEcho: false,
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      const secondBody = srv.requests[1].body;
      const toolMsg = secondBody.messages.filter((m) => m.role === 'tool').pop();
      const parsed = JSON.parse(toolMsg.content);
      assert.equal(typeof parsed, 'object');
      assert.match(JSON.stringify(parsed), /中间 \d+ 字已省略/);
      assert.ok(toolMsg.content.length < 9000, `折叠后必须显著变小，实际 ${toolMsg.content.length}`);
    } finally {
      await srv.close();
    }
  });

  await test('W1 ⑪ 缓存命中按厂商上报记账（DeepSeek prompt_cache_hit_tokens），成绩单能算命中率', async () => {
    const dir = mkTmpDir('w1-cache-');
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n');
    const srv = await startStubApiServer((_body, _req, res, turn) => {
      if (turn === 1) {
        writeSseResponse(res, {
          toolCalls: [{ index: 0, id: 'r1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'app.js' }) } }],
          usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 },
        });
        return;
      }
      writeSseResponse(res, {
        content: '完成。',
        usage: { prompt_tokens: 2000, completion_tokens: 20, total_tokens: 2020, prompt_cache_hit_tokens: 1600, prompt_cache_miss_tokens: 400 },
      });
    });
    try {
      const events = [];
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '缓存', instruction: '看一眼就交付', testCommand: '' },
        maxTurns: 4,
        maxToolCalls: 6,
        maxTotalTokens: 200000,
        enableWebTools: false,
        enableToolbox: false,
        onEvent: (e) => events.push(e),
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.usage.cacheHitTokens, 2400, '两轮命中量必须累加');
      assert.equal(res.usage.cacheReportedTurns, 2);
      assert.ok(Math.abs(res.usage.cacheHitRate - 2400 / 3000) < 0.001, `命中率必须是命中/输入，实际 ${res.usage.cacheHitRate}`);
      const usageEvents = events.filter((e) => e && e.type === 'usage');
      assert.ok(usageEvents.length >= 1);
      assert.equal(usageEvents[0].cacheHitTokens, 800);
      assert.ok(Math.abs(usageEvents[0].cacheHitRate - 0.8) < 0.001);
    } finally {
      await srv.close();
    }
  });

  await test('W1 ⑫ 剪短只影响上下文：全文另外落盘并在提示里给路径，模型能按路径读回', async () => {
    const dir = mkTmpDir('w1-dump-');
    const srv = await startStubApiServer((_body, _req, res, turn) => {
      if (turn === 1) {
        writeSseResponse(res, {
          toolCalls: [{
            index: 0,
            id: 'run1',
            type: 'function',
            function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "process.stdout.write(String(3).repeat(30000))"' }) },
          }],
          usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        });
        return;
      }
      writeSseResponse(res, { content: '完成。', usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 } });
    });
    try {
      const res = await apiWriter.runApiWriterLoop({
        providerId: 'deepseek',
        hostConfig: { apiKey: 'sk-deepseek-stub-key-123456', baseUrl: srv.url, model: 'deepseek-v4-pro' },
        sandboxDir: dir,
        task: { title: '落盘', instruction: '跑个长命令', testCommand: '' },
        maxTurns: 4,
        maxToolCalls: 6,
        maxTotalTokens: 200000,
        requireModelEcho: false,
        enableWebTools: false,
        enableToolbox: false,
        spinGuard: false,
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      const toolMsg = srv.requests[1].body.messages.filter((m) => m.role === 'tool').pop();
      const parsed = JSON.parse(toolMsg.content);
      assert.ok(toolMsg.content.length < 9000, `进上下文的样子要小，实际 ${toolMsg.content.length}`);
      const note = JSON.stringify(parsed);
      assert.match(note, /\.my-agent-scratch\/tool-output\/run_command-\d+\.txt/, `提示里必须给出全文路径，实际 ${note.slice(0, 400)}`);
      const rel = note.match(/(\.my-agent-scratch\/tool-output\/run_command-\d+\.txt)/)[1];
      const dumpAbs = path.join(dir, rel);
      assert.ok(fs.existsSync(dumpAbs), `全文必须真的落盘：${dumpAbs}`);
      const dumpText = fs.readFileSync(dumpAbs, 'utf8');
      assert.ok(dumpText.length >= 30000, `落盘的必须是完整输出，实际 ${dumpText.length}`);
      assert.match(dumpText, /333333/);
      // 模型按路径读回：走执行器的 read_file，能读到落盘的全文（不是让它重跑命令）
      const exec = makeExecutor(dir);
      const back = await exec.executeTool('read_file', { path: rel, start_line: 1, end_line: 5 });
      assert.equal(back.ok, true, JSON.stringify(back));
      assert.ok(String(back.content).includes('333333'), '按路径读回要拿到原文');
    } finally {
      await srv.close();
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
    await runW1Tests(test);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
  })();
}

module.exports = { runW1Tests };
