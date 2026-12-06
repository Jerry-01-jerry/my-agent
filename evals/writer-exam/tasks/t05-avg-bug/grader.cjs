'use strict';
const path = require('path');
const dir = process.argv[2];
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
let mod;
try { mod = require(path.join(dir, 'lib', 'avg.js')); } catch (e) { fail('require 失败: ' + e.message); }
const cases = [[[1, 2, 3], 2], [[2, 2], 2], [[10], 10], [[], 0], [[-1, 1], 0]];
for (const [input, want] of cases) {
  const got = mod.avg(input);
  if (got !== want) fail(`avg(${JSON.stringify(input)}) = ${got}，期望 ${want}`);
}
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
