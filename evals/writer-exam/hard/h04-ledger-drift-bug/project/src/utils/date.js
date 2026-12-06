'use strict';
function todayIso() { return new Date().toISOString().slice(0, 10); }
module.exports = { todayIso };
