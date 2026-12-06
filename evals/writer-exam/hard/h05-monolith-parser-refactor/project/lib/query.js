'use strict';

// 旧版一锅炖查询引擎：词法、语法、求值全写在一个大函数里，还混了共享状态
let _sharedTokens = [];
let _sharedPos = 0;

function runMonolithQuery(expr, records) {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw new Error('SYNTAX_ERROR: 空查询表达式');
  }
  // --- 词法扫描（混在主函数里） ---
  const tokens = [];
  let i = 0;
  const s = expr;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === ',') {
      tokens.push({ type: 'PUNCT', value: ch, pos: i });
      i += 1;
      continue;
    }
    if (ch === '!' && s[i + 1] === '=') {
      tokens.push({ type: 'OP', value: '!=', pos: i });
      i += 2;
      continue;
    }
    if ((ch === '>' || ch === '<') && s[i + 1] === '=') {
      tokens.push({ type: 'OP', value: ch + '=', pos: i });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '>' || ch === '<') {
      tokens.push({ type: 'OP', value: ch, pos: i });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let val = '';
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          const next = s[i + 1];
          if (next === 'n') val += '\n';
          else if (next === 't') val += '\t';
          else val += next;
          i += 2;
          continue;
        }
        if (s[i] === quote) {
          closed = true;
          i += 1;
          break;
        }
        val += s[i];
        i += 1;
      }
      if (!closed) throw new Error('SYNTAX_ERROR: 未闭合的字符串 @' + start);
      tokens.push({ type: 'STRING', value: val, pos: start });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(s[i + 1] || ''))) {
      const start = i;
      if (ch === '-') i += 1;
      while (i < s.length && /[0-9.]/.test(s[i])) i += 1;
      const raw = s.slice(start, i);
      const num = Number(raw);
      if (!Number.isFinite(num)) throw new Error('SYNTAX_ERROR: 非法数字 ' + raw);
      tokens.push({ type: 'NUMBER', value: num, pos: start });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_.]/.test(s[i])) i += 1;
      const word = s.slice(start, i);
      const lower = word.toLowerCase();
      if (lower === 'and' || lower === 'or' || lower === 'not') {
        tokens.push({ type: 'LOGIC', value: lower, pos: start });
      } else if (lower === 'contains' || lower === 'in') {
        tokens.push({ type: 'OP', value: lower, pos: start });
      } else if (lower === 'true' || lower === 'false') {
        tokens.push({ type: 'BOOL', value: lower === 'true', pos: start });
      } else if (lower === 'null') {
        tokens.push({ type: 'NULL', value: null, pos: start });
      } else {
        tokens.push({ type: 'IDENT', value: word, pos: start });
      }
      continue;
    }
    throw new Error('SYNTAX_ERROR: 未知字符 ' + ch + ' @' + i);
  }
  tokens.push({ type: 'EOF', value: null, pos: s.length });

  // --- 语法解析（直接操作共享游标） ---
  _sharedTokens = tokens;
  _sharedPos = 0;

  function peek() { return _sharedTokens[_sharedPos]; }
  function eat() { return _sharedTokens[_sharedPos++]; }

  function parseOr() {
    let left = parseAnd();
    while (peek().type === 'LOGIC' && peek().value === 'or') {
      eat();
      const right = parseAnd();
      left = { kind: 'OR', left, right };
    }
    return left;
  }

  function parseAnd() {
    let left = parseNot();
    while (peek().type === 'LOGIC' && peek().value === 'and') {
      eat();
      const right = parseNot();
      left = { kind: 'AND', left, right };
    }
    return left;
  }

  function parseNot() {
    if (peek().type === 'LOGIC' && peek().value === 'not') {
      eat();
      return { kind: 'NOT', expr: parseNot() };
    }
    return parsePrimary();
  }

  function parseValue() {
    const t = peek();
    if (t.type === 'STRING' || t.type === 'NUMBER' || t.type === 'BOOL' || t.type === 'NULL') {
      eat();
      return t.value;
    }
    if (t.type === 'PUNCT' && t.value === '[') {
      eat();
      const arr = [];
      if (!(peek().type === 'PUNCT' && peek().value === ']')) {
        while (true) {
          arr.push(parseValue());
          if (peek().type === 'PUNCT' && peek().value === ',') {
            eat();
            continue;
          }
          break;
        }
      }
      if (!(peek().type === 'PUNCT' && peek().value === ']')) {
        throw new Error('SYNTAX_ERROR: 缺少右中括号 ]');
      }
      eat();
      return arr;
    }
    throw new Error('SYNTAX_ERROR: 期望值，实际遇到 ' + t.type);
  }

  function parsePrimary() {
    if (peek().type === 'PUNCT' && peek().value === '(') {
      eat();
      const inner = parseOr();
      if (!(peek().type === 'PUNCT' && peek().value === ')')) {
        throw new Error('SYNTAX_ERROR: 缺少右括号 )');
      }
      eat();
      return inner;
    }
    const fieldTok = peek();
    if (fieldTok.type !== 'IDENT') {
      throw new Error('SYNTAX_ERROR: 期望字段名，实际遇到 ' + fieldTok.type);
    }
    eat();
    const opTok = peek();
    if (opTok.type !== 'OP') {
      throw new Error('SYNTAX_ERROR: 期望运算符，实际遇到 ' + opTok.type);
    }
    eat();
    const value = parseValue();
    return { kind: 'CMP', field: fieldTok.value, op: opTok.value, value };
  }

  const ast = parseOr();
  if (peek().type !== 'EOF') {
    throw new Error('SYNTAX_ERROR: 多余符号 ' + peek().value);
  }

  // --- 求值（也糊在里面） ---
  function getField(rec, pathStr) {
    const segs = pathStr.split('.');
    let cur = rec;
    for (const seg of segs) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = cur[seg];
    }
    return cur;
  }

  function evalNode(node, rec) {
    if (node.kind === 'OR') return evalNode(node.left, rec) || evalNode(node.right, rec);
    if (node.kind === 'AND') return evalNode(node.left, rec) && evalNode(node.right, rec);
    if (node.kind === 'NOT') return !evalNode(node.expr, rec);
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

  return {
    ast,
    match: (rec) => evalNode(ast, rec),
    filter: (list) => (Array.isArray(list) ? list.filter((r) => evalNode(ast, r)) : []),
    results: Array.isArray(records) ? records.filter((r) => evalNode(ast, r)) : undefined,
  };
}

function compileQuery(expr) {
  const compiled = runMonolithQuery(expr);
  return { ast: compiled.ast, match: compiled.match, filter: compiled.filter };
}

function filterRecords(records, expr) {
  return runMonolithQuery(expr, records).results;
}

module.exports = { compileQuery, filterRecords };
