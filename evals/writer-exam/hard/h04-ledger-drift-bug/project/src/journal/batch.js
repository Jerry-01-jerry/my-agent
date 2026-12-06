'use strict';
const { postEntry } = require('./posting');
function postBatch(store, cache, specs) {
  return specs.map((s) => postEntry(store, cache, s));
}
module.exports = { postBatch };
