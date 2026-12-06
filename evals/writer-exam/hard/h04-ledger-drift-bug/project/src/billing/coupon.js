'use strict';
const COUPONS = { SAVE10: 0.1, SAVE15: 0.15 };
module.exports = { COUPONS, resolveCouponRate: (code) => COUPONS[code] || 0 };
