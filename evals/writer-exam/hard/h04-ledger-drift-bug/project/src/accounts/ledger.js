'use strict';
const { CHART } = require('./chart');
const { computeBalance } = require('./balance');
function getAllBalances(store, cache) {
  return Object.keys(CHART).map((code) => computeBalance(store, cache, code));
}
module.exports = { getAllBalances };
