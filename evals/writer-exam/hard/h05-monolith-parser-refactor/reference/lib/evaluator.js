'use strict';

function getField(rec, pathStr) {
  const segs = pathStr.split('.');
  let cur = rec;
  for (const seg of segs) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

function evaluate(node, rec) {
  if (node.kind === 'OR') return evaluate(node.left, rec) || evaluate(node.right, rec);
  if (node.kind === 'AND') return evaluate(node.left, rec) && evaluate(node.right, rec);
  if (node.kind === 'NOT') return !evaluate(node.expr, rec);
  if (node.kind === 'CMP') {
    const actual = getField(rec, node.field);
    const expected = node.value;
    switch (node.op) {
      case '=': return actual === expected;
      case '!=': return actual !== expected;
      case '>': return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
      case '>=': return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
      case '<': return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
      case '<=': return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
      case 'contains':
        if (typeof actual === 'string') return actual.includes(String(expected));
        if (Array.isArray(actual)) return actual.includes(expected);
        return false;
      case 'in':
        return Array.isArray(expected) && expected.includes(actual);
      default:
        throw new Error('SYNTAX_ERROR: 不支持的运算符 ' + node.op);
    }
  }
  return false;
}

module.exports = { evaluate, getField };
