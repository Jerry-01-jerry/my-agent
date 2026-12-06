'use strict';
function renderJson(report) {
  return JSON.stringify(report, null, 2);
}
module.exports = { renderJson };
