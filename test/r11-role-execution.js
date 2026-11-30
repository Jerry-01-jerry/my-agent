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
            edits: (request.allowedPaths || []).map((rel) => ({ path: rel, content: `module.exports = { updated: "${rel}" };\n` })),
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
      assert.equal(runState.status, 'writers-done', JSON.stringify(runState));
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
      assert.equal(runState.status, 'awaiting-delta', `宿主自算契约变更必须停在 awaiting-delta：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'DELTA_APPROVAL_REQUIRED');
      assert.equal(testerCallsA, 0, 'C1 拦住契约签名变更后绝不能进入 D 盲测');
      const deltaCard = fxHostDerived.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(deltaCard && deltaCard.deltaId, '必须暂存真实差额卡');
      assert.deepEqual(deltaCard.delta.addedContracts, ['c-a']);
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
      assert.equal(runState.status, 'awaiting-delta', JSON.stringify(runState));
      assert.equal(testerCallsB, 0, '同 ID 契约变更必须在 C1 拦截，不得进入 D 报 TEST_STALE_CONTRACT');
      const deltaCard = fxDeclared.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(deltaCard && deltaCard.delta.addedContracts.includes('c-a'));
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
            { path: 'a.js', content: 'module.exports = { keep: true, cleaned: true };\n' },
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
      assert.equal(runState.status, 'writers-done', `批准的 deletes 必须走通租约与冻结：${JSON.stringify(runState)}`);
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
      assert.equal(rEdge.status, 'awaiting-delta', JSON.stringify(rEdge));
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
        assert.equal(runState.status, 'awaiting-delta', `${pat.label} 必须触发 C1 差额卡：${JSON.stringify(runState)}`);
        assert.equal(runState.code, 'DELTA_APPROVAL_REQUIRED');
        assert.equal(testerCalls, 0, `${pat.label} 不得进入 D 盲测`);
        const deltaCard = fx.pm.getRoleSplitState().pendingDeltaCard;
        assert.ok(deltaCard && deltaCard.delta.addedContracts.includes('c-ind'), JSON.stringify(deltaCard));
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
        assert.equal(runState.status, 'writers-done', `${item.label} 导出面未变应进入 D 并完成：${JSON.stringify(runState)}`);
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
      assert.equal(writerCalls, 2, '同波两件任务应各调用写手一次');
      assert.equal(runState.status, 'awaiting-delta', `后份沙盒不得覆盖首份实算新签名：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'DELTA_APPROVAL_REQUIRED');
      assert.equal(testerCalls, 0, 'C1 检出契约变更后不得进入 D 盲测');
      const deltaCard = fx.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(deltaCard && deltaCard.delta.addedContracts.includes('c-ab'), JSON.stringify(deltaCard));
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
      const proposed = fx.pm.proposeRoleSplit({
        goal: '纯删除任务：只删 obsolete.js，不改其他文件',
        tasks: [{ taskId: 'del-only', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, `纯删除任务出卡必须通过：${JSON.stringify(proposed)}`);
      assert.equal(proposed.card.classification.dispatchAllowed, true);
      assert.equal(proposed.card.classification.needsCompletion, false);

      const approved = fx.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, `纯删除任务批准必须通过：${JSON.stringify(approved)}`);

      const runState = await fx.waitSettled(approved.claimId);
      assert.equal(runState.status, 'writers-done', `纯删除任务应完整通过 D 盲测（不报 EMPTY_RESOLUTION）：${JSON.stringify(runState)}`);
      assert.deepEqual(runState.deletedPaths, ['obsolete.js']);
      assert.ok(Array.isArray(runState.sensitiveOps) && runState.sensitiveOps.some((s) => s.id === 'delete:obsolete.js'));
      assert.ok(
        testerPackSeen && Array.isArray(testerPackSeen.publicEntries)
        && testerPackSeen.publicEntries.some((e) => e.specifier === './a.js'),
        `仅删除任务盲测公开入口应回退到冻结树存活源码 ./a.js：${JSON.stringify(testerPackSeen)}`
      );
      assert.equal(fs.existsSync(path.join(fx.projDir, 'obsolete.js')), true, '未经合并发布批准前，真实目录不得删除');

      const staged = fx.pm.stageRoleSplitMergeCard({
        finalTreeHash: runState.frozenTreeHash,
        baselineTreeHash: 'a'.repeat(64),
        ops: [{ relPath: 'obsolete.js', op: 'delete', beforeHash: 'd'.repeat(64), afterHash: null }],
      });
      assert.equal(staged.ok, true, JSON.stringify(staged));
      assert.ok(staged.mergeCard.sensitiveOps.some((s) => s.id === 'delete:obsolete.js'));

      let publishCalls = 0;
      const applyFn = async () => {
        publishCalls += 1;
        return { ok: true, receipt: { id: 'rcpt-del-only-1' } };
      };
      const noConfirm = await fx.pm.approveRoleSplitMerge({
        mergeCardId: staged.mergeCard.mergeCardId,
        mergeCardVersion: staged.mergeCard.mergeCardVersion,
      }, undefined, applyFn);
      assert.equal(noConfirm.ok, false);
      assert.equal(noConfirm.code, 'SENSITIVE_OP_UNAPPROVED');
      assert.equal(publishCalls, 0);

      const emptyConfirm = await fx.pm.approveRoleSplitMerge({
        mergeCardId: staged.mergeCard.mergeCardId,
        mergeCardVersion: staged.mergeCard.mergeCardVersion,
        approvedSensitiveOps: [],
      }, undefined, applyFn);
      assert.equal(emptyConfirm.ok, false);
      assert.equal(emptyConfirm.code, 'SENSITIVE_OP_UNAPPROVED');
      assert.equal(publishCalls, 0);

      const wrongConfirm = await fx.pm.approveRoleSplitMerge({
        mergeCardId: staged.mergeCard.mergeCardId,
        mergeCardVersion: staged.mergeCard.mergeCardVersion,
        approvedSensitiveOps: ['delete:a.js'],
      }, undefined, applyFn);
      assert.equal(wrongConfirm.ok, false);
      assert.equal(wrongConfirm.code, 'SENSITIVE_OP_UNAPPROVED');
      assert.equal(publishCalls, 0);

      const confirmed = await fx.pm.approveRoleSplitMerge({
        mergeCardId: staged.mergeCard.mergeCardId,
        mergeCardVersion: staged.mergeCard.mergeCardVersion,
        approvedSensitiveOps: ['delete:obsolete.js'],
      }, undefined, applyFn);
      assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
      assert.equal(publishCalls, 1);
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
      assert.equal(runState.status, 'awaiting-delta', `多 declarator 间接导出变更必须触发 C1 差额卡：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'DELTA_APPROVAL_REQUIRED');
      assert.equal(testerCallsMulti, 0, 'C1 拦住多 declarator 签名变更后不得启动 D');
      const deltaCard = fxMulti.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(deltaCard && deltaCard.delta.addedContracts.includes('c-multi'), JSON.stringify(deltaCard));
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
      assert.equal(runState.status, 'awaiting-delta', `AST 解析失败必须保守触发 C1 差额卡：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'DELTA_APPROVAL_REQUIRED');
      assert.equal(testerCallsParse, 0, 'AST 解析失败不得当作无变化进入 D 盲测');
      const deltaCard = fxParse.pm.getRoleSplitState().pendingDeltaCard;
      assert.ok(deltaCard && deltaCard.delta.addedContracts.includes('c-parse-fail'), JSON.stringify(deltaCard));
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
      const proposed = fxStrict.pm.proposeRoleSplit({
        goal: '纯删除：清单仅导出 ./a.js，不得泄露内部模块和测试文件',
        tasks: [{ taskId: 'del-strict', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxStrict.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxStrict.waitSettled(approved.claimId);
      assert.equal(runState.status, 'writers-done', JSON.stringify(runState));
      const specs = (testerPackSeen && Array.isArray(testerPackSeen.publicEntries) ? testerPackSeen.publicEntries : []).map((e) => e.specifier);
      assert.deepEqual(specs, ['./a.js'], `仅删除盲测接口包只能包含清单公开入口 ./a.js，实际：${JSON.stringify(specs)}`);
    } finally {
      fxStrict.cleanup();
    }

    // 2) 清单未声明任何真实公开入口（只剩 internal.js 与 test.js）→ 拒绝、零调测试员并走 E 归因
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
      writerInvoke: async ({ call }) => ({
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: 'Qwen4-Max',
          toolId: toolNoPub,
          family: 'alibaba',
          adapterId: toolNoPub,
        },
        response: {
          edits: [{ path: 'obsolete.js', operation: 'delete' }],
        },
      }),
      testerInvoke: async () => {
        testerCallsNoPub += 1;
        return { ok: true, response: { channel: 'tester_text_channel', passed: true, files: [] } };
      },
    });
    try {
      const proposed = fxNoPub.pm.proposeRoleSplit({
        goal: '纯删除：无清单公开入口必须拒绝并走 E 归因',
        tasks: [{ taskId: 'del-nopub', writes: [], deletes: ['obsolete.js'], acceptanceIds: ['A1'] }],
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const approved = fxNoPub.pm.approveRoleSplitPlan({
        planId: proposed.card.planId,
        revision: proposed.card.revision,
        expectedModeRevision: proposed.card.modeRevision,
        maxCalls: proposed.card.budget.maxCalls,
      });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const runState = await fxNoPub.waitSettled(approved.claimId);
      assert.equal(runState.status, 'failed', `无真实公开入口必须失败拒绝：${JSON.stringify(runState)}`);
      assert.equal(runState.code, 'PUBLIC_ENTRY_UNAVAILABLE', JSON.stringify(runState));
      assert.equal(runState.stage, 'blind', JSON.stringify(runState));
      assert.equal(testerCallsNoPub, 0, '无真实公开入口时绝不能启动测试员');
      assert.ok(runState.attribution && typeof runState.attribution === 'object', `拒绝后必须走 E 归因：${JSON.stringify(runState)}`);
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
      assert.equal(runState.status, 'awaiting-delta', JSON.stringify(runState));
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
      assert.equal(runState.status, 'writers-done', JSON.stringify(runState));
      assert.ok(Array.isArray(runState.writerContracts) && runState.writerContracts.length === 1, JSON.stringify(runState.writerContracts));
      assert.deepEqual(runState.writerContracts[0].contracts, [], `未改导出面的写手不得回传未改动的批准契约：${JSON.stringify(runState.writerContracts[0])}`);
    } finally {
      fxClean.cleanup();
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
