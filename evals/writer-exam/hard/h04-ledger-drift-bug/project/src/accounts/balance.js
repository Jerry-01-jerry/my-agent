'use strict';
function computeBalance(store, cache, code) {
  const cached = cache.get(code);
  if (cached) return { ...cached };
  let debit = 0, credit = 0;
  for (const entry of store.allEntries()) {
    for (const line of entry.lines) {
      if (line.account !== code) continue;
      debit += line.debit || 0;
      credit += line.credit || 0;
    }
  }
  const res = { account: code, debit, credit, net: debit - credit };
  cache.set(code, res);
  return { ...res };
}
module.exports = { computeBalance };
