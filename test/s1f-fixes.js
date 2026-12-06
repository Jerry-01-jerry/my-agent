require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  computeLineHash,
  formatHashlineContent,
  compactConversationMessages,
  estimateMessagesTokens,
} = require('../workers/harness-tools');

const {
  runApiWriterLoop,
  resetRatePaceState,
} = require('../workers/api-writer');

const { chatCompletions } = require('../providers/chat-completions');
const { formatLogReport } = require('../cli/real-run-s1');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function makeSseFetchResponse(frames) {
  const sseText = frames.map((f) => (typeof f === 'string' ? f : `data: ${JSON.stringify(f)}\n\n`)).join('');
  const encoder = new TextEncoder();
  const bytes = encoder.encode(sseText);
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => (String(name || '').toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null),
    },
    body: {
      async *[Symbol.asyncIterator]() {
        yield bytes.subarray(0, Math.floor(bytes.length / 2));
        yield bytes.subarray(Math.floor(bytes.length / 2));
      },
      cancel: async () => {},
    },
  };
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test('S1F P1-① 大文件（17KB notes.txt）位于保留尾部（早于最近一轮）时，压缩仍收敛到目标 token 以下且保持最近一轮原样与 tool_calls 成对', async () => {
  const notesText = Array.from({ length: 160 }, (_, i) =>
    `archive-${String(i + 1).padStart(3, '0')}: 社团财务归档说明记录编号 R-${2000 + i}，经办人备注与预算核对摘要内容占位`
  ).join('\n');
  const hugeToolResult = JSON.stringify({
    ok: true,
    path: 'src/notes.txt',
    totalLines: 160,
    startLine: 1,
    endLine: 160,
    clipped: false,
    content: notesText,
    hashline_content: formatHashlineContent(notesText, 1),
  });

  const messages = [
    { role: 'system', content: '你是内置写手，只改局部代码并跑测试。' },
    { role: 'user', content: '修改 Campus Ledger 新增 student 20% 折扣。' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '{"ok":true,"entries":[{"path":"src/pricing.js"},{"path":"src/notes.txt"}]}' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/notes.txt"}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: hugeToolResult },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'list_files', arguments: '{"path":"src"}' } }] },
    { role: 'tool', tool_call_id: 'c3', content: '{"ok":true,"entries":[{"path":"src/pricing.js"}]}' },
  ];

  const comp = await compactConversationMessages({
    messages,
    thresholdTokens: 1200,
    keepTailCount: 4,
  });

  assert.strictEqual(comp.compacted, true, '大文件在较早保留尾部时必须触发压缩');
  assert.ok(comp.tailCompactedCount >= 1 || comp.summarizedCount >= 2, '必须摘要较早尾部超大工具结果');
  assert.ok(comp.afterTokens <= comp.targetTokens, `压缩后应收敛到目标 token (${comp.targetTokens}) 以下，实际 ${comp.afterTokens}`);
  assert.strictEqual(comp.converged, true);

  // 最近一轮的工具结果必须原样保留不压，且 tool_calls / tool 成对完整
  const lastMsg = comp.messages[comp.messages.length - 1];
  assert.strictEqual(lastMsg.role, 'tool');
  const parsedLast = JSON.parse(lastMsg.content);
  assert.notStrictEqual(parsedLast.compacted, true);
  assert.strictEqual(parsedLast.ok, true);
  for (let i = 0; i < comp.messages.length; i += 1) {
    if (comp.messages[i].role === 'tool') {
      const prev = comp.messages[i - 1];
      assert.ok(prev && (prev.role === 'tool' || (prev.role === 'assistant' && Array.isArray(prev.tool_calls))));
    }
  }
});

test('S1F P1-② 摘要保留局部编辑所需文件路径、关键代码片段与 hashline 锚点；连续多轮压缩后仍高于阈值时不死循环压缩', async () => {
  const pricingText = [
    'function calcDiscountFen(subtotalFen, memberTier) {',
    '  if (memberTier === "vip") return Math.floor(subtotalFen * 0.1);',
    '  return 0;',
    '}',
  ].join('\n');
  const vipAnchor = `2:${computeLineHash('  if (memberTier === "vip") return Math.floor(subtotalFen * 0.1);')}`;

  // 1) 验证摘要保留代码路径与 hashline 锚点
  const msgsWithCode = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'goal' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/pricing.js"}' } }] },
    {
      role: 'tool',
      tool_call_id: 'r1',
      content: JSON.stringify({
        ok: true,
        path: 'src/pricing.js',
        totalLines: 4,
        content: pricingText,
        hashline_content: formatHashlineContent(pricingText, 1),
      }),
    },
    { role: 'assistant', content: '', tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/notes.txt"}' } }] },
    { role: 'tool', tool_call_id: 'r2', content: JSON.stringify({ ok: true, path: 'src/notes.txt', content: 'N'.repeat(4000) }) },
  ];
  const compCode = await compactConversationMessages({
    messages: msgsWithCode,
    thresholdTokens: 1000,
    keepTailCount: 2,
  });
  assert.strictEqual(compCode.compacted, true);
  assert.ok(compCode.summaryText.includes('src/pricing.js'), '摘要必须保留已读代码文件路径');
  assert.ok(compCode.summaryText.includes(vipAnchor), `摘要必须保留 hashline 锚点 ${vipAnchor}`);
  assert.ok(compCode.summaryText.includes('calcDiscountFen'), '摘要必须保留关键函数代码片段');

  // 2) 连续多轮压缩后仍高于阈值（故意把 compactThresholdTokens 设得比系统提示词+目标还小）：不每轮空转压缩，且能正常完成任务
  const dir = mkTmpDir('my-agent-s1f-converge-');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'pricing.js'), pricingText + '\nmodule.exports = { calcDiscountFen };\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'tests', 'run.js'),
      'const assert=require("assert");const {calcDiscountFen}=require("../src/pricing");assert.strictEqual(calcDiscountFen(2000,"student"),400);console.log("OK");\n',
      'utf8'
    );

    let turnIdx = 0;
    const stubProvider = {
      id: 'deepseek',
      label: 'deepseek 桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-stub-ds-0001', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: async () => {
        turnIdx += 1;
        if (turnIdx === 1) {
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 },
            message: { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/pricing.js"}' } }] },
          };
        }
        if (turnIdx === 2) {
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 400, outputTokens: 30, totalTokens: 430 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 't2',
                type: 'function',
                function: {
                  name: 'hashline_edit',
                  arguments: JSON.stringify({
                    path: 'src/pricing.js',
                    edits: [{ op: 'insert_after', anchor: vipAnchor, content: '  if (memberTier === "student") return Math.floor(subtotalFen * 0.2);' }],
                  }),
                },
              }],
            },
          };
        }
        if (turnIdx === 3) {
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 450, outputTokens: 25, totalTokens: 475 },
            message: { role: 'assistant', content: '', tool_calls: [{ id: 't3', type: 'function', function: { name: 'run_command', arguments: '{"command":"node tests/run.js"}' } }] },
          };
        }
        return {
          ok: true,
          observedModel: 'deepseek-v4.1-flash',
          usage: { inputTokens: 500, outputTokens: 25, totalTokens: 525 },
          message: { role: 'assistant', content: '已完成修改并测通。' },
        };
      },
    };

    const res = await runApiWriterLoop({
      providerId: 'deepseek',
      provider: stubProvider,
      sandboxDir: dir,
      task: { goal: '新增 student 20% 折扣', testCommand: 'node tests/run.js' },
      // 故意设极低阈值（400 < 系统提示词本身的 ~600 tokens），验证即使压缩后仍 >400 也不会每轮死循环压缩
      compactThresholdTokens: 400,
      compactKeepTail: 2,
      enableWebTools: false,
      forceUnsandboxed: true,
    });
    assert.strictEqual(res.ok, true);
    assert.ok(res.compactions.length >= 1 && res.compactions.length <= 2, `连续超阈值时不应每轮都压缩，实际压缩 ${res.compactions.length} 次`);
    assert.ok(res.commandRuns.some((c) => c.passed === true));
  } finally {
    rmDirSafe(dir);
  }
});

test('S1F P2-③ SSE 成功但无 usage 帧：请求带 stream_options.include_usage，写手不记 0 并用本地保守估算，花费硬上限照样生效且日志标明未上报', async () => {
  // 1) 验证 chatCompletions 请求体默认携带 stream_options.include_usage: true，且无 usage 帧时返回 usageReported: false
  const capturedBodies = [];
  const mockFetchNoUsage = async (_url, init) => {
    capturedBodies.push(JSON.parse(init.body));
    return makeSseFetchResponse([
      { model: 'kimi-k3.1-pro', choices: [{ index: 0, delta: { role: 'assistant', content: '收到，已完成。' }, finish_reason: 'stop' }] },
      'data: [DONE]\n\n',
    ]);
  };

  const rawChatRes = await chatCompletions(
    { providerId: 'kimi', channel: 'kimi', url: 'https://mock.moonshot.local/v1/chat/completions', key: 'sk-kimi-mock-0001', model: 'kimi-k3.1-pro' },
    [{ role: 'user', content: '你好' }],
    { fetchFn: mockFetchNoUsage }
  );
  assert.strictEqual(rawChatRes.ok, true);
  assert.strictEqual(rawChatRes.observedModel, 'kimi-k3.1-pro');
  assert.strictEqual(rawChatRes.usageReported, false);
  assert.strictEqual(rawChatRes.usage, undefined);
  assert.deepStrictEqual(capturedBodies[0].stream_options, { include_usage: true });

  // 2) 写手循环：SSE 成功但无 usage 帧时，不记 0，转为本地保守估算，且花费硬上限（maxSpendFen）照样生效
  const dir = mkTmpDir('my-agent-s1f-kimi-nousage-');
  try {
    let callNum = 0;
    const noUsageKimiProvider = {
      id: 'kimi',
      label: 'Kimi 桩',
      family: 'kimi',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'kimi-k3.1-pro',
      getProjectConfig: () => ({ key: 'sk-kimi-mock-0002', model: 'kimi-k3.1-pro' }),
      replayAssistant: (m) => m,
      projectChat: async (messages, options) => {
        callNum += 1;
        return chatCompletions(
          {
            providerId: 'kimi',
            channel: 'kimi',
            url: 'https://mock.moonshot.local/v1/chat/completions',
            key: 'sk-kimi-mock-0002',
            model: 'kimi-k3.1-pro',
          },
          messages,
          {
            ...options,
            fetchFn: async () => {
              if (callNum === 1) {
                return makeSseFetchResponse([
                  {
                    model: 'kimi-k3.1-pro',
                    choices: [{
                      index: 0,
                      delta: {
                        role: 'assistant',
                        tool_calls: [{
                          index: 0,
                          id: 'k_1',
                          type: 'function',
                          function: { name: 'write_file', arguments: JSON.stringify({ path: 'index.html', content: '<h1>Today</h1>\n' }) },
                        }],
                      },
                      finish_reason: 'tool_calls',
                    }],
                  },
                  'data: [DONE]\n\n',
                ]);
              }
              return makeSseFetchResponse([
                { model: 'kimi-k3.1-pro', choices: [{ index: 0, delta: { role: 'assistant', content: '已写入 index.html。' }, finish_reason: 'stop' }] },
                'data: [DONE]\n\n',
              ]);
            },
          }
        );
      },
    };

    const res = await runApiWriterLoop({
      providerId: 'kimi',
      provider: noUsageKimiProvider,
      sandboxDir: dir,
      task: { goal: '创建 index.html' },
      minCallIntervalMs: 0,
      enableWebTools: false,
      forceUnsandboxed: true,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.observedModel, 'kimi-k3.1-pro');
    assert.ok(res.usage && res.usage.totalTokens > 0, `无 usage 帧时不得记为 0，实际 ${JSON.stringify(res.usage)}`);
    assert.ok(res.usage.inputTokens > 0 && res.usage.outputTokens > 0);
    assert.strictEqual(res.usage.estimated, true);
    assert.strictEqual(res.usage.reported, false);
    assert.strictEqual(res.usage.usageStatus, 'unreported_estimated');

    // 验证日志格式不再显示 0 / ¥0.0000，而是标明「未上报·本地估算」
    const logText = formatLogReport({
      opts: { primary: 'deepseek', also: ['kimi'], compactThreshold: 1200, stub: false },
      results: [{
        caseId: 'case1-kimi',
        title: '① 空文件夹（kimi）',
        providerId: 'kimi',
        ok: true,
        observedModel: 'kimi-k3.1-pro',
        editStyle: 'hashline',
        turns: res.turns,
        toolCallCount: res.toolCalls.length,
        compactions: [],
        usage: res.usage,
        estimatedCostFen: 1.25,
        files: [{ path: 'index.html', bytes: 15 }],
        writerCommandExitCode: 0,
        hostVerifyExitCode: 0,
        hostVerifyOutput: 'OK',
        summary: '完成',
      }],
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
    });
    assert.ok(logText.includes('未上报'), '日志必须标明厂商未上报');
    assert.ok(!logText.includes('| 0 | ¥0.0000 |'), '日志不得将未上报用量显示成 0 和 ¥0.0000');

    // 验证花费硬上限（maxSpendFen）在无 usage 帧时依然能准确拦截
    callNum = 0;
    const budgetBlocked = await runApiWriterLoop({
      providerId: 'kimi',
      provider: noUsageKimiProvider,
      sandboxDir: dir,
      task: { goal: '创建 index.html' },
      minCallIntervalMs: 0,
      maxSpendFen: 1,
      estimateSpendFen: (u) => Math.max(1, Math.ceil((u.totalTokens || 0) * 0.05)),
      enableWebTools: false,
      forceUnsandboxed: true,
    });
    assert.strictEqual(budgetBlocked.ok, false);
    assert.strictEqual(budgetBlocked.code, 'BUDGET_EXCEEDED', '无 usage 帧时本地保守估算仍须触发花费硬上限');
  } finally {
    rmDirSafe(dir);
  }
});

async function main() {
  resetRatePaceState();
  let passed = 0;
  let failed = 0;
  console.log('\n— S1F：压缩收敛与 Kimi 未上报用量回归测试 —');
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
