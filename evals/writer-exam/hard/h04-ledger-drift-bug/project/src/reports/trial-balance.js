'use strict';
const { getAllBalances } = require('../accounts/ledger');
function trialBalance(store, cache) {
  const rows = getAllBalances(store, cache);
  let totalDebit = 0, totalCredit = 0;
  for (const r of rows) { totalDebit += r.debit; totalCredit += r.credit; }
  const diff = totalDebit - totalCredit;
  if (diff !== 0) {
    const err = new Error(`UNBALANCED_LEDGER: debit=${totalDebit} credit=${totalCredit} diff=${diff}`);
    err.code = 'UNBALANCED_LEDGER';
    throw err;
  }
  return { ok: true, totalDebit, totalCredit, diff: 0, rows };
}
module.exports = { trialBalance };
