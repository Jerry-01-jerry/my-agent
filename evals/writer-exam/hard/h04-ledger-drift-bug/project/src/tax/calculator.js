'use strict';
const { getTaxRate } = require('./rates');
const { roundCents } = require('./rounding');
function calcTax(netCents, rateName = 'standard') {
  const rate = typeof rateName === 'number' ? rateName : getTaxRate(rateName);
  return roundCents(netCents * rate);
}
module.exports = { calcTax };
