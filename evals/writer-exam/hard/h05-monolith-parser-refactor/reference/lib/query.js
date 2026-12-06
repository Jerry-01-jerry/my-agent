'use strict';

const { tokenize } = require('./lexer');
const { parse } = require('./parser');
const { evaluate } = require('./evaluator');

function compileQuery(expr) {
  const tokens = tokenize(expr);
  const ast = parse(tokens);
  const match = (rec) => evaluate(ast, rec);
  const filter = (list) => (Array.isArray(list) ? list.filter((r) => evaluate(ast, r)) : []);
  return { ast, match, filter };
}

function filterRecords(records, expr) {
  return compileQuery(expr).filter(records);
}

module.exports = { compileQuery, filterRecords };
