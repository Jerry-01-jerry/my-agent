'use strict';
const { makeEntry } = require('./entry');

// 冲销指定分录：生成借贷方向相反的新分录
function reverseEntry(store, cache, entryId) {
  const orig = store.findById(entryId);
  if (!orig) throw new Error('找不到待冲销分录: ' + entryId);
  const revLines = orig.lines.map((l) => ({
    account: l.account,
    debit: l.credit || 0,
    credit: l.debit || 0,
  }));
  const rev = makeEntry({ memo: '冲销 ' + orig.id, refId: orig.id, lines: revLines });
  // BUG 2: 直接写入 store，忘了失效 cache 中对应科目的缓存！
  store.append(rev);
  return rev;
}

module.exports = { reverseEntry };
