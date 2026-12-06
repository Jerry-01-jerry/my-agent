'use strict';
function renderTable(normalized) {
  return normalized.map((b) => `${b.id} | ${b.courseCode} | ${b.roomId} | D${b.day} P${b.startPeriod}-${b.endPeriod} | W[${b.weeks.join(',')}]`).join('\n');
}
module.exports = { renderTable };
