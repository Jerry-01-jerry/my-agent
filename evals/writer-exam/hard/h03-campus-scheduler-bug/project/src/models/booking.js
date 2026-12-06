'use strict';
function createBooking({ id, courseCode, teacherId, roomId, day, startPeriod, endPeriod, weeksExpr, enrolled = 30 }) {
  return { id, courseCode, teacherId, roomId, day, startPeriod, endPeriod, weeksExpr, enrolled };
}
module.exports = { createBooking };
