'use strict';
const { makeEntry } = require('./entry');
function postEntry(store, cache, { memo, lines, refId = null }) {
  const entry = makeEntry({ memo, lines, refId });
  store.append(entry);
  for (const l of entry.lines) cache.invalidate(l.account);
  return entry;
}
module.exports = { postEntry };
