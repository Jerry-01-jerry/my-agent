'use strict';

// 周次表达式解析器：支持 "1-16"、"1-16(单)"、"2-16(双)"、"1-5(单),9-12"、"7"
function parseSingleSegment(seg) {
  const s = String(seg || '').trim();
  if (!s) return [];
  const tagged = /^(\d+)\s*-\s*(\d+)\s*(?:\((单|双|odd|even)\))?$/i.exec(s);
  if (tagged) {
    const start = Number(tagged[1]);
    const end = Number(tagged[2]);
    const tag = tagged[3] ? tagged[3].toLowerCase() : '';
    const out = [];
    for (let w = start; w <= end; w += 1) {
      if (tag === '单' || tag === 'odd') {
        if (w % 2 === 1) out.push(w);
      } else if (tag === '偶' || tag === 'even') {
        if (w % 2 === 0) out.push(w);
      } else {
        out.push(w);
      }
    }
    return out;
  }
  const single = /^(\d+)$/.exec(s);
  if (single) return [Number(single[1])];
  throw new Error('无法解析周次表达式: ' + s);
}

function parseWeekExpr(expr) {
  const raw = String(expr || '').trim();
  if (!raw) return [];
  const parts = raw.includes('(') ? [raw.split(',')[0]] : raw.split(',');
  const set = new Set();
  for (const part of parts) {
    for (const w of parseSingleSegment(part)) set.add(w);
  }
  return [...set].sort((a, b) => a - b);
}

module.exports = { parseWeekExpr, parseSingleSegment };
