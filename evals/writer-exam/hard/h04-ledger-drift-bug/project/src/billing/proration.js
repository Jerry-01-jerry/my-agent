'use strict';
function prorate(cents, usedDays, totalDays) { return Math.round((cents * usedDays) / totalDays); }
module.exports = { prorate };
