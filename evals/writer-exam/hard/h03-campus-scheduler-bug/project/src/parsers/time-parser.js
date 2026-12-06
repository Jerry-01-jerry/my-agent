'use strict';
function parseTimeSpec(spec) {
  const m = /^D([1-7]):(\d+)-(\d+)$/.exec(String(spec || '').trim());
  if (!m) throw new Error('无效节次格式: ' + spec);
  return { day: Number(m[1]), startPeriod: Number(m[2]), endPeriod: Number(m[3]) };
}
module.exports = { parseTimeSpec };
