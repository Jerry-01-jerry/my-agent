'use strict';

// 把 "1-3" 解析成 [1,2,3]（含两端）。单值 "5-5" 返回 [5]。
function parseRange(text) {
  const m = /^(\d+)-(\d+)$/.exec(String(text).trim());
  if (!m) throw new Error('格式应为 start-end');
  const start = Number(m[1]);
  const end = Number(m[2]);
  const out = [];
  for (let i = start; i < end; i += 1) out.push(i);
  return out;
}

module.exports = { parseRange };
