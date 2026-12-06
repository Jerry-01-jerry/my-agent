'use strict';
function isExempt(customer) { return Boolean(customer && customer.taxExempt); }
module.exports = { isExempt };
