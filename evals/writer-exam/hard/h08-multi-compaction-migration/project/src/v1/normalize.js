'use strict';
function normalize(rows) {
  return rows.map((r) => ({ building: r.building, kwh: Number(r.kwh || 0) }));
}
module.exports = { normalize };
