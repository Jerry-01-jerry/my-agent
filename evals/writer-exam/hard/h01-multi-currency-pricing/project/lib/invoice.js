'use strict';

const { calcCart } = require('./cart');
const { formatMoney } = require('./currency');

function formatInvoice(order, opts = {}) {
  const result = calcCart(order.items, { discountRate: order.discountRate || 0 });
  const rows = [
    `订单号: ${order.id}`,
    ...result.lines.map((l) => `- ${l.name} x${l.qty}: ${formatMoney(l.lineCents)}`),
    `小计: ${formatMoney(result.subtotalCents)}`,
    `优惠: -${formatMoney(result.discountCents)}`,
    `应付: ${formatMoney(result.totalCents)}`,
  ];
  return rows.join('\n');
}

module.exports = { formatInvoice };
