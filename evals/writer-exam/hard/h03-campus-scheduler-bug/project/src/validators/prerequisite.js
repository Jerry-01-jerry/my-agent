'use strict';
function checkPrerequisites(courseCode, completedSet, prereqMap) {
  const reqs = (prereqMap && prereqMap[courseCode]) || [];
  const missing = reqs.filter((r) => !completedSet.has(r));
  return { ok: missing.length === 0, missing };
}
module.exports = { checkPrerequisites };
