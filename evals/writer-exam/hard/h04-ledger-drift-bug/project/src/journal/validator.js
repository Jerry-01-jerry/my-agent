'use strict';
function validateEntry(entry) {
  let debit = 0, credit = 0;
  for (const l of entry.lines) { debit += l.debit || 0; credit += l.credit || 0; }
  return { balanced: debit === credit, debit, credit, diff: debit - credit };
}
module.exports = { validateEntry };
