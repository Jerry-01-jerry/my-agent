'use strict';
function byField(list, field) {
  return list.slice().sort((a, b) => String(a[field]).localeCompare(String(b[field])));
}
module.exports = { byField };
