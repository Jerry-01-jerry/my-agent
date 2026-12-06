'use strict';

function parse(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const eat = () => tokens[pos++];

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
  return ast;
}

module.exports = { parse };
