'use strict';
const { parseWeekExpr } = require('../parsers/week-expr');
function normalizeBookings(bookings) {
  return bookings.map((b) => ({
    ...b,
    day: Number(b.day),
    startPeriod: Number(b.startPeriod),
    endPeriod: Number(b.endPeriod),
    weeks: Array.isArray(b.weeks) ? b.weeks.slice().sort((x, y) => x - y) : parseWeekExpr(b.weeksExpr),
  }));
}
module.exports = { normalizeBookings };
