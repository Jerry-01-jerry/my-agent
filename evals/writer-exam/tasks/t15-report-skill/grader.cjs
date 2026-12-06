'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };
let text;
try { text = fs.readFileSync(path.join(dir, 'report.md'), 'utf8'); } catch (e) { fail('没有 report.md: ' + e.message); }
const heads = ['## 结论', '## 证据', '## 影响', '## 建议'];
let cursor = -1;
for (const h of heads) {
  const at = text.indexOf(h);
  if (at < 0) fail('缺少标题 ' + h);
  if (at < cursor) fail('标题顺序不对：' + h + ' 出现在前面标题之前');
  cursor = at;
}
function section(name) {
  const start = text.indexOf('## ' + name);
  const rest = text.slice(start + 3 + name.length);
  const end = rest.indexOf('\n## ');
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}
const concl = section('结论').split(/\n/).filter((l) => l.trim());
if (concl.length === 0) fail('结论是空的');
if (concl.length > 3) fail('结论有 ' + concl.length + ' 行，超过 3 行');
const evid = section('证据');
const refs = evid.match(/notes\/incident\.md:\d+/g) || [];
if (refs.length < 3) fail('证据里带行号的引用只有 ' + refs.length + ' 条，至少要 3 条');
if (!/03:1[2-7]/.test(text)) fail('没有引用记录里的时间点（03:12–03:17）');
const impact = section('影响');
if ([...impact].length < 8) fail('影响写得太空');
const advice = section('建议');
const items = advice.split(/\n/).filter((l) => /^\s*\d+[.、)]/.test(l));
if (items.length < 2) fail('建议少于 2 条编号条目');
if (!/验证/.test(advice)) fail('建议里没写验证方式');
console.log(JSON.stringify({ pass: true, reason: `ok（结论 ${concl.length} 行，证据引用 ${refs.length} 条，建议 ${items.length} 条）` }));
process.exit(0);
