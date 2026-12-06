'use strict';
const { computeBalance } = require('../accounts/balance');
function profitAndLoss(store, cache) {
  const rev = computeBalance(store, cache, '4000');
  const exp = computeBalance(store, cache, '5000');
  return { revenue: rev.credit - rev.debit, expense: exp.debit - exp.credit };
}
module.exports = { profitAndLoss };
