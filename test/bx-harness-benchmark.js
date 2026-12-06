require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  WRITER_TOOL_DEFS,
  SEARCH_TOOL_DEFS,
  HASHLINE_EDIT_TOOL_DEF,
  APPLY_PATCH_TOOL_DEF,
  TODO_WRITE_TOOL_DEF,
  SPAWN_SUBTASK_TOOL_DEF,
  buildProjectMap,
  createToolCatalogManager,
  runApiWriterLoop,
} = require('../workers/api-writer');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function makeSampleRepo(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'math.js'),
    [
      'function add(a, b) { return a + b; }',
      'function multiply(a, b) { return a * b; }',
      'class Calculator {',
      '  sum(xs) { return xs.reduce(add, 0); }',
      '}',
      'module.exports = { add, multiply, Calculator };',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'tests', 'math.test.js'),
    [
      'const assert = require("assert");',
      'const { add, multiply } = require("../src/math");',
      'assert.strictEqual(add(2, 3), 5);',
      'assert.strictEqual(multiply(3, 4), 12);',
      'console.log("MATH_OK");',
      '',
    ].join('\n'),
    'utf8'
  );
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test('BX ① 工具说明当提示词写（何时用/不该用/常见坑）+ ⑥ 系统提示词精简高信噪比', async () => {
  const checked = [
    ...WRITER_TOOL_DEFS,
    ...SEARCH_TOOL_DEFS,
    HASHLINE_EDIT_TOOL_DEF,
    APPLY_PATCH_TOOL_DEF,
    TODO_WRITE_TOOL_DEF,
    SPAWN_SUBTASK_TOOL_DEF,
  ];
  for (const def of checked) {
    const d = def.function.description;
    assert.ok(d.includes('何时用'), `${def.function.name} 说明应写明「何时用」`);
    assert.ok(d.includes('不该用'), `${def.function.name} 说明应写明「不该用」`);
  }
});

test('BX ④ 项目地图：提取文件树与顶层函数/类/exports、受上限截断、空目录不浪费 token', async () => {
  const emptyDir = mkTmpDir('my-agent-bx-empty-');
  const repoDir = mkTmpDir('my-agent-bx-repo-');
  try {
    const emptyMap = buildProjectMap(emptyDir);
    assert.strictEqual(emptyMap.empty, true);
    assert.strictEqual(emptyMap.text, '');

    makeSampleRepo(repoDir);
    const fullMap = buildProjectMap(repoDir);
    assert.strictEqual(fullMap.empty, false);
    assert.ok(fullMap.text.includes('src/math.js'));
    assert.ok(fullMap.text.includes('fn add'));
    assert.ok(fullMap.text.includes('class Calculator'));
    assert.ok(fullMap.text.includes('exports:{add,multiply,Calculator}'));

    const tinyMap = buildProjectMap(repoDir, { maxChars: 90 });
    assert.strictEqual(tinyMap.truncated, true);
    assert.ok(tinyMap.text.includes('截断'));
  } finally {
    rmDirSafe(emptyDir);
    rmDirSafe(repoDir);
  }
});

test('BX ② 待办清单（todo_write 推送进度事件）+ 派只读子任务（spawn_subtask 独立上下文且不递归）', async () => {
  const repoDir = mkTmpDir('my-agent-bx-subtask-');
  try {
    makeSampleRepo(repoDir);
    const events = [];
    let mainCalls = 0;
    let subCalls = 0;

    const provider = {
      id: 'deepseek',
      label: 'DeepSeek 桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-ds-bx-1', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: async (messages, options = {}) => {
        const isSubtask = messages[0].content.includes('只读模式');
        if (isSubtask) {
          subCalls += 1;
          const subToolNames = (options.tools || []).map((t) => t.function.name);
          assert.ok(!subToolNames.includes('write_file'), '只读子任务禁止写工具');
          assert.ok(!subToolNames.includes('spawn_subtask'), '只读子任务禁止递归派子任务');
          if (subCalls === 1) {
            return {
              ok: true,
              observedModel: 'deepseek-v4.1-flash',
              usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'sub_1', type: 'function', function: { name: 'grep_files', arguments: JSON.stringify({ pattern: 'multiply' }) } }],
              },
            };
          }
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
            message: { role: 'assistant', content: '查清：multiply 定义在 src/math.js 第 2 行。' },
          };
        }

        mainCalls += 1;
        if (mainCalls === 1) {
          // 确认项目地图已自动放进首条用户提示，系统提示词简短清晰
          assert.ok(messages[1].content.includes('项目地图') && messages[1].content.includes('fn multiply'));
          assert.ok(messages[0].content.length < 1800, `系统提示词应简短，实际 ${messages[0].content.length} 字`);
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'm_todo_1',
                  type: 'function',
                  function: {
                    name: 'todo_write',
                    arguments: JSON.stringify({
                      todos: [
                        { id: 's1', content: '派子任务定位 multiply', status: 'in_progress' },
                        { id: 's2', content: '运行测试确认通过', status: 'pending' },
                      ],
                    }),
                  },
                },
                {
                  id: 'm_sub_1',
                  type: 'function',
                  function: {
                    name: 'spawn_subtask',
                    arguments: JSON.stringify({ prompt: '找出 multiply 定义位置', focus_path: 'src' }),
                  },
                },
              ],
            },
          };
        }
        if (mainCalls === 2) {
          const subToolOut = JSON.parse(messages[messages.length - 1].content);
          assert.strictEqual(subToolOut.ok, true);
          assert.ok(subToolOut.summary.includes('src/math.js'));
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 240, outputTokens: 40, totalTokens: 280 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'm_todo_2',
                  type: 'function',
                  function: {
                    name: 'todo_write',
                    arguments: JSON.stringify({
                      todos: [
                        { id: 's1', content: '派子任务定位 multiply', status: 'completed' },
                        { id: 's2', content: '运行测试确认通过', status: 'completed' },
                      ],
                    }),
                  },
                },
                { id: 'm_cmd', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node tests/math.test.js' }) } },
              ],
            },
          };
        }
        return {
          ok: true,
          observedModel: 'deepseek-v4.1-flash',
          usage: { inputTokens: 260, outputTokens: 20, totalTokens: 280 },
          message: { role: 'assistant', content: '已完成核对并测通。' },
        };
      },
    };

    const res = await runApiWriterLoop({
      providerId: 'deepseek',
      provider,
      sandboxDir: repoDir,
      task: { goal: '核对 multiply 并运行测试' },
      enableWebTools: false,
      enableMcp: false,
      forceUnsandboxed: true,
      onEvent: (ev) => events.push(ev),
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.projectMapIncluded, true);
    assert.strictEqual(res.todos.length, 2);
    assert.strictEqual(res.todos.every((t) => t.status === 'completed'), true);
    assert.strictEqual(res.subtaskRuns.length, 1);
    assert.ok(events.some((e) => e.type === 'todo_updated' && e.completedCount === 2));
  } finally {
    rmDirSafe(repoDir);
  }
});

test('BX ③ 先计划后动手 + 强模型出方案 / 便宜模型改代码（Aider architect/editor）', async () => {
  const repoDir = mkTmpDir('my-agent-bx-arch-');
  try {
    makeSampleRepo(repoDir);
    const events = [];
    let archTurns = 0;
    const architectProvider = {
      id: 'openai',
      label: 'GPT 方案师桩',
      family: 'openai',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'gpt-5.2',
      getProjectConfig: () => ({ key: 'sk-arch-1', model: 'gpt-5.2' }),
      replayAssistant: (m) => m,
      projectChat: async (messages, options = {}) => {
        archTurns += 1;
        const toolNames = (options.tools || []).map((t) => t.function.name);
        assert.ok(!toolNames.includes('write_file'), '方案阶段必须只读');
        return {
          ok: true,
          observedModel: 'gpt-5.2',
          usage: { inputTokens: 180, outputTokens: 60, totalTokens: 240 },
          message: {
            role: 'assistant',
            content: '方案：1) 在 src/math.js 新增 subtract(a,b) 并导出；2) 运行 node tests/math.test.js 验证。',
          },
        };
      },
    };

    let editorTurns = 0;
    const editorProvider = {
      id: 'deepseek',
      label: 'DeepSeek 执行写手桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-edit-1', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: async (messages) => {
        editorTurns += 1;
        if (editorTurns === 1) {
          assert.ok(messages[1].content.includes('前置方案规划') && messages[1].content.includes('subtract'));
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 220, outputTokens: 50, totalTokens: 270 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'e1',
                type: 'function',
                function: {
                  name: 'edit_file',
                  arguments: JSON.stringify({
                    path: 'src/math.js',
                    old_text: 'module.exports = { add, multiply, Calculator };',
                    new_text: 'function subtract(a, b) { return a - b; }\nmodule.exports = { add, multiply, subtract, Calculator };',
                  }),
                },
              }],
            },
          };
        }
        if (editorTurns === 2) {
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 260, outputTokens: 30, totalTokens: 290 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'e2', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node tests/math.test.js' }) } }],
            },
          };
        }
        return {
          ok: true,
          observedModel: 'deepseek-v4.1-flash',
          usage: { inputTokens: 290, outputTokens: 20, totalTokens: 310 },
          message: { role: 'assistant', content: '已按 GPT 方案新增 subtract 并通过测试。' },
        };
      },
    };

    const res = await runApiWriterLoop({
      providerId: 'deepseek',
      provider: editorProvider,
      sandboxDir: repoDir,
      task: { goal: '新增 subtract 函数并导出' },
      planFirst: true,
      architectProvider,
      architectProviderId: 'openai',
      enableWebTools: false,
      enableMcp: false,
      forceUnsandboxed: true,
      onEvent: (ev) => events.push(ev),
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(archTurns, 1);
    assert.strictEqual(res.planPhase.enabled, true);
    assert.strictEqual(res.planPhase.architectModel, 'gpt-5.2');
    assert.ok(events.some((e) => e.type === 'plan_ready'));
    assert.ok(fs.readFileSync(path.join(repoDir, 'src', 'math.js'), 'utf8').includes('subtract'));
  } finally {
    rmDirSafe(repoDir);
  }
});

test('BX ⑤ 工具多时按需加载：超阈值折叠进 search_tools，搜中后下一轮动态激活并调用', async () => {
  const repoDir = mkTmpDir('my-agent-bx-defer-');
  try {
    makeSampleRepo(repoDir);
    // 构造 10 个扩展 MCP 工具（超过默认阈值 6）
    const manyDefs = Array.from({ length: 10 }, (_, i) => ({
      type: 'function',
      function: {
        name: `mcp__suite__tool_${i + 1}`,
        description: i === 7 ? '查询宿舍电费余额账单' : `普通辅助工具编号 ${i + 1}`,
        parameters: { type: 'object', properties: { room: { type: 'string' } } },
      },
    }));
    const fakeMcpSession = {
      getToolDefs: () => manyDefs,
      isMcpTool: (n) => manyDefs.some((d) => d.function.name === n),
      callTool: async (n, args) => ({ ok: true, serverId: 'suite', tool: n, content: `余额 42.5 元 (${args.room})` }),
      getSummary: () => ({ connected: [{ id: 'suite', toolCount: 10 }], failed: [], toolCount: 10, callLog: [] }),
    };

    let turn = 0;
    const provider = {
      id: 'deepseek',
      label: 'DeepSeek 桩',
      family: 'deepseek',
      supportsToolCalls: true,
      DEFAULT_MODEL: 'deepseek-v4.1-flash',
      getProjectConfig: () => ({ key: 'sk-ds-defer-1', model: 'deepseek-v4.1-flash' }),
      replayAssistant: (m) => m,
      projectChat: async (messages, options = {}) => {
        const names = (options.tools || []).map((t) => t.function.name);
        turn += 1;
        if (turn === 1) {
          assert.ok(names.includes('search_tools'), '扩展工具超阈值时必须出现 search_tools');
          assert.ok(!names.includes('mcp__suite__tool_8'), '未搜索前扩展工具不得塞满上下文');
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'd1', type: 'function', function: { name: 'search_tools', arguments: JSON.stringify({ query: '电费 余额' }) } }],
            },
          };
        }
        if (turn === 2) {
          assert.ok(names.includes('mcp__suite__tool_8'), '搜索命中后下一轮必须动态激活对应工具');
          return {
            ok: true,
            observedModel: 'deepseek-v4.1-flash',
            usage: { inputTokens: 190, outputTokens: 30, totalTokens: 220 },
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'd2', type: 'function', function: { name: 'mcp__suite__tool_8', arguments: JSON.stringify({ room: '302' }) } }],
            },
          };
        }
        const toolOut = JSON.parse(messages[messages.length - 1].content);
        assert.ok(toolOut.content.includes('42.5'));
        return {
          ok: true,
          observedModel: 'deepseek-v4.1-flash',
          usage: { inputTokens: 220, outputTokens: 20, totalTokens: 240 },
          message: { role: 'assistant', content: '已按需加载并查询到 302 宿舍电费余额 42.5 元。' },
        };
      },
    };

    const res = await runApiWriterLoop({
      providerId: 'deepseek',
      provider,
      sandboxDir: repoDir,
      task: { goal: '查 302 宿舍电费余额' },
      mcpSession: fakeMcpSession,
      enableWebTools: false,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.deferredToolsActive, true);
    assert.ok(res.text.includes('42.5'));
  } finally {
    rmDirSafe(repoDir);
  }
});

async function main() {
  let passed = 0;
  let failed = 0;
  console.log('\n— BX：对标公认好的 harness（工具说明/待办/只读子任务/先计划后动手/项目地图/按需搜工具/精简提示词） —');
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
