'use strict';
function renderSyllabus(courses) {
  return (courses || []).map((c) => `${c.code} ${c.name} (${c.credits}学分)`).join('\n');
}
module.exports = { renderSyllabus };
