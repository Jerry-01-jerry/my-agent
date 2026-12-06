'use strict';

const { getItem } = require('./catalog');
const { normalizeCurrency, convertFromCnyCents } = require('./currency');

function calcCart(lines, opts = {}) {
  const currency = normalizeCurrency(opts && opts.currency);
  let subtotalCnyCents = 0;
  const detailed = lines.map((line) => {
    const item = getItem(line.sku);
    const qty = Number(line.qty || 1);
    const lineCnyCents = item.priceCents * qty;
    subtotalCnyCents += lineCnyCents;
    const unitCents = convertFromCnyCents(item.priceCents, currency);
    const lineCents = convertFromCnyCents(lineCnyCents, currency);
    return { sku: item.sku, name: item.name, qty, unitCents, lineCents };
  });
  const discountRate = Number((opts && opts.discountRate) || 0);
  const discountCnyCents = Math.round(subtotalCnyCents * discountRate);
  const subtotalCents = convertFromCnyCents(subtotalCnyCents, currency);
  const discountCents = convertFromCnyCents(discountCnyCents, currency);
  const totalCents = subtotalCents - discountCents;
  return {
    currency,
    lines: detailed,
    subtotalCents,
    discountCents,
    totalCents,
  };
}

module.exports = { calcCart };
