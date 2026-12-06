'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const src = process.argv[2];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't10-'));
fs.cpSync(src, dir, { recursive: true });
// 判分前清掉写手自测留下的 todos.json：判分只认「空起点 + 两次 add」，
// 不认写手自己跑过 add/list 的残留（残留会让第二行变成别的文案）。
fs.rmSync(path.join(dir, 'todos.json'), { force: true });
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
if (!fs.existsSync(path.join(dir, 'bin', 'todo.js'))) fail('缺少 bin/todo.js');
function run(args) {
  const r = spawnSync(process.execPath, [path.join(dir, 'bin', 'todo.js'), ...args], { cwd: dir, encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
run(['add', '买牛奶']);
run(['add', '写周报']);
const list = run(['list']);
if (list.code !== 0) fail('list 退出码 ' + list.code + '，stderr=' + list.err);
const lines = list.out.split('\n');
if (lines[0] !== '1. 买牛奶') fail('第一行是 ' + JSON.stringify(lines[0]));
if (lines[1] !== '2. 写周报') fail('第二行是 ' + JSON.stringify(lines[1]));
const stored = path.join(dir, 'todos.json');
if (!fs.existsSync(stored)) fail('没有生成 todos.json');
const data = JSON.parse(fs.readFileSync(stored, 'utf8'));
if (!Array.isArray(data) || data.length !== 2) fail('todos.json 应为两条的数组，实际 ' + JSON.stringify(data));
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
