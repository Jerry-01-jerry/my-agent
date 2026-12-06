'use strict';
const path = require('path');
const dir = process.argv[2];
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
let mod;
try { mod = require(path.join(dir, 'lib', 'text.js')); } catch (e) { fail('require lib/text.js 失败: ' + e.message); }
if (typeof mod.slugify !== 'function') fail('没有导出 slugify 函数');
const cases = [
  ['Hello   World!!', 'hello-world'],
  ['--Lead and Trail--', 'lead-and-trail'],
  ['A_b/c', 'a-b-c'],
  ['', ''],
];
for (const [input, want] of cases) {
  const got = mod.slugify(input);
  if (got !== want) fail(`slugify(${JSON.stringify(input)}) = ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}`);
}
if (typeof mod.trimTitle !== 'function' || mod.trimTitle('  x  ') !== 'x') fail('trimTitle 行为被破坏');
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
