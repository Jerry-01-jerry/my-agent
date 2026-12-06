'use strict';
const { LedgerStore } = require('./store/memory');
const { AccountCache } = require('./accounts/account-cache');
const { postInvoice, buildInvoice } = require('./billing/invoice');
const { reverseEntry } = require('./journal/reversal');
const { computeBalance } = require('./accounts/balance');
const { trialBalance } = require('./reports/trial-balance');
const { taxSummary } = require('./reports/tax-summary');
const { profitAndLoss } = require('./reports/pnl');

function createLedgerEngine() {
  const store = new LedgerStore();
  const cache = new AccountCache();
  return {
    store,
    cache,
    buildInvoice,
    postInvoice: (spec) => postInvoice(store, cache, spec),
    reverseEntry: (entryId) => reverseEntry(store, cache, entryId),
    getBalance: (code) => computeBalance(store, cache, code),
    trialBalance: () => trialBalance(store, cache),
    taxSummary: () => taxSummary(store, cache),
    profitAndLoss: () => profitAndLoss(store, cache),
  };
}

module.exports = { createLedgerEngine };
