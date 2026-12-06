'use strict';
const TAX_RATES = { standard: 0.06, reduced: 0.03, zero: 0 };
module.exports = { TAX_RATES, getTaxRate: (k) => (k in TAX_RATES ? TAX_RATES[k] : 0.06) };
