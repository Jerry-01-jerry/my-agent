'use strict';
const { lineSubtotal } = require('./line-item');
const { calcDiscount } = require('./discount');
const { calcTax } = require('../tax/calculator');
const { postEntry } = require('../journal/posting');

function buildInvoice({ id, items, discountRate = 0, taxRate = 'standard' }) {
  const subtotalCents = lineSubtotal(items);
  const discountCents = calcDiscount(subtotalCents, discountRate);
  const netCents = subtotalCents - discountCents;
  const taxCents = calcTax(netCents, taxRate);
  const totalCents = netCents + taxCents;
  return { id, subtotalCents, discountCents, netCents, taxCents, totalCents };
}

function postInvoice(store, cache, spec) {
  const inv = buildInvoice(spec);
  const entry = postEntry(store, cache, {
    memo: '发票 ' + inv.id,
    refId: inv.id,
    lines: [
      { account: '1100', debit: inv.totalCents, credit: 0 },
      { account: '4000', debit: 0, credit: inv.netCents },
      { account: '2200', debit: 0, credit: inv.taxCents },
    ],
  });
  return { invoice: inv, entry };
}

module.exports = { buildInvoice, postInvoice };
