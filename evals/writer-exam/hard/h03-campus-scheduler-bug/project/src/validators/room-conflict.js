'use strict';
const { intersectSorted } = require('../utils/date-math');
function findRoomConflicts(normalized) {
  const conflicts = [];
  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const a = normalized[i], b = normalized[j];
      if (a.roomId !== b.roomId || a.day !== b.day) continue;
      if (a.endPeriod < b.startPeriod || b.endPeriod < a.startPeriod) continue;
      const shared = intersectSorted(a.weeks, b.weeks);
      if (shared.length) {
        conflicts.push({ code: 'ROOM_CONFLICT', a: a.id, b: b.id, roomId: a.roomId, day: a.day, weeks: shared });
      }
    }
  }
  return conflicts;
}
module.exports = { findRoomConflicts };
