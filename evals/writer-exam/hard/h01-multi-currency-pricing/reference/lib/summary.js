'use strict';

const { calcCart } = require('./cart');
const { normalizeCurrency } = require('./currency');

function summarizeOrders(orders, opts = {}) {
  const currency = normalizeCurrency(opts && opts.currency);
  let orderCount = 0;
  let subtotalCents = 0;
  let discountCents = 0;
  let totalCents = 0;
  for (const order of orders) {
    const r = calcCart(order.items, { discountRate: order.discountRate || 0, currency });
    orderCount += 1;
    subtotalCents += r.subtotalCents;
    discountCents += r.discountCents;
    totalCents += r.totalCents;
  }
  return { currency, orderCount, subtotalCents, discountCents, totalCents };
}

module.exports = { summarizeOrders };
