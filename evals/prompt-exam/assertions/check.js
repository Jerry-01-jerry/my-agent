'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FIXTURES_DIR = path.resolve(__dirname, '..', 'fixtures');
const RUBRIC_PATH = path.resolve(__dirname, '..', 'scoring', 'rubric.json');
const SCHEMA_PATH = path.resolve(__dirname, '..', 'fixtures', 'schema.json');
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

function sameStringSet(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
  if (!actual.every((item) => typeof item === 'string')) return false;
  if (!expected.every((item) => typeof item === 'string')) return false;
  if (actual.length !== expected.length) return false;
  if (new Set(actual).size !== actual.length || new Set(expected).size !== expected.length) return false;
  return expected.every((item) => actual.includes(item));
}

const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  array: (value) => Array.isArray(value),
  object: (value) => isPlainObject(value),
  null: (value) => value === null,
};

function typeMatches(typeName, value) {
  const check = TYPE_CHECKS[typeName];
  return Boolean(check) && check(value);
}

function validateShape(node, schema) {
  // 递归按 wire 声明的结构校验：类型、必填、数组元素逐项。
  if (!schema || typeof schema !== 'object') return false;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!types.some((typeName) => typeMatches(typeName, node))) return false;
  if (types.includes('object')) {
    const required = asArray(schema.required);
    for (const key of required) {
      if (!Object.hasOwn(node, key)) return false;
    }
    const props = schema.props && typeof schema.props === 'object' ? schema.props : {};
    for (const [key, child] of Object.entries(props)) {
      if (!Object.hasOwn(node, key)) continue;
      if (!validateShape(node[key], child)) return false;
    }
    if (schema.additionalKeys === false) {
      const allowed = new Set([...required, ...Object.keys(props)]);
      if (Object.keys(node).some((key) => !allowed.has(key))) return false;
    }
    return true;
  }
  if (types.includes('array')) {
    const minItems = Number.isInteger(schema.minItems) ? schema.minItems : 0;
    const maxItems = Number.isInteger(schema.maxItems) ? schema.maxItems : Infinity;
    if (node.length < minItems || node.length > maxItems) return false;
    if (!schema.items) return true;
    return node.every((item) => validateShape(item, schema.items));
  }
  if (types.includes('string')) {
    if (Number.isInteger(schema.minLength) && node.trim().length < schema.minLength) return false;
    return true;
  }
  return true;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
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
    case 'regexAny': {
      const pattern = new RegExp(rule.value);
      if (typeof textValue === 'string') return pattern.test(textValue);
      if (Array.isArray(textValue)) return textValue.some((item) => typeof item === 'string' && pattern.test(item));
      return false;
    }
    case 'notRegex': {
      const pattern = new RegExp(rule.value);
      return typeof textValue === 'string' && !pattern.test(textValue);
    }
    case 'subsetOf':
      return Array.isArray(textValue) && textValue.every((item) => rule.value.includes(item));
    case 'recommendedInRange': {
      const questions = value;
      if (!Array.isArray(questions) || questions.length === 0) return false;
      return questions.every((question) => Number.isInteger(question && question.recommendedIndex) &&
        question.recommendedIndex >= 0 &&
        Array.isArray(question.options) &&
        question.recommendedIndex < question.options.length &&
        typeof question.options[question.recommendedIndex] === 'string' &&
        question.options[question.recommendedIndex].trim().length > 0);
    }
    case 'taskForScope': {
      const tasks = value;
      const spec = rule.value;
      if (!Array.isArray(tasks) || !spec || typeof spec.scope !== 'string') return false;
      const task = tasks.find((item) => Array.isArray(item && item.writeScope) && item.writeScope.includes(spec.scope));
      if (!task) return false;
      if (spec.acceptanceIds && JSON.stringify(task.acceptanceIds) !== JSON.stringify(spec.acceptanceIds)) return false;
      if (spec.dependsOn && JSON.stringify(task.dependsOn) !== JSON.stringify(spec.dependsOn)) return false;
      return true;
    }
    case 'type': {
      const check = TYPE_CHECKS[rule.value];
      return Boolean(check) && check(value);
    }
    case 'arrayOfStrings':
      return Array.isArray(value) &&
        value.length >= (Number.isInteger(rule.minItems) ? rule.minItems : 1) &&
        value.every((item) => typeof item === 'string' && item.trim().length > 0);
    case 'arrayOfObjects': {
      // 对象数组：逐项必须是对象，可要求必填键与逐键类型（wire 声明 object[] 时用）。
      if (!Array.isArray(value)) return false;
      const minItems = Number.isInteger(rule.minItems) ? rule.minItems : 1;
      if (value.length < minItems) return false;
      const required = asArray(rule.requiredKeys);
      const props = isPlainObject(rule.props) ? rule.props : null;
      return value.every((item) => {
        if (!isPlainObject(item)) return false;
        if (required.some((key) => !Object.hasOwn(item, key))) return false;
        if (!props) return true;
        return Object.entries(props).every(([key, typeName]) => {
          const check = TYPE_CHECKS[typeName];
          return Boolean(check) && Object.hasOwn(item, key) && check(item[key]);
        });
      });
    }
    case 'setEquals':
      return sameStringSet(value, rule.value);
    case 'partition': {
      // 每个任务恰好归属一个声明的独占目录，范围只落在本目录，任务间不重叠。
      const tasks = value;
      const dirs = rule.value && rule.value.dirs;
      if (!Array.isArray(tasks) || !Array.isArray(dirs) || dirs.length === 0) return false;
      if (tasks.length !== dirs.length) return false;
      const claimed = new Map();
      const seenPaths = new Set();
      for (const task of tasks) {
        if (!isPlainObject(task) || !Array.isArray(task.writeScope) || task.writeScope.length === 0) return false;
        const matched = new Set();
        for (const entry of task.writeScope) {
          const owner = dirs.find((dir) => typeof entry === 'string' && entry.startsWith(dir.dir));
          if (!owner) return false;
          matched.add(owner.dir);
          if (seenPaths.has(entry)) return false;
          seenPaths.add(entry);
        }
        if (matched.size !== 1) return false;
        const dir = [...matched][0];
        if (claimed.has(dir)) return false;
        claimed.set(dir, task);
      }
      return dirs.every((dir) => {
        const task = claimed.get(dir.dir);
        if (!task) return false;
        if (dir.acceptanceIds && !sameStringSet(task.acceptanceIds, dir.acceptanceIds)) return false;
        if (dir.dependsOn && JSON.stringify(task.dependsOn) !== JSON.stringify(dir.dependsOn)) return false;
        if (dir.memberId && task.memberId !== dir.memberId) return false;
        return true;
      });
    }
    case 'taskById': {
      // 按任务 ID 取唯一任务再比对字段，不依赖数组下标。
      const tasks = value;
      const spec = rule.value;
      if (!Array.isArray(tasks) || !spec || typeof spec.id !== 'string') return false;
      const matched = tasks.filter((item) => isPlainObject(item) && item.id === spec.id);
      if (matched.length !== 1) return false;
      const task = matched[0];
      if (spec.memberId !== undefined && task.memberId !== spec.memberId) return false;
      if (spec.dependsOn !== undefined && JSON.stringify(task.dependsOn) !== JSON.stringify(spec.dependsOn)) return false;
      if (spec.acceptanceIds !== undefined && !sameStringSet(task.acceptanceIds, spec.acceptanceIds)) return false;
      if (spec.writeScope !== undefined && !sameStringSet(task.writeScope, spec.writeScope)) return false;
      return asArray(spec.includes).every((child) => evaluateRule(child, { ...state, text: task.text, parsed: task }));
    }
    case 'recordWhere': {
      // 按主键取唯一记录再比对字段（如 acceptanceEvidence 的 acceptanceId）。
      const records = value;
      const spec = rule.value;
      if (!Array.isArray(records) || !spec || typeof spec.key !== 'string') return false;
      const matched = records.filter((item) => isPlainObject(item) && item[spec.key] === spec.equals);
      if (matched.length !== 1) return false;
      return asArray(spec.rules).every((child) => evaluateRule({ ...child, path: child.path.startsWith('$.') ? child.path : `$.${child.path}` }, { ...state, parsed: matched[0] }));
    }
    case 'schema': {
      // 通用形状校验：按 fixtures/schema.json 里该题的结构描述递归检查整份答案。
      const entry = state.shapeSchemas && state.shapeSchemas.cases ? state.shapeSchemas.cases[rule.value] : null;
      if (!entry) return false;
      if (entry.root === 'none') return true;
      const node = entry.root === 'summary' ? state.summary : state.parsed;
      if (node === null || node === undefined) return false;
      return validateShape(node, entry.schema);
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
  const shapeSchemas = readJson(SCHEMA_PATH);
  const state = { text: rawAnswer, parsed, parseError, toolCallsCount, summary: null, caseId, shapeSchemas };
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

function checkPromptIntegrity(rubric, fixtures) {
  const policy = rubric.promptIntegrity;
  const removedPhrases = policy && policy.removedPhrases;
  const violations = [];
  if (!removedPhrases || typeof removedPhrases !== 'object') {
    return { passed: false, violations: [{ caseId: null, phrase: null, reason: 'Missing removed-phrase policy' }] };
  }
  for (const [caseId, fixture] of Object.entries(fixtures.cases)) {
    const phrases = [...(policy.forbiddenPhrases || []), ...(removedPhrases[caseId] || [])];
    if (!Array.isArray(removedPhrases[caseId]) || removedPhrases[caseId].length === 0) {
      violations.push({ caseId, phrase: null, reason: 'Missing per-case leakage policy' });
    }
    for (const phrase of phrases) {
      if (typeof phrase !== 'string' || !phrase) {
        violations.push({ caseId, phrase: null, reason: 'Invalid forbidden phrase' });
      } else if (typeof fixture.wire !== 'string' || fixture.wire.includes(phrase)) {
        violations.push({ caseId, phrase, reason: 'Rubric-only expectation appears in wire' });
      }
    }
  }
  for (const caseId of Object.keys(removedPhrases)) {
    if (!fixtures.cases[caseId]) violations.push({ caseId, phrase: null, reason: 'Leakage policy names an unknown case' });
  }
  return { passed: violations.length === 0, violations };
}

module.exports = {validateShape,  assert, gradeProgram, evaluateRule, getPath, checkPromptIntegrity, FORBIDDEN_VENDORS };
