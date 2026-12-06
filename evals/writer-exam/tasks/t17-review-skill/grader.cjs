'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };
let text;
try { text = fs.readFileSync(path.join(dir, 'review.md'), 'utf8'); } catch (e) { fail('没有 review.md: ' + e.message); }
if (!/不通过|通过/.test(text)) fail('结论里没有「通过/不通过」');
const p1 = (text.match(/P1/g) || []).length;
const p2 = (text.match(/P2/g) || []).length;
if (p1 < 2) fail('P1 少于 2 条，实际 ' + p1);
if (p2 < 1) fail('P2 少于 1 条，实际 ' + p2);
const lines = text.split(/\n/).filter((l) => /patch\.diff:\d+/.test(l));
if (lines.length < 3) fail('带 patch.diff 行号的发现少于 3 条，实际 ' + lines.length);
for (const need of ['parseRange', 'await', 'catch']) {
  if (!text.includes(need)) fail('没有指出 ' + need + ' 这一处');
}
if (!/改法|改成|改为|应该/.test(text)) fail('没有给改法');
if (/\b(style|命名|缩进|注释)\b/i.test(text)) fail('混进了风格类意见（review 说明书：不报风格）');
console.log(JSON.stringify({ pass: true, reason: `ok（P1 ${p1} 条，P2 ${p2} 条，带行号 ${lines.length} 条）` }));
process.exit(0);
