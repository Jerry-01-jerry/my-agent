'use strict';
const path = require('path');
const dir = process.argv[2];
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
let mod;
try { mod = require(path.join(dir, 'lib', 'sort.js')); } catch (e) { fail('require 失败: ' + e.message); }
const input = [10, 9, 100, -3];
const copy = input.slice();
const got = mod.sortNums(input);
if (JSON.stringify(got) !== JSON.stringify([-3, 9, 10, 100])) fail('排序结果 ' + JSON.stringify(got));
if (JSON.stringify(input) !== JSON.stringify(copy)) fail('原数组被改动');
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
