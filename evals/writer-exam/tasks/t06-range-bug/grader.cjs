'use strict';
const path = require('path');
const dir = process.argv[2];
function fail(msg) { console.log(JSON.stringify({ pass: false, reason: msg })); process.exit(1); }
let mod;
try { mod = require(path.join(dir, 'lib', 'parse.js')); } catch (e) { fail('require 失败: ' + e.message); }
const ok = (a, b) => JSON.stringify(a) === JSON.stringify(b);
if (!ok(mod.parseRange('1-3'), [1, 2, 3])) fail("parseRange('1-3') = " + JSON.stringify(mod.parseRange('1-3')));
if (!ok(mod.parseRange('5-5'), [5])) fail("parseRange('5-5') = " + JSON.stringify(mod.parseRange('5-5')));
if (!ok(mod.parseRange(' 2-2 '), [2])) fail("parseRange(' 2-2 ') 应容忍空白");
let threw = false;
try { mod.parseRange('abc'); } catch (e) { threw = true; }
if (!threw) fail('非法输入应当抛错');
console.log(JSON.stringify({ pass: true, reason: 'ok' }));
process.exit(0);
