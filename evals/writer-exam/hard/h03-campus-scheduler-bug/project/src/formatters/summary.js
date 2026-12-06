'use strict';
function renderSummary(report) {
  return `ok=${report.ok} roomConflicts=${report.roomConflicts.length} teacherConflicts=${report.teacherConflicts.length}`;
}
module.exports = { renderSummary };
