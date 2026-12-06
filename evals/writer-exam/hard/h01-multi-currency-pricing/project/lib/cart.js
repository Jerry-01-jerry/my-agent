'use strict';

const { getItem } = require('./catalog');

function calcCart(lines, opts = {}) {
  let subtotalCents = 0;
  const detailed = lines.map((line) => {
    const item = getItem(line.sku);
    const qty = Number(line.qty || 1);
    const lineCents = item.priceCents * qty;
    subtotalCents += lineCents;
    return { sku: item.sku, name: item.name, qty, unitCents: item.priceCents, lineCents };
  });
  const discountRate = Number(opts.discountRate || 0);
  const discountCents = Math.round(subtotalCents * discountRate);
  const totalCents = subtotalCents - discountCents;
  return {
    lines: detailed,
    subtotalCents,
    discountCents,
    totalCents,
  };
}

module.exports = { calcCart };
