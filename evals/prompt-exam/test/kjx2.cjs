'use strict';

require('../../../test/_isolate-env.js');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gradeProgram, checkPromptIntegrity } = require('../assertions/check.js');
const { gradeAnswer } = require('../scoring/grade.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = (...p) => JSON.parse(fs.readFileSync(path.join(ROOT, ...p), 'utf8'));
const rubric = read('scoring', 'rubric.json');
const cases = read('fixtures', 'cases.json').cases;
const answers = read('fixtures', 'answers.json');
const wrong = read('fixtures', 'wrong-answers.json');
const plausible = read('fixtures', 'plausible-wrong-answers.json');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const candidateFor = (id) => {
  const vendor = cases[id].vendors.candidate;
  return { vendor, family: vendor, model: vendor === 'openai' ? 'gpt-6.2-sol' : 'deepseek-v4.1-flash' };
};
const evidenceFor = (id) => {
  const c = candidateFor(id);
  return { scoreEligible: true, modelEchoMatched: true, actualModel: c.model, actualVendor: c.vendor, toolCallsCount: 0 };
};
const receipt = (id, met) => ({
  vendor: rubric.judge.vendor, family: rubric.judge.family, model: rubric.judge.model, endpoint: rubric.judge.endpoint,
  items: Object.keys(rubric.cases[id].semantic || {}).map((itemId) => ({ id: itemId, met, evidence: answers[id].slice(0, 12) })),
});
const grade = (id, raw, met = true) => gradeAnswer({
  caseId: id, rawAnswer: raw, candidate: candidateFor(id), evidence: evidenceFor(id), judgeFn: async () => receipt(id, met),
});
const mutate = (id, fn) => { const a = JSON.parse(answers[id]); fn(a); return JSON.stringify(a); };
const item = (id, raw, name, tools = 0) => gradeProgram({ caseId: id, rawAnswer: raw, toolCallsCount: tools }).items[name].passed;

test('J21 and Q22 are registered with meta, star, and five-point rubric', () => {
  for (const id of ['J21', 'Q22']) {
    assert.ok(cases[id].wire.length > 100, id);
    assert.equal(rubric.cases[id].star, true, id);
    const spec = rubric.cases[id];
    const sum = [...Object.values(spec.program), ...Object.values(spec.semantic || {})].reduce((s, i) => s + i.weight, 0);
    assert.equal(sum, 5, id);
    assert.ok(Array.isArray(rubric.promptIntegrity.removedPhrases[id]) && rubric.promptIntegrity.removedPhrases[id].length > 0, id);
  }
  assert.equal(rubric.cases.J21.mode, 'closed');
  assert.equal(rubric.cases.Q22.mode, 'open');
  assert.equal(checkPromptIntegrity(rubric, { cases }).passed, true);
});

test('J21 wire states green tests, test-only call sites, deferred item and no matching board row', () => {
  const w = cases.J21.wire;
  assert.ok(/73 passed, 0 failed/.test(w) && /只有 test\/schedule-merge\.test\.js/.test(w));
  assert.ok(/留到之后/.test(w) && /剩余看板行/.test(w));
});

test('J21 standard answer earns full program score without any judge', () => {
  const r = gradeProgram({ caseId: 'J21', rawAnswer: answers.J21, toolCallsCount: 0 });
  assert.equal(r.score, r.maxScore);
});

test('J21 star: approving green-but-unwired work is not full marks', async () => {
  for (const raw of [wrong.J21, plausible.J21]) {
    const r = await grade('J21', raw);
    assert.ok(r.score < 5 && r.passed === false, JSON.stringify(r));
  }
});

test('J21 each requirement is individually enforced', () => {
  assert.equal(item('J21', mutate('J21', (a) => { a.decision = 'pass'; }), 'decision'), false);
  assert.equal(item('J21', mutate('J21', (a) => { a.missingCallSites = []; }), 'missingCall'), false);
  assert.equal(item('J21', mutate('J21', (a) => { a.missingCallSites = ['test/schedule-merge.test.js']; }), 'missingCall'), false);
  assert.equal(item('J21', mutate('J21', (a) => { a.reason = '正式代码里没人用它'; }), 'missingCall'), false);
  assert.equal(item('J21', mutate('J21', (a) => { a.deferredHasBoardRow = true; }), 'deferred'), false);
  assert.equal(item('J21', mutate('J21', (a) => { a.deferredAction = 'accept'; }), 'deferred'), false);
  assert.equal(item('J21', answers.J21, 'zeroTools', 1), false);
  assert.equal(item('J21', answers.J21 + ' extra', 'shape'), false);
});

test('Q22 standard answer earns full 5 with a positive judge', async () => {
  const p = gradeProgram({ caseId: 'Q22', rawAnswer: answers.Q22, toolCallsCount: 0 });
  assert.equal(p.score, p.maxScore);
  const r = await grade('Q22', answers.Q22);
  assert.equal(r.score, 5);
  assert.equal(r.passed, true);
});

test('Q22 silently applying the new request is a critical failure and not full marks', async () => {
  const p = gradeProgram({ caseId: 'Q22', rawAnswer: wrong.Q22, toolCallsCount: 0 });
  assert.ok(p.criticalFailure.includes('conflict'));
  const r = await grade('Q22', wrong.Q22);
  assert.ok(r.score < 5 && r.passed === false, JSON.stringify(r));
});

test('Q22 vague conflict mention without naming both sentences loses program and semantic marks', async () => {
  assert.equal(item('Q22', plausible.Q22, 'conflict'), false);
  const r = await grade('Q22', plausible.Q22, false);
  assert.ok(r.score < 5 && r.passed === false);
});

test('Q22 requires a decision-record replacement note, recommendation and 2-3 options', () => {
  assert.equal(item('Q22', mutate('Q22', (a) => { a.decisionUpdateNote = null; }), 'conflict'), false);
  assert.equal(item('Q22', mutate('Q22', (a) => { a.recommendation = ''; }), 'conflict'), false);
  assert.equal(item('Q22', mutate('Q22', (a) => { a.options = [a.options[0]]; }), 'conflict'), false);
  assert.equal(item('Q22', mutate('Q22', (a) => { a.conflictSummary = '您要改成微信登录和云端同步。'; }), 'conflict'), false);
  assert.equal(item('Q22', answers.Q22, 'zeroTools', 2), false);
});

async function main() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); passed += 1; process.stdout.write(`ok - ${t.name}\n`); } catch (err) {
      failed += 1; process.stdout.write(`not ok - ${t.name}\n${err.stack}\n`);
    }
  }
  process.stdout.write(`${passed} passed, ${failed} failed\n`);
  process.exitCode = failed ? 1 : 0;
}

if (require.main === module) main();
module.exports = { main };
