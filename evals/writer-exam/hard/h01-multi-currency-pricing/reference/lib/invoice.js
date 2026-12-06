'use strict';

const { calcCart } = require('./cart');
const { normalizeCurrency, formatMoney } = require('./currency');

function formatInvoice(order, opts = {}) {
  const currency = normalizeCurrency((opts && opts.currency) || (order && order.currency));
  const result = calcCart(order.items, { discountRate: order.discountRate || 0, currency });
  const rows = [
    `订单号: ${order.id} (${result.currency})`,
    ...result.lines.map((l) => `- ${l.name} x${l.qty}: ${formatMoney(l.lineCents, result.currency)}`),
    `小计: ${formatMoney(result.subtotalCents, result.currency)}`,
    `优惠: -${formatMoney(result.discountCents, result.currency)}`,
    `应付: ${formatMoney(result.totalCents, result.currency)}`,
  ];
  return rows.join('\n');
}

module.exports = { formatInvoice };
