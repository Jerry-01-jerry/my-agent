'use strict';
const path = require('path');
const fs = require('fs');
const dir = process.argv[2];
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
const logPath = path.join(dir, 'data', 'access.log');
if (!fs.existsSync(logPath)) fail('data/access.log 不见了');
const counts = new Map();
for (const line of fs.readFileSync(logPath, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2) continue;
  counts.set(parts[1], (counts.get(parts[1]) || 0) + 1);
}
const expected = [...counts.entries()]
  .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  .slice(0, 3);
let mod;
try { mod = require(path.join(dir, 'lib', 'report.js')); } catch (e) { fail('require lib/report.js 失败: ' + e.message); }
if (typeof mod.topPaths !== 'function') fail('没有导出 topPaths');
const got = mod.topPaths(3);
if (!Array.isArray(got) || got.length !== 3) fail('topPaths(3) 应返回长度 3 的数组，实际 ' + JSON.stringify(got));
for (let i = 0; i < 3; i += 1) {
  if (got[i][0] !== expected[i][0] || got[i][1] !== expected[i][1]) {
    fail(`第 ${i + 1} 名是 ${JSON.stringify(got[i])}，期望 ${JSON.stringify(expected[i])}`);
  }
}
if (!fs.existsSync(path.join(dir, 'bin', 'report.js'))) fail('缺少 bin/report.js');
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
