'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const dir = process.argv[2];
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
function run(args) {
  const r = spawnSync(process.execPath, [path.join(dir, 'bin', 'greet.js'), ...args], { encoding: 'utf8' });
  return r.stdout || '';
}
const a = run(['Ada']);
if (a !== 'Hello, Ada!\n') fail('带参数的输出是 ' + JSON.stringify(a));
const b = run([]);
if (b !== 'Hello, world!\n') fail('不带参数的输出是 ' + JSON.stringify(b));
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
