'use strict';
function createCourse({ code, name, credits = 2, enrolled = 30 }) {
  return { code: String(code), name: String(name), credits, enrolled };
}
module.exports = { createCourse };
