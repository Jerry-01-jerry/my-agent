'use strict';
function createSlot({ day, startPeriod, endPeriod }) {
  return { day: Number(day), startPeriod: Number(startPeriod), endPeriod: Number(endPeriod) };
}
function periodsOfSlot(slot) {
  const out = [];
  for (let p = slot.startPeriod; p <= slot.endPeriod; p += 1) out.push(p);
  return out;
}
module.exports = { createSlot, periodsOfSlot };
