'use strict';

const assert = require('assert');
const { calcCart } = require('../lib/cart');
const { formatInvoice } = require('../lib/invoice');
const { summarizeOrders } = require('../lib/summary');

const res = calcCart([{ sku: 'notebook', qty: 2 }, { sku: 'pen', qty: 1 }], { discountRate: 0.1 });
assert.strictEqual(res.subtotalCents, 7200);
assert.strictEqual(res.discountCents, 720);
assert.strictEqual(res.totalCents, 6480);

const inv = formatInvoice({ id: 'ORD-1', items: [{ sku: 'notebook', qty: 1 }] });
assert.ok(inv.includes('¥28.80'), '账单应包含 ¥28.80，实际:\n' + inv);

const sum = summarizeOrders([
  { id: 'A', items: [{ sku: 'notebook', qty: 1 }] },
  { id: 'B', items: [{ sku: 'pen', qty: 2 }] },
]);
assert.strictEqual(sum.totalCents, 5760);

console.log('smoke ok');
