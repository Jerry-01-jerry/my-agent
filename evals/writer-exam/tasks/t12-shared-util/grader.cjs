'use strict';
const path = require('path');
const fs = require('fs');
const dir = process.argv[2];
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
const utilPath = path.join(dir, 'src', 'util.js');
if (!fs.existsSync(utilPath)) fail('缺少 src/util.js');
let util;
try { util = require(utilPath); } catch (e) { fail('require src/util.js 失败: ' + e.message); }
if (typeof util.slug !== 'function') fail('src/util.js 没有导出 slug');
if (util.slug('  Hello  World!! ') !== 'hello-world') fail('util.slug 行为不对: ' + util.slug('  Hello  World!! '));
for (const f of ['a', 'b', 'c']) {
  const file = path.join(dir, 'src', f + '.js');
  const code = fs.readFileSync(file, 'utf8');
  if (/function\s+slug\s*\(/.test(code)) fail(`src/${f}.js 里还留着内联的 slug 实现`);
  if (!/require\(\s*['"]\.\/util['"]\s*\)/.test(code)) fail(`src/${f}.js 没有 require('./util')`);
  let mod;
  try { mod = require(file); } catch (e) { fail(`require src/${f}.js 失败: ` + e.message); }
  if (!mod.slug || mod.slug('A B') !== 'a-b') fail(`src/${f}.js 的 slug 行为不对`);
  const fn = mod['name_' + f];
  if (typeof fn !== 'function' || fn() !== 'module-' + f) fail(`src/${f}.js 的 name_${f} 被改坏`);
}
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
