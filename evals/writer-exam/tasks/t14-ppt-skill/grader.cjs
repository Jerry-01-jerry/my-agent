'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };
let deck;
try { deck = JSON.parse(fs.readFileSync(path.join(dir, 'deck.json'), 'utf8')); } catch (e) { fail('deck.json 缺失或不是合法 JSON: ' + e.message); }
for (const k of ['title', 'audience', 'minutes', 'slides', 'sources']) if (!(k in deck)) fail('deck.json 缺字段 ' + k);
if (!Array.isArray(deck.slides)) fail('slides 不是数组');
if (deck.slides.length < 6 || deck.slides.length > 9) fail('页数应在 6–9，实际 ' + deck.slides.length);
if (typeof deck.minutes !== 'number' || deck.minutes <= 0) fail('minutes 不是正数');
const visuals = new Set(['图', '表', '截图', '数字', '无']);
deck.slides.forEach((s, i) => {
  const n = i + 1;
  if (!s || typeof s.title !== 'string' || !s.title.trim()) fail('第 ' + n + ' 页没有标题');
  if (!Array.isArray(s.bullets)) fail('第 ' + n + ' 页 bullets 不是数组');
  if (s.bullets.length > 5) fail('第 ' + n + ' 页要点超过 5 条');
  if (i === 0 && s.bullets.length > 2) fail('封面要点超过 2 条');
  for (const b of s.bullets) {
    const len = [...String(b)].length;
    if (len > 20) fail('第 ' + n + ' 页要点「' + b + '」有 ' + len + ' 字，超过 20');
  }
  if (typeof s.note !== 'string' || !s.note.trim()) fail('第 ' + n + ' 页没有口播备注');
  if (!visuals.has(s.visual)) fail('第 ' + n + ' 页 visual 不在 图/表/截图/数字/无 里');
});
if (!Array.isArray(deck.sources) || deck.sources.length < 3) fail('sources 少于 3 条');
const joined = deck.sources.join(' ');
for (const need of ['tests.txt', 'cost.txt']) if (!joined.includes(need)) fail('sources 里没有 ' + need);
if (!/933/.test(JSON.stringify(deck))) fail('没有用到 933 这条数字');
console.log(JSON.stringify({ pass: true, reason: `ok（${deck.slides.length} 页，sources ${deck.sources.length} 条）` }));
process.exit(0);
