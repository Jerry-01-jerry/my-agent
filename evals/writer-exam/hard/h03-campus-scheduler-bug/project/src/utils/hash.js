'use strict';
function simpleHash(str) {
  let h = 0;
  for (const ch of String(str || '')) h = ((h * 31) + ch.charCodeAt(0)) >>> 0;
  return h.toString(16);
}
module.exports = { simpleHash };
