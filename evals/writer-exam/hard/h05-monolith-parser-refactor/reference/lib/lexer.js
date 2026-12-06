'use strict';

function tokenize(expr) {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw new Error('SYNTAX_ERROR: 空查询表达式');
  }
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
  return tokens;
}

module.exports = { tokenize };
