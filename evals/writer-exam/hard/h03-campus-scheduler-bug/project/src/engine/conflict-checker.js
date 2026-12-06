'use strict';
const { normalizeBookings } = require('./normalizer');
const { findRoomConflicts } = require('../validators/room-conflict');
const { findTeacherConflicts } = require('../validators/teacher-conflict');
function checkAllConflicts(bookings) {
  const normalized = normalizeBookings(bookings);
  const roomConflicts = findRoomConflicts(normalized);
  const teacherConflicts = findTeacherConflicts(normalized);
  return {
    ok: roomConflicts.length === 0 && teacherConflicts.length === 0,
    roomConflicts,
    teacherConflicts,
    normalized,
  };
}
module.exports = { checkAllConflicts };
