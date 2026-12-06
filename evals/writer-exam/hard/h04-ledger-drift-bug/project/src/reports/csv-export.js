'use strict';
function toCsv(rows) {
  return ['account,debit,credit,net', ...rows.map((r) => `${r.account},${r.debit},${r.credit},${r.net}`)].join('\n');
}
module.exports = { toCsv };
