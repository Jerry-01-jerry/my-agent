'use strict';

function formatMoney(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(cents));
  return sign + '¥' + (abs / 100).toFixed(2);
}

module.exports = { formatMoney };
