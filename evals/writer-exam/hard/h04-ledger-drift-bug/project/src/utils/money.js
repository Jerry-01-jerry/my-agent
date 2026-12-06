'use strict';
function fmtCents(c) { return '¥' + (c / 100).toFixed(2); }
module.exports = { fmtCents };
