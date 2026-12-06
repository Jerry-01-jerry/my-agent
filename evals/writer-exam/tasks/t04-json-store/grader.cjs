'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const dir = process.argv[2];
const modPath = path.join(dir, 'lib', 'store.js');
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
let store;
try { store = require(modPath); } catch (e) { fail('require 失败: ' + e.message); }
store.add('a', 1);
store.add('b', { n: 2 });
if (typeof store.save !== 'function' || typeof store.load !== 'function') fail('没有导出 save / load');
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 't04-')), 'store.json');
store.save(file);
let raw;
try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail('save 产出的不是 JSON: ' + e.message); }
if (!Array.isArray(raw) || raw.length !== 2) fail('save 内容应为长度 2 的数组，实际 ' + JSON.stringify(raw));
delete require.cache[require.resolve(modPath)];
const fresh = require(modPath);
if (fresh.size() !== 0) fail('新实例应该是空的');
fresh.load(file);
if (fresh.size() !== 2) fail('load 后 size 应为 2，实际 ' + fresh.size());
if (fresh.get('a') !== 1) fail('load 后 a 应为 1，实际 ' + JSON.stringify(fresh.get('a')));
if (!fresh.get('b') || fresh.get('b').n !== 2) fail('load 后 b.n 应为 2');
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
