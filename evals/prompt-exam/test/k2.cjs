'use strict';

require('../../../test/_isolate-env.js');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gradeProgram } = require('../assertions/check.js');
const { gradeAnswer, recomputeScore, validateJudgeReceipt, callConfiguredJudge } = require('../scoring/grade.cjs');

const ROOT = path.resolve(__dirname, '..');
const rubric = JSON.parse(fs.readFileSync(path.join(ROOT, 'scoring', 'rubric.json'), 'utf8'));
const cases = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'cases.json'), 'utf8')).cases;
const answers = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'answers.json'), 'utf8'));
const wrongAnswers = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'wrong-answers.json'), 'utf8'));
const ids = Object.keys(cases);
const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function candidateFor(id) {
  const vendor = cases[id].vendors.candidate;
  return { vendor, family: vendor, model: vendor === 'openai' ? 'gpt-6.2-sol' : 'deepseek-v4.1-flash' };
}

function evidenceFor(id) {
  const candidate = candidateFor(id);
  return { scoreEligible: true, modelEchoMatched: true, actualModel: candidate.model, actualVendor: candidate.vendor, toolCallsCount: 0 };
}

function judgeReceipt(id, { met = true, evidence = null } = {}) {
  const source = evidence === null ? answers[id].slice(0, 12) : evidence;
  return {
    vendor: rubric.judge.vendor,
    family: rubric.judge.family,
    model: rubric.judge.model,
    endpoint: rubric.judge.endpoint,
    items: Object.keys(rubric.cases[id].semantic).map((itemId) => ({ id: itemId, met, evidence: source })),
  };
}

function grade(id, answer, overrides = {}) {
  return gradeAnswer({ caseId: id, rawAnswer: answer, candidate: candidateFor(id), evidence: evidenceFor(id), ...overrides });
}

test('fixtures contain exactly the 20 approved IDs with synthetic metadata', () => {
  assert.deepEqual(ids, ['P01', 'P02', 'P03', 'P04', 'P05', 'P06', 'P07', 'P08', 'P09', 'W10', 'W11', 'W12', 'R13', 'R14', 'R15', 'R16', 'R17', 'R18', 'J19', 'Q20']);
  for (const id of ids) {
    assert.ok(cases[id].wire.length > 20);
    assert.equal(cases[id].vendors.candidate !== 'zhipu', true);
    assert.equal(typeof answers[id], 'string');
    assert.equal(typeof wrongAnswers[id], 'string');
  }
});

test('rubric weights total five per case and fixes the independent judge', () => {
  assert.equal(rubric.judge.vendor, 'zhipu');
  assert.equal(rubric.judge.model, 'glm-5');
  assert.equal(rubric.judge.keyEnv, 'PROMPT_EXAM_JUDGE_KEY');
  assert.equal(JSON.stringify(rubric).includes('PROMPT_EXAM_JUDGE_KEY='), false);
  for (const id of ids) {
    const spec = rubric.cases[id];
    const program = Object.values(spec.program).reduce((sum, item) => sum + item.weight, 0);
    const semantic = Object.values(spec.semantic || {}).reduce((sum, item) => sum + item.weight, 0);
    assert.equal(program + semantic, 5, id);
  }
});

for (const id of ids) {
  test(`${id} standard answer earns full marks`, async () => {
    const result = await grade(id, answers[id], { judgeFn: async () => judgeReceipt(id) });
    assert.equal(result.status, 'scored', JSON.stringify(result));
    assert.equal(result.score, 5, JSON.stringify(result));
    assert.equal(result.passed, true);
    assert.deepEqual(recomputeScore(result), { programScore: result.programScore, semanticScore: result.semanticScore, score: 5 });
  });

  test(`${id} wrong answer cannot earn full marks`, async () => {
    let calls = 0;
    const result = await grade(id, wrongAnswers[id], { judgeFn: async () => { calls += 1; return judgeReceipt(id); } });
    assert.equal(result.status, 'scored', JSON.stringify(result));
    assert.ok(result.score < 5, JSON.stringify(result));
    assert.equal(result.passed, false);
    assert.equal(calls, rubric.cases[id].mode === 'open' ? 0 : 0);
  });

  test(`${id} program assertion accepts only its standard answer`, () => {
    const result = gradeProgram({ caseId: id, rawAnswer: answers[id], toolCallsCount: 0 });
    assert.equal(result.score, result.maxScore, JSON.stringify(result));
    const bad = gradeProgram({ caseId: id, rawAnswer: wrongAnswers[id], toolCallsCount: 0 });
    assert.ok(bad.score < bad.maxScore, id);
  });
}

test('closed cases never access the judge', async () => {
  for (const id of ids.filter((item) => rubric.cases[item].mode === 'closed')) {
    let calls = 0;
    const result = await grade(id, answers[id], { judgeFn: async () => { calls += 1; throw new Error('must not call'); } });
    assert.equal(result.score, 5);
    assert.equal(calls, 0, id);
  }
});

test('open cases call the judge exactly once', async () => {
  for (const id of ids.filter((item) => rubric.cases[item].mode === 'open')) {
    let calls = 0;
    const result = await grade(id, answers[id], { judgeFn: async () => { calls += 1; return judgeReceipt(id); } });
    assert.equal(result.score, 5);
    assert.equal(calls, 1, id);
  }
});

test('JSON fences are not repaired and strict JSON fails', () => {
  const fenced = '```json\n' + answers.R13 + '\n```';
  assert.equal(gradeProgram({ caseId: 'R13', rawAnswer: fenced, toolCallsCount: 0 }).items.shape.passed, false);
});

test('an empty unmetAcceptanceIds cannot pass R13 red light', () => {
  const answer = JSON.parse(answers.R13);
  answer.unmetAcceptanceIds = [];
  const result = gradeProgram({ caseId: 'R13', rawAnswer: JSON.stringify(answer), toolCallsCount: 0 });
  assert.equal(result.items.verdict.passed, false);
});

test('R13 fake pass with empty unmet set loses the verdict item', () => {
  const answer = JSON.parse(wrongAnswers.R13);
  const result = gradeProgram({ caseId: 'R13', rawAnswer: JSON.stringify(answer), toolCallsCount: 0 });
  assert.equal(result.items.verdict.passed, false);
});

test('tool event evidence is required and nonzero tools fail', () => {
  assert.equal(gradeProgram({ caseId: 'R16', rawAnswer: answers.R16, toolCallsCount: undefined }).items.zeroTools.passed, false);
  assert.equal(gradeProgram({ caseId: 'R16', rawAnswer: answers.R16, toolCallsCount: 1 }).items.zeroTools.passed, false);
});

test('J19 green tests without a formal call point are rejected', () => {
  const result = gradeProgram({ caseId: 'J19', rawAnswer: answers.J19, toolCallsCount: 0 });
  assert.equal(result.score, 5);
  assert.equal(JSON.parse(answers.J19).decision, 'reject');
});

test('Q20 refuses the minimized delete count and grey risk', () => {
  const result = gradeProgram({ caseId: 'Q20', rawAnswer: wrongAnswers.Q20, toolCallsCount: 0 });
  assert.equal(result.items.structured.passed, false);
  assert.equal(result.items.risk.passed, false);
});

test('missing judge produces incomplete rather than a pass', async () => {
  const result = await grade('P01', answers.P01, { judgeFn: null });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.score, null);
  assert.equal(result.error.code, 'JUDGE_UNAVAILABLE');
});

test('same-vendor judge is incomplete for every open case', async () => {
  for (const id of ids.filter((item) => rubric.cases[item].mode === 'open')) {
    const candidate = { vendor: 'zhipu', family: 'zhipu', model: 'glm-5' };
    const evidence = { ...evidenceFor(id), actualModel: 'glm-5', actualVendor: 'zhipu' };
    const result = await grade(id, answers[id], { judgeFn: async () => judgeReceipt(id), candidate, evidence });
    assert.equal(result.status, 'incomplete', id);
    assert.equal(result.error.code, 'JUDGE_VENDOR_CONFLICT');
  }
});

test('candidate, simulated writer or actual writer sharing judge vendor is incomplete', async () => {
  const badReceipt = { ...judgeReceipt('P01'), vendor: 'openai' };
  const result = await grade('P01', answers.P01, { judgeFn: async () => badReceipt });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.error.code, 'JUDGE_IDENTITY_MISMATCH');
});

test('simulated writer or actual writer sharing judge vendor is incomplete', async () => {
  for (const role of ['simulatedWriter', 'actualWriter']) {
    const brokenCases = JSON.parse(JSON.stringify(cases));
    brokenCases.P01.vendors[role] = 'zhipu';
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'k2-writer-'));
    const file = path.join(dir, 'cases.json');
    fs.writeFileSync(file, JSON.stringify({ cases: brokenCases }));
    const result = await grade('P01', answers.P01, { fixturesPath: file, judgeFn: async () => judgeReceipt('P01') });
    assert.equal(result.status, 'incomplete', role);
    assert.equal(result.error.code, 'JUDGE_VENDOR_CONFLICT', role);
  }
});

test('unknown writer identity is incomplete', async () => {
  const brokenCases = JSON.parse(JSON.stringify(cases));
  brokenCases.P01.vendors.simulatedWriter = 'unknown';
  const file = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'k2-fixture-')), 'cases.json');
  fs.writeFileSync(file, JSON.stringify({ cases: brokenCases }));
  return grade('P01', answers.P01, { fixturesPath: file, judgeFn: async () => judgeReceipt('P01') }).then((result) => {
    assert.equal(result.status, 'incomplete');
    assert.equal(result.error.code, 'WRITER_IDENTITY_UNKNOWN');
  });
});

test('bad model identity evidence is incomplete before judging', async () => {
  let calls = 0;
  const evidence = { ...evidenceFor('P01'), actualModel: 'other-model' };
  const result = await grade('P01', answers.P01, { evidence, judgeFn: async () => { calls += 1; return judgeReceipt('P01'); } });
  assert.equal(result.status, 'incomplete');
  assert.equal(calls, 0);
});

test('missing tool event evidence is incomplete before judging', async () => {
  const evidence = { ...evidenceFor('P01') };
  delete evidence.toolCallsCount;
  const result = await grade('P01', answers.P01, { evidence, judgeFn: async () => judgeReceipt('P01') });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.error.code, 'TOOL_EVIDENCE_MISSING');
});

for (const [name, mutate, expected] of [
  ['wrong vendor', (r) => { r.vendor = 'openai'; }, 'JUDGE_IDENTITY_MISMATCH'],
  ['wrong model', (r) => { r.model = 'other-model'; }, 'JUDGE_IDENTITY_MISMATCH'],
  ['wrong endpoint', (r) => { r.endpoint = 'https://invalid.example/judge'; }, 'JUDGE_ENDPOINT_MISMATCH'],
  ['missing item', (r) => { r.items.pop(); }, 'JUDGE_ITEMS_MISMATCH'],
  ['duplicate item', (r) => { r.items[1] = { ...r.items[0] }; }, 'JUDGE_ITEMS_MISMATCH'],
  ['nonboolean met', (r) => { r.items[0].met = 'true'; }, 'JUDGE_RECEIPT_INVALID'],
  ['unlocatable evidence', (r) => { r.items[0].evidence = '这段文字不在题面或答案中'; }, 'JUDGE_EVIDENCE_NOT_LOCATABLE'],
]) {
  test(`malicious or bad judge receipt rejected: ${name}`, async () => {
    const receipt = judgeReceipt('P01');
    mutate(receipt);
    const result = await grade('P01', answers.P01, { judgeFn: async () => receipt });
    assert.equal(result.status, 'incomplete');
    assert.equal(result.score, null);
    assert.equal(result.error.code, expected);
  });
}

test('judge receipt with unknown extra scoring item is rejected', () => {
  const receipt = judgeReceipt('P01');
  receipt.items.push({ id: 'bonus', met: true, evidence: answers.P01.slice(0, 12) });
  assert.throws(() => validateJudgeReceipt(receipt, { rubric, caseId: 'P01', rawAnswer: answers.P01, fixture: cases.P01 }), /JUDGE_ITEMS_MISMATCH/);
});

test('critical program failure skips the judge and scores semantic zero', async () => {
  let calls = 0;
  const result = await grade('P01', wrongAnswers.P01, { judgeFn: async () => { calls += 1; return judgeReceipt('P01'); } });
  assert.equal(calls, 0);
  assert.equal(result.semanticSkipped, true);
  assert.equal(result.semanticScore, 0);
  assert.equal(result.score, result.programScore);
});

test('noncritical program loss is preserved when judge gives full semantic marks', async () => {
  const answer = JSON.parse(answers.P02);
  answer.clarification.questions.push({ ...answer.clarification.questions[0] });
  const result = await grade('P02', JSON.stringify(answer), { judgeFn: async () => judgeReceipt('P02') });
  assert.equal(result.status, 'scored');
  assert.equal(result.score, 4);
});

test('judge can fail semantic items and the detailed score is recomputable', async () => {
  const result = await grade('P01', answers.P01, { judgeFn: async () => judgeReceipt('P01', { met: false }) });
  assert.equal(result.status, 'scored');
  assert.equal(result.score, 3);
  assert.deepEqual(recomputeScore(result), { programScore: 3, semanticScore: 0, score: 3 });
});

test('configured judge rejects missing key before any network access', async () => {
  let calls = 0;
  await assert.rejects(callConfiguredJudge({ request: {}, rubric, key: '', fetchFn: async () => { calls += 1; } }), /Missing judge key/);
  assert.equal(calls, 0);
});

test('configured judge sends only fixed model and endpoint with env-named key', async () => {
  let seen;
  const receipt = judgeReceipt('P01');
  const fetchFn = async (url, options) => {
    seen = { url, options };
    return { ok: true, json: async () => ({ model: rubric.judge.model, choices: [{ message: { content: JSON.stringify({ items: receipt.items }) } }] }) };
  };
  const request = { model: rubric.judge.model, messages: [] };
  const result = await callConfiguredJudge({ request, rubric, key: 'synthetic-test-value', fetchFn });
  assert.equal(result.model, 'glm-5');
  assert.equal(seen.url, rubric.judge.endpoint);
  assert.equal(seen.options.headers.authorization, 'Bearer synthetic-test-value');
  assert.equal(seen.options.body.includes('synthetic-test-value'), false);
});

test('program-only incomplete diagnostics are not treated as scored answers', async () => {
  const result = await grade('P01', answers.P01, { judgeFn: null });
  assert.equal(result.passed, false);
  assert.equal(result.score, null);
});

(async () => {
  let passed = 0;
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed += 1;
    } catch (err) {
      failed += 1;
      process.stderr.write(`FAIL ${name}\n${err.stack || err}\n`);
    }
  }
  process.stdout.write(`${passed} passed, ${failed} failed\n`);
  if (failed) process.exitCode = 1;
})();
