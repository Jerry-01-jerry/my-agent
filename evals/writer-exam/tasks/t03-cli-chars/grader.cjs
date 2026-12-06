'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const dir = process.argv[2];
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 't03-')), 'f.txt');
fs.writeFileSync(file, 'a\nbb\n');
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
function run(args) {
  const r = spawnSync(process.execPath, [path.join(dir, 'bin', 'count.js'), file, ...args], { encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const plain = run([]);
if (plain.out !== 'lines: 2') fail(`不带开关输出 ${JSON.stringify(plain.out)}，期望 "lines: 2"`);
const chars = run(['--chars']);
if (chars.out !== 'chars: 5') fail(`--chars 输出 ${JSON.stringify(chars.out)}，期望 "chars: 5"`);
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
