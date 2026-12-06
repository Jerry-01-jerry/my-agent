'use strict';

// 写手考卷（evals/writer-exam/）自测：
//   1) 桩模型能跑完整卷 18 题；
//   2) 长任务真的触发了上下文压缩；
//   3) 隐藏测试对未修的初始代码会判失败（负向对照）；
//   4) 没给 key/provider 时跑分脚本干净退出，不静默跑空卷。
//   node test/writer-exam.js

require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const RUNNER = path.join(ROOT, 'evals', 'writer-exam', 'run.cjs');
const TASKS = path.join(ROOT, 'evals', 'writer-exam', 'tasks');

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', cwd: ROOT, timeout: 180000, ...opts });
}

function testStubRunsWholeExam() {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'writer-exam-test-')), 'score.json');
  const r = runNode([RUNNER, '--stub', '--json', out]);
  assert.strictEqual(r.status, 0, '桩模型跑全卷应退出 0，实际 ' + r.status + '\n' + (r.stderr || '') + (r.stdout || ''));
  const record = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.strictEqual(record.total, 18, '考卷应有 18 题');
  assert.strictEqual(record.passed, 18, '桩模型应全通过，实际 ' + record.passed);
  assert.ok(record.tokens > 0, '应统计到 token');
  assert.ok(record.toolCalls >= 12, '应统计到工具调用次数');
}

function testLongTasksCompact() {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'writer-exam-test-')), 'score.json');
  const r = runNode([RUNNER, '--stub', '--json', out, '--tasks', 't11-log-report,t12-shared-util']);
  assert.strictEqual(r.status, 0, '两道长任务都应通过，实际 ' + r.status + '\n' + (r.stderr || ''));
  const record = JSON.parse(fs.readFileSync(out, 'utf8'));
  const longRows = record.rows.filter((row) => ['t11-log-report', 't12-shared-util'].includes(row.id));
  assert.strictEqual(longRows.length, 2);
  for (const row of longRows) {
    assert.ok(row.compactions > 0, row.id + ' 应触发上下文压缩，实际 ' + row.compactions);
  }
}

function testGraderRejectsUnfixedCode() {
  // 直接用初始代码（bug 未修）跑隐藏测试，必须退出 1。
  const src = path.join(TASKS, 't05-avg-bug', 'project');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writer-exam-fresh-'));
  fs.cpSync(src, dir, { recursive: true });
  const r = runNode([path.join(TASKS, 't05-avg-bug', 'grader.cjs'), dir]);
  assert.strictEqual(r.status, 1, '未修的代码应被判失败，实际退出码 ' + r.status);
  assert.ok(/期望|失败|require/.test(r.stdout || ''), '失败原因应可读，实际 ' + r.stdout);
}

function testTodoGraderIgnoresStaleStore() {
  // t10 判分前必须清掉写手自测留下的 todos.json，否则 add 会追加到旧数组，
  // 第二行变成自测条目（真跑失败原因就是 "第二行是 2. 写代码"）。
  const { SCRIPTS } = require('../evals/writer-exam/stub-model.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writer-exam-t10-stale-'));
  fs.cpSync(path.join(TASKS, 't10-todo-cli', 'project'), dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  const writeStep = SCRIPTS['t10-todo-cli']()
    .find((step) => step.name === 'write_file' && step.args.path === 'bin/todo.js');
  fs.writeFileSync(path.join(dir, 'bin', 'todo.js'), writeStep.args.content);
  fs.writeFileSync(path.join(dir, 'todos.json'), JSON.stringify(['写代码', '写周报'], null, 2));
  const r = runNode([path.join(TASKS, 't10-todo-cli', 'grader.cjs'), dir]);
  assert.strictEqual(r.status, 0, '残留 todos.json 不应影响判分，实际退出码 ' + r.status + '\n' + (r.stdout || '') + (r.stderr || ''));
  assert.ok(fs.existsSync(path.join(dir, 'todos.json')), '判分不应改动写手作业区里的原文件');
}

function testRunnerRefusesWithoutKey() {
  const env = { ...process.env };
  delete env.DEEPSEEK_API_KEY;
  const r = runNode([RUNNER, '--provider', 'deepseek'], { env });
  assert.strictEqual(r.status, 2, '没 key 时应退出 2，实际 ' + r.status);
  assert.ok(/DEEPSEEK_API_KEY/.test(r.stderr || ''), '应提示缺哪个环境变量，实际 ' + r.stderr);
}


function testEverySkillHasATask() {
  // E4：skills/library/ 里的每份说明书都必须在考卷里有题，题里指的说明书也必须存在。
  const library = path.join(ROOT, 'skills', 'library');
  const skillDirs = fs.existsSync(library)
    ? fs.readdirSync(library, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(library, e.name, 'SKILL.md')))
      .map((e) => e.name)
    : [];
  assert.ok(skillDirs.length >= 6, '说明书库至少应有 6 份，实际 ' + skillDirs.length);
  const owners = new Map();
  for (const id of fs.readdirSync(TASKS)) {
    const metaPath = path.join(TASKS, id, 'meta.json');
    if (!fs.existsSync(metaPath)) continue;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!meta.skill) continue;
    assert.ok(skillDirs.includes(meta.skill), id + ' 指向的说明书不存在：' + meta.skill);
    owners.set(meta.skill, (owners.get(meta.skill) || 0) + 1);
  }
  const uncovered = skillDirs.filter((name) => !owners.has(name));
  assert.deepStrictEqual(uncovered, [], '这些说明书还没有考过的题：' + uncovered.join('、'));
}

function main() {
  const tests = [
    ['桩模型跑完整卷 18 题', testStubRunsWholeExam],
    ['两道长任务都触发压缩', testLongTasksCompact],
    ['隐藏测试会判失败未修代码', testGraderRejectsUnfixedCode],
    ['t10 判分前忽略自测残留', testTodoGraderIgnoresStaleStore],
    ['缺 key 时脚本干净退出', testRunnerRefusesWithoutKey],
    ['每份说明书都有题在考', testEverySkillHasATask],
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
