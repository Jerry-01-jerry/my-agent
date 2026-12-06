'use strict';
function renderIcalStub(normalized) {
  return ['BEGIN:VCALENDAR', ...normalized.map((b) => `SUMMARY:${b.courseCode} (${b.roomId})`), 'END:VCALENDAR'].join('\n');
}
module.exports = { renderIcalStub };
