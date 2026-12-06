'use strict';
const { periodsOfSlot } = require('../models/slot');
function buildRoomIndex(normalized) {
  const index = new Map();
  for (const b of normalized) {
    for (const w of b.weeks) {
      for (const p of periodsOfSlot(b)) {
        const key = `${b.roomId}#W${w}#D${b.day}#P${p}`;
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(b.id);
      }
    }
  }
  return index;
}
module.exports = { buildRoomIndex };
