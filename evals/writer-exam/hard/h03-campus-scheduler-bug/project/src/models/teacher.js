'use strict';
function createTeacher({ id, name, dept = 'CS' }) {
  return { id: String(id), name: String(name), dept };
}
module.exports = { createTeacher };
