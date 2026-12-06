'use strict';
const { maxTeacherDailyPeriods } = require('../config/limits');
function checkDailyQuota(normalized) {
  const map = new Map();
  for (const b of normalized) {
    const k = b.teacherId + ':' + b.day;
    map.set(k, (map.get(k) || 0) + (b.endPeriod - b.startPeriod + 1));
  }
  const violations = [];
  for (const [k, count] of map.entries()) {
    if (count > maxTeacherDailyPeriods) violations.push({ key: k, count, limit: maxTeacherDailyPeriods });
  }
  return violations;
}
module.exports = { checkDailyQuota };
