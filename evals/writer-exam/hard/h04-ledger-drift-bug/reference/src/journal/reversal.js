'use strict';
const { postEntry } = require('./posting');

function reverseEntry(store, cache, entryId) {
  const orig = store.findById(entryId);
  if (!orig) throw new Error('找不到待冲销分录: ' + entryId);
  const revLines = orig.lines.map((l) => ({
    account: l.account,
    debit: l.credit || 0,
    credit: l.debit || 0,
  }));
  return postEntry(store, cache, { memo: '冲销 ' + orig.id, refId: orig.id, lines: revLines });
}

module.exports = { reverseEntry };
