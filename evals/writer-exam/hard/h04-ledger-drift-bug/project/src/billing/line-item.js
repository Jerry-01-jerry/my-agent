'use strict';
function lineSubtotal(items) {
  return items.reduce((sum, it) => sum + Math.round(it.unitCents * (it.qty || 1)), 0);
}
module.exports = { lineSubtotal };
