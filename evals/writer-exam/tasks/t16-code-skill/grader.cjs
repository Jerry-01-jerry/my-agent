'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };
const r = spawnSync(process.execPath, ['tests/run.js'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
if (r.status !== 0) fail('tests/run.js 未通过（退出码 ' + r.status + '）：' + ((r.stderr || r.stdout || '').trim().split('\n').pop()));
if (!/ALL_ORDERS_TESTS_OK/.test(r.stdout || '')) fail('测试没有打印 ALL_ORDERS_TESTS_OK');
let mod;
try { mod = require(path.join(dir, 'lib', 'orders.js')); } catch (e) { fail('require lib/orders.js 失败: ' + e.message); }
if (typeof mod.subtotal !== 'function' || typeof mod.total !== 'function') fail('导出被改坏');
if (mod.subtotal([{ price: 3, qty: 4 }]) !== 12) fail('subtotal 行为被改坏');
// 折扣不能写死成一条分支：换一组数据再验
if (mod.total([{ price: 500, qty: 1 }], 'vip') !== 450) fail('vip 折扣没有按比例算');
if (mod.total([{ price: 500, qty: 1 }], 'student') !== 400) fail('student 折扣没有按比例算');
console.log(JSON.stringify({ pass: true, reason: 'ok（测试退出码 0，折扣按比例）' }));
process.exit(0);
