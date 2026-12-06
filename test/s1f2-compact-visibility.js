require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  computeLineHash,
  formatHashlineContent,
  compactConversationMessages,
} = require('../workers/harness-tools');

const {
  runApiWriterLoop,
  resetRatePaceState,
} = require('../workers/api-writer');

const { parseCliArgs, runRealRunS1 } = require('../cli/real-run-s1');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test('S1F2 ① 压缩后下一轮仍能看到刚读文件与刚 grep 的锚点（最近一轮工具结果永远原样保留不压）', async () => {
  const dir = mkTmpDir('my-agent-s1f2-latest-');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    const pricingSrc = [
      'function calcSubtotalFen(items) {',
      '  let total = 0;',
      '  for (const item of items) total += item.priceFen * item.qty;',
      '  return total;',
      '}',
      '',
      'function calcDiscountFen(subtotalFen, memberTier) {',
      '  if (memberTier === "vip") return Math.floor(subtotalFen * 0.1);',
      '  return 0;',
      '}',
      '',
      'module.exports = { calcSubtotalFen, calcDiscountFen };',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'src', 'pricing.js'), pricingSrc, 'utf8');
    fs.writeFileSync(
      path.join(dir, 'src', 'notes.txt'),
      Array.from({ length: 160 }, (_, i) => `archive-${i + 1}: 社团财务归档说明记录编号 R-${2000 + i} 经办人备注内容占位`).join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'tests', 'run.js'),
      'const assert=require("assert");const {calcDiscountFen}=require("../src/pricing");assert.strictEqual(calcDiscountFen(2000,"student"),400);console.log("S1F2_OK");\n',
      'utf8'
    );

    const vipLine = '  if (memberTier === "vip") return Math.floor(subtotalFen * 0.1);';
    const expectedAnchor = `8:${computeLineHash(vipLine)}`;

    let turn = 0;
    const provider = {
      id: 'deepseek',
      label: 'deepseek 桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-stub-s1f2-0001', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: async (messages) => {
        turn += 1;
        if (turn === 1) {
          // 第 1 轮先读 17KB 大文件 notes.txt
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 },
            message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/notes.txt"}' } }] },
          };
        }
        if (turn === 2) {
          // 第 2 轮刚读完 notes.txt，它属于最近一轮，不能被压掉；接着读小文件 pricing.js
          const rawLast = String(messages[messages.length - 1].content || '');
          assert.ok(rawLast.includes('src/notes.txt'), '最近一轮应包含刚读的 src/notes.txt');
          assert.ok(!rawLast.includes('"compacted":true'), '最近一轮刚读的文件结果绝不能被压缩');
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 2000, outputTokens: 30, totalTokens: 2030 },
            message: { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/pricing.js"}' } }] },
          };
        }
        if (turn === 3) {
          // 第 3 轮开始前应已触发压缩（压掉旧的 notes.txt），但刚读的 src/pricing.js 必须完整原样保留！
          const hasSummary = messages.some((m) => m.role === 'user' && String(m.content).includes('历史轮次上下文压缩摘要'));
          assert.strictEqual(hasSummary, true, '旧轮次大文件必须已触发压缩');
          const lastTool = JSON.parse(messages[messages.length - 1].content);
          assert.strictEqual(lastTool.path, 'src/pricing.js');
          assert.notStrictEqual(lastTool.compacted, true, '压缩后下一轮仍须原样看到刚读的 src/pricing.js');
          assert.ok(lastTool.hashline_content && lastTool.hashline_content.includes(expectedAnchor), '刚读文件必须保留完整 hashline 锚点');
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 900, outputTokens: 50, totalTokens: 950 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'c3',
                type: 'function',
                function: {
                  name: 'hashline_edit',
                  arguments: JSON.stringify({
                    path: 'src/pricing.js',
                    edits: [{ op: 'insert_after', anchor: expectedAnchor, content: '  if (memberTier === "student") return Math.floor(subtotalFen * 0.2);' }],
                  }),
                },
              }],
            },
          };
        }
        if (turn === 4) {
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 950, outputTokens: 30, totalTokens: 980 },
            message: { role: 'assistant', content: '', tool_calls: [{ id: 'c4', type: 'function', function: { name: 'run_command', arguments: '{"command":"node tests/run.js"}' } }] },
          };
        }
        return {
          ok: true,
          observedModel: 'deepseek-v4.1-flash',
          usage: { inputTokens: 980, outputTokens: 25, totalTokens: 1005 },
          message: { role: 'assistant', content: '已完成局部修改并测通。' },
        };
      },
    };

    const res = await runApiWriterLoop({
      providerId: 'deepseek',
      provider,
      sandboxDir: dir,
      task: { goal: '新增 student 20% 折扣', testCommand: 'node tests/run.js' },
      compactThresholdTokens: 1200,
      compactKeepTail: 2,
      enableWebTools: false,
      forceUnsandboxed: true,
    });
    assert.strictEqual(res.ok, true);
    assert.ok(res.compactions.length >= 1, '必须触发至少一次压缩');
    assert.ok(res.commandRuns.some((c) => c.passed === true));
  } finally {
    rmDirSafe(dir);
  }
});

test('S1F2 ② 小文件（≤2KB，如 pricing.js）进历史摘要时原文保留，大文件（>2KB，如 notes.txt）被摘要', async () => {
  const pricingSrc = [
    'function calcDiscountFen(subtotalFen, memberTier) {',
    '  if (memberTier === "vip") return Math.floor(subtotalFen * 0.1);',
    '  return 0;',
    '}',
    'module.exports = { calcDiscountFen };',
  ].join('\n');
  const notesSrc = Array.from({ length: 160 }, (_, i) => `archive-${i + 1}: 大文件归档占位内容 R-${2000 + i}`).join('\n');

  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'goal' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'p1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/pricing.js"}' } }] },
    { role: 'tool', tool_call_id: 'p1', content: JSON.stringify({ ok: true, path: 'src/pricing.js', totalLines: 5, content: pricingSrc, hashline_content: formatHashlineContent(pricingSrc, 1) }) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'n1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/notes.txt"}' } }] },
    { role: 'tool', tool_call_id: 'n1', content: JSON.stringify({ ok: true, path: 'src/notes.txt', totalLines: 160, content: notesSrc, hashline_content: formatHashlineContent(notesSrc, 1) }) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'g1', type: 'function', function: { name: 'grep_files', arguments: '{"pattern":"calcDiscountFen"}' } }] },
    { role: 'tool', tool_call_id: 'g1', content: JSON.stringify({ ok: true, pattern: 'calcDiscountFen', count: 1, matches: [{ path: 'src/pricing.js', line: 1, anchor: `1:${computeLineHash('function calcDiscountFen(subtotalFen, memberTier) {')}`, text: 'function calcDiscountFen(subtotalFen, memberTier) {' }] }) },
  ];

  const comp = await compactConversationMessages({
    messages,
    thresholdTokens: 1200,
    keepTailCount: 2,
  });
  assert.strictEqual(comp.compacted, true);
  // 小文件 pricing.js 全文（全部 5 行及锚点）在摘要里原文保留
  for (const ln of formatHashlineContent(pricingSrc, 1).split('\n')) {
    assert.ok(comp.summaryText.includes(ln), `摘要必须原文保留小文件行：${ln}`);
  }
  // 大文件 notes.txt 被摘要，不得把第 100 行塞进摘要
  assert.ok(!comp.summaryText.includes('archive-100'), '大文件必须被摘要');
  // 最近一轮 grep_files 原样保留不压
  const lastTool = JSON.parse(comp.messages[comp.messages.length - 1].content);
  assert.strictEqual(lastTool.pattern, 'calcDiscountFen');
  assert.notStrictEqual(lastTool.compacted, true);
});

test('S1F2 ③ 刚压完的下一轮不许再压（除非上下文涨过阈值的 1.5 倍）', async () => {
  const dir = mkTmpDir('my-agent-s1f2-cooldown-');
  try {
    fs.writeFileSync(path.join(dir, 'big.txt'), 'B'.repeat(8000), 'utf8');
    fs.writeFileSync(path.join(dir, 'small.txt'), 'hello small file\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'med.txt'), 'M'.repeat(900), 'utf8');

    let turn = 0;
    const provider = {
      id: 'deepseek',
      label: 'deepseek 桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-stub-s1f2-0002', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: async () => {
        turn += 1;
        if (turn === 1) {
          return { ok: true, observedModel: 'deepseek-v4.1-flash', usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 }, message: { role: 'assistant', content: '', tool_calls: [{ id: 'a1', type: 'function', function: { name: 'read_file', arguments: '{"path":"big.txt"}' } }] } };
        }
        if (turn === 2) {
          return { ok: true, observedModel: 'deepseek-v4.1-flash', usage: { inputTokens: 1500, outputTokens: 20, totalTokens: 1520 }, message: { role: 'assistant', content: '', tool_calls: [{ id: 'a2', type: 'function', function: { name: 'read_file', arguments: '{"path":"small.txt"}' } }] } };
        }
        if (turn === 3) {
          // Turn 3 刚压完（把 big.txt 压掉），然后读一个 900B 的 med.txt，让 Turn 4 上下文略超 1200 但低于 1800（1.5x）
          return { ok: true, observedModel: 'deepseek-v4.1-flash', usage: { inputTokens: 800, outputTokens: 20, totalTokens: 820 }, message: { role: 'assistant', content: '', tool_calls: [{ id: 'a3', type: 'function', function: { name: 'read_file', arguments: '{"path":"med.txt"}' } }] } };
        }
        return { ok: true, observedModel: 'deepseek-v4.1-flash', usage: { inputTokens: 900, outputTokens: 20, totalTokens: 920 }, message: { role: 'assistant', content: '完成。' } };
      },
    };

    const res = await runApiWriterLoop({
      providerId: 'deepseek',
      provider,
      sandboxDir: dir,
      mode: 'read-only',
      task: { goal: '读取文件并确认冷却期不连续压缩' },
      compactThresholdTokens: 1200,
      compactKeepTail: 2,
      enableWebTools: false,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.compactions.length, 1, `应在 Turn 3 压一次、Turn 4 冷却期不压，实际压缩记录：${JSON.stringify(res.compactions)}`);
    assert.strictEqual(res.compactions[0].turn, 3);
  } finally {
    rmDirSafe(dir);
  }
});

test('S1F2 ④ real-run-s1 支持 --only case2 只重跑 case2 且不改阈值 1200', async () => {
  const parsed = parseCliArgs(['--only', 'case2', '--stub']);
  assert.strictEqual(parsed.only, 'case2');
  assert.strictEqual(parsed.compactThreshold, 1200);

  const dir = mkTmpDir('my-agent-s1f2-only2-');
  const logPath = path.join(dir, 'real-run-s1-case2.log');
  try {
    const out = await runRealRunS1({
      primary: 'deepseek',
      only: 'case2',
      logPath,
      stub: true,
      quiet: true,
    });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.results.length, 1);
    assert.strictEqual(out.results[0].caseId, 'case2-deepseek');
    assert.strictEqual(out.results[0].hostVerifyExitCode, 0);
    assert.ok(out.results[0].compactions.length >= 1);
  } finally {
    rmDirSafe(dir);
  }
});

async function main() {
  resetRatePaceState();
  let passed = 0;
  let failed = 0;
  console.log('\n— S1F2：压缩保留最近一轮、小文件原文保留与冷却期回归测试 —');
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
