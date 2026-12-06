'use strict';
const { buildRoomIndex } = require('./indexer');
function buildWeekGrid(normalized, weekNumber) {
  const index = buildRoomIndex(normalized);
  const rows = [];
  for (const [k, ids] of index.entries()) {
    if (k.includes(`#W${weekNumber}#`)) rows.push({ key: k, bookings: ids });
  }
  return rows.sort((a, b) => a.key.localeCompare(b.key));
}
module.exports = { buildWeekGrid };
