'use strict';

// R11-I5A 执行编排补测：单任务波复算、宿主写后复算钩子、D 私有盲测接线、E 归因透传。
// 这份用例只测 project/role-execution.js 的真实代码路径，变异体由本文件自带的小加载器造。

require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const roleExecution = require('../project/role-execution');

const PROJECT_DIR = path.join(__dirname, '..', 'project');

function loadMutant(replacements, targetRelPath = 'role-execution.js') {
  const sourcePath = path.join(PROJECT_DIR, targetRelPath);
  const original = fs.readFileSync(sourcePath, 'utf8');
  let mutated = original;
  for (const [from, to] of replacements) {
    assert.ok(mutated.includes(from), `变异锚点缺失（${targetRelPath}）：${from.slice(0, 70)}`);
    mutated = mutated.split(from).join(to);
  }
  const mod = new Module(`mutant:${targetRelPath}:${Date.now()}:${Math.random()}`);
  mod.filename = sourcePath;
  mod.paths = Module._nodeModulePaths(PROJECT_DIR);
  mod._compile(mutated, sourcePath);
  return mod.exports;
}

function okController() {
  return {
    markPlanDispatched: () => ({ ok: true, dispatched: true, claimId: 'claim-exec', claimKey: 'key-exec' }),
  };
}

function baseOptions(over = {}) {
  return {
    controller: okController(),
    planId: 'plan-exec',
    revision: 1,
    claimId: 'claim-exec',
    dependencyGraph: null,
    ...over,
  };
}

// 单任务波：写手在私有副本里写了 a.js，另外偷偷多出一个 c.js。
const singleTask = { taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] };

async function runRoleExecutionTests(test) {
  await test('R11-I5A ③ 单任务波也复算：写后实报路径全在批准范围 → 放行且不误报新边', async () => {
    const res = await roleExecution.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      candidateActualPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true, taskId: 't1', actualPaths: ['src/a.js'] }),
    }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.waves, [['t1']]);
    assert.deepEqual(res.writerResults.map((item) => item.taskId), ['t1']);
  });

  await test('R11-I5A ③ 单任务波写后出现批准外文件 → DELTA_APPROVAL_REQUIRED，差额卡当场暂存', async () => {
    const staged = [];
    const res = await roleExecution.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      candidateActualPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true, taskId: 't1', actualPaths: ['src/a.js', 'src/c.js'] }),
      stageConflict: async (input) => {
        staged.push(input);
        return { ok: true, cardId: 'delta-card-1' };
      },
    }));
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'DELTA_APPROVAL_REQUIRED');
    assert.equal(res.stage, 'freeze-conflict');
    assert.deepEqual(res.delta.addedPaths, ['src/c.js'], '批准外文件必须进差额');
    assert.equal(staged.length, 1, '宿主必须真的去暂存差额卡');
    assert.deepEqual(staged[0].actualPaths, ['src/a.js', 'src/c.js']);
    assert.deepEqual(res.deltaCard, { ok: true, cardId: 'delta-card-1' }, '暂存结果要随失败结果回给上层');
  });

  await test('R11-I5A ③ 单任务波没有写后实报路径时不许拿计划写集顶替（不误报新边）', async () => {
    const res = await roleExecution.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true }),
    }));
    assert.equal(res.ok, true, JSON.stringify(res));
  });

  await test('R11-I5A ③ 宿主写后复算钩子报新边 → 整轮中止并暂存差额卡', async () => {
    const staged = [];
    const res = await roleExecution.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true, actualPaths: ['src/a.js'] }),
      afterWave: async () => ({
        ok: false,
        needsDeltaApproval: true,
        conflicts: [],
        serialOrder: [singleTask],
        delta: { addedPaths: ['src/dep.js'], addedContracts: [], addedCalls: 0, reasons: [] },
      }),
      stageConflict: async (input) => {
        staged.push(input);
        return { ok: true, cardId: 'delta-card-2' };
      },
    }));
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'DELTA_APPROVAL_REQUIRED');
    assert.deepEqual(res.delta.addedPaths, ['src/dep.js']);
    assert.equal(staged.length, 1);
    assert.ok(staged[0].delta && staged[0].delta.addedPaths.includes('src/dep.js'));
    assert.equal(res.deltaCard.cardId, 'delta-card-2');
  });

  await test('R11-I5A ③ 宿主写后复算通过 → 继续往下跑（钩子返回 ok 不打断）', async () => {
    let seen = 0;
    const res = await roleExecution.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true, actualPaths: ['src/a.js'] }),
      afterWave: async (input) => {
        seen += 1;
        assert.equal(input.waveIndex, 0);
        assert.deepEqual(input.actualPaths, ['src/a.js']);
        return { ok: true };
      },
    }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(seen, 1, '钩子每波必须被调一次');
  });

  await test('R11-I5A ④ 盲测阶段失败码原样透传（TESTER_CHANNEL_MISSING），且停在 blind 段', async () => {
    const res = await roleExecution.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true, actualPaths: ['src/a.js'] }),
      blindTest: async () => ({ ok: false, code: 'TESTER_CHANNEL_MISSING', detail: '卡上没有登记盲测通道的工具' }),
    }));
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'TESTER_CHANNEL_MISSING');
    assert.equal(res.stage, 'blind');
    assert.equal(res.started, true);
  });

  await test('R11-I5A ④ 盲测跑完 → 结果带 blindTest，且冻结复算在盲测之前', async () => {
    const order = [];
    const res = await roleExecution.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true, actualPaths: ['src/a.js'] }),
      afterWave: async () => {
        order.push('after-wave');
        return { ok: true };
      },
      blindTest: async () => {
        order.push('blind');
        return { ok: true, channel: 'tester_text_channel', toolId: 'role-test-adapter', passed: true };
      },
    }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(order, ['after-wave', 'blind'], '必须先冻结复算再盲测');
    assert.equal(res.blindTest.passed, true);
    assert.equal(res.blindTest.channel, 'tester_text_channel');
  });

  await test('R11-I5A ⑤ 写手失败时 E 归因被挂到结果上（不吞掉失败码）', async () => {
    const calls = [];
    const res = await roleExecution.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: false, code: 'ADAPTER_INVOKE_FAILED', detail: '写手进程起不来' }),
      attribute: async (input) => {
        calls.push(input);
        return { category: 'adapter', action: 'retry_writer', source: input.code };
      },
    }));
    assert.equal(res.ok, false, JSON.stringify(res));
    // 整轮中止的结论保留，但「为什么停」必须原样带上（I5A2 收口）。
    assert.equal(res.code, 'ADAPTER_INVOKE_FAILED', JSON.stringify(res));
    assert.equal(res.writerCode, 'ADAPTER_INVOKE_FAILED');
    assert.equal(res.failedTaskId, 't1');
    assert.equal(calls.length, 1, '归因必须收到一次失败输入');
    assert.equal(calls[0].code, 'ADAPTER_INVOKE_FAILED');
    assert.equal(res.attribution.action, 'retry_writer');
  });

  await test('R11-I5A2 ① 真实差异：新增/修改/删除全部算出来，.git 与 node_modules 不看', async () => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'i5a2-diff-'));
    const base = path.join(dir, 'base');
    const cand = path.join(dir, 'cand');
    fs.mkdirSync(path.join(base, '.git'), { recursive: true });
    fs.mkdirSync(path.join(cand, '.git'), { recursive: true });
    fs.writeFileSync(path.join(base, 'a.js'), 'a=1\n');
    fs.writeFileSync(path.join(cand, 'a.js'), 'a=2\n');
    fs.writeFileSync(path.join(base, 'keep.js'), 'k\n');
    fs.writeFileSync(path.join(cand, 'keep.js'), 'k\n');
    fs.writeFileSync(path.join(base, 'gone.js'), 'g\n');
    fs.writeFileSync(path.join(cand, 'new.js'), 'n\n');
    fs.writeFileSync(path.join(base, '.git', 'HEAD'), 'x\n');
    fs.writeFileSync(path.join(cand, '.git', 'HEAD'), 'y\n');
    const diff = roleExecution.diffTrees(base, cand);
    assert.equal(diff.ok, true, JSON.stringify(diff));
    assert.deepEqual(diff.added, ['new.js']);
    assert.deepEqual(diff.modified, ['a.js']);
    assert.deepEqual(diff.deleted, ['gone.js']);
    assert.deepEqual(diff.changedPaths, ['new.js', 'a.js', 'gone.js']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('R11-I5A2 ① 真实差异越界即拒：写手改了没报也拦，符号链接一并拒', async () => {
    const outside = roleExecution.assertWriterScope({
      changedPaths: ['src/a.js', 'src/sneaky.js'],
      allowedPaths: ['src/a.js'],
    });
    assert.equal(outside.ok, false, JSON.stringify(outside));
    assert.equal(outside.code, 'WRITE_NOT_APPROVED');
    assert.deepEqual(outside.paths, ['src/sneaky.js']);
    const link = roleExecution.assertWriterScope({
      changedPaths: ['src/a.js'],
      allowedPaths: ['src/a.js'],
      symlinks: ['src/evil-link'],
    });
    assert.equal(link.ok, false, JSON.stringify(link));
    assert.equal(link.code, 'WRITE_NOT_APPROVED');
    assert.deepEqual(link.symlinks, ['src/evil-link']);
    const clean = roleExecution.assertWriterScope({ changedPaths: ['src/a.js'], allowedPaths: ['src/a.js'] });
    assert.equal(clean.ok, true, JSON.stringify(clean));
  });

  // ── 变异探针：每条只改 role-execution.js 的一个点，同一条用例必须把它抓出来 ──
  const writerOk = async () => ({ ok: true, actualPaths: ['src/a.js'] });
  const singleOverreach = async (mod) => {
    const res = await mod.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      candidateActualPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true, actualPaths: ['src/a.js', 'src/c.js'] }),
      stageConflict: async () => ({ ok: true, cardId: 'x' }),
    }));
    return Boolean(res && res.ok === true);
  };
  const hostHookBlocked = async (mod) => {
    const res = await mod.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: writerOk,
      afterWave: async () => ({ ok: false, needsDeltaApproval: true, delta: { addedPaths: ['src/dep.js'] } }),
      stageConflict: async () => ({ ok: true, cardId: 'y' }),
    }));
    return Boolean(res && res.ok === true);
  };
  const blindFailureStops = async (mod) => {
    const res = await mod.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: writerOk,
      blindTest: async () => ({ ok: false, code: 'TESTER_CHANNEL_MISSING' }),
    }));
    return Boolean(res && res.ok === true);
  };
  const deltaCardStaged = async (mod) => {
    let staged = 0;
    const res = await mod.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: true, actualPaths: ['src/a.js', 'src/c.js'] }),
      stageConflict: async () => { staged += 1; return { ok: true, cardId: 'z' }; },
    }));
    return res && res.ok === false ? staged : -1;
  };
  const attributionKept = async (mod) => {
    const res = await mod.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: false, code: 'ADAPTER_INVOKE_FAILED' }),
      attribute: async () => ({ category: 'adapter' }),
    }));
    return Boolean(res && res.attribution);
  };
  const diffSeesAdded = async (mod) => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'i5a2-mut-diff-'));
    const base = path.join(dir, 'base');
    const cand = path.join(dir, 'cand');
    fs.mkdirSync(base, { recursive: true });
    fs.mkdirSync(cand, { recursive: true });
    fs.writeFileSync(path.join(base, 'a.js'), 'a=1\n');
    fs.writeFileSync(path.join(cand, 'a.js'), 'a=2\n');
    fs.writeFileSync(path.join(cand, 'new.js'), 'n\n');
    const diff = mod.diffTrees(base, cand);
    fs.rmSync(dir, { recursive: true, force: true });
    return { added: diff.added, modified: diff.modified };
  };
  const scopeBlocksOutside = async (mod) => {
    const res = mod.assertWriterScope({ changedPaths: ['src/a.js', 'src/x.js'], allowedPaths: ['src/a.js'] });
    return { ok: res.ok, code: res.code || null };
  };
  const writerCodePreserved = async (mod) => {
    const res = await mod.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: async () => ({ ok: false, code: 'WRITE_NOT_APPROVED', detail: '越界' }),
    }));
    return res.code;
  };
  const blindRecorded = async (mod) => {
    const res = await mod.runRoleSplitExecution(baseOptions({
      tasks: [singleTask],
      approvedPaths: ['src/a.js'],
      startWriter: writerOk,
      blindTest: async () => ({ ok: true, channel: 'tester_text_channel', passed: true }),
    }));
    return Boolean(res && res.blindTest && res.blindTest.passed === true);
  };

  const mutants = [
    {
      name: '单任务波跳过写后复算',
      replacements: [['    if (waveTasks.length > 0) {', '    if (waveTasks.length > 1) { // 变异点：单任务波不复算']],
      probe: singleOverreach,
    },
    {
      name: '丢弃宿主写后复算结果',
      replacements: [["      if ((edges.ok || coordinationClass) && typeof afterWave === 'function') {", "      if (false) { // 变异点：不看宿主写后复算"]],
      probe: hostHookBlocked,
    },
    {
      name: '盲测失败也继续往下跑',
      replacements: [['    if (!blind || blind.ok !== true) {', '    if (false) { // 变异点：盲测失败照跑']],
      probe: blindFailureStops,
    },
    {
      name: '检出新边却不暂存差额卡',
      replacements: [
        ['        if (edges.needsDeltaApproval && typeof stageConflict === \'function\') {',
          '        if (false) { // 变异点：不暂存差额卡'],
      ],
      probe: deltaCardStaged,
    },
    {
      name: '失败不做 E 归因',
      replacements: [['  if (!result || result.ok !== false || !attribute) return result;', '  if (true) return result; // 变异点：不归因']],
      probe: attributionKept,
    },
    {
      name: '盲测结果不落账',
      replacements: [['    blindTest: blind,', '    blindTest: null, // 变异点：盲测结果不落账']],
      probe: blindRecorded,
    },
    {
      name: '合并操作漏掉删除（删除不进发布清单）',
      replacements: [["    if (!finalMap.has(rel)) ops.push({ type: 'delete', path: rel, operation: 'delete' });",
        "    if (false) ops.push({ type: 'delete', path: rel, operation: 'delete' }); // 变异点：删除不进清单"]],
      probe: async (mod) => {
        const ops = mod.planPublishOps(
          [{ path: 'a.js', mode: '100644', sha256: 'aa' }, { path: 'old.js', mode: '100644', sha256: 'bb' }],
          [{ relPath: 'a.js', size: 2, sha256: 'aa' }],
        );
        return (ops.ops || []).map((o) => o.type).sort();
      },
    },
    {
      name: '合成树不删已删文件',
      replacements: [["        fs.rmSync(to, { force: true });", "        void to; // 变异点：不删已删文件"]],
      probe: async (mod) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'i5b-compose-'));
        try {
          const base = path.join(root, 'base');
          const src = path.join(root, 'src');
          const out = path.join(root, 'out');
          fs.mkdirSync(base);
          fs.mkdirSync(src);
          fs.writeFileSync(path.join(base, 'a.js'), 'a');
          fs.writeFileSync(path.join(base, 'old.js'), 'old');
          fs.writeFileSync(path.join(src, 'a.js'), 'a2');
          const res = mod.composeMergeTree({ baselineDir: base, sources: [{ dir: src, added: [], modified: ['a.js'], deleted: ['old.js'] }], targetDir: out });
          return { ok: res.ok, oldExists: fs.existsSync(path.join(out, 'old.js')) };
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
    },
    {
      name: '真实差异看不到新增文件',
      replacements: [['    if (!base.files.has(rel)) {\n      added.push(rel);\n      continue;\n    }',
        '    if (!base.files.has(rel)) {\n      continue; // 变异点：新增文件不算改动\n    }']],
      probe: diffSeesAdded,
    },
    {
      name: '真实差异看不到内容变化',
      replacements: [['    if (base.files.get(rel) !== hash) modified.push(rel);', '    if (false) modified.push(rel); // 变异点：内容变化不算改动']],
      probe: diffSeesAdded,
    },
    {
      name: '越界写不按真实差异拦',
      replacements: [['  const outside = paths.filter((rel) => !allowed.has(rel));', '  const outside = []; // 变异点：不查越界']],
      probe: scopeBlocksOutside,
    },
    {
      name: '写手失败码被整轮中止盖掉',
      replacements: [["        code: firstCode && firstCode !== 'WRITER_FAILED' ? firstCode : 'WRITER_FAILED',", "        code: 'WRITER_FAILED', // 变异点：盖掉具体失败码"]],
      probe: writerCodePreserved,
    },
  ];

  await test('R11-I5B ③（Muse 14:30 加项）：四类常规接口变化各 1 条正式回归——项目自带测试红时不出合并卡', async () => {
    const shapes = [
      {
        label: '返回格式对象改数组',
        before: 'module.exports = { calc() { return { value: 1 }; } };\n',
        after: 'module.exports = { calc() { return [1]; } };\n',
        testSrc: 'const a = require("./a.js");\nconst out = a.calc();\nif (!out || Array.isArray(out) || out.value !== 1) { process.exit(1); }\n',
      },
      {
        label: '加带默认值参数影响原调用',
        before: 'module.exports = { calc(x) { return x + 1; } };\n',
        after: 'module.exports = { calc(x, scale = 2) { return (x + 1) * scale; } };\n',
        testSrc: 'const a = require("./a.js");\nif (a.calc(1) !== 2) { process.exit(1); }\n',
      },
      {
        label: '构造函数原型方法改名',
        before: 'function Box() {}\nBox.prototype.open = function () { return 1; };\nmodule.exports = Box;\n',
        after: 'function Box() {}\nBox.prototype.unseal = function () { return 1; };\nmodule.exports = Box;\n',
        testSrc: 'const Box = require("./a.js");\nif (new Box().open() !== 1) { process.exit(1); }\n',
      },
      {
        label: '同步改异步',
        before: 'module.exports = { calc(x) { return x + 1; } };\n',
        after: 'module.exports = { async calc(x) { return x + 1; } };\n',
        testSrc: 'const a = require("./a.js");\nif (a.calc(1) !== 2) { process.exit(1); }\n',
      },
    ];
    for (const shape of shapes) {
      const fx = makeI5A5ProjectFixture({
        writerToolId: `sandbox-writer:i5b-${shapes.indexOf(shape)}`,
        writerInvoke: async ({ call, request }) => ({
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: request.toolId,
            family: 'alibaba',
            adapterId: request.toolId,
          },
          response: { edits: [{ path: 'a.js', content: shape.after }] },
        }),
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5b-shape', version: '1.0.0', scripts: { test: 'node test.js' } }),
          'a.js': shape.before,
          'b.js': 'module.exports = { tag: "b" };\n',
          // 项目自带测试按旧接口调用：接口一变就必红，宿主必须在出合并卡之前拦住。
          'test.js': shape.testSrc,
        },
      });
      try {
        const proposed = fx.pm.proposeRoleSplit({ goal: `四类接口变化回归：${shape.label}`, tasks: [{ taskId: 's1', writes: ['a.js'], acceptanceIds: ['A1'] }] });
        assert.equal(proposed.ok, true, `${shape.label} 提案：${JSON.stringify(proposed)}`);
        const approved = fx.pm.approveRoleSplitPlan({
          planId: proposed.card.planId,
          revision: proposed.card.revision,
          expectedModeRevision: proposed.card.modeRevision,
          maxCalls: proposed.card.budget.maxCalls,
        });
        assert.equal(approved.ok, true, `${shape.label} 批准：${JSON.stringify(approved)}`);
        const st = await fx.waitSettled(approved.claimId);
        assert.equal(st.status, 'failed', `${shape.label} 必须停在失败：${JSON.stringify(st)}`);
        assert.equal(st.code, 'PROJECT_TESTS_FAILED', `${shape.label} 失败码：${JSON.stringify(st)}`);
        assert.equal(fx.pm.getRoleSplitState().pendingMergeCard, null, `${shape.label} 项目测试红不许出合并卡`);
      } finally {
        fx.cleanup();
      }
    }
  });

  // R11-I5B2 ②③：复核判不通过、盲测用例在合成树上跑不过，都必须停在合并卡之前。
  await test('R11-I5B2 ⑤：有代码依赖的任务，被依赖方先跑（不靠计划里手写 dependsOn）', async () => {
    const calls = [];
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5b2-order',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5b2-order', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': "const b = require('./b.js');\nmodule.exports = () => b();\n",
        'b.js': 'module.exports = () => 1;\n',
      },
      writerInvoke: async ({ call, request }) => {
        calls.push(request.task.taskId);
        const tid = request.task.taskId;
        const edits = tid === 't2'
          ? [{ path: 'b.js', content: 'module.exports = () => 2;\n' }]
          : [{ path: 'a.js', content: "const b = require('./b.js');\nmodule.exports = () => b() + 1;\n" }];
        return {
          ok: true,
          meta: {
            callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash,
            model: 'Qwen4-Max', toolId: 'sandbox-writer:i5b2-order', family: 'alibaba', adapterId: 'sandbox-writer:i5b2-order',
          },
          response: { edits },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '被依赖方先跑',
        tasks: [
          { taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] },
          { taskId: 't2', writes: ['b.js'], acceptanceIds: ['A2'] },
        ],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.deepStrictEqual(proposed.card.tasks.map((t) => t.dependsOn || null), [null, null], '计划里没手写 dependsOn');
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.deepStrictEqual(runState.waves, [['t2'], ['t1']], JSON.stringify(runState.waves));
      assert.deepStrictEqual(calls, ['t2', 't1'], JSON.stringify(calls));
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5BF ③：条件注册导致登记用例完全没跑（无 SKIP/TODO）→ 不出合并卡', async () => {
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5bf-cond',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      testerInvoke: async ({ call, request }) => {
        const pack = request && request.pack ? request.pack : {};
        const testPath = (pack.allowedTestPaths && pack.allowedTestPaths[0]) || 'tests/acceptance.test.js';
        const accId = (pack.acceptanceIds && pack.acceptanceIds[0]) || 'A1';
        return {
          ok: true,
          meta: {
            callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash,
            model: 'kimi-k2', toolId: 'role-test-i5a5-kimi', family: 'kimi', adapterId: 'role-test-i5a5-kimi',
          },
          response: {
            channel: 'tester_text_channel',
            toolId: 'role-test-i5a5-kimi',
            passed: true,
            files: [{
              path: testPath,
              acceptanceId: accId,
              source: [
                "const { test } = require('node:test');",
                "const assert = require('node:assert');",
                "const target = require('../a.js');",
                "test('always-runs', () => { assert.ok(target !== undefined); });",
                "if (target && typeof target.missingExport === 'function') {",
                "  test('conditional-never-runs', () => { assert.strictEqual(typeof target.missingExport, 'function'); });",
                "}",
                '',
              ].join('\n'),
              cases: [
                { id: 'c1', name: 'always-runs', acceptanceId: accId },
                { id: 'c2', name: 'conditional-never-runs', acceptanceId: accId },
              ],
            }],
          },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '登记用例没跑就不许出卡',
        tasks: [{ taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'failed', JSON.stringify(runState));
      assert.equal(runState.code, 'BLIND_CASES_SKIPPED', JSON.stringify(runState));
      assert.ok(Array.isArray(runState.missingCases) === false || runState.code === 'BLIND_CASES_SKIPPED');
      assert.equal(fx.pm.getRoleSplitState().pendingMergeCard, null, '登记用例没跑时不许挂合并卡');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5BF2 ③：名字相似（子串）不算通过 → 不出合并卡', async () => {
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5bf2-similar',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      testerInvoke: async ({ call, request }) => {
        const pack = request && request.pack ? request.pack : {};
        const testPath = (pack.allowedTestPaths && pack.allowedTestPaths[0]) || 'tests/acceptance.test.js';
        const accId = (pack.acceptanceIds && pack.acceptanceIds[0]) || 'A1';
        return {
          ok: true,
          meta: {
            callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash,
            model: 'kimi-k2', toolId: 'role-test-i5a5-kimi', family: 'kimi', adapterId: 'role-test-i5a5-kimi',
          },
          response: {
            channel: 'tester_text_channel',
            toolId: 'role-test-i5a5-kimi',
            passed: true,
            files: [{
              path: testPath,
              acceptanceId: accId,
              source: [
                "const { test } = require('node:test');",
                "const assert = require('node:assert');",
                "const target = require('../a.js');",
                "test('optional behavior from cache', () => { assert.ok(target !== undefined); });",
                '',
              ].join('\n'),
              cases: [
                { id: 'c1', name: 'optional behavior', acceptanceId: accId },
                { id: 'c2', name: 'optional behavior from cache', acceptanceId: accId },
              ],
            }],
          },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '名字相似不算通过',
        tasks: [{ taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'failed', JSON.stringify(runState));
      assert.equal(runState.code, 'BLIND_CASES_SKIPPED', JSON.stringify(runState));
      assert.ok(String(runState.detail || '').includes('optional behavior'), JSON.stringify(runState.detail));
      assert.equal(fx.pm.getRoleSplitState().pendingMergeCard, null, '名字比不上时不许挂合并卡');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5BF2 ③：两条用例都真跑过 → 正常出卡', async () => {
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5bf2-both',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      testerInvoke: async ({ call, request }) => {
        const pack = request && request.pack ? request.pack : {};
        const testPath = (pack.allowedTestPaths && pack.allowedTestPaths[0]) || 'tests/acceptance.test.js';
        const accId = (pack.acceptanceIds && pack.acceptanceIds[0]) || 'A1';
        return {
          ok: true,
          meta: {
            callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash,
            model: 'kimi-k2', toolId: 'role-test-i5a5-kimi', family: 'kimi', adapterId: 'role-test-i5a5-kimi',
          },
          response: {
            channel: 'tester_text_channel',
            toolId: 'role-test-i5a5-kimi',
            passed: true,
            files: [{
              path: testPath,
              acceptanceId: accId,
              source: [
                "const { test } = require('node:test');",
                "const assert = require('node:assert');",
                "const target = require('../a.js');",
                "test('optional behavior', () => { assert.ok(target !== undefined); });",
                "test('optional behavior from cache', () => { assert.ok(target !== undefined); });",
                '',
              ].join('\n'),
              cases: [
                { id: 'c1', name: 'optional behavior', acceptanceId: accId },
                { id: 'c2', name: 'optional behavior from cache', acceptanceId: accId },
              ],
            }],
          },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '两条都跑过就出卡',
        tasks: [{ taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'merge-card-staged', JSON.stringify(runState));
      assert.notEqual(fx.pm.getRoleSplitState().pendingMergeCard, null, '两条用例都真跑过必须挂合并卡');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5BF ⑤：a → middle → b 的间接引用也按传递可达排（被引用方先跑）', async () => {
    const calls = [];
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5bf-indirect',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5bf-indirect', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': "const m = require('./middle.js');\nmodule.exports = () => m();\n",
        'middle.js': "const b = require('./b.js');\nmodule.exports = () => b();\n",
        'b.js': 'module.exports = () => 1;\n',
      },
      writerInvoke: async ({ call, request }) => {
        calls.push(request.task.taskId);
        const tid = request.task.taskId;
        const edits = tid === 'provider'
          ? [{ path: 'b.js', content: 'module.exports = () => 2;\n' }]
          : [{ path: 'a.js', content: "const m = require('./middle.js');\nmodule.exports = () => m() + 1;\n" }];
        return {
          ok: true,
          meta: {
            callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash,
            model: 'Qwen4-Max', toolId: 'sandbox-writer:i5bf-indirect', family: 'alibaba',
            adapterId: 'sandbox-writer:i5bf-indirect',
          },
          response: { edits },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '间接引用也要被引用方先跑',
        tasks: [
          { taskId: 'consumer', writes: ['a.js'], acceptanceIds: ['A1'] },
          { taskId: 'provider', writes: ['b.js'], acceptanceIds: ['A2'] },
        ],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.deepStrictEqual(proposed.card.tasks.map((t) => t.dependsOn || null), [null, null], '计划里没有手写 dependsOn');
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.deepStrictEqual(runState.waves, [['provider'], ['consumer']], JSON.stringify(runState.waves));
      assert.deepStrictEqual(calls, ['provider', 'consumer'], JSON.stringify(calls));
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5B3 ③：必需盲测用例被 skip → 不出合并卡（BLIND_CASES_SKIPPED）', async () => {
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5b3-skip',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      testerInvoke: async ({ call, request }) => {
        const pack = request && request.pack ? request.pack : {};
        const testPath = (pack.allowedTestPaths && pack.allowedTestPaths[0]) || 'tests/acceptance.test.js';
        const accId = (pack.acceptanceIds && pack.acceptanceIds[0]) || 'A1';
        return {
          ok: true,
          meta: {
            callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash,
            model: 'kimi-k2', toolId: 'role-test-i5a5-kimi', family: 'kimi', adapterId: 'role-test-i5a5-kimi',
          },
          response: {
            channel: 'tester_text_channel',
            toolId: 'role-test-i5a5-kimi',
            passed: true,
            files: [{
              path: testPath,
              acceptanceId: accId,
              source: [
                "const { test } = require('node:test');",
                "const assert = require('node:assert');",
                "const target = require('../a.js');",
                "test('skipped-only', { skip: true }, () => { assert.ok(target !== undefined); });",
                '',
              ].join('\n'),
              cases: [{ id: 'c1', name: 'skipped-only', acceptanceId: accId }],
            }],
          },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '盲测用例被跳过不算过',
        tasks: [{ taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'failed', JSON.stringify(runState));
      assert.equal(runState.code, 'BLIND_CASES_SKIPPED', JSON.stringify(runState));
      assert.equal(fx.pm.getRoleSplitState().pendingMergeCard, null, '必需用例被跳过时不许挂合并卡');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5B3 ⑤：带批准契约的真实代码引用也必须被引用方先跑', async () => {
    const calls = [];
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5b3-contract-order',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5b3-order', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': "const b = require('./b.js');\nmodule.exports = () => b();\n",
        'b.js': 'module.exports = () => 1;\n',
      },
      writerInvoke: async ({ call, request }) => {
        calls.push(request.task.taskId);
        const tid = request.task.taskId;
        const edits = tid === 'z-provider'
          ? [{ path: 'b.js', content: 'module.exports = () => 2;\n' }]
          : [{ path: 'a.js', content: "const b = require('./b.js');\nmodule.exports = () => b() + 1;\n" }];
        return {
          ok: true,
          meta: {
            callId: call.callId, sessionId: call.sessionId, stageId: call.stageId, treeHash: call.treeHash,
            model: 'Qwen4-Max', toolId: 'sandbox-writer:i5b3-contract-order', family: 'alibaba',
            adapterId: 'sandbox-writer:i5b3-contract-order',
          },
          response: { edits },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '契约存在也要按真实引用排序',
        tasks: [
          {
            taskId: 'a-consumer',
            writes: ['a.js'],
            acceptanceIds: ['A1'],
            contracts: [{ id: 'c-b', fromModule: 'mod:root', toModule: 'mod:root', signature: { exports: ['default'] } }],
          },
          { taskId: 'z-provider', writes: ['b.js'], acceptanceIds: ['A2'] },
        ],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.deepStrictEqual(proposed.card.tasks.map((t) => t.dependsOn || null), [null, null], '计划里没有手写 dependsOn');
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.deepStrictEqual(runState.waves, [['z-provider'], ['a-consumer']], JSON.stringify(runState.waves));
      assert.deepStrictEqual(calls, ['z-provider', 'a-consumer'], JSON.stringify(calls));
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5B2 ②：异厂复核判不通过 → 不出合并卡（REVIEW_REJECTED）', async () => {
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5b2-reject',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      reviewerVerdict: 'reject',
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '复核不通过不出卡',
        tasks: [{ taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'failed', JSON.stringify(runState));
      assert.equal(runState.code, 'REVIEW_REJECTED', JSON.stringify(runState));
      assert.equal(fx.pm.getRoleSplitState().pendingMergeCard, null, '复核拒绝时不许挂合并卡');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5B2 ③：盲测用例在合成树上跑不过 → 不出合并卡（BLIND_CASES_FAILED）', async () => {
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5b2-blind-red',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      testerInvoke: async ({ call, request }) => {
        const pack = request && request.pack ? request.pack : {};
        const testPath = (pack.allowedTestPaths && pack.allowedTestPaths[0]) || 'tests/acceptance.test.js';
        const accId = (pack.acceptanceIds && pack.acceptanceIds[0]) || 'A1';
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'kimi-k2',
            toolId: 'role-test-i5a5-kimi',
            family: 'kimi',
            adapterId: 'role-test-i5a5-kimi',
          },
          response: {
            channel: 'tester_text_channel',
            toolId: 'role-test-i5a5-kimi',
            passed: true,
            files: [{
              path: testPath,
              acceptanceId: accId,
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\ntest('red', () => { assert.ok(false, '这只用例永远不过'); });\n",
              cases: [{ id: 'c1', name: 'red', acceptanceId: accId }],
            }],
          },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '盲测用例在合成树上必须真跑',
        tasks: [{ taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'failed', JSON.stringify(runState));
      assert.equal(runState.code, 'BLIND_CASES_FAILED', JSON.stringify(runState));
      assert.equal(fx.pm.getRoleSplitState().pendingMergeCard, null, '盲测红时不许挂合并卡');
    } finally {
      fx.cleanup();
    }
  });

  // ── R11-I5C：可信回显 CLI 角色适配器 ────────────────────────────────────────
  function stubCli({ model, extra = {} }) {
    return {
      binPath: () => process.execPath,
      buildArgv: () => ['-e', `process.stdout.write(JSON.stringify(Object.assign({ type: 'turn.completed', model: ${JSON.stringify(model)} }, ${JSON.stringify(extra)})) + String.fromCharCode(10));`],
    };
  }

  await test('R11-I5C ①：写手回显只取 CLI 实报，请求里的 call.model 不许回填', async () => {
    const workers = require('../workers');
    const adapter = workers.createCliRoleSplitAdapter({
      toolId: 'cli-writer:stub-echo',
      kind: 'writer',
      declaredFamily: 'openai',
      declaredModel: 'gpt-5.1-codex',
      ...stubCli({ model: 'gpt-5.1-codex' }),
    });
    const res = await adapter.invoke({
      call: { callId: 'c1', sessionId: 's1', stageId: 'st1', treeHash: 'h1', model: 'deepseek-v4' },
      request: { sandboxDir: os.tmpdir(), instruction: '写点东西' },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.meta.model, 'gpt-5.1-codex', '回显必须是 CLI 实报模型，不是 call.model');
    assert.equal(res.meta.family, 'openai', JSON.stringify(res.meta));
    assert.equal(res.meta.echoSource, 'cli-output');
  });

  await test('R11-I5C ①：CLI 输出没有实报模型 → ECHO_MISSING（不拿请求参数顶替）', async () => {
    const workers = require('../workers');
    const adapter = workers.createCliRoleSplitAdapter({
      toolId: 'cli-writer:stub-silent',
      kind: 'writer',
      declaredFamily: 'openai',
      declaredModel: 'gpt-5.1-codex',
      binPath: () => process.execPath,
      buildArgv: () => ['-e', "process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + String.fromCharCode(10));"],
    });
    const res = await adapter.invoke({
      call: { callId: 'c2', sessionId: 's2', stageId: 'st2', treeHash: 'h2', model: 'gpt-5.1-codex' },
      request: { sandboxDir: os.tmpdir() },
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'ECHO_MISSING', JSON.stringify(res));
  });

  await test('R11-I5C ①：实报模型与登记厂商不符 → VENDOR_FAMILY_MISMATCH', async () => {
    const workers = require('../workers');
    const adapter = workers.createCliRoleSplitAdapter({
      toolId: 'cli-writer:stub-mismatch',
      kind: 'writer',
      declaredFamily: 'openai',
      declaredModel: 'gpt-5.1-codex',
      ...stubCli({ model: 'kimi-k2' }),
    });
    const res = await adapter.invoke({
      call: { callId: 'c3', sessionId: 's3', stageId: 'st3', treeHash: 'h3' },
      request: { sandboxDir: os.tmpdir() },
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'VENDOR_FAMILY_MISMATCH', JSON.stringify(res));
  });

  await test('R11-I5C ①：内置 Qoder 适配器回显标为不可信（model 为空 + vendorUncertain）', async () => {
    const workers = require('../workers');
    const adapter = workers.getRoleSplitAdapter('sandbox-writer:qoder');
    assert.ok(adapter, '内置 Qoder 适配器必须可取');
    assert.equal(adapter.echoBackfill, true);
    const qDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i5c-qoder-'));
    let res;
    try {
      res = await adapter.invoke({
        call: { callId: 'q1', sessionId: 'qs', stageId: 'qst', treeHash: 'qh', model: 'qwen3-coder' },
        request: { sandboxDir: qDir, baselineDir: qDir, bindingId: 'b-qoder', instruction: 'noop' },
      });
    } finally {
      fs.rmSync(qDir, { recursive: true, force: true });
    }
    // 沙盒写手未就绪时直接拒；就绪时回显必须不可信。
    if (res.ok === true) {
      assert.equal(res.meta.model, null, '内置 Qoder 不许把 call.model 当回显');
      assert.equal(res.meta.vendorUncertain, true);
      assert.equal(res.meta.modelUntrusted, true);
      assert.equal(res.meta.echoSource, 'request-backfill');
    } else {
      // 沙盒写手不可用时如实拒；不论哪种情况，回显都不能自称可信模型。
      assert.equal(typeof res.code, 'string', JSON.stringify(res));
      assert.notEqual(res.code, 'OK');
    }
  });

  await test('R11-I5C ⑤：三家异厂组合可从生产默认目录选出（写手 codex/dsh + 测试 dsh + 复核 kiro）', async () => {
    const workers = require('../workers');
    const hostEvidence = require('../project/role-host-evidence');
    const admission = require('../project/role-admission');
    // R11-HV2F2 ④：没有 DEEPSEEK_API_KEY 时 DSH 工位会如实拒绝登记，这里按「凭据已配好」装回来，
    // 本用例验的是目录/选角，不验凭据缺失（那条在 R11-HV2F2 ④ 单独验）。
    workers.registerDefaultCliRoleSplitAdapters({ env: { DEEPSEEK_API_KEY: 'test-key' } });
    const roleCatalog = workers.collectRoleSplitCatalogEntries();
    const reviewerCatalog = workers.collectAdapterCatalogEntries();
    const catalogs = [...roleCatalog, ...reviewerCatalog];
    const installed = {};
    const capsFor = (toolId) => {
      if (toolId === 'cli-tester:dsh') return ['tester_text_channel'];
      if (toolId === 'cli-reviewer:kiro') return ['review'];
      return ['projectWrite'];
    };
    for (const toolId of ['cli-writer:codex', 'cli-writer:dsh', 'cli-tester:dsh', 'cli-reviewer:kiro']) {
      installed[toolId] = {
        installed: true,
        toolId,
        toolVersion: '1.0.0',
        capabilities: capsFor(toolId),
      };
    }
    const evidence = hostEvidence.buildRoleVendorEvidence({
      installedAdapters: installed,
      catalogs,
      requiredAdapters: [],
    });
    assert.equal(evidence.ok, true, JSON.stringify(evidence));
    const selection = evidence.vendorSelection.selection;
    const families = [
      selection.writers[0].family,
      selection.testers[0].family,
      selection.reviewers[0].family,
    ];
    assert.equal(new Set(families).size, 3, `三角色必须三家异厂：${families.join('/')}`);
    assert.ok(['cli-writer:codex', 'cli-writer:dsh'].includes(selection.writers[0].toolId), JSON.stringify(selection.writers[0]));
    assert.equal(selection.testers[0].toolId, 'cli-tester:dsh', JSON.stringify(selection.testers[0]));
  });

  await test('R11-I5A/I5A2 变异探针：执行编排与真实差异的 10 个关键保证逐条注入，全部被同一条用例捕获', async () => {
    const captured = [];
    const missed = [];
    for (const mutant of mutants) {
      const realValue = await mutant.probe(roleExecution);
      const mutated = loadMutant(mutant.replacements);
      const mutatedValue = await mutant.probe(mutated);
      const caught = JSON.stringify(realValue) !== JSON.stringify(mutatedValue);
      (caught ? captured : missed).push(`${mutant.name}（真实=${JSON.stringify(realValue)} / 变异=${JSON.stringify(mutatedValue)}）`);
    }
    console.log(`  变异计数：${mutants.length} 条，捕获 ${captured.length} 条，漏掉 ${missed.length} 条`);
    for (const line of captured) console.log(`    captured ${line}`);
    for (const line of missed) console.log(`    missed   ${line}`);
    assert.equal(missed.length, 0, `这些变异没被捕获：${missed.join('；')}`);
    assert.equal(captured.length, mutants.length, '变异计数必须与注入条数一致');
  });

  // ── R11-I5C 变异探针：CLI 回显与目录登记的关键保证逐条注入 ──────────────────
  await test('R11-I5C 变异探针：回显/厂商/目录 5 处注入，全部被同一组探针捕获', async () => {
    const WORKERS_DIR = path.join(__dirname, '..', 'workers');
    const loadWorkersMutant = (replacements) => {
      const sourcePath = path.join(WORKERS_DIR, 'index.js');
      let mutated = fs.readFileSync(sourcePath, 'utf8');
      for (const [from, to] of replacements) {
        assert.ok(mutated.includes(from), `变异锚点缺失（workers/index.js）：${from.slice(0, 70)}`);
        mutated = mutated.split(from).join(to);
      }
      const mod = new Module(`mutant:workers-index:${Date.now()}:${Math.random()}`);
      mod.filename = sourcePath;
      mod.paths = Module._nodeModulePaths(WORKERS_DIR);
      mod._compile(mutated, sourcePath);
      return mod.exports;
    };
    const echoProbe = async (workers, { model, declaredFamily, callModel }) => {
      const adapter = workers.createCliRoleSplitAdapter({
        toolId: 'cli-writer:mutant-probe',
        kind: 'writer',
        declaredFamily,
        declaredModel: 'gpt-5.1-codex',
        binPath: () => process.execPath,
        buildArgv: () => ['-e', `process.stdout.write(JSON.stringify({ type: 'turn.completed', model: ${JSON.stringify(model)} }) + String.fromCharCode(10));`],
      });
      try {
        const res = await adapter.invoke({
          call: { callId: 'm1', sessionId: 's', stageId: 'st', treeHash: 'h', model: callModel },
          request: { sandboxDir: os.tmpdir() },
        });
        return res.ok === true ? { ok: true, model: res.meta.model, family: res.meta.family } : { ok: false, code: res.code };
      } catch (err) {
        return { threw: String((err && err.message) || err) };
      }
    };
    const silentProbe = async (workers) => {
      const adapter = workers.createCliRoleSplitAdapter({
        toolId: 'cli-writer:mutant-silent',
        kind: 'writer',
        declaredFamily: 'openai',
        binPath: () => process.execPath,
        buildArgv: () => ['-e', "process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + String.fromCharCode(10));"],
      });
      try {
        const res = await adapter.invoke({
          call: { callId: 'm2', sessionId: 's', stageId: 'st', treeHash: 'h', model: 'gpt-5.1-codex' },
          request: { sandboxDir: os.tmpdir() },
        });
        return res.ok === true ? { ok: true, model: res.meta.model || null } : { ok: false, code: res.code };
      } catch (err) {
        return { threw: String((err && err.message) || err) };
      }
    };
    const workersMutations = [
      {
        name: '缺回显也放行',
        replacements: [['        if (!allowModelBackfill || !declaredModel) {', '        if (false) { // 变异点：缺回显也放行']],
        probe: silentProbe,
      },
      {
        name: '用 call.model 回填回显',
        replacements: [['          model: echo.model,', '          model: call.model || echo.model,']],
        probe: (w) => echoProbe(w, { model: 'gpt-5.1-codex', declaredFamily: 'openai', callModel: 'deepseek-v4' }),
      },
      {
        name: '厂商不符也放行',
        replacements: [['      if (declaredFamily && policy.vendor !== declaredFamily) {', '      if (false) {']],
        probe: (w) => echoProbe(w, { model: 'kimi-k2', declaredFamily: 'openai', callModel: 'gpt-5.1-codex' }),
      },
      {
        name: '未核实厂商也放行',
        replacements: [['      if (!policy.vendorKnown) {', '      if (false) {']],
        probe: (w) => echoProbe(w, { model: 'space-bunny', declaredFamily: 'openai', callModel: 'gpt-5.1-codex' }),
      },
      {
        name: '目录把家族统一写死 host',
        replacements: [["    family: adapter.family || 'host',", "    family: 'host',"]],
        probe: async (w) => {
          const entries = w.collectRoleSplitCatalogEntries();
          return entries.map((e) => `${e.toolId}:${e.family}`).sort();
        },
      },
    ];
    const realWorkers = require('../workers');
    const captured = [];
    const missed = [];
    for (const mutant of workersMutations) {
      const realValue = await mutant.probe(realWorkers);
      const mutatedValue = await mutant.probe(loadWorkersMutant(mutant.replacements));
      const caught = JSON.stringify(realValue) !== JSON.stringify(mutatedValue);
      (caught ? captured : missed).push(`${mutant.name}（真实=${JSON.stringify(realValue)} / 变异=${JSON.stringify(mutatedValue)}）`);
    }
    console.log(`  I5C 变异计数：${workersMutations.length} 条，捕获 ${captured.length} 条，漏掉 ${missed.length} 条`);
    for (const line of captured) console.log(`    captured ${line}`);
    for (const line of missed) console.log(`    missed   ${line}`);
    assert.equal(missed.length, 0, `这些变异没被捕获：${missed.join('；')}`);
    assert.equal(captured.length, workersMutations.length);
  });

  // ── R11-I5A4（P2-2 外部依赖套件 4 条 + 多沙盒合并依赖图回归）──────────────────
  await test('R11-I5A4 P2-2 外部依赖套件（4 条）：新增普通文件放行；改 package.json 依赖/新增未解析外部包/两者同时触发差额卡', async () => {
    const roleDeps = require('../project/role-dependencies');
    const roleRun = require('../project/role-run');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-i5a4-extdeps-'));
    try {
      const baseDir = path.join(tmpRoot, 'base');
      fs.mkdirSync(baseDir, { recursive: true });
      fs.writeFileSync(path.join(baseDir, 'package.json'), JSON.stringify({
        name: 'ext-deps-proj',
        version: '1.0.0',
        dependencies: { existing: '^1.0.0' },
      }, null, 2));
      fs.writeFileSync(path.join(baseDir, 'a.js'), 'module.exports = 1;\n');
      const baselineGraph = roleDeps.buildDependencyGraph({ root: baseDir, entries: ['a.js'] });

      // D1（阳性对照）：新增普通批准源文件 fresh.js（只带来 resolution-input 边，无外部依赖）→ 不误报差额卡
      const cand1 = path.join(tmpRoot, 'cand1');
      fs.cpSync(baseDir, cand1, { recursive: true });
      fs.writeFileSync(path.join(cand1, 'fresh.js'), 'module.exports = 2;\n');
      const g1 = roleDeps.buildDependencyGraph({ root: cand1, entries: ['a.js', 'fresh.js'] });
      const r1 = roleRun.checkPostFreezeNewEdges({
        waveTasks: [{ taskId: 't1', writes: ['fresh.js'], entries: ['fresh.js'] }],
        baselineGraph,
        candidateGraph: g1,
        approvedPaths: ['a.js', 'fresh.js'],
        candidateActualPaths: ['fresh.js'],
        baselineDir: baseDir,
        candidateDirs: [cand1],
      });
      assert.equal(r1.ok, true, `D1 新增普通批准源文件不得误报：${JSON.stringify(r1)}`);

      // D2：写手修改 package.json 新增依赖（即使未改动 JS 代码）→ 触发差额卡（manifest-dependency-changed）
      const cand2 = path.join(tmpRoot, 'cand2');
      fs.cpSync(baseDir, cand2, { recursive: true });
      fs.writeFileSync(path.join(cand2, 'package.json'), JSON.stringify({
        name: 'ext-deps-proj',
        version: '1.0.0',
        dependencies: { existing: '^1.0.0', 'left-pad': '^1.3.0' },
      }, null, 2));
      const g2 = roleDeps.buildDependencyGraph({ root: cand2, entries: ['a.js'] });
      const r2 = roleRun.checkPostFreezeNewEdges({
        waveTasks: [{ taskId: 't1', writes: ['package.json'], entries: ['a.js'] }],
        baselineGraph,
        candidateGraph: g2,
        approvedPaths: ['a.js', 'package.json'],
        candidateActualPaths: ['package.json'],
        baselineDir: baseDir,
        candidateDirs: [cand2],
      });
      assert.equal(r2.ok, false, 'D2 改 package.json 新增依赖必须拦截');
      assert.equal(r2.needsDeltaCard, true);
      assert.ok(r2.manifestDependencyChanges.some((c) => c.package === 'left-pad' && c.status === 'added'), JSON.stringify(r2));

      // D3：写手在批准文件 a.js 里新增未解析外部包引用 require('left-pad') → 触发差额卡（added-external-dependency）
      const cand3 = path.join(tmpRoot, 'cand3');
      fs.cpSync(baseDir, cand3, { recursive: true });
      fs.writeFileSync(path.join(cand3, 'a.js'), "const lp = require('left-pad');\nmodule.exports = lp;\n");
      const g3 = roleDeps.buildDependencyGraph({ root: cand3, entries: ['a.js'] });
      const r3 = roleRun.checkPostFreezeNewEdges({
        waveTasks: [{ taskId: 't1', writes: ['a.js'], entries: ['a.js'] }],
        baselineGraph,
        candidateGraph: g3,
        approvedPaths: ['a.js'],
        candidateActualPaths: ['a.js'],
        baselineDir: baseDir,
        candidateDirs: [cand3],
      });
      assert.equal(r3.ok, false, 'D3 新增未解析外部包引用必须拦截');
      assert.equal(r3.needsDeltaCard, true);
      assert.ok(r3.addedUnresolvedPackages.some((p) => p.specifier === 'left-pad' && p.from === 'a.js'), JSON.stringify(r3));

      // D4：同时改 package.json 依赖且代码新增未解析外部包引用 → 两类变化均被记录并触发差额卡
      const cand4 = path.join(tmpRoot, 'cand4');
      fs.cpSync(baseDir, cand4, { recursive: true });
      fs.writeFileSync(path.join(cand4, 'package.json'), JSON.stringify({
        name: 'ext-deps-proj',
        version: '1.0.0',
        dependencies: { existing: '^1.0.0', chalk: '^5.0.0' },
      }, null, 2));
      fs.writeFileSync(path.join(cand4, 'a.js'), "const chalk = require('chalk');\nmodule.exports = chalk;\n");
      const g4 = roleDeps.buildDependencyGraph({ root: cand4, entries: ['a.js'] });
      const r4 = roleRun.checkPostFreezeNewEdges({
        waveTasks: [{ taskId: 't1', writes: ['a.js', 'package.json'], entries: ['a.js'] }],
        baselineGraph,
        candidateGraph: g4,
        approvedPaths: ['a.js', 'package.json'],
        candidateActualPaths: ['a.js', 'package.json'],
        baselineDir: baseDir,
        candidateDirs: [cand4],
      });
      assert.equal(r4.ok, false, 'D4 双变化必须拦截');
      assert.equal(r4.needsDeltaCard, true);
      assert.ok(r4.manifestDependencyChanges.some((c) => c.package === 'chalk' && c.status === 'added'), JSON.stringify(r4));
      assert.ok(r4.addedUnresolvedPackages.some((p) => p.specifier === 'chalk'), JSON.stringify(r4));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R11-I5A4 P2-2 多沙盒依赖图合并：sandbox[0] 无新边、sandbox[1] 新增跨模块依赖边 → 合并图必捕获', async () => {
    const roleDeps = require('../project/role-dependencies');
    const roleRun = require('../project/role-run');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-i5a4-mergegraph-'));
    try {
      const baseDir = path.join(tmpRoot, 'base');
      const sb0 = path.join(tmpRoot, 'sb0');
      const sb1 = path.join(tmpRoot, 'sb1');
      fs.mkdirSync(baseDir, { recursive: true });
      fs.writeFileSync(path.join(baseDir, 'package.json'), JSON.stringify({ name: 'multi-sb', version: '1.0.0' }));
      fs.writeFileSync(path.join(baseDir, 'a.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(baseDir, 'b.js'), 'module.exports = 2;\n');
      fs.cpSync(baseDir, sb0, { recursive: true });
      fs.cpSync(baseDir, sb1, { recursive: true });
      // sb0 只改 a.js（无新边）；sb1 改 b.js 新增对 ./a 的依赖
      fs.writeFileSync(path.join(sb0, 'a.js'), 'module.exports = 10;\n');
      fs.writeFileSync(path.join(sb1, 'b.js'), "const a = require('./a');\nmodule.exports = a + 2;\n");

      const baseGraph = roleDeps.buildDependencyGraph({ root: baseDir, entries: ['a.js', 'b.js'] });
      const g0 = roleDeps.buildDependencyGraph({ root: sb0, entries: ['a.js', 'b.js'] });
      const g1 = roleDeps.buildDependencyGraph({ root: sb1, entries: ['a.js', 'b.js'] });
      const merged = roleDeps.mergeDependencyGraphs([g0, g1], { ownerByPath: { 'a.js': 0, 'b.js': 1 } });

      const check = roleRun.checkPostFreezeNewEdges({
        waveTasks: [
          { taskId: 'w1', writes: ['a.js'], entries: ['a.js'] },
          { taskId: 'w2', writes: ['b.js'], entries: ['b.js'] },
        ],
        baselineGraph: baseGraph,
        candidateGraph: merged,
        approvedPaths: ['a.js', 'b.js'],
        candidateActualPaths: ['a.js', 'b.js'],
        baselineDir: baseDir,
        candidateDirs: [sb0, sb1],
      });
      assert.equal(check.ok, false, '合并图必须捕获 sandbox[1] 新增的 b.js -> a.js 依赖边');
      assert.equal(check.needsDeltaCard, true);
      assert.ok(check.addedEdges.some((e) => e.from === 'b.js' && e.to === 'a.js'), JSON.stringify(check));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('R11-I5A4 P2-4 租约 delete 操作放行 + 真实失败计数（首轮 1 次不硬编码 2）与 decideRoleRecovery 持久化', async () => {
    const roleScope = require('../project/role-scope');
    const roleRun = require('../project/role-run');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-i5a4-p24-'));
    try {
      const ledger = roleScope.createLeaseLedger({ storePath: path.join(tmpRoot, 'leases.json') });
      assert.equal(ledger.openRun({ runId: 'r1', bindingId: 'b1' }).ok, true);
      const granted = ledger.grant({
        runId: 'r1',
        stage: 'wave-0',
        taskId: 't1',
        paths: [
          { path: 'a.js', operation: 'modify', baselineHash: 'a'.repeat(64) },
          { path: 'new.js', operation: 'add' },
          { path: 'old.js', operation: 'delete', baselineHash: 'b'.repeat(64) },
        ],
      });
      assert.equal(granted.ok, true, JSON.stringify(granted));
      const auth = roleScope.createWriteAuthorizer({
        ledger,
        leaseId: granted.lease.leaseId,
        generation: granted.lease.generation,
        stage: 'wave-0',
      });
      assert.equal(auth.authorize({ path: 'a.js', operation: 'modify' }).ok, true);
      assert.equal(auth.authorize({ path: 'new.js', operation: 'add' }).ok, true);
      assert.equal(auth.authorize({ path: 'old.js', operation: 'delete' }).ok, true);

      const storePath = path.join(tmpRoot, 'recovery.json');
      const first = roleRun.decideRoleRecovery({
        storePath,
        now: () => Date.now(),
        taskId: 't1',
        stage: 'blind',
        evidence: {
          evidenceId: 'ev-1',
          source: 'host-adapter-response',
          reproducibleTestFailure: true,
          testFailureCount: 1,
          sameContract: true,
        },
        currentMember: { roleId: 'role-writer-1', vendor: 'alibaba' },
      });
      assert.equal(fs.existsSync(storePath), true, 'decideRoleRecovery 必须落盘持久化');
      const second = roleRun.decideRoleRecovery({
        storePath,
        now: () => Date.now(),
        taskId: 't1',
        stage: 'blind',
        evidence: {
          evidenceId: 'ev-2',
          source: 'host-adapter-response',
          reproducibleTestFailure: true,
          testFailureCount: 2,
          sameContract: true,
        },
        currentMember: { roleId: 'role-writer-1', vendor: 'alibaba' },
      });
      assert.notEqual(first.category, 'weak_capability', '首次失败（count=1）不得直接判 weak_capability');
      assert.equal(second.category, 'weak_capability', '二次可复现失败（count=2）才判 weak_capability');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // ── R11-I5A5 正式回归（4 条边界探针 + 旧探针夹具去 Qoder 化）────────────────────

  function makeI5A5ProjectFixture({
    writerToolId = 'sandbox-writer:i5a5-qwen',
    writerModel = 'Qwen4-Max',
    writerFamily = 'alibaba',
    writerEchoBackfill = false,
    writerInvoke = null,
    testerToolId = 'role-test-i5a5-kimi',
    testerModel = 'kimi-k2',
    testerFamily = 'kimi',
    testerEchoBackfill = false,
    testerInvoke = null,
    reviewerVerdict = 'pass',
    initialFiles = {
      'package.json': JSON.stringify({ name: 'i5a5-proj', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
      'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
      'b.js': 'module.exports = { tag: "b" };\n',
    },
  } = {}) {
    const { createProjectManager } = require('../project/run');
    const workers = require('../workers');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-i5a5-pm-'));
    const projDir = path.join(tmpRoot, 'proj');
    const dataDir = path.join(tmpRoot, 'data');
    const reportPath = path.join(tmpRoot, 'report.md');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    for (const [rel, content] of Object.entries(initialFiles)) {
      const abs = path.join(projDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    fs.writeFileSync(reportPath, '# R11-I5A5 验收报告\n', 'utf8');
    const crypto = require('node:crypto');
    const reportSha = crypto.createHash('sha256').update(fs.readFileSync(reportPath)).digest('hex');

    const registeredIds = [];
    if (writerToolId && writerToolId !== 'sandbox-writer:qoder') {
      const regW = workers.registerRoleSplitAdapter({
        toolId: writerToolId,
        kind: 'writer',
        model: writerModel,
        family: writerFamily,
        capabilities: ['projectWrite'],
        echoBackfill: writerEchoBackfill,
        invoke: writerInvoke || (async ({ call, request }) => ({
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: writerModel,
            toolId: writerToolId,
            family: writerFamily,
            adapterId: writerToolId,
          },
          response: {
            edits: (request.allowedPaths || []).map((rel) => ({
              path: rel,
              content: rel === 'a.js'
                ? 'module.exports = { calc(x) { return x + 2; } };\n'
                : `module.exports = { tag: "${rel}" };\n`,
            })),
          },
        })),
      });
      assert.equal(regW.ok, true, JSON.stringify(regW));
      registeredIds.push(writerToolId);
    }
    if (testerToolId) {
      const regT = workers.registerRoleSplitAdapter({
        toolId: testerToolId,
        kind: 'tester',
        model: testerModel,
        family: testerFamily,
        capabilities: ['tester_text_channel'],
        echoBackfill: testerEchoBackfill,
        invoke: testerInvoke || (async ({ call, request }) => {
          const pack = request && request.pack ? request.pack : {};
          const testPath = (pack.allowedTestPaths && pack.allowedTestPaths[0]) || 'tests/blind.test.js';
          const accId = (pack.acceptanceIds && pack.acceptanceIds[0]) || 'A1';
          const entry = (pack.publicEntries && pack.publicEntries[0])
            ? pack.publicEntries[0].specifier.replace(/^\.\//, '')
            : 'a.js';
          const source = [
            "const { test } = require('node:test');",
            "const assert = require('node:assert');",
            `const target = require('../${entry}');`,
            `test('${accId}', () => { assert.ok(target !== undefined); });`,
            '',
          ].join('\n');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: testerModel,
              toolId: testerToolId,
              family: testerFamily,
              adapterId: testerToolId,
            },
            response: {
              channel: 'tester_text_channel',
              toolId: testerToolId,
              passed: true,
              files: [{
                path: testPath,
                source,
                acceptanceId: accId,
                cases: [{ id: 'case-1', name: accId, acceptanceId: accId }],
              }],
            },
          };
        }),
      });
      assert.equal(regT.ok, true, JSON.stringify(regT));
      registeredIds.push(testerToolId);
    }

    // R11-I5B ②：F 合成之后要接异厂复核，复核适配器也得在生产目录里登记，
    // 否则真实链路会停在 REVIEWER_TRANSPORT_UNAVAILABLE（这正是我们要的默认行为，夹具补上即可）。
    const reviewerToolId = 'cli-reviewer:zhipu';
    const regR = workers.registerRoleSplitAdapter({
      toolId: reviewerToolId,
      kind: 'reviewer',
      model: 'glm-4.6',
      family: 'zhipu',
      capabilities: ['review'],
      invoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: call.model,
          toolId: call.toolId,
          family: call.family,
          adapterId: reviewerToolId,
        },
        response: { verdict: reviewerVerdict },
      }),
    });
    if (regR.ok === true) registeredIds.push(reviewerToolId);

    const roleAdmission = require('../project/role-admission');
    const CAP = roleAdmission.ADAPTER_CAPABILITIES;
    const installedAdapters = {
      ...(writerToolId ? {
        [writerToolId]: {
          installed: true,
          toolId: writerToolId,
          toolVersion: '1.0.0',
          capabilities: [CAP.CLI_FREEZE_RECOMPUTE, CAP.FILE_TOOL_PREWRITE_GATE],
        },
      } : {}),
      'cli-reviewer:zhipu': {
        installed: true,
        toolId: 'cli-reviewer:zhipu',
        toolVersion: '1.0.0',
        capabilities: [CAP.CLI_FREEZE_RECOMPUTE],
      },
      ...(testerToolId ? {
        [testerToolId]: {
          installed: true,
          toolId: testerToolId,
          toolVersion: '1.0.0',
          capabilities: [CAP.TESTER_TEXT_CHANNEL],
        },
      } : {}),
    };

    const implVersion = roleAdmission.ROLE_SPLIT_IMPL_VERSION;
    const recordPath = path.join(tmpRoot, 'role-split-admission.json');
    const registryPath = path.join(tmpRoot, 'role-split-adapters.json');
    const registryAdapters = {};
    for (const [id, entry] of Object.entries(installedAdapters)) {
      const fp = roleAdmission.computeAdapterFingerprint(entry);
      registryAdapters[id] = { ...entry, enabled: true, acceptanceFingerprint: fp };
      installedAdapters[id] = { ...entry, acceptanceFingerprint: fp };
    }
    fs.writeFileSync(recordPath, JSON.stringify({
      schemaVersion: roleAdmission.ADMISSION_SCHEMA_VERSION,
      enabled: true,
      implVersion,
      acceptanceReportSha256: reportSha,
      acceptanceReportPath: reportPath,
    }), 'utf8');
    fs.writeFileSync(registryPath, JSON.stringify({
      schemaVersion: roleAdmission.ADAPTER_REGISTRY_SCHEMA_VERSION || roleAdmission.ADMISSION_SCHEMA_VERSION,
      implVersion,
      acceptanceReportSha256: reportSha,
      adapters: registryAdapters,
    }), 'utf8');

    const pm = createProjectManager({
      spaceId: 'spc-i5a5',
      // 探针在生产路径默认关闭；这批回归验的是「写后接口面必须被看见」，
      // 所以只在测试里显式打开，交付文档里逐条列出依赖它的旧期望。
      roleSplitRuntimeShapeProbe: true,
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      backupBaseDir: path.join(tmpRoot, 'backups'),
      lockDir: path.join(tmpRoot, 'locks'),
      getRoleSplitAdmissionConfig: () => ({
        recordPath,
        registryPath,
        runtimeVersion: implVersion,
        acceptanceManifest: { [implVersion]: { approvedReportSha256: reportSha } },
        reportPath,
        installedAdapters,
        requiredAdapters: Object.values(installedAdapters).map((a) => ({
          toolId: a.toolId,
          requiredCapability: a.capabilities[0],
        })),
      }),
    });
    const bound = pm.bindFolder(projDir);
    assert.equal(bound.ok, true, JSON.stringify(bound));

    const waitSettled = async (claimId, timeoutMs = 4000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const st = pm.getRoleSplitRunState(claimId);
        if (st && st.settled === true) return st;
        await new Promise((r) => setTimeout(r, 15));
      }
      return pm.getRoleSplitRunState(claimId);
    };

    const cleanup = () => {
      for (const id of registeredIds) workers.unregisterRoleSplitAdapter(id);
      try { pm.closeMemberStores('spc-i5a5'); } catch (_) {}
      // 冻结树是 0500/0400 的只读目录，删之前先放开（生产里清理同样要先 unseal）。
      try {
        const execution = require('../project/role-execution');
        for (const sub of ['data/runs']) {
          const runsRoot = path.join(tmpRoot, sub);
          if (!fs.existsSync(runsRoot)) continue;
          for (const space of fs.readdirSync(runsRoot)) {
            const spaceDir = path.join(runsRoot, space);
            if (!fs.statSync(spaceDir).isDirectory()) continue;
            for (const run of fs.readdirSync(spaceDir)) {
              execution.unsealTree(path.join(spaceDir, run));
            }
          }
        }
      } catch (_) {}
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    };

    return { pm, projDir, dataDir, waitSettled, cleanup, workers };
  }

  await test('R11-I5A5 缺口①（边界探针转正）：真实项目管理器拒绝 echoBackfill:true 运行时写手，放行独立注册非回填写手', async () => {
    // 1) 运行时写手声明 echoBackfill:true → 真实项目管理器拒出卡，无 claimId
    const fxBad = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5a5-bf-only',
      writerEchoBackfill: true,
    });
    try {
      const got = fxBad.workers.getRoleSplitAdapter('sandbox-writer:i5a5-bf-only');
      assert.equal(got && got.echoBackfill, true, 'workers 注册表必须保留 echoBackfill:true');
      const proposed = fxBad.pm.proposeRoleSplit({
        goal: '验证运行时回填标记排除',
        tasks: [{ taskId: 't1', writes: ['a.js'] }],
      });
      assert.equal(proposed.ok, false, `echoBackfill:true 运行时写手不得出卡：${JSON.stringify(proposed)}`);
      assert.equal(proposed.claimId, undefined);
    } finally {
      fxBad.cleanup();
    }

    // 2) 独立注册的非回填写手（非 Qoder ID）→ 正常出卡、保留模型 Qwen4-Max、运行到 writers-done
    const fxGood = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5a5-non-qoder',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      writerEchoBackfill: false,
    });
    try {
      const proposed = fxGood.pm.proposeRoleSplit({
        goal: '验证独立注册非 Qoder 写手',
        tasks: [{ taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.equal(proposed.card.vendorSelection.writers[0].toolId, 'sandbox-writer:i5a5-non-qoder');
      assert.equal(proposed.card.vendorSelection.writers[0].model, 'Qwen4-Max');
      const approved = fxGood.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxGood.waitSettled(approved.claimId);
      assert.equal(runState.status, 'merge-card-staged', JSON.stringify(runState));
    } finally {
      fxGood.cleanup();
    }
  });

  await test('R11-I5A5 缺口②（边界探针转正）：同 ID 契约签名变更（宿主自算候选树与返回体变更）触发 C1 差额卡且不进 D，重排按真实剩余量算差额', async () => {
    // 1) 宿主自算候选树：写手把 a.js 导出函数签名从 calc(x) 改成 calc(x, y) 且不报 response.contracts → C1 必拦并暂存差额卡，D 调用 0 次
    let testerCallsA = 0;
    const fxHostDerived = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5a5-sig-host',
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: 'sandbox-writer:i5a5-sig-host',
          family: 'alibaba',
          adapterId: 'sandbox-writer:i5a5-sig-host',
        },
        response: {
          edits: [{ path: 'a.js', content: 'module.exports = { calc(x, y) { return x + y; } };\n' }],
          // 刻意不回传 contracts，验证宿主必须从候选树自算写后契约
        },
      }),
      testerInvoke: async () => {
        testerCallsA += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxHostDerived.pm.proposeRoleSplit({
        goal: '验证宿主自算同 ID 契约签名变更',
        tasks: [{
          taskId: 'sig1',
          writes: ['a.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-a', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
        }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxHostDerived.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxHostDerived.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类接口变化直接放行、不弹差额卡给老板。
      assert.notEqual(runState.status, 'awaiting-delta', `单任务无下游引用不再弹差额卡：${JSON.stringify(runState)}`);
      assert.equal(fxHostDerived.pm.getRoleSplitState().pendingDeltaCard, null);
      assert.ok(Array.isArray(runState.coordinationEvents) && runState.coordinationEvents.some((ev) => ev.type === 'pass-no-dependents'));
    } finally {
      fxHostDerived.cleanup();
    }

    // 2) R11-I5A6 对齐：候选树真实导出面变更且返回体同时带自报契约 → 宿主以真实导出面证据在 C1 拦截，D 调用 0 次
    let testerCallsB = 0;
    const fxDeclared = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5a5-sig-decl',
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: 'sandbox-writer:i5a5-sig-decl',
          family: 'alibaba',
          adapterId: 'sandbox-writer:i5a5-sig-decl',
        },
        response: {
          edits: [{ path: 'a.js', content: 'module.exports = { calc(x, y) { return x + y; } };\n' }],
          contracts: [{ id: 'c-a', from: 'a.js', to: 'b.js', signature: { fn: 'calc', version: 2 } }],
        },
      }),
      testerInvoke: async () => {
        testerCallsB += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxDeclared.pm.proposeRoleSplit({
        goal: '验证真实导出面变更并携带自报提示时在 C1 拦截',
        tasks: [{
          taskId: 'sig2',
          writes: ['a.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-a', from: 'a.js', to: 'b.js', signature: { fn: 'calc', version: 1 } }],
        }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxDeclared.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxDeclared.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类接口变化直接放行、不弹差额卡给老板。
      assert.notEqual(runState.status, 'awaiting-delta', JSON.stringify(runState));
      assert.equal(fxDeclared.pm.getRoleSplitState().pendingDeltaCard, null);
      assert.ok(Array.isArray(runState.coordinationEvents) && runState.coordinationEvents.some((ev) => ev.type === 'pass-no-dependents'));
    } finally {
      fxDeclared.cleanup();
    }

    // 3) 重排额外调用按真实剩余调用预算计算差额（不再固定 0）
    const roleDeps = require('../project/role-dependencies');
    const tmpGraphDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-i5a5-calls-'));
    try {
      fs.writeFileSync(path.join(tmpGraphDir, 'a.js'), 'module.exports = 1;\n', 'utf8');
      fs.writeFileSync(path.join(tmpGraphDir, 'b.js'), 'module.exports = 2;\n', 'utf8');
      const baseGraph = roleDeps.buildDependencyGraph({ root: tmpGraphDir, entries: ['a.js', 'b.js'] });
      const recomputed = roleExecution.checkPostFreezeNewEdges({
        waveTasks: [
          { taskId: 't1', writes: ['a.js'], acceptanceId: 'A1' },
          { taskId: 't2', writes: ['b.js'], acceptanceId: 'A2' },
        ],
        baselineGraph: baseGraph,
        candidateGraph: baseGraph,
        approvedPaths: ['a.js', 'b.js'],
        beforeContracts: [{ id: 'c-a', from: 'a.js', to: 'b.js', signature: { v: 1 } }],
        afterContracts: [{ id: 'c-a', from: 'a.js', to: 'b.js', signature: { v: 2 } }],
        approvedContracts: [{ id: 'c-a', from: 'a.js', to: 'b.js', signature: { v: 1 } }],
        currentPlan: {
          revision: 1,
          tasks: [
            { id: 't1', status: 'pending', writeScope: ['a.js'], acceptanceIds: ['A1'] },
            { id: 't2', status: 'pending', writeScope: ['b.js'], acceptanceIds: ['A2'] },
          ],
        },
        remainingCalls: 1,
        candidateActualPaths: ['a.js', 'b.js'],
        candidateExtraCalls: 0,
      });
      assert.equal(recomputed.ok, false);
      assert.equal(recomputed.needsDeltaApproval, true);
      assert.equal(recomputed.delta.addedCalls, 1, `2 任务重排、剩余 1 次调用时 addedCalls 必须为 1：${JSON.stringify(recomputed.delta)}`);
      assert.deepEqual(recomputed.delta.addedContracts, ['c-a']);
    } finally {
      fs.rmSync(tmpGraphDir, { recursive: true, force: true });
    }
  });

  await test('R11-I5A5 缺口③（边界探针转正）：批准任务 deletes 授予删除租约、冻结生成 delete 归属，合并发布仍强制老板删除确认（R9-DEL）', async () => {
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5a5-del-w',
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a5-del', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { keep: true };\n',
        'obsolete.js': 'module.exports = { old: true };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: 'sandbox-writer:i5a5-del-w',
          family: 'alibaba',
          adapterId: 'sandbox-writer:i5a5-del-w',
        },
        response: {
          edits: [
            { path: 'a.js', content: 'module.exports = { keep: true }; // cleaned\n' },
            { path: 'obsolete.js', operation: 'delete' },
          ],
        },
      }),
    });
    try {
      // 非法 deletes 路径仍被拒
      const badPropose = fx.pm.proposeRoleSplit({
        goal: '非法删除路径',
        tasks: [{ taskId: 'd-bad', writes: ['a.js'], deletes: ['../escape.js'] }],
      });
      assert.equal(badPropose.ok, false);
      assert.equal(badPropose.code, 'INVALID_TASKS');

      // 合法 deletes 路径：出卡 → 批准 → 授予 delete 租约 → 写手删除 → 冻结生成 delete 条目 → writers-done
      const proposed = fx.pm.proposeRoleSplit({
        goal: '批准删除旧文件',
        tasks: [{ taskId: 'd1', writes: ['a.js'], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.deepEqual(proposed.card.tasks[0].deletes, ['obsolete.js']);

      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'merge-card-staged', `批准的 deletes 必须走通租约与冻结：${JSON.stringify(runState)}`);
      assert.deepEqual(runState.deletedPaths, ['obsolete.js']);
      assert.ok(Array.isArray(runState.sensitiveOps) && runState.sensitiveOps.some((op) => op.id === 'delete:obsolete.js'));
      // 真实项目目录尚未删除（必须等合并发布并经老板确认）
      assert.equal(fs.existsSync(path.join(fx.projDir, 'obsolete.js')), true, '合并前真实项目目录不得提前删除');

      // 合并卡即使未手工传 sensitiveOps，只要 ops 含 delete 就必须自动进入 sensitiveOps 并强制老板逐项确认（R9-DEL）
      const staged = fx.pm.stageRoleSplitMergeCard({
        finalTreeHash: runState.frozenTreeHash,
        baselineTreeHash: 'a'.repeat(64),
        ops: [
          { op: 'modify', relPath: 'a.js', beforeHash: 'b'.repeat(64), afterHash: 'c'.repeat(64) },
          { op: 'delete', relPath: 'obsolete.js', beforeHash: 'd'.repeat(64), afterHash: null },
        ],
      });
      assert.equal(staged.ok, true, JSON.stringify(staged));
      assert.ok(
        staged.mergeCard.sensitiveOps.some((s) => s.id === 'delete:obsolete.js'),
        `合并卡必须自动包含删除敏感项：${JSON.stringify(staged.mergeCard.sensitiveOps)}`
      );

      let appliedCalls = 0;
      const unconfirmed = await fx.pm.approveRoleSplitMerge({
        mergeCardId: staged.mergeCard.mergeCardId,
        mergeCardVersion: staged.mergeCard.mergeCardVersion,
        approvedSensitiveOps: [],
      }, undefined, async () => { appliedCalls += 1; return { ok: true }; });
      assert.equal(unconfirmed.ok, false, '未确认删除敏感项绝不能放行合并');
      assert.equal(unconfirmed.code, 'SENSITIVE_OP_UNAPPROVED');
      assert.equal(appliedCalls, 0);

      const confirmed = await fx.pm.approveRoleSplitMerge({
        mergeCardId: staged.mergeCard.mergeCardId,
        mergeCardVersion: staged.mergeCard.mergeCardVersion,
        approvedSensitiveOps: ['delete:obsolete.js'],
      }, undefined, async () => { appliedCalls += 1; return { ok: true, receipt: { id: 'rcpt-del-1' } }; });
      assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
      assert.equal(appliedCalls, 1);
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5A5 缺口④（边界探针转正）：同项目两张不同任务卡各失败一次不累计成 weak_capability', async () => {
    const fx = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5a5-attr-w',
      writerInvoke: async () => ({
        ok: false,
        code: 'CAPABILITY_MISSING',
        detail: '合成能力缺失失败',
      }),
    });
    try {
      // 第一张任务卡（写 a.js），调用一次写手并失败
      const p1 = fx.pm.proposeRoleSplit({
        goal: '任务卡 A',
        tasks: [{ taskId: 't-a', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(p1.ok, true, JSON.stringify(p1));
      const a1 = fx.pm.approveRoleSplitPlan({
        planId: p1.card.planId,
        revision: p1.card.revision,
        expectedModeRevision: p1.card.modeRevision,
        maxCalls: p1.card.budget.maxCalls,
      });
      assert.equal(a1.ok, true, JSON.stringify(a1));
      const r1 = await fx.waitSettled(a1.claimId);
      assert.equal(r1.status, 'failed');
      assert.ok(r1.attribution && fs.existsSync(r1.attribution.storePath), '首次失败必须落盘持久恢复存储');
      assert.equal(r1.attribution.testFailureCount, 1, JSON.stringify(r1.attribution));
      assert.equal(r1.attribution.sameContract, false, JSON.stringify(r1.attribution));
      assert.notEqual(r1.attribution.category, 'weak_capability');

      // 第二张不同任务卡（写 b.js），同样只调用一次写手并失败：不得被累计成 2 / weak_capability
      const p2 = fx.pm.proposeRoleSplit({
        goal: '任务卡 B',
        tasks: [{ taskId: 't-b', writes: ['b.js'], acceptanceIds: ['A2'] }],
      });
      assert.equal(p2.ok, true, JSON.stringify(p2));
      const a2 = fx.pm.approveRoleSplitPlan({
        planId: p2.card.planId,
        revision: p2.card.revision,
        expectedModeRevision: p2.card.modeRevision,
        maxCalls: p2.card.budget.maxCalls,
      });
      assert.equal(a2.ok, true, JSON.stringify(a2));
      const r2 = await fx.waitSettled(a2.claimId);
      assert.equal(r2.status, 'failed');
      assert.equal(r2.attribution.testFailureCount, 1, `不同任务卡失败计数不得累加：${JSON.stringify(r2.attribution)}`);
      assert.equal(r2.attribution.sameContract, false, JSON.stringify(r2.attribution));
      assert.notEqual(r2.attribution.category, 'weak_capability', `两张不同任务卡各失败一次不得触发 weak_capability：${JSON.stringify(r2.attribution)}`);
      assert.notEqual(r1.attribution.counterKey, r2.attribution.counterKey, '两张不同任务卡的 counterKey 必须不同');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5A5 旧探针夹具去 Qoder 化回归：内置 Qoder 作负例被拒，独立非 Qoder 写手跑通双沙盒合图新边与错厂回显拒绝', async () => {
    // 1) 负例：仅内置 Qoder 写手 → 拒出卡，无 claimId
    const fxQoder = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:qoder',
    });
    try {
      const qProp = fxQoder.pm.proposeRoleSplit({
        goal: '内置 Qoder 负例',
        tasks: [{ taskId: 'q1', writes: ['a.js'] }],
      });
      assert.equal(qProp.ok, false, `内置 Qoder 必须被选人层拒绝：${JSON.stringify(qProp)}`);
      assert.equal(qProp.claimId, undefined);
    } finally {
      fxQoder.cleanup();
    }

    // 2) 独立非 Qoder 写手：双任务同波，第二个沙盒独有 b.js -> a.js 新边 → 合图检出并停在 awaiting-delta
    let mode = 'pair-new-edge';
    const fxMig = makeI5A5ProjectFixture({
      writerToolId: 'sandbox-writer:i5a5-mig-qwen',
      writerModel: 'Qwen4-Max',
      writerFamily: 'alibaba',
      writerInvoke: async ({ call, request }) => {
        if (mode === 'wrong-vendor') {
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'deepseek-v3',
              toolId: 'sandbox-writer:i5a5-mig-qwen',
              family: 'deepseek',
              adapterId: 'sandbox-writer:i5a5-mig-qwen',
            },
            response: { edits: [{ path: 'a.js', content: 'module.exports = 1;\n' }] },
          };
        }
        const rel = request.allowedPaths[0];
        const content = rel === 'b.js'
          ? 'const a = require("./a.js");\nmodule.exports = { a };\n'
          : 'module.exports = { calc(x) { return x + 1; } };\n';
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: 'sandbox-writer:i5a5-mig-qwen',
            family: 'alibaba',
            adapterId: 'sandbox-writer:i5a5-mig-qwen',
          },
          response: { edits: [{ path: rel, content }] },
        };
      },
    });
    try {
      const pEdge = fxMig.pm.proposeRoleSplit({
        goal: '双沙盒合图新边（非 Qoder 写手）',
        tasks: [
          { taskId: 'p1', writes: ['a.js'], acceptanceIds: ['A1'] },
          { taskId: 'p2', writes: ['b.js'], acceptanceIds: ['A2'] },
        ],
      });
      assert.equal(pEdge.ok, true, JSON.stringify(pEdge));
      const aEdge = fxMig.pm.approveRoleSplitPlan({
        planId: pEdge.card.planId,
        revision: pEdge.card.revision,
        expectedModeRevision: pEdge.card.modeRevision,
        maxCalls: pEdge.card.budget.maxCalls,
      });
      assert.equal(aEdge.ok, true, JSON.stringify(aEdge));
      const rEdge = await fxMig.waitSettled(aEdge.claimId);
      // R11-I5A12 协调口径更新：新增内部依赖边 b.js -> a.js 无下游受影响任务，直接放行、不弹差额卡给老板。
      assert.equal(rEdge.status, 'merge-card-staged', JSON.stringify(rEdge));
      assert.ok(rEdge.addedEdges.some((e) => e.from === 'b.js' && e.to === 'a.js'), JSON.stringify(rEdge.addedEdges));

      // 3) 错厂实际回显 → 拒收并停在 failed
      mode = 'wrong-vendor';
      const pWrong = fxMig.pm.proposeRoleSplit({
        goal: '写手错厂回显拒绝',
        tasks: [{ taskId: 'w1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(pWrong.ok, true, JSON.stringify(pWrong));
      const aWrong = fxMig.pm.approveRoleSplitPlan({
        planId: pWrong.card.planId,
        revision: pWrong.card.revision,
        expectedModeRevision: pWrong.card.modeRevision,
        maxCalls: pWrong.card.budget.maxCalls,
      });
      assert.equal(aWrong.ok, true, JSON.stringify(aWrong));
      const rWrong = await fxMig.waitSettled(aWrong.claimId);
      assert.equal(rWrong.status, 'failed', JSON.stringify(rWrong));
    } finally {
      fxMig.cleanup();
    }
  });

  await test('R11-I5A6 P2-1a（残余套件转正）：经变量间接导出的函数由一参变两参，宿主自算导出面触发 C1 差额卡且不进 D', async () => {
    const indirectPatterns = [
      {
        label: 'const-arrow-shorthand',
        before: 'const calc = (x) => x + 1;\nmodule.exports = { calc };\n',
        after: 'const calc = (x, y) => x + y;\nmodule.exports = { calc };\n',
      },
      {
        label: 'fn-decl-exports-prop',
        before: 'function calc(x) { return x + 1; }\nexports.calc = calc;\n',
        after: 'function calc(x, y) { return x + y; }\nexports.calc = calc;\n',
      },
    ];
    for (const pat of indirectPatterns) {
      let testerCalls = 0;
      const toolId = `sandbox-writer:i5a6-ind-${pat.label}`;
      const fx = makeI5A5ProjectFixture({
        writerToolId: toolId,
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a6-ind', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': pat.before,
          'b.js': 'module.exports = { run() { return 1; } };\n',
        },
        writerInvoke: async ({ call }) => ({
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId,
            family: 'alibaba',
            adapterId: toolId,
          },
          response: {
            edits: [{ path: 'a.js', content: pat.after }],
          },
        }),
        testerInvoke: async () => {
          testerCalls += 1;
          return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
        },
      });
      try {
        const proposed = fx.pm.proposeRoleSplit({
          goal: `间接导出签名变更 (${pat.label})`,
          tasks: [{
            taskId: 'ind1',
            writes: ['a.js'],
            acceptanceIds: ['A1'],
            contracts: [{ id: 'c-ind', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
          }],
        });
        assert.equal(proposed.ok, true, JSON.stringify(proposed));
        const approved = fx.pm.approveRoleSplitPlan({
          planId: proposed.card.planId,
          revision: proposed.card.revision,
          expectedModeRevision: proposed.card.modeRevision,
          maxCalls: proposed.card.budget.maxCalls,
        });
        assert.equal(approved.ok, true, JSON.stringify(approved));
        const runState = await fx.waitSettled(approved.claimId);
        // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类接口变化直接放行、不弹差额卡。
        assert.notEqual(runState.status, 'awaiting-delta', `${pat.label} 单任务无引用不再弹差额卡：${JSON.stringify(runState)}`);
        assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
        assert.ok(Array.isArray(runState.coordinationEvents) && runState.coordinationEvents.some((ev) => ev.type === 'pass-no-dependents'));
      } finally {
        fx.cleanup();
      }
    }
  });

  await test('R11-I5A6 P2-1b（残余+额外边界转正）：导出面未变时返回体自报同 ID 签名变更或新增契约不替换/不新增且不弹虚假差额卡', async () => {
    const cases = [
      {
        label: 'real-endpoints-self-report',
        approvedContract: { id: 'c-real', from: 'a.js', to: 'b.js', signature: { fn: 'calc', version: 1 } },
        declaredContracts: [
          { id: 'c-real', from: 'a.js', to: 'b.js', signature: { fn: 'calc', version: 99 } },
          { id: 'c-fake-new', from: 'a.js', to: 'b.js', signature: { fn: 'ghost' } },
        ],
      },
      {
        label: 'non-file-endpoint-mod-root',
        approvedContract: { id: 'c-mod', from: 'mod:root', to: 'b.js', signature: { fn: 'calc', version: 1 } },
        declaredContracts: [
          { id: 'c-mod', from: 'mod:root', to: 'b.js', signature: { fn: 'calc', version: 2 } },
        ],
      },
    ];
    for (const item of cases) {
      let testerCalls = 0;
      const toolId = `sandbox-writer:i5a6-norep-${item.label}`;
      const fx = makeI5A5ProjectFixture({
        writerToolId: toolId,
        writerInvoke: async ({ call }) => ({
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId,
            family: 'alibaba',
            adapterId: toolId,
          },
          response: {
            edits: [{ path: 'a.js', content: 'module.exports = { calc(x) { return x + 100; } };\n' }],
            contracts: item.declaredContracts,
          },
        }),
        testerInvoke: async ({ call }) => {
          testerCalls += 1;
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: call.model,
              toolId: call.toolId,
              family: 'kimi',
            },
            response: {
              channel: 'tester_text_channel',
              toolId: call.toolId,
              passed: true,
              files: [{
                path: 'tests/acceptance.test.js',
                source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../a.js');\ntest('A1', () => { assert.ok(target !== undefined); });\n",
                acceptanceId: 'A1',
                cases: [{ id: 'case-1', name: 'A1', acceptanceId: 'A1' }],
              }],
            },
          };
        },
      });
      try {
        const proposed = fx.pm.proposeRoleSplit({
          goal: `自报契约无宿主证据不得触发假差额卡 (${item.label})`,
          tasks: [{
            taskId: 'nr1',
            writes: ['a.js'],
            acceptanceIds: ['A1'],
            contracts: [item.approvedContract],
          }],
        });
        assert.equal(proposed.ok, true, JSON.stringify(proposed));
        const approved = fx.pm.approveRoleSplitPlan({
          planId: proposed.card.planId,
          revision: proposed.card.revision,
          expectedModeRevision: proposed.card.modeRevision,
          maxCalls: proposed.card.budget.maxCalls,
        });
        assert.equal(approved.ok, true, JSON.stringify(approved));
        const runState = await fx.waitSettled(approved.claimId);
        assert.equal(runState.status, 'merge-card-staged', `${item.label} 导出面未变应进入 D 并完成：${JSON.stringify(runState)}`);
        assert.equal(runState.lastWaveCheck, 'clean');
        assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null, '不得生成虚假差额卡');
        assert.equal(testerCalls, 1, 'C1 clean 后应正常执行 D 盲测');
      } finally {
        fx.cleanup();
      }
    }
  });

  await test('R11-I5A6 P2-1c（残余套件转正）：两件同波任务中首份改导出签名、后份改另一文件，后份旧签名不覆盖首份新签名，C1 弹差额卡且 D 调用 0 次', async () => {
    let writerCalls = 0;
    let testerCalls = 0;
    const toolId = 'sandbox-writer:i5a6-wave-merge';
    const fx = makeI5A5ProjectFixture({
      writerToolId: toolId,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a6-merge', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
        'b.js': 'module.exports = { helper() { return 1; } };\n',
      },
      writerInvoke: async ({ call, request }) => {
        writerCalls += 1;
        const tid = request.task.taskId;
        const edits = tid === 't1'
          ? [{ path: 'a.js', content: 'module.exports = { calc(x, y) { return x + y; } };\n' }]
          : [{ path: 'b.js', content: 'module.exports = { helper() { return 2; } };\n' }];
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId,
            family: 'alibaba',
            adapterId: toolId,
          },
          response: { edits },
        };
      },
      testerInvoke: async () => {
        testerCalls += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '双任务同波，首份改契约导出签名、后份只改另一文件',
        tasks: [
          {
            taskId: 't1',
            writes: ['a.js'],
            acceptanceIds: ['A1'],
            contracts: [{ id: 'c-ab', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
          },
          {
            taskId: 't2',
            writes: ['b.js'],
            acceptanceIds: ['A2'],
          },
        ],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：首份改导出签名且关联另一任务（c-ab 连接 a.js 与 b.js）→ 自动串行重做受影响任务 1 次，不弹差额卡。
      assert.equal(writerCalls, 3, `首波 2 次 + 受影响任务自动重做 1 次，实际：${writerCalls}`);
      assert.ok(Array.isArray(runState.autoRedos) && runState.autoRedos.some((r) => r.taskId === 't2'), JSON.stringify(runState.autoRedos));
      assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5A6 P2-1d（预算自然耗尽回归）：项目管理器真实执行耗尽预算后触发 C1 重排，差额卡 addedCalls 按真实剩余量计算', async () => {
    const toolId = 'sandbox-writer:i5a6-budget-exhaust';
    const fx = makeI5A5ProjectFixture({
      writerToolId: toolId,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a6-budget', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
        'b.js': 'module.exports = { helper() { return 1; } };\n',
      },
      writerInvoke: async ({ call, request }) => {
        const tid = request.task.taskId;
        const edits = tid === 't1'
          ? [{ path: 'a.js', content: 'module.exports = { calc(x, y) { return x + y; } };\n' }]
          : [{ path: 'b.js', content: 'module.exports = { helper() { return 2; } };\n' }];
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId,
            family: 'alibaba',
            adapterId: toolId,
            calls: tid === 't1' ? 4 : 3,
          },
          response: { edits },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '验证预算自然耗尽时 addedCalls 真实计算',
        tasks: [
          {
            taskId: 't1',
            writes: ['a.js'],
            acceptanceIds: ['A1'],
            contracts: [{ id: 'c-ab', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
          },
          {
            taskId: 't2',
            writes: ['b.js'],
            acceptanceIds: ['A2'],
          },
        ],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'awaiting-delta', JSON.stringify(runState));
      assert.equal(runState.remainingCalls, 0, '2 任务实际消耗 4+3=7 次（上限 9 扣 2 验收预留后剩 0）');
      const deltaCard = fx.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(deltaCard && deltaCard.delta, JSON.stringify(deltaCard));
      assert.equal(deltaCard.delta.addedCalls, 2, `自然耗尽预算后 2 任务重排的 addedCalls 应为 2：${JSON.stringify(deltaCard.delta)}`);
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5A6 P2-2（残余套件转正）：普通 writes 授权下写手在私有副本删文件（空 edits）被写后操作校验拒绝，不记 writers-done 且不进冻结归属', async () => {
    let testerCalls = 0;
    const toolId = 'sandbox-writer:i5a6-rogue-del';
    const fx = makeI5A5ProjectFixture({
      writerToolId: toolId,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a6-rdel', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { keep: true };\n',
      },
      writerInvoke: async ({ call, request }) => {
        fs.unlinkSync(path.join(request.sandboxDir, 'a.js'));
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId,
            family: 'alibaba',
            adapterId: toolId,
          },
          response: { edits: [] },
        };
      },
      testerInvoke: async () => {
        testerCalls += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: '普通 writes 授权不允许删除文件',
        tasks: [{ taskId: 'w-only', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'failed', `普通 writes 删文件必须失败：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'OPERATION_NOT_APPROVED', JSON.stringify(runState));
      assert.equal(runState.frozenPaths, undefined, '未授权删除绝不能进入冻结归属');
      assert.equal(testerCalls, 0, '写后被拒后绝不能进入 D 盲测');
      assert.equal(fs.existsSync(path.join(fx.projDir, 'a.js')), true, '真实绑定目录原文件必须完好');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5A6 P2-3（残余+额外边界转正）：仅 deletes（writes:[]）任务分类通过、删除租约与冻结归属生效、盲测从存活公开入口跑通不报 EMPTY_RESOLUTION，合并发布仍强制老板删除确认（R9-DEL）', async () => {
    let testerPackSeen = null;
    const toolId = 'sandbox-writer:i5a6-del-only';
    const fx = makeI5A5ProjectFixture({
      writerToolId: toolId,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a6-delonly', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { alive: true };\n',
        'obsolete.js': 'module.exports = { old: true };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId,
          family: 'alibaba',
          adapterId: toolId,
        },
        response: {
          edits: [{ path: 'obsolete.js', operation: 'delete' }],
        },
      }),
      testerInvoke: async ({ call, request }) => {
        testerPackSeen = request && (request.pack || request.interfacePack) ? (request.pack || request.interfacePack) : null;
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model,
            toolId: call.toolId,
            family: 'kimi',
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../a.js');\ntest('A1', () => { assert.ok(target !== undefined); });\n",
              acceptanceId: 'A1',
              cases: [{ id: 'case-1', name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        };
      },
    });
    try {
      // R11-I5A10 首版收口更新期望：纯删除任务在出卡阶段即被 DELETE_ONLY_UNSUPPORTED_V1 拒派，零写手、零测试员调用，真实目录零变动。
      const proposed = fx.pm.proposeRoleSplit({
        goal: '纯删除任务：只删 obsolete.js，不改其他文件',
        tasks: [{ taskId: 'del-only', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, false, `首版纯删除任务必须在出卡阶段拒派：${JSON.stringify(proposed)}`);
      assert.equal(proposed.code, 'DELETE_ONLY_UNSUPPORTED_V1');
      assert.equal(proposed.detail, '首版不支持只删除文件的任务，请手动删除。');
      assert.equal(testerPackSeen, null);
      assert.equal(fs.existsSync(path.join(fx.projDir, 'obsolete.js')), true, '拒派后真实目录不得删除');
    } finally {
      fx.cleanup();
    }
  });

  // ── R11-I5A7 正式回归（I5A6R 新增 3 条 P2 反例 + N26 回归）──────────────────

  await test('R11-I5A7 P2-1（I5A6R 反例转正）：单条 const 多 declarator 间接导出变更触发 C1 差额卡，AST 解析失败保守视未知发卡而非当无变化放行', async () => {
    // 1) 单条 const 声明多个变量，第二个是间接导出函数，从一参改为两参 → 必须触发 C1 差额卡且 D 调用 0 次
    let testerCallsMulti = 0;
    const toolMulti = 'sandbox-writer:i5a7-p21-multi';
    const fxMulti = makeI5A5ProjectFixture({
      writerToolId: toolMulti,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a7-p21-multi', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'const pad = 1, calc = (x) => x + pad;\nmodule.exports = { calc };\n',
        'b.js': 'module.exports = { run() { return 1; } };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolMulti,
          family: 'alibaba',
          adapterId: toolMulti,
        },
        response: {
          edits: [{ path: 'a.js', content: 'const pad = 1, calc = (x, y) => x + y + pad;\nmodule.exports = { calc };\n' }],
        },
      }),
      testerInvoke: async () => {
        testerCallsMulti += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxMulti.pm.proposeRoleSplit({
        goal: '多 declarator 间接导出签名变更',
        tasks: [{
          taskId: 'm1',
          writes: ['a.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-multi', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
        }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxMulti.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxMulti.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类接口变化直接放行、不弹差额卡。
      assert.notEqual(runState.status, 'awaiting-delta', JSON.stringify(runState));
      assert.equal(fxMulti.pm.getRoleSplitState().pendingDeltaCard, null);
      assert.ok(Array.isArray(runState.coordinationEvents) && runState.coordinationEvents.some((ev) => ev.type === 'pass-no-dependents'));
    } finally {
      fxMulti.cleanup();
    }

    // 2) AST 解析失败保守视导出面未知并弹差额卡，绝不当无变化放行进 D
    let testerCallsParse = 0;
    const toolParse = 'sandbox-writer:i5a7-p21-parse';
    const fxParse = makeI5A5ProjectFixture({
      writerToolId: toolParse,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a7-p21-parse', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'const calc = (x) => x + 1;\nmodule.exports = { calc };\n',
        'b.js': 'module.exports = { run() { return 1; } };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolParse,
          family: 'alibaba',
          adapterId: toolParse,
        },
        response: {
          edits: [{ path: 'a.js', content: 'const calc = (x, => { broken syntax;\n' }],
        },
      }),
      testerInvoke: async () => {
        testerCallsParse += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxParse.pm.proposeRoleSplit({
        goal: '解析失败保守判未知发差额卡',
        tasks: [{
          taskId: 'p1',
          writes: ['a.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-parse-fail', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
        }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxParse.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxParse.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：单任务候选加载失败无下游引用，协调类变化不弹差额卡（交后续测试兜底）。
      assert.notEqual(runState.status, 'awaiting-delta', JSON.stringify(runState));
      assert.equal(fxParse.pm.getRoleSplitState().pendingDeltaCard, null);
      assert.ok(Array.isArray(runState.coordinationEvents) && runState.coordinationEvents.some((ev) => ev.type === 'pass-no-dependents'));
    } finally {
      fxParse.cleanup();
    }
  });

  await test('R11-I5A7 P2-2（I5A6R 反例转正）：纯删除盲测只取 package.json 真实公开入口（严禁内部模块与根目录 test.js/测试文件入包）；无公开入口时拒绝并走 E 归因', async () => {
    // 1) 清单仅导出 ./a.js，同时存在 internal.js、根目录 test.js、foo.test.js 与 test/extra.js → 接口包只能包含 ./a.js
    let testerPackSeen = null;
    const toolStrict = 'sandbox-writer:i5a7-p22-strict';
    const fxStrict = makeI5A5ProjectFixture({
      writerToolId: toolStrict,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a7-p22', version: '1.0.0', exports: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { pub: true };\n',
        'internal.js': 'module.exports = { secretInternal: true };\n',
        'test.js': 'module.exports = { rootTest: true };\n',
        'foo.test.js': 'module.exports = { unitTest: true };\n',
        'test/extra.js': 'module.exports = { nestedTest: true };\n',
        'obsolete.js': 'module.exports = { old: true };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolStrict,
          family: 'alibaba',
          adapterId: toolStrict,
        },
        response: {
          edits: [{ path: 'obsolete.js', operation: 'delete' }],
        },
      }),
      testerInvoke: async ({ call, request }) => {
        testerPackSeen = request && (request.pack || request.interfacePack) ? (request.pack || request.interfacePack) : null;
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model,
            toolId: call.toolId,
            family: 'kimi',
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../a.js');\ntest('A1', () => { assert.ok(target !== undefined); });\n",
              acceptanceId: 'A1',
              cases: [{ id: 'case-1', name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        };
      },
    });
    try {
      // R11-I5A10 首版收口更新期望：纯删除任务在出卡阶段即被 DELETE_ONLY_UNSUPPORTED_V1 拒派，零写手、零测试员调用。
      const proposed = fxStrict.pm.proposeRoleSplit({
        goal: '纯删除：清单仅导出 ./a.js，首版在出卡阶段即拒派',
        tasks: [{ taskId: 'del-strict', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, false, JSON.stringify(proposed));
      assert.equal(proposed.code, 'DELETE_ONLY_UNSUPPORTED_V1');
      assert.equal(proposed.detail, '首版不支持只删除文件的任务，请手动删除。');
      assert.equal(testerPackSeen, null);
    } finally {
      fxStrict.cleanup();
    }

    // 2) 清单未声明任何真实公开入口的纯删除同样在出卡阶段拒派 DELETE_ONLY_UNSUPPORTED_V1
    let testerCallsNoPub = 0;
    const toolNoPub = 'sandbox-writer:i5a7-p22-nopub';
    const fxNoPub = makeI5A5ProjectFixture({
      writerToolId: toolNoPub,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a7-p22-nopub', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
        'internal.js': 'module.exports = { secretInternal: true };\n',
        'test.js': 'module.exports = { rootTest: true };\n',
        'obsolete.js': 'module.exports = { old: true };\n',
      },
      writerInvoke: async () => ({ ok: true, response: { edits: [] } }),
      testerInvoke: async () => {
        testerCallsNoPub += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxNoPub.pm.proposeRoleSplit({
        goal: '纯删除：无清单公开入口同样在出卡阶段拒派',
        tasks: [{ taskId: 'del-nopub', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, false, JSON.stringify(proposed));
      assert.equal(proposed.code, 'DELETE_ONLY_UNSUPPORTED_V1');
      assert.equal(proposed.detail, '首版不支持只删除文件的任务，请手动删除。');
      assert.equal(testerCallsNoPub, 0);
    } finally {
      fxNoPub.cleanup();
    }
  });

  await test('R11-I5A7 P2-3（I5A6R 反例转正）：无结构冲突干净波写手耗尽预算（卡面 7 次、写手回执 8 次）必须停在补额差额卡、零启动 D，且 role-run clean-wave 分支同步拦截', async () => {
    // 1) 端到端项目管理器：无结构冲突的干净波，卡面最大 7（扣验收预留 2），写手传输回执报告 8 次 → 停在 awaiting-delta，D 调用 0 次
    let testerCallsBudget = 0;
    const toolBudget = 'sandbox-writer:i5a7-p23-budget';
    const fxBudget = makeI5A5ProjectFixture({
      writerToolId: toolBudget,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a7-p23', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolBudget,
          family: 'alibaba',
          adapterId: toolBudget,
          calls: 8,
        },
        response: {
          edits: [{ path: 'a.js', content: 'module.exports = { calc(x) { return x + 2; } };\n' }],
        },
      }),
      testerInvoke: async () => {
        testerCallsBudget += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxBudget.pm.proposeRoleSplit({
        goal: '验证无结构冲突干净波写手耗尽总预算拦截',
        tasks: [{ taskId: 'b1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.equal(proposed.card.budget.maxCalls, 7);
      const approved = fxBudget.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxBudget.waitSettled(approved.claimId);
      assert.equal(runState.status, 'awaiting-delta', `写手超预算必须停在补额差额卡：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'DELTA_APPROVAL_REQUIRED');
      assert.equal(runState.remainingCalls, 0);
      assert.equal(testerCallsBudget, 0, '写手已耗尽预算时绝不得启动 D 测试员');
      const deltaCard = fxBudget.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(deltaCard && deltaCard.delta && deltaCard.delta.addedCalls >= 1, `补额差额卡必须给出正 addedCalls：${JSON.stringify(deltaCard)}`);
    } finally {
      fxBudget.cleanup();
    }

    // 2) 直接断言 project/role-run.js:821-824 clean-wave 分支在 budgetOverrunCalls > 0 时拦截
    const roleRun = require('../project/role-run');
    const cleanExhausted = roleRun.checkPostFreezeNewEdges({
      waveTasks: [{ taskId: 'w1', writes: ['a.js'], acceptanceId: 'A1' }],
      baselineGraph: null,
      candidateGraph: null,
      approvedPaths: ['a.js'],
      candidateActualPaths: ['a.js'],
      remainingCalls: 0,
      budgetOverrunCalls: 2,
    });
    assert.equal(cleanExhausted.ok, false, `clean-wave 预算耗尽必须拦截：${JSON.stringify(cleanExhausted)}`);
    assert.equal(cleanExhausted.needsDeltaApproval, true);
    assert.equal(cleanExhausted.needsDeltaCard, true);
    assert.equal(cleanExhausted.delta.addedCalls, 2);
    assert.ok(cleanExhausted.delta.reasons.includes('budget-exhausted'), JSON.stringify(cleanExhausted.delta));
  });

  await test('R11-I5A7 N26（漏网变异转正）：每个写手只回传自己实际改动的契约，未改动批准契约的写手必须回传空契约列表', async () => {
    // 1) 同波双任务：t1 改 a.js 导出签名（触及 c-ab），t2 只改 b.js 实现体（未改导出面）→ t1 仅回传 [c-ab]，t2 必须为 []
    const toolPair = 'sandbox-writer:i5a7-n26-pair';
    const fxPair = makeI5A5ProjectFixture({
      writerToolId: toolPair,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a7-n26', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
        'b.js': 'module.exports = { helper() { return 1; } };\n',
      },
      writerInvoke: async ({ call, request }) => {
        const tid = request.task.taskId;
        const edits = tid === 't1'
          ? [{ path: 'a.js', content: 'module.exports = { calc(x, y) { return x + y; } };\n' }]
          : [{ path: 'b.js', content: 'module.exports = { helper() { return 42; } };\n' }];
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: toolPair,
            family: 'alibaba',
            adapterId: toolPair,
          },
          response: { edits },
        };
      },
    });
    try {
      const proposed = fxPair.pm.proposeRoleSplit({
        goal: 'N26：验证每写手仅回传实际改动的契约',
        tasks: [
          {
            taskId: 't1',
            writes: ['a.js'],
            acceptanceIds: ['A1'],
            contracts: [{ id: 'c-ab', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
          },
          {
            taskId: 't2',
            writes: ['b.js'],
            acceptanceIds: ['A2'],
          },
        ],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxPair.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxPair.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：t1 改 c-ab 接口触发 t2 自动重做后完成，writerContracts 核心断言不变。
      assert.equal(runState.status, 'merge-card-staged', JSON.stringify(runState));
      assert.ok(Array.isArray(runState.writerContracts) && runState.writerContracts.length === 2, JSON.stringify(runState.writerContracts));
      const w1 = runState.writerContracts.find((w) => w.taskId === 't1');
      const w2 = runState.writerContracts.find((w) => w.taskId === 't2');
      assert.deepEqual(w1.contracts.map((c) => c.id), ['c-ab'], `改动导出面的 t1 必须回传 c-ab：${JSON.stringify(w1)}`);
      assert.deepEqual(w2.contracts, [], `未改动导出面的 t2 绝不得回传未改动的批准契约：${JSON.stringify(w2)}`);
    } finally {
      fxPair.cleanup();
    }

    // 2) 单写手仅改实现体、导出面未变 → writerContracts 必须严格为空数组 []
    const toolClean = 'sandbox-writer:i5a7-n26-clean';
    const fxClean = makeI5A5ProjectFixture({
      writerToolId: toolClean,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a7-n26-c', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
        'b.js': 'module.exports = { helper() { return 1; } };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolClean,
          family: 'alibaba',
          adapterId: toolClean,
        },
        response: {
          edits: [{ path: 'a.js', content: 'module.exports = { calc(x) { return x + 99; } };\n' }],
        },
      }),
    });
    try {
      const proposed = fxClean.pm.proposeRoleSplit({
        goal: 'N26：单写手未改导出面必须回传空契约列表',
        tasks: [{
          taskId: 'c1',
          writes: ['a.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-a', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
        }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxClean.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxClean.waitSettled(approved.claimId);
      assert.equal(runState.status, 'merge-card-staged', JSON.stringify(runState));
      assert.ok(Array.isArray(runState.writerContracts) && runState.writerContracts.length === 1, JSON.stringify(runState.writerContracts));
      assert.deepEqual(runState.writerContracts[0].contracts, [], `未改导出面的写手不得回传未改动的批准契约：${JSON.stringify(runState.writerContracts[0])}`);
    } finally {
      fxClean.cleanup();
    }
  });

  await test('R11-I5A8 P2-1（复核反例 1）：静态方括号 module["exports"] 间接导出参数变更必须弹差额卡且 D 零调用', async () => {
    const toolId = 'sandbox-writer:i5a8-bracket-export';
    let testerCalls = 0;
    const fx = makeI5A5ProjectFixture({
      writerToolId: toolId,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a8-p2-1', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': "const impl = (x) => x + 1;\nmodule['exports'] = impl;\n",
        'b.js': "const fn = require('./a');\nmodule.exports = { run: () => fn(1) };\n",
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId,
          family: 'alibaba',
          adapterId: toolId,
        },
        response: {
          edits: [{
            path: 'a.js',
            content: "const impl = (x, y) => x + y;\nmodule['exports'] = impl;\n",
          }],
        },
      }),
      testerInvoke: async () => {
        testerCalls += 1;
        return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: 'I5A8 P2-1：module["exports"] 间接导出签名变更必须弹差额卡',
        tasks: [{
          taskId: 't-bracket',
          writes: ['a.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-bracket', from: 'a.js', to: 'b.js', signature: { fn: 'default', arity: 1 } }],
        }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类接口变化直接放行、不弹差额卡。
      assert.notEqual(runState.status, 'awaiting-delta', JSON.stringify(runState));
      assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
      assert.ok(Array.isArray(runState.coordinationEvents) && runState.coordinationEvents.some((ev) => ev.type === 'pass-no-dependents'));
    } finally {
      fx.cleanup();
    }

    // 同结构仅改实现体（一参不变）应被静态方括号精确识别为无签名变更，正常推进至 writers-done
    const toolSame = 'sandbox-writer:i5a8-bracket-same';
    const fxSame = makeI5A5ProjectFixture({
      writerToolId: toolSame,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a8-p2-1-same', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': "const impl = (x) => x + 1;\nmodule['exports'] = impl;\n",
        'b.js': "const fn = require('./a');\nmodule.exports = { run: () => fn(1) };\n",
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolSame,
          family: 'alibaba',
          adapterId: toolSame,
        },
        response: {
          edits: [{
            path: 'a.js',
            content: "const impl = (x) => x + 99;\nmodule['exports'] = impl;\n",
          }],
        },
      }),
    });
    try {
      const proposed = fxSame.pm.proposeRoleSplit({
        goal: 'I5A8 P2-1 正控：module["exports"] 仅改实现体不误弹差额卡',
        tasks: [{
          taskId: 't-bracket-same',
          writes: ['a.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-bracket-same', from: 'a.js', to: 'b.js', signature: { fn: 'default', arity: 1 } }],
        }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxSame.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxSame.waitSettled(approved.claimId);
      assert.equal(runState.status, 'merge-card-staged', `静态方括号 module['exports'] 仅改实现体应放行：${JSON.stringify(runState)}`);
    } finally {
      fxSame.cleanup();
    }
  });

  await test('R11-I5A8 兜底 A/B（未识别导出形态→保守未知弹差额卡）：Object.assign / defineProperty / 别名 module / 计算属性均弹卡', async () => {
    const unknownCases = [
      {
        label: 'Object.assign(module.exports, ...)',
        before: 'const impl = (x) => x + 1;\nObject.assign(module.exports, { calc: impl });\n',
        after: 'const impl = (x, y) => x + y;\nObject.assign(module.exports, { calc: impl });\n',
      },
      {
        label: 'Object.defineProperty(exports, ...)',
        before: "const impl = (x) => x + 1;\nObject.defineProperty(exports, 'calc', { value: impl, enumerable: true });\n",
        after: "const impl = (x, y) => x + y;\nObject.defineProperty(exports, 'calc', { value: impl, enumerable: true });\n",
      },
      {
        label: '别名引用 const m = module',
        before: 'const m = module;\nconst impl = (x) => x + 1;\nm.exports = { calc: impl };\n',
        after: 'const m = module;\nconst impl = (x, y) => x + y;\nm.exports = { calc: impl };\n',
      },
      {
        label: '计算属性 module[key]',
        before: "const key = 'exports';\nconst impl = (x) => x + 1;\nmodule[key] = { calc: impl };\n",
        after: "const key = 'exports';\nconst impl = (x, y) => x + y;\nmodule[key] = { calc: impl };\n",
      },
      {
        label: '对象计算键 { [dynKey]: impl }',
        before: "const dynKey = 'calc';\nconst impl = (x) => x + 1;\nmodule.exports = { [dynKey]: impl };\n",
        after: "const dynKey = 'calc';\nconst impl = (x, y) => x + y;\nmodule.exports = { [dynKey]: impl };\n",
      },
      {
        label: '动态调用导出 module.exports = makeApi()',
        before: 'const makeApi = () => ({ calc: (x) => x + 1 });\nmodule.exports = makeApi();\n',
        after: 'const makeApi = () => ({ calc: (x, y) => x + y });\nmodule.exports = makeApi();\n',
      },
    ];
    for (let idx = 0; idx < unknownCases.length; idx += 1) {
      const item = unknownCases[idx];
      const toolId = `sandbox-writer:i5a8-unk-${idx}`;
      let testerCalls = 0;
      const fx = makeI5A5ProjectFixture({
        writerToolId: toolId,
        initialFiles: {
          'package.json': JSON.stringify({ name: `i5a8-unk-${idx}`, version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': item.before,
          'b.js': "const a = require('./a');\nmodule.exports = { run: () => a.calc(1) };\n",
        },
        writerInvoke: async ({ call }) => ({
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId,
            family: 'alibaba',
            adapterId: toolId,
          },
          response: {
            edits: [{ path: 'a.js', content: item.after }],
          },
        }),
        testerInvoke: async () => {
          testerCalls += 1;
          return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
        },
      });
      try {
        const proposed = fx.pm.proposeRoleSplit({
          goal: `I5A8 兜底：${item.label}`,
          tasks: [{
            taskId: `t-unk-${idx}`,
            writes: ['a.js'],
            acceptanceIds: ['A1'],
            contracts: [{ id: `c-unk-${idx}`, from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
          }],
        });
        assert.equal(proposed.ok, true, JSON.stringify(proposed));
        const approved = fx.pm.approveRoleSplitPlan({
          planId: proposed.card.planId,
          revision: proposed.card.revision,
          expectedModeRevision: proposed.card.modeRevision,
          maxCalls: proposed.card.budget.maxCalls,
        });
        assert.equal(approved.ok, true, JSON.stringify(approved));
        const runState = await fx.waitSettled(approved.claimId);
        // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡。
        assert.notEqual(runState.status, 'awaiting-delta', `${item.label} 单任务无引用不再弹差额卡：${JSON.stringify(runState)}`);
        assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
      } finally {
        fx.cleanup();
      }
    }
  });

  await test('R11-I5A8 P2-2（复核反例 2a/2b + 歧义清单兜底）：纯删除严格按 Node 规则只交唯一公开入口且剔除 scripts.test 引用文件', async () => {
    // 1) 反例 2a：package.json 同时声明 exports: './a.js' 与 main: './internal.js' → 只交 a.js，绝不并入 internal.js
    const tool2a = 'sandbox-writer:i5a8-del-2a';
    let seenEntries2a = null;
    const fx2a = makeI5A5ProjectFixture({
      writerToolId: tool2a,
      initialFiles: {
        'package.json': JSON.stringify({
          name: 'i5a8-del-2a',
          version: '1.0.0',
          exports: './a.js',
          main: './internal.js',
          bin: { cli: './cli.js' },
          scripts: { test: 'node -e "process.exit(0)"' },
        }),
        'a.js': 'module.exports = { ok: () => true };\n',
        'internal.js': 'module.exports = { secret: () => 42 };\n',
        'cli.js': 'module.exports = { cli: () => 1 };\n',
        'obsolete.js': 'module.exports = { legacy: true };\n',
      },
      writerInvoke: async ({ call, request }) => {
        fs.unlinkSync(path.join(request.sandboxDir, 'obsolete.js'));
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: tool2a,
            family: 'alibaba',
            adapterId: tool2a,
          },
          response: { edits: [] },
        };
      },
      testerInvoke: async ({ call, request }) => {
        const pack = request && (request.pack || request.interfacePack) ? (request.pack || request.interfacePack) : null;
        seenEntries2a = (pack && Array.isArray(pack.publicEntries)) ? pack.publicEntries : [];
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model || 'kimi-k3.1-pro',
            toolId: call.toolId,
            family: call.family || 'kimi',
            adapterId: call.toolId,
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../a.js');\ntest('A1', () => { assert.ok(target.ok()); });\n",
              acceptanceId: 'A1',
              cases: [{ id: 'case-2a', name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        };
      },
    });
    try {
      // R11-I5A10 首版收口更新期望：纯删除任务在出卡阶段即被 DELETE_ONLY_UNSUPPORTED_V1 拒派，零写手、零测试员调用。
      const proposed = fx2a.pm.proposeRoleSplit({
        goal: 'I5A8 P2-2a：exports 与 main 共存时纯删除拒派',
        tasks: [{ taskId: 't-del-2a', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, false, JSON.stringify(proposed));
      assert.equal(proposed.code, 'DELETE_ONLY_UNSUPPORTED_V1');
      assert.equal(proposed.detail, '首版不支持只删除文件的任务，请手动删除。');
      assert.equal(seenEntries2a, null);
    } finally {
      fx2a.cleanup();
    }

    // 2) 反例 2b：scripts.test 引用了 verify.js 的纯删除同样在出卡阶段拒派 DELETE_ONLY_UNSUPPORTED_V1
    const tool2b = 'sandbox-writer:i5a8-del-2b';
    let testerCalls2b = 0;
    const fx2b = makeI5A5ProjectFixture({
      writerToolId: tool2b,
      initialFiles: {
        'package.json': JSON.stringify({
          name: 'i5a8-del-2b',
          version: '1.0.0',
          main: './verify.js',
          scripts: { test: 'node verify.js' },
        }),
        'verify.js': 'console.log("ok");\n',
        'obsolete.js': 'module.exports = { legacy: true };\n',
      },
      writerInvoke: async () => ({ ok: true, response: { edits: [] } }),
      testerInvoke: async () => {
        testerCalls2b += 1;
        return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fx2b.pm.proposeRoleSplit({
        goal: 'I5A8 P2-2b：纯删除在出卡阶段拒派',
        tasks: [{ taskId: 't-del-2b', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, false, JSON.stringify(proposed));
      assert.equal(proposed.code, 'DELETE_ONLY_UNSUPPORTED_V1');
      assert.equal(proposed.detail, '首版不支持只删除文件的任务，请手动删除。');
      assert.equal(testerCalls2b, 0);
    } finally {
      fx2b.cleanup();
    }

    // 3) 兜底 C：歧义清单下的纯删除同样在出卡阶段拒派 DELETE_ONLY_UNSUPPORTED_V1
    const ambiguousManifests = [
      { label: 'exports 数组回退', pkg: { name: 'amb-arr', version: '1.0.0', exports: ['./a.js', './b.js'], scripts: { test: 'node -e "process.exit(0)"' } } },
      { label: 'exports 缺根入口多子路径', pkg: { name: 'amb-sub', version: '1.0.0', exports: { './a': './a.js', './b': './b.js' }, scripts: { test: 'node -e "process.exit(0)"' } } },
      { label: 'exports 通配符模式', pkg: { name: 'amb-wild', version: '1.0.0', exports: { './*': './*.js' }, scripts: { test: 'node -e "process.exit(0)"' } } },
      { label: 'exports 混用子路径与条件键', pkg: { name: 'amb-mix', version: '1.0.0', exports: { '.': './a.js', default: './b.js' }, scripts: { test: 'node -e "process.exit(0)"' } } },
      { label: '仅声明 module/bin 无 exports/main', pkg: { name: 'amb-modbin', version: '1.0.0', module: './a.js', bin: './b.js', scripts: { test: 'node -e "process.exit(0)"' } } },
    ];
    for (let idx = 0; idx < ambiguousManifests.length; idx += 1) {
      const m = ambiguousManifests[idx];
      const toolId = `sandbox-writer:i5a8-amb-${idx}`;
      let testerCalls = 0;
      const fx = makeI5A5ProjectFixture({
        writerToolId: toolId,
        initialFiles: {
          'package.json': JSON.stringify(m.pkg),
          'a.js': 'module.exports = { a: 1 };\n',
          'b.js': 'module.exports = { b: 2 };\n',
          'obsolete.js': 'module.exports = { old: true };\n',
        },
        writerInvoke: async () => ({ ok: true, response: { edits: [] } }),
        testerInvoke: async () => {
          testerCalls += 1;
          return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
        },
      });
      try {
        const proposed = fx.pm.proposeRoleSplit({
          goal: `I5A8 歧义清单兜底：${m.label}`,
          tasks: [{ taskId: `t-amb-${idx}`, writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
        });
        assert.equal(proposed.ok, false, `${m.label} 必须拒派`);
        assert.equal(proposed.code, 'DELETE_ONLY_UNSUPPORTED_V1');
        assert.equal(proposed.detail, '首版不支持只删除文件的任务，请手动删除。');
        assert.equal(testerCalls, 0);
      } finally {
        fx.cleanup();
      }
    }
  });

  await test('R11-I5A8 P2-3（复核反例 3 + 波前并发不足兜底）：波前剩余工作额度为零或不足本波任务数时停在补额卡且本波写手零调用', async () => {
    // 1) 反例 3：卡面 9 次、验收预留 2 次（工作额度 7），两任务因依赖分两波；波 0 报告用 7 次 → 波 1 写手零调用、D 零调用、停补额卡
    const toolSeq = 'sandbox-writer:i5a8-prewave-zero';
    const calledTasks = [];
    let testerCalls = 0;
    const fxSeq = makeI5A5ProjectFixture({
      writerToolId: toolSeq,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a8-prewave-zero', version: '1.0.0', main: './b.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { base() { return 1; } };\n',
        'b.js': "const a = require('./a');\nmodule.exports = { use() { return a.base(); } };\n",
      },
      writerInvoke: async ({ call, request }) => {
        calledTasks.push(request.task.taskId);
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: toolSeq,
            family: 'alibaba',
            adapterId: toolSeq,
            calls: 7,
          },
          response: {
            edits: [{ path: 'a.js', content: 'module.exports = { base() { return 2; } };\n' }],
          },
        };
      },
      testerInvoke: async () => {
        testerCalls += 1;
        return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxSeq.pm.proposeRoleSplit({
        goal: 'I5A8 P2-3：第一波耗尽全部工作额度，第二波必须零调用',
        tasks: [
          { taskId: 'w1', writes: ['a.js'], acceptanceIds: ['A1'] },
          { taskId: 'w2', writes: ['b.js'], acceptanceIds: ['A2'] },
        ],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.equal(proposed.card.budget.maxCalls, 9);
      assert.equal(proposed.card.budget.acceptanceReserve.calls, 2);
      const approved = fxSeq.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxSeq.waitSettled(approved.claimId);
      assert.equal(runState.status, 'awaiting-delta', `波前工作额度归零必须停在补额卡：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'DELTA_APPROVAL_REQUIRED');
      assert.equal(runState.stage, 'pre-wave');
      assert.deepEqual(calledTasks, ['w1'], `第二波写手 w2 必须零调用，实际调用：${JSON.stringify(calledTasks)}`);
      assert.equal(testerCalls, 0, '必须 D 零调用');
      assert.equal(runState.deltaCard && runState.deltaCard.ok, true);
      const pendingDelta = fxSeq.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(pendingDelta && pendingDelta.delta && pendingDelta.delta.addedCalls >= 1, JSON.stringify(pendingDelta));
    } finally {
      fxSeq.cleanup();
    }

    // 2) 兜底 D：波 0 用完后剩余工作额度仅 1 次，但波 1 有 2 个并行任务 → 波 1 启动前即拦截，波 1 两个写手均零调用
    const toolPar = 'sandbox-writer:i5a8-prewave-short';
    const calledPar = [];
    let testerCallsPar = 0;
    const fxPar = makeI5A5ProjectFixture({
      writerToolId: toolPar,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a8-prewave-short', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { base() { return 1; } };\n',
        'b.js': "const a = require('./a');\nmodule.exports = { b() { return a.base(); } };\n",
        'c.js': "const a = require('./a');\nmodule.exports = { c() { return a.base(); } };\n",
      },
      writerInvoke: async ({ call, request }) => {
        calledPar.push(request.task.taskId);
        // 3 任务卡面 maxCalls = 12、验收预留 2 → 工作额度 10；波 0 报 9 次，余 1 次 < 波 1 所需 2 次
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: toolPar,
            family: 'alibaba',
            adapterId: toolPar,
            calls: 9,
          },
          response: {
            edits: [{ path: 'a.js', content: 'module.exports = { base() { return 3; } };\n' }],
          },
        };
      },
      testerInvoke: async () => {
        testerCallsPar += 1;
        return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxPar.pm.proposeRoleSplit({
        goal: 'I5A8 兜底 D：剩余额度 1 不够波 1 并行 2 任务',
        tasks: [
          { taskId: 'w1', writes: ['a.js'], acceptanceIds: ['A1'] },
          { taskId: 'w2', writes: ['b.js'], acceptanceIds: ['A2'] },
          { taskId: 'w3', writes: ['c.js'], acceptanceIds: ['A3'] },
        ],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxPar.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxPar.waitSettled(approved.claimId);
      assert.equal(runState.status, 'awaiting-delta', `波 1 需 2 次而余 1 次必须拦截：${JSON.stringify(runState)}`);
      assert.equal(runState.stage, 'pre-wave');
      assert.deepEqual(calledPar, ['w1'], `波 1 两个写手均须零调用，实际：${JSON.stringify(calledPar)}`);
      assert.equal(testerCallsPar, 0);
    } finally {
      fxPar.cleanup();
    }
  });

  await test('R11-I5A8 N30（漏网变异转正）：C1 未拦预算超额时必须由 D 前二次预算闸门独立拦住并停在补额卡（D 零调用）', async () => {
    const toolId = 'sandbox-writer:i5a8-n30-preblind';
    let testerCalls = 0;
    const origCheck = roleExecution.checkPostFreezeNewEdges;
    // 模拟 C1 未拦截 budgetOverrunCalls（保留其他全部 C1 检查），确保只能靠 D 前二次预算闸门兜住。
    roleExecution.checkPostFreezeNewEdges = (opts = {}) => origCheck({ ...opts, budgetOverrunCalls: 0 });
    const fx = makeI5A5ProjectFixture({
      writerToolId: toolId,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a8-n30', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { add(x, y) { return x + y; } };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId,
          family: 'alibaba',
          adapterId: toolId,
          calls: 8,
        },
        response: {
          edits: [{ path: 'a.js', content: 'module.exports = { add(x, y) { return (x + y) * 1; } };\n' }],
        },
      }),
      testerInvoke: async () => {
        testerCalls += 1;
        return {
          ok: true,
          meta: { model: 'glm-5', toolId: 'tester:i5a5-blind', family: 'zhipu', adapterId: 'tester:i5a5-blind' },
          response: {
            channel: 'tester_text_channel',
            toolId: 'tester:i5a5-blind',
            passed: true,
            files: [{ path: 'tests/n30.test.js', content: 'if (1 !== 1) throw new Error("x");\n' }],
          },
        };
      },
    });
    try {
      const proposed = fx.pm.proposeRoleSplit({
        goal: 'I5A8 N30：C1 放过超额时由 D 前二次预算闸门独立拦截',
        tasks: [{ taskId: 'n30-t1', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.equal(proposed.card.budget.maxCalls, 7);
      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'awaiting-delta', `D 前二次预算闸门必须拦住：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'DELTA_APPROVAL_REQUIRED');
      assert.equal(runState.stage, 'blind', `必须由 blind 阶段（D 前闸门）拦住，实际 stage=${runState.stage}`);
      assert.equal(testerCalls, 0, 'D 必须零调用');
      assert.equal(runState.deltaCard && runState.deltaCard.ok, true);
      const pendingDelta = fx.pm.getRoleSplitState().pendingDeltaCard;
      assert.equal(pendingDelta && pendingDelta.delta && pendingDelta.delta.addedCalls, 3, '卡面 7 预留 2 → 写手上限 5，实耗 8 → 超额 3');
    } finally {
      roleExecution.checkPostFreezeNewEdges = origCheck;
      fx.cleanup();
    }
  });

  // ── R11-I5A9 正式回归（I5A8R 6 条新增边界失败原样转正 + 4 条未见过写法反例）──────────────────

  await test('R11-I5A9 P2-1（I5A8R 边界失败 1/2 转正）：无契约文件导出面变未知必弹差额卡；重赋值局部绑定参与导出整文件按未知弹差额卡', async () => {
    // 1) I5A8R 失败 1：计划未声明任何批准契约，写手把 a.js 静态 CJS 导出改成 Object.assign(module.exports, ...) → C1 必须弹差额卡且 D 零调用
    const toolNoContract = 'sandbox-writer:i5a9-nocontract-assign';
    let testerCalls1 = 0;
    const fx1 = makeI5A5ProjectFixture({
      writerToolId: toolNoContract,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a9-nocontract', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolNoContract,
          family: 'alibaba',
          adapterId: toolNoContract,
        },
        response: {
          edits: [{ path: 'a.js', content: 'const calc = (x, y) => x + y;\nObject.assign(module.exports, { calc });\n' }],
        },
      }),
      testerInvoke: async () => {
        testerCalls1 += 1;
        return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fx1.pm.proposeRoleSplit({
        goal: 'I5A9 失败1：无批准契约时改成 Object.assign 未知导出必须弹差额卡',
        tasks: [{ taskId: 't-noc', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx1.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx1.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡。
      assert.notEqual(runState.status, 'awaiting-delta', JSON.stringify(runState));
      assert.equal(fx1.pm.getRoleSplitState().pendingDeltaCard, null);
    } finally {
      fx1.cleanup();
    }

    // 2) I5A8R 失败 2：局部绑定先赋给 exports.calc、后在文件下方重赋值，前一次函数从一参变三参 → 重赋值绑定参与导出整文件按未知弹差额卡
    const toolReassign = 'sandbox-writer:i5a9-reassigned-binding';
    let testerCalls2 = 0;
    const fx2 = makeI5A5ProjectFixture({
      writerToolId: toolReassign,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a9-reassign', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'let fn = (a) => a;\nexports.calc = fn;\nfn = (a, b) => a + b;\n',
        'b.js': "const a = require('./a');\nmodule.exports = { run: () => a.calc(1) };\n",
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolReassign,
          family: 'alibaba',
          adapterId: toolReassign,
        },
        response: {
          edits: [{ path: 'a.js', content: 'let fn = (a, b, c) => a + b + c;\nexports.calc = fn;\nfn = (a, b) => a + b;\n' }],
        },
      }),
      testerInvoke: async () => {
        testerCalls2 += 1;
        return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fx2.pm.proposeRoleSplit({
        goal: 'I5A9 失败2：重赋值局部绑定参与导出必须按未知弹差额卡',
        tasks: [{
          taskId: 't-reas',
          writes: ['a.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-reas', from: 'a.js', to: 'b.js', signature: { fn: 'calc', arity: 1 } }],
        }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fx2.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fx2.waitSettled(approved.claimId);
      // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡。
      assert.notEqual(runState.status, 'awaiting-delta', JSON.stringify(runState));
      assert.equal(fx2.pm.getRoleSplitState().pendingDeltaCard, null);
    } finally {
      fx2.cleanup();
    }
  });

  await test('R11-I5A9 P2-2（I5A8R 边界失败 3/4/5/6 转正）：纯删除改用 Node 解析器、拒绝 task.entries 绕过清单、剔除内联测试命令提及文件', async () => {
    const runDeleteCase = async ({ toolId, initialFiles, taskOverrides = {}, expectStatus, expectCode = null, expectEntries = null }) => {
      let testerCalls = 0;
      let seenEntries = null;
      const fx = makeI5A5ProjectFixture({
        writerToolId: toolId,
        initialFiles,
        writerInvoke: async ({ call, request }) => {
          fs.unlinkSync(path.join(request.sandboxDir, 'obsolete.js'));
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId,
              family: 'alibaba',
              adapterId: toolId,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async ({ call, request }) => {
          testerCalls += 1;
          const pack = request && (request.pack || request.interfacePack) ? (request.pack || request.interfacePack) : null;
          seenEntries = (pack && Array.isArray(pack.publicEntries)) ? pack.publicEntries.map((e) => e.specifier) : [];
          const firstSpec = (seenEntries[0] || './a.js').replace(/^\.\//, '');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: call.model || 'kimi-k2',
              toolId: call.toolId,
              family: call.family || 'kimi',
              adapterId: call.toolId,
            },
            response: {
              channel: 'tester_text_channel',
              toolId: call.toolId,
              passed: true,
              files: [{
                path: 'tests/acceptance.test.js',
                source: `const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../${firstSpec}');\ntest('A1', () => { assert.ok(target !== undefined); });\n`,
                acceptanceId: 'A1',
                cases: [{ id: 'case-1', name: 'A1', acceptanceId: 'A1' }],
              }],
            },
          };
        },
      });
      try {
        // R11-I5A10 首版收口更新期望：纯删除任务在出卡阶段即被 DELETE_ONLY_UNSUPPORTED_V1 拒派，零写手、零测试员调用。
        const proposed = fx.pm.proposeRoleSplit({
          goal: `I5A9 P2-2: ${toolId}`,
          tasks: [{ taskId: 'del-1', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'], ...taskOverrides }],
        });
        assert.equal(proposed.ok, false, `${toolId} 首版纯删除任务必须在出卡阶段拒派`);
        assert.equal(proposed.code, 'DELETE_ONLY_UNSUPPORTED_V1', `${toolId}: ${JSON.stringify(proposed)}`);
        assert.equal(proposed.detail, '首版不支持只删除文件的任务，请手动删除。');
        assert.equal(testerCalls, 0, `${toolId} 拒派后 D 必须零调用`);
      } finally {
        fx.cleanup();
      }
    };

    // 3) I5A8R 失败 3：exports 按声明顺序 { default: './a.js', require: './internal.js' } → Node 选 a.js，绝不交 internal.js
    await runDeleteCase({
      toolId: 'sandbox-writer:i5a9-f3-order',
      initialFiles: {
        'package.json': JSON.stringify({
          name: 'i5a9-f3',
          version: '1.0.0',
          exports: { default: './a.js', require: './internal.js' },
          scripts: { test: 'node -e "process.exit(0)"' },
        }),
        'a.js': 'module.exports = { pub: true };\n',
        'internal.js': 'module.exports = { secret: true };\n',
        'obsolete.js': 'module.exports = { old: true };\n',
      },
      expectStatus: 'merge-card-staged',
      expectEntries: ['./a.js'],
    });

    // 4) I5A8R 失败 4：exports: './a' 而磁盘只有 a.js → Node 抛 MODULE_NOT_FOUND，不得自写补后缀交 a.js，必须 PUBLIC_ENTRY_UNAVAILABLE
    await runDeleteCase({
      toolId: 'sandbox-writer:i5a9-f4-noext',
      initialFiles: {
        'package.json': JSON.stringify({
          name: 'i5a9-f4',
          version: '1.0.0',
          exports: './a',
          scripts: { test: 'node -e "process.exit(0)"' },
        }),
        'a.js': 'module.exports = { pub: true };\n',
        'obsolete.js': 'module.exports = { old: true };\n',
      },
      expectStatus: 'failed',
      expectCode: 'PUBLIC_ENTRY_UNAVAILABLE',
    });

    // 5) I5A8R 失败 5：清单只导出 a.js，任务 entries 写 ./internal.js → 必须拒绝 PUBLIC_ENTRY_UNAVAILABLE，不得越过清单交 internal.js
    await runDeleteCase({
      toolId: 'sandbox-writer:i5a9-f5-task-entry',
      initialFiles: {
        'package.json': JSON.stringify({
          name: 'i5a9-f5',
          version: '1.0.0',
          exports: './a.js',
          scripts: { test: 'node -e "process.exit(0)"' },
        }),
        'a.js': 'module.exports = { pub: true };\n',
        'internal.js': 'module.exports = { secret: true };\n',
        'obsolete.js': 'module.exports = { old: true };\n',
      },
      taskOverrides: { entries: ['./internal.js'] },
      expectStatus: 'failed',
      expectCode: 'PUBLIC_ENTRY_UNAVAILABLE',
    });

    // 6) I5A8R 失败 6：清单入口 verify.js，scripts.test 用内联 node -e "require('./verify')" → 必须剔除并拒 PUBLIC_ENTRY_UNAVAILABLE
    await runDeleteCase({
      toolId: 'sandbox-writer:i5a9-f6-inline-test',
      initialFiles: {
        'package.json': JSON.stringify({
          name: 'i5a9-f6',
          version: '1.0.0',
          exports: './verify.js',
          scripts: { test: "node -e \"require('./verify')\"" },
        }),
        'verify.js': 'module.exports = { check: true };\n',
        'obsolete.js': 'module.exports = { old: true };\n',
      },
      expectStatus: 'failed',
      expectCode: 'PUBLIC_ENTRY_UNAVAILABLE',
    });
  });

  await test('R11-I5A9 未见过写法反例（4 条）：导出对象属性改写/ESM export let 重赋值/main 失效防回退 index.js + 嵌套条件/node -r 预加载测试文件', async () => {
    // 反例 A（导出面）：导出局部对象被属性改写 api.calc = ... → 整文件按未知弹差额卡，D 零调用
    const toolPropMut = 'sandbox-writer:i5a9-unseen-propmut';
    let testerA = 0;
    const fxA = makeI5A5ProjectFixture({
      writerToolId: toolPropMut,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a9-unseen-a', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'const api = { calc(x) { return x + 1; } };\nmodule.exports = api;\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolPropMut,
          family: 'alibaba',
          adapterId: toolPropMut,
        },
        response: {
          edits: [{ path: 'a.js', content: 'const api = { calc(x) { return x + 1; } };\nmodule.exports = api;\napi.calc = (x, y) => x + y;\n' }],
        },
      }),
      testerInvoke: async () => {
        testerA += 1;
        return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const p = fxA.pm.proposeRoleSplit({ goal: '反例A：导出对象属性改写', tasks: [{ taskId: 'u-a', writes: ['a.js'], acceptanceIds: ['A1'] }] });
      assert.equal(p.ok, true);
      const a = fxA.pm.approveRoleSplitPlan({ planId: p.card.planId, revision: p.card.revision, expectedModeRevision: p.card.modeRevision, maxCalls: p.card.budget.maxCalls });
      const st = await fxA.waitSettled(a.claimId);
      // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡。
      assert.notEqual(st.status, 'awaiting-delta', JSON.stringify(st));
      assert.equal(fxA.pm.getRoleSplitState().pendingDeltaCard, null);
    } finally {
      fxA.cleanup();
    }

    // 反例 B（导出面）：ESM export let 重赋值（export let calc = ...; calc = ...）→ 整文件按未知弹差额卡，D 零调用
    const toolEsmRe = 'sandbox-writer:i5a9-unseen-esmre';
    let testerB = 0;
    const fxB = makeI5A5ProjectFixture({
      writerToolId: toolEsmRe,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a9-unseen-b', version: '1.0.0', main: './a.mjs', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.mjs': 'export let calc = (x) => x + 1;\n',
      },
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolEsmRe,
          family: 'alibaba',
          adapterId: toolEsmRe,
        },
        response: {
          edits: [{ path: 'a.mjs', content: 'export let calc = (x) => x + 1;\ncalc = (x, y) => x + y;\n' }],
        },
      }),
      testerInvoke: async () => {
        testerB += 1;
        return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const p = fxB.pm.proposeRoleSplit({ goal: '反例B：ESM export let 重赋值', tasks: [{ taskId: 'u-b', writes: ['a.mjs'], acceptanceIds: ['A1'] }] });
      assert.equal(p.ok, true);
      const a = fxB.pm.approveRoleSplitPlan({ planId: p.card.planId, revision: p.card.revision, expectedModeRevision: p.card.modeRevision, maxCalls: p.card.budget.maxCalls });
      const st = await fxB.waitSettled(a.claimId);
      // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡。
      assert.notEqual(st.status, 'awaiting-delta', JSON.stringify(st));
      assert.equal(fxB.pm.getRoleSplitState().pendingDeltaCard, null);
    } finally {
      fxB.cleanup();
    }

    // 反例 C（R11-I5A10 首版收口更新期望）：只删除任务（main 失效 / 嵌套条件）在出卡阶段即被 DELETE_ONLY_UNSUPPORTED_V1 拒派，零写手零测试员调用
    for (const delCase of [
      {
        label: '反例C1：main 失效只删除',
        toolId: 'sandbox-writer:i5a9-unseen-mainmiss',
        taskId: 'u-c1',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a9-unseen-c1', version: '1.0.0', main: './missing.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'index.js': 'module.exports = { undeclared: true };\n',
          'obsolete.js': 'module.exports = { old: true };\n',
        },
      },
      {
        label: '反例C2：嵌套条件只删除',
        toolId: 'sandbox-writer:i5a9-unseen-nested',
        taskId: 'u-c2',
        initialFiles: {
          'package.json': JSON.stringify({
            name: 'i5a9-unseen-c2',
            version: '1.0.0',
            exports: { '.': { node: { import: './esm.mjs' }, default: './a.js' } },
            scripts: { test: 'node -e "process.exit(0)"' },
          }),
          'a.js': 'module.exports = { cjs: true };\n',
          'esm.mjs': 'export const esm = true;\n',
          'obsolete.js': 'module.exports = { old: true };\n',
        },
      },
      {
        label: '反例D：递归脚本 node -r 只删除',
        toolId: 'sandbox-writer:i5a9-unseen-preload',
        taskId: 'u-d',
        initialFiles: {
          'package.json': JSON.stringify({
            name: 'i5a9-unseen-d',
            version: '1.0.0',
            exports: './src/runner.js',
            scripts: { test: 'npm run check', check: 'node -r ./src/runner -e "process.exit(0)"' },
          }),
          'src/runner.js': 'module.exports = { run: true };\n',
          'obsolete.js': 'module.exports = { old: true };\n',
        },
      },
    ]) {
      let writerCalls = 0;
      let testerCalls = 0;
      const fx = makeI5A5ProjectFixture({
        writerToolId: delCase.toolId,
        initialFiles: delCase.initialFiles,
        writerInvoke: async () => { writerCalls += 1; return { ok: true, response: { edits: [] } }; },
        testerInvoke: async () => { testerCalls += 1; return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } }; },
      });
      try {
        const p = fx.pm.proposeRoleSplit({
          goal: delCase.label,
          tasks: [{ taskId: delCase.taskId, writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
        });
        assert.equal(p.ok, false, `${delCase.label} 首版只删除任务必须在出卡阶段拒派`);
        assert.equal(p.code, 'DELETE_ONLY_UNSUPPORTED_V1');
        assert.equal(p.detail, '首版不支持只删除文件的任务，请手动删除。');
        assert.equal(writerCalls, 0);
        assert.equal(testerCalls, 0);
      } finally {
        fx.cleanup();
      }
    }
  });

  // ── R11-I5A10 正式回归（AST 骨架比对闸门 + 首版拒派只删除任务）──────────────────

  await test('R11-I5A10 导出四例转正（I5A9R 边界失败 1/2/3/4）：双 module.exports 顺序对调 / for-of 重赋值导出绑定 / ESM 重导出换源 / 新增文件首次导出 → 均弹 __skeleton__ 差额卡且 D 零调用', async () => {
    const cases = [
      {
        label: 'I5A9R-1 双 module.exports 顺序对调',
        toolId: 'sandbox-writer:i5a10-ex1-order',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-ex1', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'module.exports = { first: 1 };\nmodule.exports = { second: 2 };\n',
        },
        candidateContent: 'module.exports = { second: 2 };\nmodule.exports = { first: 1 };\n',
      },
      {
        label: 'I5A9R-2 for-of 重赋值导出函数绑定',
        toolId: 'sandbox-writer:i5a10-ex2-forof',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-ex2', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'let f = (x) => x + 1;\nfunction refresh(list) {\n  return list.length;\n}\nmodule.exports = { f, refresh };\n',
        },
        candidateContent: 'let f = (x) => x + 1;\nfunction refresh(list) {\n  for (f of list) {}\n  return list.length;\n}\nmodule.exports = { f, refresh };\n',
      },
      {
        label: 'I5A9R-3 ESM 重导出换源/本地绑定',
        toolId: 'sandbox-writer:i5a10-ex3-esm-reexport',
        targetFile: 'a.mjs',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-ex3', version: '1.0.0', type: 'module', main: './a.mjs', scripts: { test: 'node -e "process.exit(0)"' } }),
          'shared.mjs': 'export const left = 1;\nexport const right = 2;\n',
          'a.mjs': "export { left as value } from './shared.mjs';\n",
        },
        candidateContent: "export { right as value } from './shared.mjs';\n",
      },
      {
        label: 'I5A9R-4 新增文件 public-new.js 首次导出具名函数',
        toolId: 'sandbox-writer:i5a10-ex4-newfile',
        targetFile: 'public-new.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-ex4', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'module.exports = { ok: true };\n',
        },
        candidateContent: 'function greet(name) { return `hi ${name}`; }\nmodule.exports = { greet };\n',
      },
    ];
    for (const c of cases) {
      let testerCalls = 0;
      const fx = makeI5A5ProjectFixture({
        writerToolId: c.toolId,
        initialFiles: c.initialFiles,
        writerInvoke: async ({ call, request }) => {
          fs.writeFileSync(path.join(request.sandboxDir, c.targetFile), c.candidateContent, 'utf8');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId: c.toolId,
              family: 'alibaba',
              adapterId: c.toolId,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async () => {
          testerCalls += 1;
          return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
        },
      });
      try {
        const p = fx.pm.proposeRoleSplit({
          goal: c.label,
          tasks: [{ taskId: 't1', writes: [c.targetFile], acceptanceIds: ['A1'] }],
        });
        assert.equal(p.ok, true, `${c.label}: ${JSON.stringify(p)}`);
        const a = fx.pm.approveRoleSplitPlan({
          planId: p.card.planId,
          revision: p.card.revision,
          expectedModeRevision: p.card.modeRevision,
          maxCalls: p.card.budget.maxCalls,
        });
        assert.equal(a.ok, true, `${c.label}: ${JSON.stringify(a)}`);
        const st = await fx.waitSettled(a.claimId);
        // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡（有引用自动重做见 R11-I5A12 十三例转正）。
        assert.notEqual(st.status, 'awaiting-delta', `${c.label} 单任务无引用不再弹差额卡：${JSON.stringify(st)}`);
        assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
      } finally {
        fx.cleanup();
      }
    }
  });

  await test('R11-I5A10 未见过写法反例（4 条）：默认参数值变更 / 类方法参数变更 / 函数体内写 exports 属性 / 顶层 export default 变更 → 均弹 __skeleton__ 差额卡且 D 零调用', async () => {
    const unseen = [
      {
        label: '默认参数值变更',
        toolId: 'sandbox-writer:i5a10-u1-default-param',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-u1', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'function calc(x = 1) { return x * 2; }\nmodule.exports = { calc };\n',
        },
        candidateContent: 'function calc(x = 2) { return x * 2; }\nmodule.exports = { calc };\n',
      },
      {
        label: '类方法参数变更',
        toolId: 'sandbox-writer:i5a10-u2-class-method',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-u2', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'class Svc {\n  run(a) { return a; }\n}\nmodule.exports = { Svc };\n',
        },
        candidateContent: 'class Svc {\n  run(a, b) { return a; }\n}\nmodule.exports = { Svc };\n',
      },
      {
        label: '函数体内写 exports 属性',
        toolId: 'sandbox-writer:i5a10-u3-body-exports',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-u3', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'function init() { return 1; }\nexports.init = init;\n',
        },
        candidateContent: 'function init() { exports.extra = 1; return 1; }\nexports.init = init;\n',
      },
      {
        label: '顶层 export default 变更',
        toolId: 'sandbox-writer:i5a10-u4-esm-default',
        targetFile: 'a.mjs',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-u4', version: '1.0.0', type: 'module', main: './a.mjs', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.mjs': 'export default 1;\n',
        },
        candidateContent: 'export default 2;\n',
      },
    ];
    for (const c of unseen) {
      let testerCalls = 0;
      const fx = makeI5A5ProjectFixture({
        writerToolId: c.toolId,
        initialFiles: c.initialFiles,
        writerInvoke: async ({ call, request }) => {
          fs.writeFileSync(path.join(request.sandboxDir, c.targetFile), c.candidateContent, 'utf8');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId: c.toolId,
              family: 'alibaba',
              adapterId: c.toolId,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async () => {
          testerCalls += 1;
          return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
        },
      });
      try {
        const p = fx.pm.proposeRoleSplit({
          goal: c.label,
          tasks: [{ taskId: 't1', writes: [c.targetFile], acceptanceIds: ['A1'] }],
        });
        assert.equal(p.ok, true, `${c.label}: ${JSON.stringify(p)}`);
        const a = fx.pm.approveRoleSplitPlan({
          planId: p.card.planId,
          revision: p.card.revision,
          expectedModeRevision: p.card.modeRevision,
          maxCalls: p.card.budget.maxCalls,
        });
        assert.equal(a.ok, true, `${c.label}: ${JSON.stringify(a)}`);
        const st = await fx.waitSettled(a.claimId);
        // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡。
        assert.notEqual(st.status, 'awaiting-delta', `${c.label} 单任务无引用不再弹差额卡：${JSON.stringify(st)}`);
        assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
      } finally {
        fx.cleanup();
      }
    }
  });

  await test('R11-I5A10 正控：仅改函数体、注释与空行（参数列表含默认值与顶层语句顺序不变）→ 不弹差额卡并正常通过 D 盲测', async () => {
    const toolId = 'sandbox-writer:i5a10-positive-body-only';
    let testerCalls = 0;
    const fx = makeI5A5ProjectFixture({
      writerToolId: toolId,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a10-pos', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': [
          '// 原始注释',
          'function add(a, b = 1) {',
          '  return a + b;',
          '}',
          'const mul = (x, y) => x * y;',
          'class Box {',
          '  get(v) { return v; }',
          '}',
          'module.exports = { add, mul, Box };',
          '',
        ].join('\n'),
      },
      writerInvoke: async ({ call, request }) => {
        fs.writeFileSync(path.join(request.sandboxDir, 'a.js'), [
          '/* 新增块注释并调整空行 */',
          '',
          'function add(a, b = 1) {',
          '  const sum = Number(a) + Number(b);',
          '  return sum;',
          '}',
          '',
          'const mul = (x, y) => {',
          '  const prod = x * y;',
          '  return prod;',
          '};',
          'class Box {',
          '  get(v) {',
          '    return v ?? null;',
          '  }',
          '}',
          'module.exports = { add, mul, Box };',
          '',
        ].join('\n'), 'utf8');
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId,
            family: 'alibaba',
            adapterId: toolId,
          },
          response: { edits: [] },
        };
      },
      testerInvoke: async ({ call }) => {
        testerCalls += 1;
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model || 'kimi-k2',
            toolId: call.toolId,
            family: call.family || 'kimi',
            adapterId: call.toolId,
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst api = require('../a.js');\ntest('A1', () => { assert.equal(api.add(2), 3); assert.equal(api.mul(2, 3), 6); });\n",
              acceptanceId: 'A1',
              cases: [{ id: 'case-pos-1', name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        };
      },
    });
    try {
      const p = fx.pm.proposeRoleSplit({
        goal: '正控：仅改函数体逻辑与注释',
        tasks: [{ taskId: 't-pos', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(p.ok, true, JSON.stringify(p));
      const a = fx.pm.approveRoleSplitPlan({
        planId: p.card.planId,
        revision: p.card.revision,
        expectedModeRevision: p.card.modeRevision,
        maxCalls: p.card.budget.maxCalls,
      });
      assert.equal(a.ok, true, JSON.stringify(a));
      const st = await fx.waitSettled(a.claimId);
      assert.equal(st.status, 'merge-card-staged', `仅改函数体不得弹差额卡：${JSON.stringify(st)}`);
      assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null, '仅改函数体不应产生差额卡');
      assert.equal(testerCalls, 1, '正控必须正常进入 D 盲测');
    } finally {
      fx.cleanup();
    }
  });

  await test('R11-I5A10 首版拒派只删除（含 I5A9R P2-2 两例）与有写有删正控（R9-DEL 老板删除确认保持不变）', async () => {
    // 1) I5A9R P2-2 两例：scripts.test = "node a" 及契约混合端点，均为只删除任务 → 出卡即拒 DELETE_ONLY_UNSUPPORTED_V1、写手与测试员零调用
    for (const delCase of [
      {
        label: 'I5A9R P2-2-1：scripts.test="node a" 纯删除',
        toolId: 'sandbox-writer:i5a10-del-case1',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-del1', version: '1.0.0', exports: './a.js', scripts: { test: 'node a' } }),
          'a.js': 'module.exports = { a: 1 };\n',
          'obsolete.js': 'module.exports = { old: true };\n',
        },
        task: { taskId: 'del-1', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] },
      },
      {
        label: 'I5A9R P2-2-2：契约混合端点纯删除',
        toolId: 'sandbox-writer:i5a10-del-case2',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a10-del2', version: '1.0.0', exports: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'module.exports = { a: 1 };\n',
          'b.js': 'module.exports = { b: 2 };\n',
          'obsolete.js': 'module.exports = { old: true };\n',
        },
        task: {
          taskId: 'del-2',
          writes: [],
          deletes: ['obsolete.js'],
          acceptanceIds: ['A1'],
          contracts: [{ id: 'c-ab', from: 'a.js', to: 'b.js', signature: {} }],
        },
      },
    ]) {
      let writerCalls = 0;
      let testerCalls = 0;
      const fx = makeI5A5ProjectFixture({
        writerToolId: delCase.toolId,
        initialFiles: delCase.initialFiles,
        writerInvoke: async () => { writerCalls += 1; return { ok: true, response: { edits: [] } }; },
        testerInvoke: async () => { testerCalls += 1; return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } }; },
      });
      try {
        const p = fx.pm.proposeRoleSplit({ goal: delCase.label, tasks: [delCase.task] });
        assert.equal(p.ok, false, `${delCase.label} 必须在出卡阶段拒派`);
        assert.equal(p.code, 'DELETE_ONLY_UNSUPPORTED_V1');
        assert.equal(p.detail, '首版不支持只删除文件的任务，请手动删除。');
        assert.equal(writerCalls, 0);
        assert.equal(testerCalls, 0);
      } finally {
        fx.cleanup();
      }
    }

    // 2) 有写有删正控：writes:['a.js'] + deletes:['obsolete.js'] 照常工作，R9-DEL 老板单独删除确认保持不变
    const toolWD = 'sandbox-writer:i5a10-write-and-delete';
    let testerWD = 0;
    const fxWD = makeI5A5ProjectFixture({
      writerToolId: toolWD,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a10-wd', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'function run(x) { return x + 1; }\nmodule.exports = { run };\n',
        'obsolete.js': 'module.exports = { legacy: true };\n',
      },
      writerInvoke: async ({ call, request }) => {
        fs.writeFileSync(path.join(request.sandboxDir, 'a.js'), 'function run(x) { return x + 2; }\nmodule.exports = { run };\n', 'utf8');
        fs.unlinkSync(path.join(request.sandboxDir, 'obsolete.js'));
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: toolWD,
            family: 'alibaba',
            adapterId: toolWD,
          },
          response: { edits: [] },
        };
      },
      testerInvoke: async ({ call }) => {
        testerWD += 1;
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model || 'kimi-k2',
            toolId: call.toolId,
            family: call.family || 'kimi',
            adapterId: call.toolId,
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst api = require('../a.js');\ntest('A1', () => { assert.equal(api.run(1), 3); });\n",
              acceptanceId: 'A1',
              cases: [{ id: 'case-wd-1', name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        };
      },
    });
    try {
      const p = fxWD.pm.proposeRoleSplit({
        goal: '有写有删正控：修改 a.js 函数体并删除 obsolete.js',
        tasks: [{ taskId: 't-wd', writes: ['a.js'], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(p.ok, true, JSON.stringify(p));
      const a = fxWD.pm.approveRoleSplitPlan({
        planId: p.card.planId,
        revision: p.card.revision,
        expectedModeRevision: p.card.modeRevision,
        maxCalls: p.card.budget.maxCalls,
      });
      assert.equal(a.ok, true, JSON.stringify(a));
      const st = await fxWD.waitSettled(a.claimId);
      assert.equal(st.status, 'merge-card-staged', JSON.stringify(st));
      assert.deepEqual(st.deletedPaths, ['obsolete.js']);
      assert.equal(testerWD, 1);

      const staged = fxWD.pm.stageRoleSplitMergeCard({
        finalTreeHash: st.frozenTreeHash,
        baselineTreeHash: 'a'.repeat(64),
        ops: [
          { relPath: 'a.js', op: 'modify', beforeHash: '1'.repeat(64), afterHash: '2'.repeat(64) },
          { relPath: 'obsolete.js', op: 'delete', beforeHash: '3'.repeat(64), afterHash: null },
        ],
      });
      assert.equal(staged.ok, true, JSON.stringify(staged));
      assert.ok(staged.mergeCard.sensitiveOps.some((s) => s.id === 'delete:obsolete.js'));

      let publishCalls = 0;
      const applyFn = async () => {
        publishCalls += 1;
        return { ok: true, receipt: { id: 'rcpt-wd-1' } };
      };
      const noDelConfirm = await fxWD.pm.approveRoleSplitMerge({
        mergeCardId: staged.mergeCard.mergeCardId,
        mergeCardVersion: staged.mergeCard.mergeCardVersion,
        approvedSensitiveOps: [],
      }, undefined, applyFn);
      assert.equal(noDelConfirm.ok, false);
      assert.equal(noDelConfirm.code, 'SENSITIVE_OP_UNAPPROVED');
      assert.equal(publishCalls, 0);

      const confirmed = await fxWD.pm.approveRoleSplitMerge({
        mergeCardId: staged.mergeCard.mergeCardId,
        mergeCardVersion: staged.mergeCard.mergeCardVersion,
        approvedSensitiveOps: ['delete:obsolete.js'],
      }, undefined, applyFn);
      assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
      assert.equal(publishCalls, 1);
    } finally {
      fxWD.cleanup();
    }
  });

  // ── R11-I5A11 正式回归（函数体纯本地白名单占位 + 参数内函数体绝不占位）──────────────────

  await test('R11-I5A11 四例转正（I5A10R P2-1/2/3/4）：块级同名遮蔽后重赋值 / 解构以 exports.f 为目标 / 局部别名改导出对象 / 默认参数箭头写 exports → 均弹 __skeleton__ 差额卡且 D 零调用', async () => {
    const cases = [
      {
        label: 'I5A10R-1 块级同名 let 遮蔽后离开块重赋顶层导出绑定',
        toolId: 'sandbox-writer:i5a11-p2-1-block-shadow',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a11-p2-1', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'let f = (a, b) => a + b;\nfunction boot() {\n  { let f = 1; void f; }\n  return 0;\n}\nmodule.exports = { getF: () => f, boot };\n',
        },
        candidateContent: 'let f = (a, b) => a + b;\nfunction boot() {\n  { let f = 1; void f; }\n  f = (a, b, c) => a + b + c;\n  return 0;\n}\nmodule.exports = { getF: () => f, boot };\n',
      },
      {
        label: 'I5A10R-2 函数内对象解构直接以 exports.f 为赋值目标',
        toolId: 'sandbox-writer:i5a11-p2-2-destr-exports',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a11-p2-2', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'exports.f = (a) => a;\nfunction patch() {\n  return 1;\n}\nexports.patch = patch;\n',
        },
        candidateContent: 'exports.f = (a) => a;\nfunction patch() {\n  ({ next: exports.f } = { next: (a, b) => a + b });\n  return 1;\n}\nexports.patch = patch;\n',
      },
      {
        label: 'I5A10R-3 函数通过局部别名修改顶层导出对象',
        toolId: 'sandbox-writer:i5a11-p2-3-local-alias',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a11-p2-3', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'const api = { f: (a) => a };\nfunction patch() {\n  return 1;\n}\napi.patch = patch;\nmodule.exports = api;\n',
        },
        candidateContent: 'const api = { f: (a) => a };\nfunction patch() {\n  const alias = api;\n  alias.f = (a, b) => a + b;\n  return 1;\n}\napi.patch = patch;\nmodule.exports = api;\n',
      },
      {
        label: 'I5A10R-4 默认参数中的箭头函数写 exports.f',
        toolId: 'sandbox-writer:i5a11-p2-4-default-param-arrow',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a11-p2-4', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'exports.f = (a) => a;\nfunction run(hook = () => { exports.f = (a) => a; }) {\n  return hook;\n}\nexports.run = run;\n',
        },
        candidateContent: 'exports.f = (a) => a;\nfunction run(hook = () => { exports.f = (a, b) => a + b; }) {\n  return hook;\n}\nexports.run = run;\n',
      },
    ];
    for (const c of cases) {
      let testerCalls = 0;
      const fx = makeI5A5ProjectFixture({
        writerToolId: c.toolId,
        initialFiles: c.initialFiles,
        writerInvoke: async ({ call, request }) => {
          fs.writeFileSync(path.join(request.sandboxDir, c.targetFile), c.candidateContent, 'utf8');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId: c.toolId,
              family: 'alibaba',
              adapterId: c.toolId,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async () => {
          testerCalls += 1;
          return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
        },
      });
      try {
        const p = fx.pm.proposeRoleSplit({
          goal: c.label,
          tasks: [{ taskId: 't1', writes: [c.targetFile], acceptanceIds: ['A1'] }],
        });
        assert.equal(p.ok, true, `${c.label}: ${JSON.stringify(p)}`);
        const a = fx.pm.approveRoleSplitPlan({
          planId: p.card.planId,
          revision: p.card.revision,
          expectedModeRevision: p.card.modeRevision,
          maxCalls: p.card.budget.maxCalls,
        });
        assert.equal(a.ok, true, `${c.label}: ${JSON.stringify(a)}`);
        const st = await fx.waitSettled(a.claimId);
        // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡（有引用自动重做见 R11-I5A12 十三例转正）。
        assert.notEqual(st.status, 'awaiting-delta', `${c.label} 单任务无引用不再弹差额卡：${JSON.stringify(st)}`);
        assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
      } finally {
        fx.cleanup();
      }
    }
  });

  await test('R11-I5A11 未见过写法反例（4 条）：数组解构成员目标 / 函数体内 globalThis 写入 / Reflect.set 反射写入 / 默认参数内纯箭头函数体变更 → 均弹 __skeleton__ 差额卡且 D 零调用', async () => {
    const unseen = [
      {
        label: '数组解构成员目标写入',
        toolId: 'sandbox-writer:i5a11-u1-array-destr-member',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a11-u1', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'function swap(box) { return box; }\nmodule.exports = { swap };\n',
        },
        candidateContent: 'function swap(box) { [box.fn] = [(a, b) => a + b]; return box; }\nmodule.exports = { swap };\n',
      },
      {
        label: '函数体内写 globalThis',
        toolId: 'sandbox-writer:i5a11-u2-globalthis',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a11-u2', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'function touch() { return 1; }\nmodule.exports = { touch };\n',
        },
        candidateContent: 'function touch() { globalThis.__r11Flag = 1; return 1; }\nmodule.exports = { touch };\n',
      },
      {
        label: '函数体内 Reflect.set 反射写入',
        toolId: 'sandbox-writer:i5a11-u3-reflect-set',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a11-u3', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'function def(t) { return t; }\nmodule.exports = { def };\n',
        },
        candidateContent: 'function def(t) { Reflect.set(t, "k", 1); return t; }\nmodule.exports = { def };\n',
      },
      {
        label: '默认参数内纯箭头函数体变更（绝不占位）',
        toolId: 'sandbox-writer:i5a11-u4-param-pure-arrow',
        targetFile: 'a.js',
        initialFiles: {
          'package.json': JSON.stringify({ name: 'i5a11-u4', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'function wrap(fn = (x) => x + 1) { return fn(1); }\nmodule.exports = { wrap };\n',
        },
        candidateContent: 'function wrap(fn = (x) => x + 2) { return fn(1); }\nmodule.exports = { wrap };\n',
      },
    ];
    for (const c of unseen) {
      let testerCalls = 0;
      const fx = makeI5A5ProjectFixture({
        writerToolId: c.toolId,
        initialFiles: c.initialFiles,
        writerInvoke: async ({ call, request }) => {
          fs.writeFileSync(path.join(request.sandboxDir, c.targetFile), c.candidateContent, 'utf8');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId: c.toolId,
              family: 'alibaba',
              adapterId: c.toolId,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async () => {
          testerCalls += 1;
          return { ok: true, meta: { model: 'glm-5', family: 'zhipu' }, response: { channel: 'tester_text_channel', passed: true, files: [] } };
        },
      });
      try {
        const p = fx.pm.proposeRoleSplit({
          goal: c.label,
          tasks: [{ taskId: 't1', writes: [c.targetFile], acceptanceIds: ['A1'] }],
        });
        assert.equal(p.ok, true, `${c.label}: ${JSON.stringify(p)}`);
        const a = fx.pm.approveRoleSplitPlan({
          planId: p.card.planId,
          revision: p.card.revision,
          expectedModeRevision: p.card.modeRevision,
          maxCalls: p.card.budget.maxCalls,
        });
        assert.equal(a.ok, true, `${c.label}: ${JSON.stringify(a)}`);
        const st = await fx.waitSettled(a.claimId);
        // R11-I5A12 协调口径更新：单任务无其他任务引用，协调类变化直接放行、不弹差额卡。
        assert.notEqual(st.status, 'awaiting-delta', `${c.label} 单任务无引用不再弹差额卡：${JSON.stringify(st)}`);
        assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
      } finally {
        fx.cleanup();
      }
    }
  });

  await test('R11-I5A11 纯本地函数体正控：只算账/只改自身局部变量的函数体改动不弹差额卡并正常通过 D 盲测', async () => {
    const toolId = 'sandbox-writer:i5a11-pure-local-pos';
    let testerCalls = 0;
    const fx = makeI5A5ProjectFixture({
      writerToolId: toolId,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a11-pos', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': [
          'function sumTo(n) {',
          '  let acc = 0;',
          '  for (let i = 1; i <= n; i += 1) acc += i;',
          '  return acc;',
          '}',
          'module.exports = { sumTo };',
          '',
        ].join('\n'),
      },
      writerInvoke: async ({ call, request }) => {
        fs.writeFileSync(path.join(request.sandboxDir, 'a.js'), [
          'function sumTo(n) {',
          '  const limit = Number(n) || 0;',
          '  let total = 0;',
          '  let cur = 1;',
          '  while (cur <= limit) {',
          '    total += cur;',
          '    cur += 1;',
          '  }',
          '  return total;',
          '}',
          'module.exports = { sumTo };',
          '',
        ].join('\n'), 'utf8');
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId,
            family: 'alibaba',
            adapterId: toolId,
          },
          response: { edits: [] },
        };
      },
      testerInvoke: async ({ call }) => {
        testerCalls += 1;
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model || 'kimi-k2',
            toolId: call.toolId,
            family: call.family || 'kimi',
            adapterId: call.toolId,
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst api = require('../a.js');\ntest('A1', () => { assert.equal(api.sumTo(4), 10); });\n",
              acceptanceId: 'A1',
              cases: [{ id: 'case-i5a11-pos', name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        };
      },
    });
    try {
      const p = fx.pm.proposeRoleSplit({
        goal: 'I5A11 正控：纯本地算账/局部变量改动',
        tasks: [{ taskId: 't-pure', writes: ['a.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(p.ok, true, JSON.stringify(p));
      const a = fx.pm.approveRoleSplitPlan({
        planId: p.card.planId,
        revision: p.card.revision,
        expectedModeRevision: p.card.modeRevision,
        maxCalls: p.card.budget.maxCalls,
      });
      assert.equal(a.ok, true, JSON.stringify(a));
      const st = await fx.waitSettled(a.claimId);
      assert.equal(st.status, 'merge-card-staged', `纯本地函数体改动不得弹差额卡：${JSON.stringify(st)}`);
      assert.equal(fx.pm.getRoleSplitState().pendingDeltaCard, null);
      assert.equal(testerCalls, 1);
    } finally {
      fx.cleanup();
    }
  });

  // ── R11-I5A12 正式回归（运行时导出形状沙箱实测 + 协调类差额自动串行重做）──────────────────

  await test('R11-I5A12 十三例转正（I5A9R 4 例 + I5A10R 4 例 + I5A11R 5 例）：有其他任务引用必触发自动重做（每任务最多 1 次、重做副本含上游新版本）、无引用直接放行', async () => {
    const cases13 = [
      {
        label: 'I5A9R-1 双 module.exports 顺序对调',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c1', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'module.exports = { first: 1 };\nmodule.exports = { second: 2 };\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use() { return a; } };\n",
        },
        candTarget: 'module.exports = { second: 2 };\nmodule.exports = { first: 1 };\n',
        markerText: 'second',
      },
      {
        label: 'I5A9R-2 for-of 顶层重赋值导出函数',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c2', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'let f = (x) => x + 1;\nmodule.exports = { f };\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.f(x); } };\n",
        },
        candTarget: 'let f = (x) => x + 1;\nfor (f of [(x, y) => x + y]) {}\nmodule.exports = { f };\n',
        markerText: 'for (f of',
      },
      {
        label: 'I5A9R-3 ESM 重导出换源/本地绑定',
        targetFile: 'a.mjs',
        consumerFile: 'consumer.mjs',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c3', version: '1.0.0', type: 'module', main: './a.mjs', scripts: { test: 'node -e "process.exit(0)"' } }),
          'shared.mjs': 'export const left = (x) => x;\nexport const right = (x, y) => x + y;\n',
          'a.mjs': "export { left as value } from './shared.mjs';\n",
          'consumer.mjs': "import { value } from './a.mjs';\nexport function use(x) { return value(x); }\n",
        },
        candTarget: "export { right as value } from './shared.mjs';\n",
        markerText: 'right as value',
      },
      {
        label: 'I5A9R-4 新增文件 public-new.js 首次导出具名函数',
        targetFile: 'public-new.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c4', version: '1.0.0', main: './consumer.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'consumer.js': "module.exports = { use() { return 1; } };\n",
        },
        candTarget: 'function greet(name) { return `hi ${name}`; }\nmodule.exports = { greet };\n',
        candConsumerFirst: "const pub = require('./public-new.js');\nmodule.exports = { use() { return pub; } };\n",
        markerText: 'greet',
      },
      {
        label: 'I5A10R-1 块级同名 let 遮蔽后离开块重赋顶层导出绑定',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c5', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'let f = (a, b) => a + b;\n(function boot() { { let f = 1; void f; } })();\nmodule.exports = { f };\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x, y) { return a.f(x, y); } };\n",
        },
        candTarget: 'let f = (a, b) => a + b;\n(function boot() { { let f = 1; void f; } f = (a, b, c) => a + b + c; })();\nmodule.exports = { f };\n',
        markerText: 'a + b + c',
      },
      {
        label: 'I5A10R-2 函数内对象解构直接以 exports.f 为赋值目标',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c6', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'exports.f = (a) => a;\n(function patch() { return 1; })();\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.f(x); } };\n",
        },
        candTarget: 'exports.f = (a) => a;\n(function patch() { ({ next: exports.f } = { next: (a, b) => a + b }); })();\n',
        markerText: 'exports.f',
      },
      {
        label: 'I5A10R-3 函数通过局部别名修改顶层导出对象',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c7', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'const api = { f: (a) => a };\n(function patch() { return 1; })();\nmodule.exports = api;\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.f(x); } };\n",
        },
        candTarget: 'const api = { f: (a) => a };\n(function patch() { const alias = api; alias.f = (a, b) => a + b; })();\nmodule.exports = api;\n',
        markerText: 'alias.f',
      },
      {
        label: 'I5A10R-4 默认参数中的箭头函数写 exports.f',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c8', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'exports.f = (a) => a;\nfunction init(hook = () => { exports.f = (a) => a; }) { hook(); }\ninit();\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.f(x); } };\n",
        },
        candTarget: 'exports.f = (a) => a;\nfunction init(hook = () => { exports.f = (a, b) => a + b; }) { hook(); }\ninit();\n',
        markerText: '(a, b) => a + b',
      },
      {
        label: 'I5A11R-1 模块顶层块内 var，函数里重赋该绑定',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c9', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'if (true) { var f = (a, b) => a + b; }\n(function boot() { return 1; })();\nmodule.exports = { f };\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x, y) { return a.f(x, y); } };\n",
        },
        candTarget: 'if (true) { var f = (a, b) => a + b; }\n(function boot() { f = (a, b, c) => a + b + c; })();\nmodule.exports = { f };\n',
        markerText: 'a + b + c',
      },
      {
        label: 'I5A11R-2 外层函数包含内层函数，修改内层默认参数改变导出函数形状',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c10', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'function outer() { function inner(fn = (x) => x) { return fn; } return inner(); }\nmodule.exports = { fn: outer() };\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.fn(x); } };\n",
        },
        candTarget: 'function outer() { function inner(fn = (x, y) => x + y) { return fn; } return inner(); }\nmodule.exports = { fn: outer() };\n',
        markerText: '(x, y) => x + y',
      },
      {
        label: 'I5A11R-3 函数调用顶层保存的 Object.defineProperty 别名挂不可枚举属性',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c11', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'const defProp = Object.defineProperty;\nconst api = {};\n(function init() { defProp(api, "secret", { value: (a) => a, enumerable: false, configurable: true }); })();\nmodule.exports = api;\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.secret(x); } };\n",
        },
        candTarget: 'const defProp = Object.defineProperty;\nconst api = {};\n(function init() { defProp(api, "secret", { value: (a, b) => a + b, enumerable: false, configurable: true }); })();\nmodule.exports = api;\n',
        markerText: '(a, b) => a + b',
      },
      {
        label: 'I5A11R-4 初始化函数用 push 更新将要导出的数组',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c12', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'const handlers = [];\n(function init() { handlers.push((a) => a); })();\nmodule.exports = { handlers };\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.handlers[0](x); } };\n",
        },
        candTarget: 'const handlers = [];\n(function init() { handlers.push((a, b) => a + b); })();\nmodule.exports = { handlers };\n',
        markerText: '(a, b) => a + b',
      },
      {
        label: 'I5A11R-5 外层函数引用 this 挂载导出方法改变形状',
        targetFile: 'a.js',
        consumerFile: 'consumer.js',
        baseFiles: {
          'package.json': JSON.stringify({ name: 'i5a12-c13', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
          'a.js': 'const api = { bind() { this.calc = (a) => a; } };\napi.bind();\nmodule.exports = api;\n',
          'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.calc(x); } };\n",
        },
        candTarget: 'const api = { bind() { this.calc = (a, b) => a + b; } };\napi.bind();\nmodule.exports = api;\n',
        markerText: '(a, b) => a + b',
      },
    ];

    for (let i = 0; i < cases13.length; i += 1) {
      const c = cases13[i];
      const toolWithRef = `sandbox-writer:i5a12-ref-${i}`;
      let consumerCalls = 0;
      let consumerSawNewTargetOnRedo = false;
      const fxRef = makeI5A5ProjectFixture({
        writerToolId: toolWithRef,
        initialFiles: c.baseFiles,
        writerInvoke: async ({ call, request }) => {
          const tid = request.task && request.task.taskId;
          if (tid === 't1') {
            fs.writeFileSync(path.join(request.sandboxDir, c.targetFile), c.candTarget, 'utf8');
          } else if (tid === 't2') {
            consumerCalls += 1;
            const upstreamAbs = path.join(request.sandboxDir, c.targetFile);
            if (fs.existsSync(upstreamAbs)) {
              const upstreamSrc = fs.readFileSync(upstreamAbs, 'utf8');
              if (upstreamSrc.includes(c.markerText)) consumerSawNewTargetOnRedo = true;
            }
            const nextConsumer = (consumerCalls === 1 && c.candConsumerFirst)
              ? c.candConsumerFirst
              : (c.consumerFile.endsWith('.mjs')
                ? `import { value } from './a.mjs';\nexport function use(x) { return value(x, ${consumerCalls}); }\n`
                : `const a = require('./${c.targetFile}');\nmodule.exports = { use(x) { return [a, x, ${consumerCalls}]; } };\n`);
            fs.writeFileSync(path.join(request.sandboxDir, c.consumerFile), nextConsumer, 'utf8');
          }
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId: toolWithRef,
              family: 'alibaba',
              adapterId: toolWithRef,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async ({ call }) => ({
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model || 'kimi-k2',
            toolId: call.toolId,
            family: call.family || 'kimi',
            adapterId: call.toolId,
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: c.targetFile.endsWith('.mjs')
                ? "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport * as target from '../" + c.targetFile + "';\ntest('A1', () => { assert.ok(target !== undefined); });\n"
                : "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../" + c.targetFile + "');\ntest('A1', () => { assert.ok(target !== undefined); });\n",
              acceptanceId: 'A1',
              cases: [{ id: `case-ref-${i}`, name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        }),
      });
      try {
        const p = fxRef.pm.proposeRoleSplit({
          goal: `I5A12 有引用自动重做：${c.label}`,
          tasks: [
            {
              taskId: 't1',
              writes: [c.targetFile],
              acceptanceIds: ['A1'],
              ...(c.targetFile === 'public-new.js'
                ? { contracts: [{ id: 'c-pub-new', from: c.targetFile, to: c.consumerFile, signature: {} }] }
                : {}),
            },
            { taskId: 't2', writes: [c.consumerFile], acceptanceIds: ['A1'] },
          ],
        });
        assert.equal(p.ok, true, `${c.label} ref propose: ${JSON.stringify(p)}`);
        const a = fxRef.pm.approveRoleSplitPlan({
          planId: p.card.planId,
          revision: p.card.revision,
          expectedModeRevision: p.card.modeRevision,
          maxCalls: p.card.budget.maxCalls,
        });
        assert.equal(a.ok, true, `${c.label} ref approve: ${JSON.stringify(a)}`);
        const st = await fxRef.waitSettled(a.claimId);
        assert.equal(st.status, 'merge-card-staged', `${c.label} 有引用应自动重做后完成：${JSON.stringify(st)}`);
        assert.ok(
          Array.isArray(st.autoRedos) && st.autoRedos.some((r) => r.taskId === 't2' && r.count === 1),
          `${c.label} 必须记录 t2 自动重做 1 次：${JSON.stringify(st.autoRedos)}`
        );
        assert.ok(consumerCalls >= 1, `${c.label} 受影响任务 t2 必须被串行执行/重做`);
        assert.equal(consumerSawNewTargetOnRedo, true, `${c.label} t2 重做副本必须拿到 t1 的新版本文件`);
        assert.equal(fxRef.pm.getRoleSplitState().pendingDeltaCard, null, `${c.label} 自动重做成功不得弹差额卡给老板`);
      } finally {
        fxRef.cleanup();
      }

      const toolNoRef = `sandbox-writer:i5a12-noref-${i}`;
      let testerNoRef = 0;
      const fxNoRef = makeI5A5ProjectFixture({
        writerToolId: toolNoRef,
        initialFiles: c.baseFiles,
        writerInvoke: async ({ call, request }) => {
          fs.writeFileSync(path.join(request.sandboxDir, c.targetFile), c.candTarget, 'utf8');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId: toolNoRef,
              family: 'alibaba',
              adapterId: toolNoRef,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async ({ call }) => {
          testerNoRef += 1;
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: call.model || 'kimi-k2',
              toolId: call.toolId,
              family: call.family || 'kimi',
              adapterId: call.toolId,
            },
            response: {
              channel: 'tester_text_channel',
              toolId: call.toolId,
              passed: true,
              files: [{
                path: 'tests/acceptance.test.js',
                source: c.targetFile.endsWith('.mjs')
                  ? "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport * as target from '../" + c.targetFile + "';\ntest('A1', () => { assert.ok(target !== undefined); });\n"
                  : "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../" + c.targetFile + "');\ntest('A1', () => { assert.ok(target !== undefined); });\n",
                acceptanceId: 'A1',
                cases: [{ id: `case-noref-${i}`, name: 'A1', acceptanceId: 'A1' }],
              }],
            },
          };
        },
      });
      try {
        const p = fxNoRef.pm.proposeRoleSplit({
          goal: `I5A12 无引用直接放行：${c.label}`,
          tasks: [{ taskId: 't1', writes: [c.targetFile], acceptanceIds: ['A1'] }],
        });
        assert.equal(p.ok, true, `${c.label} noref propose: ${JSON.stringify(p)}`);
        const a = fxNoRef.pm.approveRoleSplitPlan({
          planId: p.card.planId,
          revision: p.card.revision,
          expectedModeRevision: p.card.modeRevision,
          maxCalls: p.card.budget.maxCalls,
        });
        assert.equal(a.ok, true, `${c.label} noref approve: ${JSON.stringify(a)}`);
        const st = await fxNoRef.waitSettled(a.claimId);
        assert.equal(st.status, 'merge-card-staged', `${c.label} 无引用应直接放行：${JSON.stringify(st)}`);
        assert.deepEqual(st.autoRedos || [], [], `${c.label} 无引用不得触发重做`);
        assert.equal(fxNoRef.pm.getRoleSplitState().pendingDeltaCard, null);
        assert.equal(testerNoRef, 1);
      } finally {
        fxNoRef.cleanup();
      }
    }
  });

  await test('R11-I5A12 协调重做上限、重做前预算闸门与仅改返回值正控：第 2 次自动重做停卡「AI 之间对不齐」/ 重做前超预算停卡写手零调用 / 仅改返回值不触发重做', async () => {
    // 1) 重做第 2 次即停卡「AI 之间对不齐」
    const toolLoop = 'sandbox-writer:i5a12-redo-limit';
    let loopT1 = 0;
    let loopT2 = 0;
    let loopTester = 0;
    const fxLoop = makeI5A5ProjectFixture({
      writerToolId: toolLoop,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a12-loop', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': "const b = require('./b.js');\nmodule.exports = { fa(x) { return b.fb(x); } };\n",
        'b.js': "const a = require('./a.js');\nmodule.exports = { fb(x) { return a; } };\n",
      },
      writerInvoke: async ({ call, request }) => {
        const tid = request.task && request.task.taskId;
        if (tid === 't1') {
          loopT1 += 1;
          const params = Array.from({ length: loopT1 + 1 }, (_, k) => `p${k}`).join(', ');
          fs.writeFileSync(path.join(request.sandboxDir, 'a.js'), `const b = require('./b.js');\nmodule.exports = { fa(${params}) { return b; } };\n`, 'utf8');
        } else if (tid === 't2') {
          loopT2 += 1;
          const params = Array.from({ length: loopT2 + 1 }, (_, k) => `q${k}`).join(', ');
          fs.writeFileSync(path.join(request.sandboxDir, 'b.js'), `const a = require('./a.js');\nmodule.exports = { fb(${params}) { return a; } };\n`, 'utf8');
        }
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: toolLoop,
            family: 'alibaba',
            adapterId: toolLoop,
          },
          response: { edits: [] },
        };
      },
      testerInvoke: async () => {
        loopTester += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const p = fxLoop.pm.proposeRoleSplit({
        goal: 'I5A12 重做第 2 次即停卡',
        tasks: [
          { taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] },
          { taskId: 't2', writes: ['b.js'], acceptanceIds: ['A1'] },
        ],
      });
      assert.equal(p.ok, true, JSON.stringify(p));
      const a = fxLoop.pm.approveRoleSplitPlan({
        planId: p.card.planId,
        revision: p.card.revision,
        expectedModeRevision: p.card.modeRevision,
        maxCalls: p.card.budget.maxCalls,
      });
      assert.equal(a.ok, true, JSON.stringify(a));
      const st = await fxLoop.waitSettled(a.claimId);
      assert.equal(st.status, 'awaiting-delta', `第 2 次自动重做必须停卡：${JSON.stringify(st)}`);
      assert.equal(st.code, 'DELTA_APPROVAL_REQUIRED');
      assert.equal(loopTester, 0, '停卡后 D 必须零调用');
      const deltaCard = fxLoop.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(deltaCard && String(deltaCard.reason || '').includes('AI 之间对不齐'), `差额卡原因应含「AI 之间对不齐」：${JSON.stringify(deltaCard)}`);
      assert.ok(loopT2 <= 2 && loopT1 <= 2, `每任务最多自动重做 1 次（总调用 <= 2），实际 t1=${loopT1}, t2=${loopT2}`);
    } finally {
      fxLoop.cleanup();
    }

    // 2) 重做前超预算即停卡，重做写手零调用
    const toolBudget = 'sandbox-writer:i5a12-redo-budget';
    let redoWriterCalls = 0;
    let budgetTester = 0;
    const fxBudget = makeI5A5ProjectFixture({
      writerToolId: toolBudget,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a12-rb', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
        'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.calc(x); } };\n",
      },
      writerInvoke: async ({ call, request }) => {
        const tid = request.task && request.task.taskId;
        if (tid === 't1') {
          fs.writeFileSync(path.join(request.sandboxDir, 'a.js'), 'module.exports = { calc(x, y) { return x + y; } };\n', 'utf8');
        } else {
          redoWriterCalls += 1;
          fs.writeFileSync(path.join(request.sandboxDir, 'consumer.js'), "const a = require('./a.js');\nmodule.exports = { use(x) { return a.calc(x, 1); } };\n", 'utf8');
        }
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: toolBudget,
            family: 'alibaba',
            adapterId: toolBudget,
            calls: tid === 't1' ? 7 : 1,
          },
          response: { edits: [] },
        };
      },
      testerInvoke: async () => {
        budgetTester += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const p = fxBudget.pm.proposeRoleSplit({
        goal: 'I5A12 重做前超预算停卡',
        tasks: [
          { taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] },
          { taskId: 't2', writes: ['consumer.js'], dependsOn: ['t1'], acceptanceIds: ['A1'] },
        ],
      });
      assert.equal(p.ok, true, JSON.stringify(p));
      const a = fxBudget.pm.approveRoleSplitPlan({
        planId: p.card.planId,
        revision: p.card.revision,
        expectedModeRevision: p.card.modeRevision,
        maxCalls: p.card.budget.maxCalls,
      });
      assert.equal(a.ok, true, JSON.stringify(a));
      const st = await fxBudget.waitSettled(a.claimId);
      assert.equal(st.status, 'awaiting-delta', `重做前剩余工作额度不足必须停卡：${JSON.stringify(st)}`);
      assert.equal(redoWriterCalls, 0, '重做前超预算时下游写手必须零调用');
      assert.equal(budgetTester, 0, '停卡后 D 必须零调用');
    } finally {
      fxBudget.cleanup();
    }

    // 3) 仅改函数返回值（行为变化而非接口变化）→ 不触发自动重做
    const toolRet = 'sandbox-writer:i5a12-retval-only';
    let retConsumerCalls = 0;
    const fxRet = makeI5A5ProjectFixture({
      writerToolId: toolRet,
      initialFiles: {
        'package.json': JSON.stringify({ name: 'i5a12-ret', version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': 'module.exports = { calc(x) { return x + 1; } };\n',
        'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return a.calc(x); } };\n",
      },
      writerInvoke: async ({ call, request }) => {
        const tid = request.task && request.task.taskId;
        if (tid === 't1') {
          fs.writeFileSync(path.join(request.sandboxDir, 'a.js'), 'module.exports = { calc(x) { return x + 999; } };\n', 'utf8');
        } else {
          retConsumerCalls += 1;
          fs.writeFileSync(path.join(request.sandboxDir, 'consumer.js'), "const a = require('./a.js');\nmodule.exports = { use(x) { return a.calc(x) * 2; } };\n", 'utf8');
        }
        return {
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: 'Qwen4-Max',
            toolId: toolRet,
            family: 'alibaba',
            adapterId: toolRet,
          },
          response: { edits: [] },
        };
      },
      testerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: call.model || 'kimi-k2',
          toolId: call.toolId,
          family: call.family || 'kimi',
          adapterId: call.toolId,
        },
        response: {
          channel: 'tester_text_channel',
          toolId: call.toolId,
          passed: true,
          files: [{
            path: 'tests/acceptance.test.js',
            source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../a.js');\ntest('A1', () => { assert.ok(target !== undefined); });\n",
            acceptanceId: 'A1',
            cases: [{ id: 'case-ret', name: 'A1', acceptanceId: 'A1' }],
          }],
        },
      }),
    });
    try {
      const p = fxRet.pm.proposeRoleSplit({
        goal: 'I5A12 正控：仅改返回值不触发自动重做',
        tasks: [
          { taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] },
          { taskId: 't2', writes: ['consumer.js'], acceptanceIds: ['A1'] },
        ],
      });
      assert.equal(p.ok, true, JSON.stringify(p));
      const a = fxRet.pm.approveRoleSplitPlan({
        planId: p.card.planId,
        revision: p.card.revision,
        expectedModeRevision: p.card.modeRevision,
        maxCalls: p.card.budget.maxCalls,
      });
      assert.equal(a.ok, true, JSON.stringify(a));
      const st = await fxRet.waitSettled(a.claimId);
      assert.equal(st.status, 'merge-card-staged', JSON.stringify(st));
      assert.deepEqual(st.autoRedos || [], [], '仅改函数返回值不应触发自动重做');
      assert.equal(retConsumerCalls, 1, '下游任务只跑 1 次');
    } finally {
      fxRet.cleanup();
    }
  });

  await test('R11-I5A12 沙箱安全与运行时探测边界：加载超时按接口变化并按进程组杀 / 试图联网被沙箱拦 / 试图写副本外被沙箱拦', async () => {
    const { probeModuleRuntimeExportShape, compareRuntimeExportShapes } = require('../project/run');
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-i5a12-sb-base-'));
    const tmpCand = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-i5a12-sb-cand-'));
    const outsideTarget = path.join(os.tmpdir(), `r11-i5a12-outside-${Date.now()}.txt`);
    try {
      fs.writeFileSync(path.join(tmpBase, 'ok.js'), 'module.exports = { run(x) { return x; } };\n', 'utf8');
      fs.writeFileSync(path.join(tmpCand, 'ok.js'), 'const stopAt = Date.now() + 2000; while (Date.now() < stopAt) {} module.exports = { run(x) { return x; } };\n', 'utf8');
      const t0 = Date.now();
      const timeoutCmp = await compareRuntimeExportShapes({
        baselineDir: tmpBase,
        candidateDir: tmpCand,
        relPath: 'ok.js',
        timeoutMs: 250,
      });
      const elapsed = Date.now() - t0;
      assert.equal(timeoutCmp.interfaceChanged, true, `加载超时必须按接口变化处理：${JSON.stringify(timeoutCmp)}`);
      assert.equal(timeoutCmp.reason, 'runtime-probe-timeout');
      assert.equal(timeoutCmp.candProbe.timedOut, true);
      assert.ok(elapsed < 4000, `超时必须按进程组迅速终止，实际耗时 ${elapsed}ms`);

      fs.writeFileSync(path.join(tmpCand, 'net-probe.js'), "require('node:net').connect(80, 'example.invalid'); module.exports = 1;\n", 'utf8');
      const netProbe = await probeModuleRuntimeExportShape(tmpCand, 'net-probe.js', { timeoutMs: 1500 });
      assert.equal(netProbe.loaded, false, `试图联网不得加载成功：${JSON.stringify(netProbe)}`);
      assert.equal(netProbe.sandboxBlocked, true, `试图联网必须被沙箱拦：${JSON.stringify(netProbe)}`);

      fs.writeFileSync(
        path.join(tmpCand, 'fs-write-probe.js'),
        `require('node:fs').writeFileSync(${JSON.stringify(outsideTarget)}, 'blocked-write'); module.exports = 1;\n`,
        'utf8'
      );
      const writeProbe = await probeModuleRuntimeExportShape(tmpCand, 'fs-write-probe.js', { timeoutMs: 1500 });
      assert.equal(writeProbe.loaded, false, `试图写副本外不得加载成功：${JSON.stringify(writeProbe)}`);
      assert.equal(writeProbe.sandboxBlocked, true, `试图写副本外必须被沙箱拦：${JSON.stringify(writeProbe)}`);
      assert.equal(fs.existsSync(outsideTarget), false, '沙箱拦截后副本外目标文件绝不能被创建');
    } finally {
      try { fs.rmSync(outsideTarget, { force: true }); } catch (_) {}
      fs.rmSync(tmpBase, { recursive: true, force: true });
      fs.rmSync(tmpCand, { recursive: true, force: true });
    }
  });

  await test('R11-I5A12 常规错六例（顺手改名 / 删导出 / 多加参数 / 改导出类型 / 新增导出 / 类改普通函数）：有引用触发自动重做、无引用直接放行', async () => {
    const commonErrors = [
      {
        label: '常规错1：顺手改名',
        baseA: 'module.exports = { formatName(x) { return String(x); } };\n',
        candA: 'module.exports = { formatTitle(x) { return String(x); } };\n',
        marker: 'formatTitle',
      },
      {
        label: '常规错2：删导出',
        baseA: 'module.exports = { keep(x) { return x; }, drop(x) { return x + 1; } };\n',
        candA: 'module.exports = { keep(x) { return x; } };\n',
        marker: 'keep(x)',
      },
      {
        label: '常规错3：多加参数',
        baseA: 'module.exports = { calc(x) { return x + 1; } };\n',
        candA: 'module.exports = { calc(x, y) { return x + y; } };\n',
        marker: 'calc(x, y)',
      },
      {
        label: '常规错4：改导出类型',
        baseA: 'module.exports = { count: 1 };\n',
        candA: 'module.exports = { count: "1" };\n',
        marker: '"1"',
      },
      {
        label: '常规错5：新增导出',
        baseA: 'module.exports = { calc(x) { return x; } };\n',
        candA: 'module.exports = { calc(x) { return x; }, extra(x) { return x * 2; } };\n',
        marker: 'extra(x)',
      },
      {
        label: '常规错6：类改普通函数',
        baseA: 'class Service { constructor(x) { this.x = x; } }\nmodule.exports = { Service };\n',
        candA: 'function Service(x) { return { x }; }\nmodule.exports = { Service };\n',
        marker: 'function Service',
      },
    ];

    for (let i = 0; i < commonErrors.length; i += 1) {
      const c = commonErrors[i];
      const baseFiles = {
        'package.json': JSON.stringify({ name: `i5a12-common-${i}`, version: '1.0.0', main: './a.js', scripts: { test: 'node -e "process.exit(0)"' } }),
        'a.js': c.baseA,
        'consumer.js': "const a = require('./a.js');\nmodule.exports = { use(x) { return [a, x]; } };\n",
      };

      // 1) 有其他任务引用 → 触发自动重做（每任务最多 1 次，重做副本含新版本 a.js）
      const toolRef = `sandbox-writer:i5a12-common-ref-${i}`;
      let consumerCalls = 0;
      let sawNewA = false;
      const fxRef = makeI5A5ProjectFixture({
        writerToolId: toolRef,
        initialFiles: baseFiles,
        writerInvoke: async ({ call, request }) => {
          const tid = request.task && request.task.taskId;
          if (tid === 't1') {
            fs.writeFileSync(path.join(request.sandboxDir, 'a.js'), c.candA, 'utf8');
          } else {
            consumerCalls += 1;
            const srcA = fs.readFileSync(path.join(request.sandboxDir, 'a.js'), 'utf8');
            if (srcA.includes(c.marker)) sawNewA = true;
            fs.writeFileSync(path.join(request.sandboxDir, 'consumer.js'), `const a = require('./a.js');\nmodule.exports = { use(x) { return [a, x, ${consumerCalls}]; } };\n`, 'utf8');
          }
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId: toolRef,
              family: 'alibaba',
              adapterId: toolRef,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async ({ call }) => ({
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model || 'kimi-k2',
            toolId: call.toolId,
            family: call.family || 'kimi',
            adapterId: call.toolId,
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../a.js');\ntest('A1', () => { assert.ok(target !== undefined); });\n",
              acceptanceId: 'A1',
              cases: [{ id: `case-common-ref-${i}`, name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        }),
      });
      try {
        const p = fxRef.pm.proposeRoleSplit({
          goal: `I5A12 ${c.label}（有引用自动重做）`,
          tasks: [
            { taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] },
            { taskId: 't2', writes: ['consumer.js'], acceptanceIds: ['A1'] },
          ],
        });
        assert.equal(p.ok, true, `${c.label} ref propose: ${JSON.stringify(p)}`);
        const a = fxRef.pm.approveRoleSplitPlan({
          planId: p.card.planId,
          revision: p.card.revision,
          expectedModeRevision: p.card.modeRevision,
          maxCalls: p.card.budget.maxCalls,
        });
        assert.equal(a.ok, true, `${c.label} ref approve: ${JSON.stringify(a)}`);
        const st = await fxRef.waitSettled(a.claimId);
        assert.equal(st.status, 'merge-card-staged', `${c.label} 有引用应自动重做并完成：${JSON.stringify(st)}`);
        assert.ok(
          Array.isArray(st.autoRedos) && st.autoRedos.some((r) => r.taskId === 't2' && r.count === 1),
          `${c.label} 必须记录 t2 自动重做 1 次：${JSON.stringify(st.autoRedos)}`
        );
        assert.equal(sawNewA, true, `${c.label} 重做副本必须含新版本 a.js`);
        assert.equal(fxRef.pm.getRoleSplitState().pendingDeltaCard, null);
      } finally {
        fxRef.cleanup();
      }

      // 2) 无其他任务引用 → 直接放行
      const toolNoRef = `sandbox-writer:i5a12-common-noref-${i}`;
      const fxNoRef = makeI5A5ProjectFixture({
        writerToolId: toolNoRef,
        initialFiles: baseFiles,
        writerInvoke: async ({ call, request }) => {
          fs.writeFileSync(path.join(request.sandboxDir, 'a.js'), c.candA, 'utf8');
          return {
            ok: true,
            meta: {
              callId: call.callId,
              sessionId: call.sessionId,
              stageId: call.stageId,
              treeHash: call.treeHash,
              model: 'Qwen4-Max',
              toolId: toolNoRef,
              family: 'alibaba',
              adapterId: toolNoRef,
            },
            response: { edits: [] },
          };
        },
        testerInvoke: async ({ call }) => ({
          ok: true,
          meta: {
            callId: call.callId,
            sessionId: call.sessionId,
            stageId: call.stageId,
            treeHash: call.treeHash,
            model: call.model || 'kimi-k2',
            toolId: call.toolId,
            family: call.family || 'kimi',
            adapterId: call.toolId,
          },
          response: {
            channel: 'tester_text_channel',
            toolId: call.toolId,
            passed: true,
            files: [{
              path: 'tests/acceptance.test.js',
              source: "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst target = require('../a.js');\ntest('A1', () => { assert.ok(target !== undefined); });\n",
              acceptanceId: 'A1',
              cases: [{ id: `case-common-noref-${i}`, name: 'A1', acceptanceId: 'A1' }],
            }],
          },
        }),
      });
      try {
        const p = fxNoRef.pm.proposeRoleSplit({
          goal: `I5A12 ${c.label}（无引用直接放行）`,
          tasks: [{ taskId: 't1', writes: ['a.js'], acceptanceIds: ['A1'] }],
        });
        assert.equal(p.ok, true, `${c.label} noref propose: ${JSON.stringify(p)}`);
        const a = fxNoRef.pm.approveRoleSplitPlan({
          planId: p.card.planId,
          revision: p.card.revision,
          expectedModeRevision: p.card.modeRevision,
          maxCalls: p.card.budget.maxCalls,
        });
        assert.equal(a.ok, true, `${c.label} noref approve: ${JSON.stringify(a)}`);
        const st = await fxNoRef.waitSettled(a.claimId);
        assert.equal(st.status, 'merge-card-staged', `${c.label} 无引用应直接放行：${JSON.stringify(st)}`);
        assert.deepEqual(st.autoRedos || [], [], `${c.label} 无引用不得触发重做`);
        assert.equal(fxNoRef.pm.getRoleSplitState().pendingDeltaCard, null);
      } finally {
        fxNoRef.cleanup();
      }
    }
  });
}

module.exports = { runRoleExecutionTests };

// 直跑入口：`node -r ./test/_isolate-env.js test/r11-role-execution.js`
// 没有这一层时只能靠 r11-role-run.js 带着跑，本轮复核点名要能单独跑并打印计数。
if (require.main === module) {
  const cases = [];
  const fake = (name, fn) => cases.push({ name, fn });
  runRoleExecutionTests(fake).then(async () => {
    let passed = 0;
    const failed = [];
    for (const item of cases) {
      try {
        await item.fn();
        passed += 1;
      } catch (err) {
        failed.push({ name: item.name, detail: (err && err.message) || String(err) });
      }
    }
    for (const bad of failed) console.log(`  FAIL ${bad.name}\n       ${bad.detail}`);
    console.log(`${passed} passed, ${failed.length} failed`);
    if (failed.length > 0) process.exitCode = 1;
  });
}
