'use strict';

require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const providersIndex = require('../providers');
const {
  computeLineHash,
  formatHashlineContent,
  HANDOVER_SECTION_HEADERS,
  buildStructuredHandoverSummary,
  compactConversationMessages,
} = require('../workers/harness-tools');
const {
  DEFAULT_COMPACT_THRESHOLD_TOKENS,
  DEFAULT_COMPACT_CONTEXT_RATIO,
  resolveCompactThreshold,
  buildWriterSystemPrompt,
  runApiWriterLoop,
  resetRatePaceState,
} = require('../workers/api-writer');
const examRunner = require('../evals/writer-exam/run.cjs');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

async function runX3Tests(test) {
  console.log('\n— X3：结构化交接单压缩 + 窗口占比触发 + 考卷按钱封顶 —');

  await test('X3 ①a 结构化交接单包含 OpenCode 七段（目标/清单进度/已定做法/已改文件及关键行/验证状态/下一步/重要上下文）', async () => {
    const src = [
      'function calcPrice(n) {',
      '  return n * 100;',
      '}',
      'module.exports = { calcPrice };',
    ].join('\n');
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '给 calcPrice 增加折扣参数并补齐测试' },
      {
        role: 'assistant',
        content: '先列待办并加载 code 说明书，采用向后兼容默认参数方案。',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: {
              name: 'todo_write',
              arguments: JSON.stringify({
                todos: [
                  { id: '1', content: '修改 src/price.js 增加折扣参数', status: 'completed' },
                  { id: '2', content: '修复边界断言并跑通 node test.js', status: 'in_progress' },
                  { id: '3', content: '清理临时文件并交付', status: 'pending' },
                ],
              }),
            },
          },
          { id: 'c2', type: 'function', function: { name: 'load_skill', arguments: JSON.stringify({ name: 'code' }) } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ ok: true, count: 3 }) },
      { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ ok: true, name: 'code', skillContent: 'code rules' }) },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c3', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/price.js', content: src }) } },
          { id: 'c4', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node test.js' }) } },
        ],
      },
      { role: 'tool', tool_call_id: 'c3', content: JSON.stringify({ ok: true, path: 'src/price.js' }) },
      {
        role: 'tool',
        tool_call_id: 'c4',
        content: JSON.stringify({
          ok: true,
          passed: false,
          command: 'node test.js',
          exitCode: 1,
          stderr: 'AssertionError: expected 80 got 100 (.my-agent-scratch/tool-output/run_command-1.txt)',
        }),
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c5', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'missing.js', old_text: 'a', new_text: 'b' }) } }],
      },
      { role: 'tool', tool_call_id: 'c5', content: JSON.stringify({ ok: false, error: 'ENOENT', detail: '文件不存在 missing.js' }) },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c6', type: 'function', function: { name: 'list_files', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c6', content: JSON.stringify({ ok: true, entries: [{ path: 'src/price.js' }] }) },
    ];

    const summary = buildStructuredHandoverSummary(messages.slice(2, -2), {
      maxChars: 3600,
      headMessages: messages.slice(0, 2),
      handoverContext: { taskGoal: '给 calcPrice 增加折扣参数并补齐测试', testCommand: 'node test.js' },
    });

    assert.ok(summary.includes('历史轮次上下文压缩摘要'), '必须保留兼容头标识');
    for (const heading of HANDOVER_SECTION_HEADERS) {
      assert.ok(summary.includes(heading), `结构化交接单缺少段标题：${heading}`);
    }
    assert.ok(summary.includes('给 calcPrice 增加折扣参数并补齐测试'), '第 1 段须包含任务目标');
    assert.ok(summary.includes('已完成（1）') && summary.includes('进行中（1）') && summary.includes('未完成（1）'), '第 2 段须包含待办清单进度');
    assert.ok(summary.includes('code') && summary.includes('向后兼容默认参数方案'), '第 3 段须包含说明书与已定做法');
    assert.ok(summary.includes('src/price.js') && summary.includes(`2:${computeLineHash('  return n * 100;')}`), '第 4 段须包含已改文件与 hashline 锚点');
    assert.ok(summary.includes('node test.js') && summary.includes('失败(exit=1'), '第 5 段须包含验证命令退出码与失败原因');
    assert.ok(summary.includes('优先修复验证失败项') && summary.includes('无需重读'), '第 6 段须给出明确下一步且提示无需重读');
    assert.ok(summary.includes('ENOENT') && summary.includes('.my-agent-scratch/tool-output/run_command-1.txt'), '第 7 段须包含历史报错与落盘路径');
  });

  await test('X3 ①b 压缩交接单自动刷新已改文件的最新磁盘锚点，压完无需重读文件即可直接 hashline_edit 并测通', async () => {
    const dir = mkTmpDir('my-agent-x3-handover-noread-');
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'calc.js'), 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'src', 'big.log'), Array.from({ length: 160 }, (_, i) => `log-${i}: ` + 'X'.repeat(60)).join('\n'), 'utf8');
      fs.writeFileSync(
        path.join(dir, 'verify.js'),
        'const assert=require("assert");const {add,mul}=require("./src/calc");assert.strictEqual(add(2,3),5);assert.strictEqual(mul(2,3),6);console.log("X3_PASS");\n',
        'utf8'
      );

      let turn = 0;
      let readCountForCalc = 0;
      const provider = {
        id: 'stub-x3',
        label: 'X3 桩',
        family: 'deepseek',
        supportsToolCalls: true,
        DEFAULT_MODEL: 'stub-x3-model',
        getProjectConfig: () => ({ key: 'sk-stub-x3-001', model: 'stub-x3-model' }),
        replayAssistant: (m) => m,
        projectChat: async (messages) => {
          turn += 1;
          if (turn === 1) {
            // 改写 src/calc.js（加一行占位）并读大日志以撑大上下文
            return {
              ok: true,
              observedModel: 'stub-x3-model',
              usage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 },
              message: {
                role: 'assistant',
                content: '先在 src/calc.js 预留 mul 占位并检查日志。',
                tool_calls: [
                  {
                    id: 't1',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({
                        path: 'src/calc.js',
                        content: 'function add(a, b) {\n  return a + b;\n}\nfunction mul(a, b) {\n  return 0;\n}\nmodule.exports = { add, mul };\n',
                      }),
                    },
                  },
                  { id: 't2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/big.log' }) } },
                ],
              },
            };
          }
          if (turn === 2) {
            // 跑一次验证失败，让上一轮进入 middle 准备触发压缩
            return {
              ok: true,
              observedModel: 'stub-x3-model',
              usage: { inputTokens: 2000, outputTokens: 30, totalTokens: 2030 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 't3', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node verify.js' }) } }],
              },
            };
          }
          if (turn === 3) {
            // 此时应已触发压缩：直接从交接单里取 src/calc.js 的最新锚点，完全不调 read_file！
            const handoverMsg = messages.find((m) => m.role === 'user' && String(m.content).includes('结构化交接单'));
            assert.ok(handoverMsg, '第 3 轮必须收到结构化交接单');
            for (const heading of HANDOVER_SECTION_HEADERS) {
              assert.ok(handoverMsg.content.includes(heading), `交接单缺少段：${heading}`);
            }
            const expectedAnchor = `5:${computeLineHash('  return 0;')}`;
            assert.ok(handoverMsg.content.includes(expectedAnchor), `交接单须含已改文件最新锚点 ${expectedAnchor}`);
            return {
              ok: true,
              observedModel: 'stub-x3-model',
              usage: { inputTokens: 800, outputTokens: 40, totalTokens: 840 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 't4',
                  type: 'function',
                  function: {
                    name: 'hashline_edit',
                    arguments: JSON.stringify({
                      path: 'src/calc.js',
                      edits: [{ op: 'replace', anchor: expectedAnchor, content: '  return a * b;' }],
                    }),
                  },
                }],
              },
            };
          }
          if (turn === 4) {
            return {
              ok: true,
              observedModel: 'stub-x3-model',
              usage: { inputTokens: 900, outputTokens: 20, totalTokens: 920 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 't5', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node verify.js' }) } }],
              },
            };
          }
          return {
            ok: true,
            observedModel: 'stub-x3-model',
            usage: { inputTokens: 950, outputTokens: 20, totalTokens: 970 },
            message: { role: 'assistant', content: '已完成 mul 实现并测通。' },
          };
        },
      };

      const res = await runApiWriterLoop({
        providerId: 'stub-x3',
        provider,
        sandboxDir: dir,
        task: { goal: '实现 mul 函数并通过 verify.js', testCommand: 'node verify.js' },
        compactThresholdTokens: 1200,
        compactKeepTail: 2,
        enableWebTools: false,
        enableToolbox: false,
        forceUnsandboxed: true,
      });

      assert.strictEqual(res.ok, true);
      assert.ok(res.compactions.length >= 1, '必须触发至少一次压缩');
      assert.ok(res.commandRuns.some((c) => c.passed === true), '验证必须通过');
      readCountForCalc = res.toolCalls.filter((c) => c.name === 'read_file' && c.path === 'src/calc.js').length;
      assert.strictEqual(readCountForCalc, 0, '压完直接用交接单锚点编辑，全程无需重读 src/calc.js');
    } finally {
      rmDirSafe(dir);
    }
  });

  await test('X3 ②a provider 模型 contextWindow 表覆盖内置与预设模型，查不到的返回 null', async () => {
    assert.strictEqual(providersIndex.getModelContextWindow('deepseek', 'deepseek-flash'), 1000000);
    assert.strictEqual(providersIndex.getModelContextWindow('deepseek', 'deepseek-v4-pro'), 1000000);
    assert.strictEqual(providersIndex.getModelContextWindow('kimi', 'kimi-k3.1-pro'), 1048576);
    assert.strictEqual(providersIndex.getModelContextWindow('gemini', 'gemini-3.8-flash'), 1048576);
    assert.strictEqual(providersIndex.getModelContextWindow('doubao', 'doubao-seed-2-1-pro-260915'), 262144);
    assert.strictEqual(providersIndex.getModelContextWindow('zhipu', 'glm-4.7-flash'), 200000);
    assert.strictEqual(providersIndex.getModelContextWindow('qwen', 'qwen3-coder-plus'), 1000000);
    assert.strictEqual(providersIndex.getModelContextWindow('openai', 'gpt-5-mini'), 400000);
    assert.strictEqual(providersIndex.getModelContextWindow('custom', 'MiniMax-M4'), 204800);
    assert.strictEqual(providersIndex.getModelContextWindow('custom', 'openai/gpt-6.2-sol'), 1050000);
    assert.strictEqual(providersIndex.getModelContextWindow('custom', 'totally-unknown-model-99b'), null);
    assert.strictEqual(providersIndex.getModelContextWindow('deepseek', 'unknown-future-model'), null);

    // 自定义 OpenAI 兼容 provider 显式声明 contextWindow 时可被读取
    const customProv = providersIndex.createOpenAICompatibleProvider({
      id: 'local-test',
      baseUrl: 'https://example.invalid/v1',
      model: 'local-32k',
      apiKey: 'sk-test-local',
      contextWindow: 32768,
    });
    assert.strictEqual(providersIndex.getModelContextWindow('local-test', 'local-32k', customProv), 32768);
  });

  await test('X3 ②b（13:29 回退②）resolveCompactThreshold 恢复固定 24000，不再用窗口占比，仍保留 contextWindow 与显式阈值优先', async () => {
    const ds = resolveCompactThreshold({ providerId: 'deepseek', model: 'deepseek-flash' });
    assert.strictEqual(ds.source, 'fixed_default');
    assert.strictEqual(ds.contextWindow, 1000000);
    assert.strictEqual(ds.thresholdTokens, DEFAULT_COMPACT_THRESHOLD_TOKENS);

    const zp = resolveCompactThreshold({ providerId: 'zhipu', model: 'glm-4.7-flash', compactContextRatio: 0.6 });
    assert.strictEqual(zp.source, 'fixed_default');
    assert.strictEqual(zp.contextWindow, 200000);
    assert.strictEqual(zp.thresholdTokens, DEFAULT_COMPACT_THRESHOLD_TOKENS);

    const explicit = resolveCompactThreshold({ providerId: 'deepseek', model: 'deepseek-flash', compactThresholdTokens: 3200 });
    assert.strictEqual(explicit.source, 'explicit');
    assert.strictEqual(explicit.thresholdTokens, 3200);

    const unknown = resolveCompactThreshold({ providerId: 'custom', model: 'unknown-local-x' });
    assert.strictEqual(unknown.source, 'fixed_default');
    assert.strictEqual(unknown.contextWindow, null);
    assert.strictEqual(unknown.thresholdTokens, DEFAULT_COMPACT_THRESHOLD_TOKENS);
  });

  await test('X3 ②c（13:29 回退②）端到端：即使 provider 带小 contextWindow，未显式传阈值时仍按固定 24000 不提前用窗口占比触发', async () => {
    const dir = mkTmpDir('my-agent-x3-window-fixed-');
    try {
      fs.writeFileSync(path.join(dir, 'big.txt'), 'A'.repeat(10000), 'utf8');
      let turn = 0;
      const smallWindowProvider = {
        id: 'tiny-win',
        label: '小窗口桩',
        family: 'custom',
        customOpenAICompatible: true,
        supportsToolCalls: true,
        DEFAULT_MODEL: 'tiny-4k',
        contextWindow: 4000,
        getProjectConfig: () => ({ key: 'sk-tiny-001', model: 'tiny-4k' }),
        replayAssistant: (m) => m,
        projectChat: async () => {
          turn += 1;
          if (turn === 1) {
            return {
              ok: true,
              observedModel: 'tiny-4k',
              usage: { inputTokens: 400, outputTokens: 20, totalTokens: 420 },
              message: { role: 'assistant', content: '', tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"big.txt"}' } }] },
            };
          }
          if (turn === 2) {
            return {
              ok: true,
              observedModel: 'tiny-4k',
              usage: { inputTokens: 2400, outputTokens: 20, totalTokens: 2420 },
              message: { role: 'assistant', content: '', tool_calls: [{ id: 'r2', type: 'function', function: { name: 'list_files', arguments: '{}' } }] },
            };
          }
          return {
            ok: true,
            observedModel: 'tiny-4k',
            usage: { inputTokens: 900, outputTokens: 20, totalTokens: 920 },
            message: { role: 'assistant', content: '检查完毕。' },
          };
        },
      };

      const res = await runApiWriterLoop({
        providerId: 'tiny-win',
        provider: smallWindowProvider,
        sandboxDir: dir,
        mode: 'read-only',
        task: { goal: '验证压缩阈值已恢复固定 24000' },
        compactContextRatio: 0.5,
        compactKeepTail: 2,
        enableWebTools: false,
        enableToolbox: false,
      });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.budget.compactThresholdSource, 'fixed_default');
      assert.strictEqual(res.budget.contextWindow, 4000);
      assert.strictEqual(res.budget.compactThresholdTokens, DEFAULT_COMPACT_THRESHOLD_TOKENS);
      assert.strictEqual(res.compactions.length, 0, '固定 24000 下 ~2800 token 不应提前触发压缩');
    } finally {
      rmDirSafe(dir);
    }
  });

  await test('X3 ③a 考卷按钱封顶换算与缓存命中计价：未命中价换算 ¥ 上限，命中部分按命中价计', async () => {
    const b = examRunner.computeTaskBudgetYuan({ maxTotalTokens: 300000 }, 'deepseek-flash');
    assert.ok(b, 'deepseek-flash 应换算出 ¥ 上限');
    assert.ok(Math.abs(b.maxSpendYuan - 0.6) < 1e-9, `300k × ¥2/1M 应为 ¥0.60，实际 ${b.maxSpendYuan}`);
    assert.ok(Math.abs(b.maxSpendFen - 60) < 1e-9);

    // 90% 缓存命中：100k 输入（90k 命中 × ¥0.04 + 10k 未命中 × ¥2）+ 10k 输出 × ¥8
    // = 0.0036 + 0.02 + 0.08 = ¥0.1036
    const cachedCost = examRunner.estimateYuan('deepseek-flash', {
      inputTokens: 100000,
      cacheHitTokens: 90000,
      outputTokens: 10000,
    });
    assert.ok(Math.abs(cachedCost - 0.1036) < 1e-9, `命中计价应为 0.1036，实际 ${cachedCost}`);

    // 无命中时等于原未命中价：100k × ¥2 + 10k × ¥8 = ¥0.28
    const uncachedCost = examRunner.estimateYuan('deepseek-flash', {
      inputTokens: 100000,
      cacheHitTokens: 0,
      outputTokens: 10000,
    });
    assert.ok(Math.abs(uncachedCost - 0.28) < 1e-9);

    // 免费模型 / 桩模型 / 未知定价模型返回 null（保留原 token 上限）
    assert.strictEqual(examRunner.computeTaskBudgetYuan({ maxTotalTokens: 60000 }, 'stub-writer'), null);
    assert.strictEqual(examRunner.computeTaskBudgetYuan({ maxTotalTokens: 60000 }, 'glm-4.7-flash'), null);
    assert.strictEqual(examRunner.computeTaskBudgetYuan({ maxTotalTokens: 60000 }, 'unknown-model-z'), null);

    // 系统提示词按钱封顶时不出现 Infinityk token
    const sysPrompt = buildWriterSystemPrompt({
      budget: { maxTurns: 20, maxToolCalls: 24, maxTotalTokens: Infinity, maxSpendYuan: 0.6 },
    });
    assert.ok(sysPrompt.includes('¥0.60'), '系统提示词应展示 ¥0.60 预算');
    assert.ok(!sysPrompt.includes('Infinity'), '系统提示词绝不能出现 Infinity');
  });

  await test('X3 ③b 考卷 runOne 端到端：高缓存命中超原 token 上限仍不误杀；未命中超 ¥ 上限硬停', async () => {
    const tasks = examRunner.loadTasks(['t01-slugify'], 'default');
    const t01 = tasks[0]; // maxTotalTokens: 60000 -> deepseek-flash ¥0.12 (12 分)

    // 场景 1：累计 240,000 token（4 倍于原 60k 上限），但 95% 命中缓存 → 实际花费远低于 ¥0.12，应顺利通过！
    let turn1 = 0;
    let seenBudgetLine = '';
    const cachedPassProvider = {
      id: 'deepseek',
      label: 'DeepSeek 缓存桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-flash',
      getProjectConfig: () => ({ key: 'sk-ds-stub-1', model: 'deepseek-flash' }),
      replayAssistant: (m) => m,
      projectChat: async (messages) => {
        turn1 += 1;
        const last = messages[messages.length - 1];
        if (last && last.role === 'tool' && typeof last.content === 'string') {
          try {
            const p = JSON.parse(last.content);
            if (p && p._budget) seenBudgetLine = p._budget;
          } catch (_) {}
        }
        if (turn1 === 1) {
          return {
            ok: true,
            observedModel: 'deepseek-flash',
            usage: { inputTokens: 120000, outputTokens: 500, totalTokens: 120500, cacheHitTokens: 114000, cacheReported: true },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'w1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'lib/text.js',
                    content: "'use strict';\nfunction trimTitle(s) {\n  return String(s || '').trim().replace(/\\s+/g, ' ');\n}\nfunction slugify(s) {\n  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\nmodule.exports = { trimTitle, slugify };\n",
                  }),
                },
              }],
            },
          };
        }
        return {
          ok: true,
          observedModel: 'deepseek-flash',
          usage: { inputTokens: 120000, outputTokens: 500, totalTokens: 120500, cacheHitTokens: 114000, cacheReported: true },
          message: { role: 'assistant', content: '已完成 slugify.js。' },
        };
      },
    };

    const rowPass = await examRunner.runOne(t01, {
      set: 'default',
      stub: false,
      provider: 'deepseek',
      model: 'deepseek-flash',
      providerInstance: cachedPassProvider,
      hostConfig: { apiKey: 'sk-ds-stub-1', model: 'deepseek-flash' },
    });
    assert.strictEqual(rowPass.budgetCapMode, 'spend_yuan');
    assert.strictEqual(rowPass.maxSpendYuan, 0.12);
    assert.strictEqual(rowPass.loopOk, true, `高命中未超 ¥0.12 不应被停：${rowPass.loopDetail}`);
    assert.strictEqual(rowPass.pass, true, `t01 判分应通过：${rowPass.detail}`);
    assert.ok(rowPass.tokens > t01.maxTotalTokens, '确认累计 token 已超过原 60k 上限但按钱未超限');
    assert.ok(rowPass.spendYuan < 0.12, `实际花费应小于 ¥0.12，实际 ${rowPass.spendYuan}`);
    assert.ok(seenBudgetLine.includes('¥') && !seenBudgetLine.includes('Infinity'), `每轮预算播报应显示 ¥：${seenBudgetLine}`);

    // 场景 2：未命中缓存直接花 ¥0.16（80k 未命中 × ¥2/1M）> ¥0.12 → 立即 BUDGET_EXCEEDED
    const uncachedOverspendProvider = {
      id: 'deepseek',
      label: 'DeepSeek 超费桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-flash',
      getProjectConfig: () => ({ key: 'sk-ds-stub-2', model: 'deepseek-flash' }),
      replayAssistant: (m) => m,
      projectChat: async () => ({
        ok: true,
        observedModel: 'deepseek-flash',
        usage: { inputTokens: 80000, outputTokens: 1000, totalTokens: 81000, cacheHitTokens: 0, cacheReported: true },
        message: { role: 'assistant', content: '还在探索' },
      }),
    };

    const rowStop = await examRunner.runOne(t01, {
      set: 'default',
      stub: false,
      provider: 'deepseek',
      model: 'deepseek-flash',
      providerInstance: uncachedOverspendProvider,
      hostConfig: { apiKey: 'sk-ds-stub-2', model: 'deepseek-flash' },
    });
    assert.strictEqual(rowStop.budgetCapMode, 'spend_yuan');
    assert.strictEqual(rowStop.loopOk, false);
    assert.strictEqual(rowStop.code, 'BUDGET_EXCEEDED');
    assert.ok(rowStop.spendYuan > 0.12);
  });

  await test('X3 ③c 按钱封顶模式下，轮数与工具次数上限照旧生效', async () => {
    const tasks = examRunner.loadTasks(['t01-slugify'], 'default');
    const t01 = { ...tasks[0], maxTurns: 2, maxToolCalls: 2 };
    let callIdx = 0;
    const loopProvider = {
      id: 'deepseek',
      label: 'DeepSeek 轮数上限桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-flash',
      getProjectConfig: () => ({ key: 'sk-ds-stub-3', model: 'deepseek-flash' }),
      replayAssistant: (m) => m,
      projectChat: async () => {
        callIdx += 1;
        return {
          ok: true,
          observedModel: 'deepseek-flash',
          usage: { inputTokens: 500, outputTokens: 20, totalTokens: 520, cacheHitTokens: 400, cacheReported: true },
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: `l${callIdx}`, type: 'function', function: { name: 'list_files', arguments: '{}' } }],
          },
        };
      },
    };
    const row = await examRunner.runOne(t01, {
      set: 'default',
      stub: false,
      provider: 'deepseek',
      model: 'deepseek-flash',
      providerInstance: loopProvider,
      hostConfig: { apiKey: 'sk-ds-stub-3', model: 'deepseek-flash' },
    });
    assert.strictEqual(row.loopOk, false);
    assert.strictEqual(row.code, 'MAX_TURNS_EXCEEDED');
    assert.strictEqual(row.turns, 2);
  });
}

if (require.main === module) {
  (async () => {
    resetRatePaceState();
    let passed = 0;
    let failed = 0;
    const run = async (name, fn) => {
      try {
        await fn();
        passed += 1;
        console.log('  ok  ' + name);
      } catch (err) {
        failed += 1;
        console.error('  FAIL ' + name);
        console.error('       ', err && err.stack ? err.stack : err);
      }
    };
    await runX3Tests(run);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  })();
}

module.exports = { runX3Tests };
