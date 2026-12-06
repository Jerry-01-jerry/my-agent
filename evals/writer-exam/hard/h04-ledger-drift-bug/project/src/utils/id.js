'use strict';
let n = 0;
function nextId(prefix = 'ID') { n += 1; return `${prefix}-${n}`; }
module.exports = { nextId };
