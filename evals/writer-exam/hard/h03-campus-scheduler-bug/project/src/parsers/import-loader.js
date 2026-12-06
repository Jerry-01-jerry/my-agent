'use strict';
const { parseCsvLines } = require('./csv-parser');
const { parseTimeSpec } = require('./time-parser');
function loadBookingsFromCsv(csvText) {
  return parseCsvLines(csvText).map((r, i) => {
    const t = parseTimeSpec(r.time);
    return { id: r.id || 'B' + (i + 1), courseCode: r.course, teacherId: r.teacher, roomId: r.room, ...t, weeksExpr: r.weeks, enrolled: Number(r.enrolled || 30) };
  });
}
module.exports = { loadBookingsFromCsv };
