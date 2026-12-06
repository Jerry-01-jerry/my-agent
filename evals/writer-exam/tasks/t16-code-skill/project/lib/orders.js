'use strict';

function subtotal(items) {
  return items.reduce((sum, it) => sum + it.price * it.qty, 0);
}

function total(items, memberLevel) {
  const base = subtotal(items);
  // TODO: 会员折扣还没接
  return base;
}

module.exports = { subtotal, total };
