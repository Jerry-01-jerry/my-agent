'use strict';
function cleanSpaces(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
module.exports = { cleanSpaces };
