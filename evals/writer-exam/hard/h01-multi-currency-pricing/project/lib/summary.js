'use strict';

const { calcCart } = require('./cart');

function summarizeOrders(orders) {
  let orderCount = 0;
  let subtotalCents = 0;
  let discountCents = 0;
  let totalCents = 0;
  for (const order of orders) {
    const r = calcCart(order.items, { discountRate: order.discountRate || 0 });
    orderCount += 1;
    subtotalCents += r.subtotalCents;
    discountCents += r.discountCents;
    totalCents += r.totalCents;
  }
  return { orderCount, subtotalCents, discountCents, totalCents };
}

module.exports = { summarizeOrders };
