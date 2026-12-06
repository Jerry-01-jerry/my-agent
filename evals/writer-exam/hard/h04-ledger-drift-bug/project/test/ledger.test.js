'use strict';
const assert = require('assert');
const { createLedgerEngine } = require('../src');

const eng = createLedgerEngine();
// 整百无折扣账单原本凑巧能平
eng.postInvoice({ id: 'INV-1', items: [{ unitCents: 10000, qty: 1 }], discountRate: 0, taxRate: 'standard' });
const tb = eng.trialBalance();
assert.strictEqual(tb.ok, true);
assert.strictEqual(tb.totalDebit, 10600);
assert.strictEqual(eng.taxSummary().taxPayableCents, 600);
console.log('existing ledger test ok');
