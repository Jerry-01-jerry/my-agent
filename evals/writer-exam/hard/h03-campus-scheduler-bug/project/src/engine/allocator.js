'use strict';
const { checkAllConflicts } = require('./conflict-checker');
const { checkCapacity } = require('../validators/capacity');
function validateSchedule(bookings, rooms) {
  const roomsById = new Map((rooms || []).map((r) => [r.id, r]));
  const capacityIssues = [];
  for (const b of bookings) {
    const c = checkCapacity(b, roomsById);
    if (!c.ok) capacityIssues.push({ bookingId: b.id, ...c });
  }
  const conf = checkAllConflicts(bookings);
  return {
    ok: conf.ok && capacityIssues.length === 0,
    capacityIssues,
    roomConflicts: conf.roomConflicts,
    teacherConflicts: conf.teacherConflicts,
    normalized: conf.normalized,
  };
}
module.exports = { validateSchedule };
