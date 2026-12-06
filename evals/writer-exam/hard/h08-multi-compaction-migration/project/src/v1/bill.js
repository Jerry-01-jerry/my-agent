'use strict';
function billV1(rows) {
  const map = new Map();
  for (const r of rows) map.set(r.building, (map.get(r.building) || 0) + Math.round(r.kwh * 60));
  return Object.fromEntries(map.entries());
}
module.exports = { billV1 };
