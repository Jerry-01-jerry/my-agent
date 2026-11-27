const assert = require('assert');
const { summarizeByCategory } = require('../src/ledger');

const res = summarizeByCategory([
  { date: '2026-10-01', category: 'food', amount: 12 },
  { date: '2026-10-02', category: 'food', amount: 8 },
]);
assert.strictEqual(res.food, 20);
console.log('ledger basic test passed');
