'use strict';
const { nextId } = require('../utils/id');
function makeEntry({ memo, lines, refId = null }) {
  return { id: nextId('JE'), memo: String(memo || ''), refId, lines: lines.map((l) => ({ account: l.account, debit: l.debit || 0, credit: l.credit || 0 })) };
}
module.exports = { makeEntry };
