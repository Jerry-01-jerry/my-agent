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
