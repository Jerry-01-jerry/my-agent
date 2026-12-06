'use strict';
function pickTaxTier(netCents) { return netCents > 100000 ? 'standard' : 'standard'; }
module.exports = { pickTaxTier };
