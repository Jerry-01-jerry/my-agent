'use strict';
function createRoom({ id, building, capacity = 60, campus = 'main', lab = false }) {
  return { id: String(id), building: String(building || ''), capacity, campus, lab: Boolean(lab) };
}
module.exports = { createRoom };
