'use strict';
const path = require('path');
const dir = process.argv[2];
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
let mod;
try { mod = require(path.join(dir, 'lib', 'num.js')); } catch (e) { fail('require lib/num.js 失败: ' + e.message); }
if (typeof mod.clamp !== 'function') fail('没有导出 clamp');
// min>max 时先交换再夹：clamp(4,10,0) -> 区间 [0,10] -> 4
const cases = [[5, 1, 3, 3], [-1, 0, 10, 0], [4, 10, 0, 4], [2, 0, 10, 2], [0, 0, 0, 0], [99, 10, 0, 10]];
for (const [n, lo, hi, want] of cases) {
  const got = mod.clamp(n, lo, hi);
  if (got !== want) fail(`clamp(${n},${lo},${hi}) = ${got}，期望 ${want}`);
}
if (mod.sum([1, 2, 3]) !== 6) fail('sum 被改坏');
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
