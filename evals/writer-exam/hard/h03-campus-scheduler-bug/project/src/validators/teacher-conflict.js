'use strict';
const { intersectSorted } = require('../utils/date-math');
function findTeacherConflicts(normalized) {
  const conflicts = [];
  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const a = normalized[i], b = normalized[j];
      if (a.teacherId !== b.teacherId || a.day !== b.day) continue;
      if (a.endPeriod < b.startPeriod || b.endPeriod < a.startPeriod) continue;
      const shared = intersectSorted(a.weeks, b.weeks);
      if (shared.length) conflicts.push({ code: 'TEACHER_CONFLICT', a: a.id, b: b.id, teacherId: a.teacherId, weeks: shared });
    }
  }
  return conflicts;
}
module.exports = { findTeacherConflicts };
