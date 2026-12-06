'use strict';
function calcDiscount(subtotalCents, discountRate = 0) {
  return Math.round(subtotalCents * (discountRate || 0));
}
module.exports = { calcDiscount };
