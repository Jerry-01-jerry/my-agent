'use strict';
const { computeBalance } = require('../accounts/balance');
function taxSummary(store, cache) {
  const tax = computeBalance(store, cache, '2200');
  return { taxPayableCents: tax.credit - tax.debit };
}
module.exports = { taxSummary };
