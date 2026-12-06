'use strict';
function takeSnapshot(store) { return JSON.stringify(store.allEntries()); }
module.exports = { takeSnapshot };
