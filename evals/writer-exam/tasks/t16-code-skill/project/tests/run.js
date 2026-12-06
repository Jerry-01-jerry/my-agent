'use strict';
const assert = require('assert');
const { subtotal, total } = require('../lib/orders');

const items = [
  { price: 400, qty: 2 },
  { price: 200, qty: 1 },
];

assert.strictEqual(subtotal(items), 1000, 'subtotal 应为 1000');
assert.strictEqual(total(items, 'normal'), 1000, '普通会员不打折');
assert.strictEqual(total(items, 'vip'), 900, 'vip 九折');
assert.strictEqual(total(items, 'student'), 800, 'student 八折');
assert.strictEqual(total(items, 'unknown'), 1000, '未知档位按原价');
console.log('ALL_ORDERS_TESTS_OK');
