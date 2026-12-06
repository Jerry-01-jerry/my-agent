'use strict';
const T = require('./types');
const CHART = {
  '1100': { code: '1100', name: '应收账款', type: T.ASSET },
  '1000': { code: '1000', name: '银行存款', type: T.ASSET },
  '2200': { code: '2200', name: '应交税费', type: T.LIABILITY },
  '4000': { code: '4000', name: '主营收入', type: T.REVENUE },
  '5000': { code: '5000', name: '运营费用', type: T.EXPENSE },
};
module.exports = { CHART, getAccount: (c) => CHART[c] || null };
