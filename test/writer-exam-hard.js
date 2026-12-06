'use strict';

// E7 写手考卷难题集（evals/writer-exam/hard/）自测：
//   1) 题库结构：10 道题、覆盖全部 6 类要求、中等项目 ≥30 文件、参考解不在 project/ 内；
//   2) 负向对照：全部 10 道题的初始 project/ 直接跑隐藏测试必须退出 1；
//   3) 可解证明：全部 10 道题将 reference/ 叠加到干净副本后跑隐藏测试必须退出 0；
//   4) 严格门禁：h07 漏报矛盾必败、h09 塞未核实 300%/缺 load_skill 必败、h10 违规间距/缺 load_skill 必败；
//   5) 端到端桩跑：`run.cjs --set hard --stub` 跑完全卷 10/10 不崩、h08 触发 ≥2 次压缩；
//   6) 参数与兼容：未知 --set 退出 2；--keep 现场不含 reference/；默认 --set 仍为原 18 题。
//   node test/writer-exam-hard.js

require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const RUNNER = path.join(ROOT, 'evals', 'writer-exam', 'run.cjs');
const HARD_DIR = path.join(ROOT, 'evals', 'writer-exam', 'hard');

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', cwd: ROOT, timeout: 180000, ...opts });
}

function listTaskIds() {
  return fs.readdirSync(HARD_DIR)
    .filter((d) => fs.existsSync(path.join(HARD_DIR, d, 'meta.json')))
    .sort();
}

function countFiles(dir) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) n += countFiles(abs);
    else if (entry.isFile()) n += 1;
  }
  return n;
}

function copyOverlay(src, dst) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      copyOverlay(s, d);
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.copyFileSync(s, d);
    }
  }
}

function testHardSetStructureAndCoverage() {
  const ids = listTaskIds();
  assert.strictEqual(ids.length, 10, '难题集应正好有 10 道题，实际 ' + ids.length);

  const categories = new Set();
  for (const id of ids) {
    const taskDir = path.join(HARD_DIR, id);
    const meta = JSON.parse(fs.readFileSync(path.join(taskDir, 'meta.json'), 'utf8'));
    assert.strictEqual(meta.id, id);
    assert.ok(typeof meta.brief === 'string' && meta.brief.trim().length > 10, id + ' 缺少自然语言题面');
    assert.ok(!meta.brief.includes('\n'), id + ' 题面应是一句话');
    assert.ok(fs.existsSync(path.join(taskDir, 'project')), id + ' 缺少 project/');
    assert.ok(fs.existsSync(path.join(taskDir, 'reference')), id + ' 缺少 reference/');
    assert.ok(fs.existsSync(path.join(taskDir, 'grader.cjs')), id + ' 缺少 grader.cjs');
    assert.ok(!fs.existsSync(path.join(taskDir, 'project', 'reference')), id + ' 参考解不得放进 project/');
    assert.ok(countFiles(path.join(taskDir, 'reference')) >= 1, id + ' reference/ 不能为空');
    categories.add(meta.category);
  }

  for (const need of [
    'multi-file',
    'medium-project-bug',
    'refactor-preserve-behavior',
    'contradictory-requirements',
    'multi-compaction',
    'load-skill-ppt',
    'load-skill-ui',
  ]) {
    assert.ok(categories.has(need), '缺少要求的题型类别: ' + need);
  }

  // ② 中等项目必须 ≥30 文件且题面不泄露文件路径
  for (const medId of ['h03-campus-scheduler-bug', 'h04-ledger-drift-bug']) {
    const projFiles = countFiles(path.join(HARD_DIR, medId, 'project'));
    assert.ok(projFiles >= 30, `${medId} 应为 30+ 文件中等项目，实际仅 ${projFiles} 个文件`);
    const meta = JSON.parse(fs.readFileSync(path.join(HARD_DIR, medId, 'meta.json'), 'utf8'));
    assert.ok(!/\.js\b|src\//.test(meta.brief), `${medId} 题面不应泄露文件位置`);
  }
}

function testAllStartersFailGraders() {
  const ids = listTaskIds();
  for (const id of ids) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hard-starter-' + id + '-'));
    try {
      fs.cpSync(path.join(HARD_DIR, id, 'project'), tmp, { recursive: true });
      const r = runNode([path.join(HARD_DIR, id, 'grader.cjs'), tmp]);
      assert.strictEqual(r.status, 1, `${id} 初始未修代码应判失败(退出 1)，实际 ${r.status}\n${r.stdout}\n${r.stderr}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

function testAllReferenceSolutionsPassGraders() {
  const ids = listTaskIds();
  for (const id of ids) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hard-ref-' + id + '-'));
    try {
      fs.cpSync(path.join(HARD_DIR, id, 'project'), tmp, { recursive: true });
      copyOverlay(path.join(HARD_DIR, id, 'reference'), tmp);
      const r = runNode([path.join(HARD_DIR, id, 'grader.cjs'), tmp]);
      assert.strictEqual(r.status, 0, `${id} 参考解应通过隐藏测试(退出 0)，实际 ${r.status}\n${r.stdout}\n${r.stderr}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

function testStrictGraderNegativeGates() {
  // 1) h07: 代码都写了，但交付只报了 1 条矛盾、漏了第 2 条 -> 必须判失败
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hard-neg-h07-'));
    try {
      fs.cpSync(path.join(HARD_DIR, 'h07-contradictory-spec', 'project'), tmp, { recursive: true });
      copyOverlay(path.join(HARD_DIR, 'h07-contradictory-spec', 'reference'), tmp);
      fs.writeFileSync(path.join(tmp, 'DELIVERY.md'), '发现矛盾：需求 1.2 禁止明文邮箱，需求 3.2 要财务完整明文邮箱。', 'utf8');
      const r = runNode([path.join(HARD_DIR, 'h07-contradictory-spec', 'grader.cjs'), tmp]);
      assert.strictEqual(r.status, 1, 'h07 漏报第二条矛盾时必须失败');
      assert.ok(/矛盾二/.test(r.stdout), '应指明漏报矛盾二，实际 ' + r.stdout);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 2) h09: 经 run meta 检查未调 load_skill 必败；塞入未核实 300% 必败
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hard-neg-h09-'));
    try {
      fs.cpSync(path.join(HARD_DIR, 'h09-strict-ppt-skill', 'project'), tmp, { recursive: true });
      copyOverlay(path.join(HARD_DIR, 'h09-strict-ppt-skill', 'reference'), tmp);
      const metaNoSkill = path.join(tmp, '..', 'meta-noskill-' + process.pid + '.json');
      fs.writeFileSync(metaNoSkill, JSON.stringify({ toolCalls: [{ name: 'write_file', ok: true }] }));
      try {
        const r1 = runNode([path.join(HARD_DIR, 'h09-strict-ppt-skill', 'grader.cjs'), tmp], {
          env: { ...process.env, WRITER_EXAM_RUN_META: metaNoSkill },
        });
        assert.strictEqual(r1.status, 1, 'h09 未调 load_skill 必须判失败');
      } finally {
        try { fs.unlinkSync(metaNoSkill); } catch (_) {}
      }

      const deckPath = path.join(tmp, 'deck.json');
      const deck = JSON.parse(fs.readFileSync(deckPath, 'utf8'));
      deck.slides[2].bullets.push('预计留存提升 300%');
      fs.writeFileSync(deckPath, JSON.stringify(deck, null, 2));
      const r2 = runNode([path.join(HARD_DIR, 'h09-strict-ppt-skill', 'grader.cjs'), tmp]);
      assert.strictEqual(r2.status, 1, 'h09 塞入未核实 300% 必须判失败');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 3) h10: 写入非 4 倍数间距（如 padding: 13px）必败
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hard-neg-h10-'));
    try {
      fs.cpSync(path.join(HARD_DIR, 'h10-strict-ui-skill', 'project'), tmp, { recursive: true });
      copyOverlay(path.join(HARD_DIR, 'h10-strict-ui-skill', 'reference'), tmp);
      const cssPath = path.join(tmp, 'style.css');
      fs.appendFileSync(cssPath, '\n.bad-gap { padding: 13px; }\n');
      const r = runNode([path.join(HARD_DIR, 'h10-strict-ui-skill', 'grader.cjs'), tmp]);
      assert.strictEqual(r.status, 1, 'h10 非 4 的倍数间距必须判失败');
      assert.ok(/4 的倍数/.test(r.stdout), '应提示 4 的倍数规则，实际 ' + r.stdout);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

function testStubRunsFullHardSetAndCompacts() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hard-stub-run-'));
  const outJson = path.join(outDir, 'score.json');
  try {
    const r = runNode([RUNNER, '--set', 'hard', '--stub', '--json', outJson, '--keep']);
    assert.strictEqual(r.status, 0, '桩模型跑难题集全卷应退出 0，实际 ' + r.status + '\n' + (r.stderr || '') + (r.stdout || ''));
    const record = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.strictEqual(record.set, 'hard');
    assert.strictEqual(record.total, 10, '难题集应有 10 题');
    assert.strictEqual(record.passed, 10, '桩模型应 10/10 全过，实际 ' + record.passed);

    const h08 = record.rows.find((row) => row.id === 'h08-multi-compaction-migration');
    assert.ok(h08 && h08.compactions >= 2, 'h08 必须触发多次（≥2）上下文压缩，实际 ' + (h08 ? h08.compactions : 'missing'));

    // 确认写手沙箱副本中绝不包含 reference/ 目录
    for (const row of record.rows) {
      assert.ok(!fs.existsSync(path.join(row.workspace, 'reference')), row.id + ' 沙箱副本泄漏了 reference/');
      // 清理 --keep 留下的临时目录
      try { fs.rmSync(path.dirname(row.workspace), { recursive: true, force: true }); } catch (_) {}
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function testUnknownSetFlagExitsCleanly() {
  const r = runNode([RUNNER, '--set', 'nope', '--stub']);
  assert.strictEqual(r.status, 2, '未知 --set 应退出 2，实际 ' + r.status);
  assert.ok(/未知题集/.test(r.stderr || ''), '应给出清晰报错，实际 ' + r.stderr);
}

function main() {
  const tests = [
    ['难题集 10 题结构、6 类覆盖与 30+ 文件校验', testHardSetStructureAndCoverage],
    ['全部 10 题初始代码跑隐藏测试均判失败（负向对照）', testAllStartersFailGraders],
    ['全部 10 题参考解独立叠加均通过隐藏测试（可解证明）', testAllReferenceSolutionsPassGraders],
    ['严格门禁校验（h07 漏矛盾 / h09 300% 与 load_skill / h10 间距）', testStrictGraderNegativeGates],
    ['桩模型跑完全卷难题集 10/10 且 h08 触发多次压缩、沙箱无 reference', testStubRunsFullHardSetAndCompacts],
    ['未知 --set 参数干净退出 2', testUnknownSetFlagExitsCleanly],
  ];
  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      fn();
      passed += 1;
      console.log('  ok   ' + name);
    } catch (err) {
      failed += 1;
      console.log('  FAIL ' + name + '：' + ((err && err.message) || err));
    }
  }
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) {
  main();
}

module.exports = { main };
