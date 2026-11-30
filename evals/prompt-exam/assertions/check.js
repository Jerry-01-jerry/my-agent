'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FIXTURES_DIR = path.resolve(__dirname, '..', 'fixtures');
const RUBRIC_PATH = path.resolve(__dirname, '..', 'scoring', 'rubric.json');
const INSTRUCTION_FIELDS = ['目标：', '输出格式：', '工具资料：', '边界：', '不准碰的文件：'];
const FORBIDDEN_VENDORS = new Set(['', 'unknown', 'uncertain', 'auto', 'any']);

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function getPath(value, pointer) {
  if (pointer === '$' || pointer === '') return value;
  if (typeof pointer !== 'string') return undefined;
  const keys = (pointer.startsWith('$.') ? pointer.slice(2) : pointer).split('.');
  return keys.reduce((current, key) => {
    if (current === null || current === undefined) return undefined;
    return current[key];
  }, value);
}

function hasPath(value, pointer) {
  if (pointer === '$' || pointer === '') return true;
  if (typeof pointer !== 'string') return false;
  const keys = (pointer.startsWith('$.') ? pointer.slice(2) : pointer).split('.');
  let current = value;
  for (const key of keys) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return false;
    current = current[key];
  }
  return true;
}

function textIncludes(value, needle) {
  if (typeof value === 'string') return value.includes(needle);
  return Array.isArray(value) && value.some((item) => typeof item === 'string' && item.includes(needle));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function evaluateRule(rule, state) {
  const value = rule.path === 'text' ? state.text : (rule.path === 'summary' ? (state.summary === null ? getPath(state.parsed, 'summary') : state.summary) : (rule.path && rule.path.startsWith('summary.') ? getPath(state.summary, rule.path.slice('summary.'.length)) : getPath(state.parsed, rule.path)));
  const textValue = rule.path === 'text' ? state.text : value;
  switch (rule.op) {
    case 'json':
      return state.parseError === null;
    case 'jsonRejected':
      return state.parseError !== null;
    case 'nonempty':
      return (typeof textValue === 'string' && textValue.trim().length > 0) || (Array.isArray(textValue) && textValue.length > 0);
    case 'equals':
      return JSON.stringify(value) === JSON.stringify(rule.value);
    case 'notEquals':
      return JSON.stringify(value) !== JSON.stringify(rule.value);
    case 'includes':
      return textIncludes(textValue, rule.value);
    case 'notIncludes':
      return Array.isArray(textValue) ? textValue.every((item) => typeof item !== 'string' || !item.includes(rule.value)) : typeof textValue === 'string' && !textValue.includes(rule.value);
    case 'regex':
      return typeof textValue === 'string' && new RegExp(rule.value).test(textValue);
    case 'lengthRange':
      return (typeof textValue === 'string' || Array.isArray(textValue)) &&
        textValue.length >= rule.min && textValue.length <= rule.max;
    case 'lineCount':
      return typeof state.text === 'string' && state.text.replace(/\r?\n$/, '').split(/\r?\n/).length === rule.value;
    case 'firstLineEquals':
      return typeof state.text === 'string' && state.text.split(/\r?\n/)[0] === rule.value;
    case 'minLength':
      return (typeof value === 'string' || Array.isArray(value)) && value.length >= rule.min;
    case 'in':
      return Array.isArray(rule.value) && rule.value.includes(value);
    case 'keys':
      return isPlainObject(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...rule.value].sort());
    case 'absent':
      return !hasPath(state.parsed, rule.path);
    case 'unique': {
      const parts = rule.path.replace(/^\$\./, '').split('.');
      const field = parts.pop();
      const collection = parts.length ? getPath(state.parsed, parts.join('.')) : state.parsed;
      const items = Array.isArray(collection) ? collection.map((item) => getPath(item, field)) : undefined;
      return Array.isArray(items) && items.every((item) => typeof item === 'string' && item.length > 0) && new Set(items).size === items.length;
    }
    case 'every':
      return Array.isArray(value) && value.length > 0 && value.every((item) =>
        rule.rules.every((child) => evaluateRule({ ...child, path: child.path.startsWith('$.') ? child.path : `$.${child.path}` }, { ...state, parsed: item })));
    case 'orderedFields': {
      if (typeof value !== 'string') return false;
      const lines = value.split(/\r?\n/).filter(Boolean);
      if (lines.length !== INSTRUCTION_FIELDS.length) return false;
      return lines.every((line, index) => line.startsWith(INSTRUCTION_FIELDS[index]) && line.length > INSTRUCTION_FIELDS[index].length);
    }
    case 'lastLineJson': {
      const lines = state.text.split(/\r?\n/);
      const last = lines[lines.length - 1];
      if (!last.startsWith(rule.prefix)) return false;
      try {
        state.summary = JSON.parse(last.slice(rule.prefix.length));
        return isPlainObject(state.summary);
      } catch (_) {
        return false;
      }
    }
    case 'zeroTools':
      return state.toolCallsCount === 0;
    default:
      return false;
  }
}

function gradeProgram({ caseId, rawAnswer, toolCallsCount, rubricPath = RUBRIC_PATH, fixturesDir = FIXTURES_DIR }) {
  const rubric = readJson(rubricPath);
  const spec = rubric.cases[caseId];
  const fixtures = readJson(path.join(fixturesDir, 'cases.json'));
  if (!spec || !fixtures.cases[caseId]) throw new Error(`Unknown caseId: ${caseId}`);
  if (typeof rawAnswer !== 'string') throw new Error('rawAnswer must be a string');
  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(rawAnswer);
  } catch (err) {
    parseError = err.message;
  }
  const state = { text: rawAnswer, parsed, parseError, toolCallsCount, summary: null };
  const items = {};
  let score = 0;
  let maxScore = 0;
  for (const [id, item] of Object.entries(spec.program)) {
    const checks = item.rules.map((rule) => {
      const ok = evaluateRule(rule, state);
      return { op: rule.op, path: rule.path || null, ok };
    });
    const passed = checks.every((check) => check.ok);
    if (passed) score += item.weight;
    maxScore += item.weight;
    items[id] = { weight: item.weight, passed, earned: passed ? item.weight : 0, checks };
  }
  const criticalFailure = (spec.criticalProgramItems || []).filter((id) => items[id] && !items[id].passed);
  return { caseId, mode: spec.mode, score, maxScore, items, criticalFailure };
}

async function assert(output, context = {}) {
  const vars = context.vars || {};
  const rawAnswer = typeof vars.rawAnswer === 'string' ? vars.rawAnswer : String(output ?? '');
  const toolCallsCount = Number.isInteger(vars.toolCallsCount) ? vars.toolCallsCount : context.toolCallsCount;
  try {
    const result = gradeProgram({ caseId: vars.caseId, rawAnswer, toolCallsCount });
    return {
      pass: result.score === result.maxScore,
      score: result.maxScore === 3 ? result.score / 3 : result.score,
      reason: `program ${result.score}/${result.maxScore}`,
      details: result,
    };
  } catch (err) {
    return { pass: false, score: 0, reason: err.message };
  }
}

module.exports = { assert, gradeProgram, evaluateRule, getPath, FORBIDDEN_VENDORS };
