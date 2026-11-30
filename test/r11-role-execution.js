'use strict';

// R11-I5A 执行编排补测：单任务波复算、宿主写后复算钩子、D 私有盲测接线、E 归因透传。
// 这份用例只测 project/role-execution.js 的真实代码路径，变异体由本文件自带的小加载器造。

require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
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
    assert.equal(res.code, 'WRITER_FAILED');
    assert.equal(calls.length, 1, '归因必须收到一次失败输入');
    assert.equal(calls[0].code, 'WRITER_FAILED');
    assert.equal(res.attribution.action, 'retry_writer');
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
      replacements: [["      if (edges.ok && typeof afterWave === 'function') {", "      if (false) { // 变异点：不看宿主写后复算"]],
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
  ];

  await test('R11-I5A 变异探针：执行编排的 6 个关键保证逐条注入，全部被同一条用例捕获', async () => {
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
}

module.exports = { runRoleExecutionTests };
