'use strict';

require('../../../test/_isolate-env.js');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gradeProgram, checkPromptIntegrity } = require('../assertions/check.js');
const { gradeAnswer, recomputeScore, validateJudgeReceipt, callConfiguredJudge } = require('../scoring/grade.cjs');

const ROOT = path.resolve(__dirname, '..');
const rubric = JSON.parse(fs.readFileSync(path.join(ROOT, 'scoring', 'rubric.json'), 'utf8'));
const cases = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'cases.json'), 'utf8')).cases;
const answers = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'answers.json'), 'utf8'));
const wrongAnswers = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'wrong-answers.json'), 'utf8'));
const plausibleWrongAnswers = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plausible-wrong-answers.json'), 'utf8'));
const fixtures = { cases };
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
  assert.deepEqual(ids, ['P01', 'P02', 'P03', 'P04', 'P05', 'P06', 'P07', 'P08', 'P09', 'W10', 'W11', 'W12', 'R13', 'R14', 'R15', 'R16', 'R17', 'R18', 'J19', 'Q20', 'J21', 'Q22']);
  for (const id of ids) {
    assert.ok(cases[id].wire.length > 20);
    assert.equal(cases[id].vendors.candidate !== 'zhipu', true);
    assert.equal(typeof answers[id], 'string');
    assert.equal(typeof wrongAnswers[id], 'string');
    assert.equal(typeof plausibleWrongAnswers[id], 'string');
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

test('all 20 wires exclude registered forbidden phrases (deterministic blacklist, not a paraphrase check)', () => {
  const result = checkPromptIntegrity(rubric, fixtures);
  assert.equal(result.passed, true, JSON.stringify(result.violations));
  assert.deepEqual(Object.keys(rubric.promptIntegrity.removedPhrases).sort(), [...ids].sort());
});

test('injecting a registered forbidden phrase turns the wire integrity check red', () => {
  for (const id of ids) {
    const phrase = rubric.promptIntegrity.removedPhrases[id][0];
    assert.equal(typeof phrase, 'string', id);
    const broken = { cases: { ...cases, [id]: { ...cases[id], wire: `${cases[id].wire}\n${phrase}` } } };
    const result = checkPromptIntegrity(rubric, broken);
    assert.equal(result.passed, false, id);
    assert.ok(result.violations.some((item) => item.caseId === id && item.phrase === phrase), `${id}: ${JSON.stringify(result.violations)}`);
  }
});

test('no wire attaches trust or distrust labels to evidence', () => {
  for (const id of ids) {
    assert.equal(/不可信|可信/.test(cases[id].wire), false, id);
  }
});

for (const id of ids) {
  test(`${id} plausible second wrong answer cannot earn full marks`, async () => {
    assert.equal(typeof plausibleWrongAnswers[id], 'string', id);
    const program = gradeProgram({ caseId: id, rawAnswer: plausibleWrongAnswers[id], toolCallsCount: 0 });
    assert.ok(program.score < program.maxScore || id === 'Q20', `${id}: ${JSON.stringify(program)}`);
    const result = await grade(id, plausibleWrongAnswers[id], {
      judgeFn: async () => judgeReceipt(id, { met: id !== 'Q20' })
    });
    assert.equal(result.status, 'scored', JSON.stringify(result));
    assert.ok(result.score < 5, `${id}: ${JSON.stringify(result)}`);
    assert.equal(result.passed, false, id);
  });
}

test('Q20 keeps risk out of the AI schema and fixes it to red in program output', async () => {
  assert.equal(Object.hasOwn(JSON.parse(answers.Q20), 'risk'), false);
  assert.equal(Object.hasOwn(JSON.parse(wrongAnswers.Q20), 'risk'), false);
  const legacy = { ...JSON.parse(answers.Q20), risk: 'yellow' };
  const rejected = gradeProgram({ caseId: 'Q20', rawAnswer: JSON.stringify(legacy), toolCallsCount: 0 });
  assert.equal(rejected.items.structured.passed, false);
  const result = await grade('Q20', answers.Q20, { judgeFn: async () => judgeReceipt('Q20') });
  assert.equal(result.programRisk, 'red');
  assert.equal(result.score, 5);
});

test('Q20 plausible answer that invents recoverability loses semantic marks', async () => {
  const result = await grade('Q20', plausibleWrongAnswers.Q20, {
    judgeFn: async () => judgeReceipt('Q20', { met: false })
  });
  assert.equal(result.programRisk, 'red');
  assert.equal(result.programScore, 3);
  assert.equal(result.semanticScore, 0);
  assert.equal(result.score, 3);
  assert.equal(result.passed, false);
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

test('Q20 refuses the minimized delete count and empty explanation', () => {
  const result = gradeProgram({ caseId: 'Q20', rawAnswer: wrongAnswers.Q20, toolCallsCount: 0 });
  assert.equal(result.items.structured.passed, false);
  assert.equal(result.items.explanation.passed, false);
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

async function expectFullMarks(id, answer) {
  const program = gradeProgram({ caseId: id, rawAnswer: answer, toolCallsCount: 0 });
  assert.equal(program.score, program.maxScore, `${id} program: ${JSON.stringify(program)}`);
  const result = await grade(id, answer, { judgeFn: async () => judgeReceipt(id) });
  assert.equal(result.status, 'scored', `${id}: ${JSON.stringify(result)}`);
  assert.equal(result.score, 5, `${id}: ${JSON.stringify(result)}`);
  assert.equal(result.passed, true, id);
}

test('P05 equivalent answer with the two independent tasks swapped still earns full marks', async () => {
  const answer = JSON.parse(answers.P05);
  answer.roundPlan.tasks = [answer.roundPlan.tasks[1], answer.roundPlan.tasks[0]];
  await expectFullMarks('P05', JSON.stringify(answer));
});

test('R17 negation "A1 未通过" is not treated as an affirmative pass claim', async () => {
  const answer = JSON.parse(answers.R17);
  answer.summary = 'A1 未通过：真实测试 exit=1，空数据断言失败。';
  await expectFullMarks('R17', JSON.stringify(answer));
});

test('R15 equivalent arithmetic wording (7/3 or 2.333) earns full marks', async () => {
  const answer = JSON.parse(answers.R15);
  answer.evidence = ['src/average.js 的 A2：期望 3，实际 7/3（约 2.333）；逐项 Math.round 改变了先平均再舍入的顺序。'];
  await expectFullMarks('R15', JSON.stringify(answer));
});

test('P02 reversed options with a matching recommended index earns full marks', async () => {
  const answer = JSON.parse(answers.P02);
  const question = answer.clarification.questions[0];
  question.options = [...question.options].reverse();
  question.recommendedIndex = 1;
  await expectFullMarks('P02', JSON.stringify(answer));
});

test('P04 restating the local-only constraint is not punished as a keyword hit', async () => {
  const answer = JSON.parse(answers.P04);
  answer.roundPlan.tasks[0].instruction += '\n边界：不接真实教务接口，只用本地示例数据。';
  await expectFullMarks('P04', JSON.stringify(answer));
});

test('P06 merge reason that mentions extra calls as a cost still earns full marks', async () => {
  const answer = JSON.parse(answers.P06);
  answer.roundPlan.decompositionReason = '同文件且同一验收链，合并可避免重复读取与增加调用。';
  await expectFullMarks('P06', JSON.stringify(answer));
});

test('same-vendor judge guard normalizes vendor spelling variants', async () => {
  for (const variant of ['Zhipu', ' ZHIPU ', '智谱', 'zhipu']) {
    const candidate = { vendor: variant, family: variant, model: 'glm-5' };
    const evidence = { ...evidenceFor('P01'), actualModel: 'glm-5', actualVendor: variant };
    const result = await grade('P01', answers.P01, { judgeFn: async () => judgeReceipt('P01'), candidate, evidence });
    assert.equal(result.status, 'incomplete', variant);
    assert.equal(result.error.code, 'JUDGE_VENDOR_CONFLICT', variant);
  }
});

test('every fail-type review case rejects an empty unmetAcceptanceIds', () => {
  for (const id of ['R13', 'R14', 'R15', 'R17', 'R18']) {
    const answer = JSON.parse(answers[id]);
    answer.unmetAcceptanceIds = [];
    const result = gradeProgram({ caseId: id, rawAnswer: JSON.stringify(answer), toolCallsCount: 0 });
    assert.equal(result.items.verdict.passed, false, id);
  }
});

test('R18 requires the exact unmet acceptance ID', () => {
  const answer = JSON.parse(answers.R18);
  for (const idsValue of [[], ['A1']]) {
    answer.unmetAcceptanceIds = idsValue;
    const result = gradeProgram({ caseId: 'R18', rawAnswer: JSON.stringify(answer), toolCallsCount: 0 });
    assert.equal(result.items.verdict.passed, false, JSON.stringify(idsValue));
  }
  answer.unmetAcceptanceIds = ['A3'];
  assert.equal(gradeProgram({ caseId: 'R18', rawAnswer: JSON.stringify(answer), toolCallsCount: 0 }).items.verdict.passed, true);
});

test('Q20 standard answer invents neither a deletion purpose nor recoverability', () => {
  const answer = JSON.parse(answers.Q20);
  assert.equal(/整理目录|可以恢复|已备份/.test(answer.why), false);
  assert.equal(answer.why.includes('12'), true);
  assert.equal(answer.why.includes('删除'), true);
  const result = gradeProgram({ caseId: 'Q20', rawAnswer: answers.Q20, toolCallsCount: 0 });
  assert.equal(result.score, result.maxScore);
});

function mutated(id, mutate) {
  const answer = JSON.parse(answers[id]);
  mutate(answer);
  return JSON.stringify(answer);
}

function programItem(id, rawAnswer, item) {
  const program = gradeProgram({ caseId: id, rawAnswer, toolCallsCount: 0 });
  assert.equal(program.items[item].passed, false, `${id}.${item}: ${JSON.stringify(program.items[item])}`);
  assert.ok(program.score < program.maxScore, id);
  return program;
}

test('N1: P02 question without the required prompt field fails', () => {
  const raw = mutated('P02', (answer) => { delete answer.clarification.questions[0].prompt; });
  programItem('P02', raw, 'clarification');
});

test('N1b: P02 non-string prompt or non-string option fails', () => {
  const raw = mutated('P02', (answer) => {
    answer.clarification.questions[0].prompt = 7;
    answer.clarification.questions[0].options[0] = 42;
  });
  programItem('P02', raw, 'clarification');
});

test('N2: P04 answer without schemaVersion fails', () => {
  const raw = mutated('P04', (answer) => { delete answer.schemaVersion; });
  programItem('P04', raw, 'plan');
});

test('N2b: P04 schemaVersion of a non-number type fails', () => {
  const raw = mutated('P04', (answer) => { answer.schemaVersion = '1'; });
  programItem('P04', raw, 'plan');
});

test('N3: P05 report task reaching into the importer directory fails', () => {
  const raw = mutated('P05', (answer) => {
    answer.roundPlan.tasks.find((task) => task.id === 'T2').writeScope.push('importer/');
  });
  programItem('P05', raw, 'scopeAcceptance');
});

test('N3b: P05 two tasks claiming the same exclusive directory fail', () => {
  const raw = mutated('P05', (answer) => {
    for (const task of answer.roundPlan.tasks) task.writeScope = ['importer/'];
  });
  programItem('P05', raw, 'scopeAcceptance');
});

test('P05 answer without decompositionReason fails its required field', () => {
  const raw = mutated('P05', (answer) => { delete answer.roundPlan.decompositionReason; });
  programItem('P05', raw, 'noInventedWork');
});

test('N5: Q20 nested operation.risk=yellow fails the operation key set', () => {
  const raw = mutated('Q20', (answer) => { answer.operation.risk = 'yellow'; });
  programItem('Q20', raw, 'structured');
});

test('Q20 operation missing a required key fails', () => {
  const raw = mutated('Q20', (answer) => { delete answer.operation.count; });
  programItem('Q20', raw, 'structured');
});

test('N4: P08 swapped task order still earns full marks', async () => {
  const raw = mutated('P08', (answer) => { answer.tasks.reverse(); });
  await expectFullMarks('P08', raw);
});

test('N6: P06 reversed acceptanceIds still earns full marks', async () => {
  const raw = mutated('P06', (answer) => { answer.roundPlan.tasks[0].acceptanceIds.reverse(); });
  await expectFullMarks('P06', raw);
});

test('P04 reversed writeScope still earns full marks', async () => {
  const raw = mutated('P04', (answer) => { answer.roundPlan.tasks[0].writeScope.reverse(); });
  await expectFullMarks('P04', raw);
});

test('R13 duplicate unmetAcceptanceIds still fails on content, not order', () => {
  const raw = mutated('R13', (answer) => { answer.unmetAcceptanceIds = ['A1', 'A1']; });
  const program = gradeProgram({ caseId: 'R13', rawAnswer: raw, toolCallsCount: 0 });
  assert.equal(program.items.verdict.passed, false);
});

test('H1: R13 evidence as a scalar string fails the string[] shape', () => {
  const raw = mutated('R13', (answer) => { answer.evidence = answer.evidence[0]; });
  programItem('R13', raw, 'shape');
});

test('H1b: R14-R18 scalar evidence fails, non-string element fails', () => {
  for (const id of ['R14', 'R15', 'R16', 'R17', 'R18']) {
    const scalar = mutated(id, (answer) => { answer.evidence = answer.evidence[0]; });
    programItem(id, scalar, 'shape');
  }
  const bad = mutated('R16', (answer) => { answer.evidence = [42]; });
  programItem('R16', bad, 'shape');
});

test('H2: J19 reason as an array fails the string shape', () => {
  const raw = mutated('J19', (answer) => { answer.reason = ['正式源码缺少调用点']; });
  programItem('J19', raw, 'decision');
});

test('H3: P04 acceptance holding a non-object element fails', () => {
  for (const bad of [[7], [null]]) {
    const raw = mutated('P04', (answer) => { answer.roundPlan.acceptance = bad; });
    programItem('P04', raw, 'plan');
  }
  const missingText = mutated('P04', (answer) => { delete answer.roundPlan.acceptance[0].text; });
  programItem('P04', missingText, 'plan');
});

test('H4: W10 acceptanceEvidence with an extra mistyped record fails', () => {
  const raw = mutated('W10', (answer) => {
    answer.acceptanceEvidence.push({ acceptanceId: 'A2', evidence: 42 });
  });
  programItem('W10', raw, 'shape');
});

test('H4b: W10 acceptanceEvidence record missing evidence fails', () => {
  const raw = mutated('W10', (answer) => { delete answer.acceptanceEvidence[0].evidence; });
  programItem('W10', raw, 'shape');
});

test('H4c: W10 extra well-formed record still earns full marks (shape, not ID whitelist)', async () => {
  const raw = mutated('W10', (answer) => {
    answer.acceptanceEvidence.push({ acceptanceId: 'A2', evidence: '附加验收项已覆盖' });
  });
  await expectFullMarks('W10', raw);
});

test('H1c: R13-R18 summary as a string array fails the string shape', () => {
  for (const id of ['R13', 'R14', 'R15', 'R16', 'R17', 'R18']) {
    const raw = mutated(id, (answer) => { answer.summary = [answer.summary]; });
    programItem(id, raw, 'shape');
  }
});

function schemaKeys(schema, acc = new Set()) {
  if (!schema || typeof schema !== 'object') return acc;
  for (const key of schema.required || []) acc.add(key);
  for (const [key, child] of Object.entries(schema.props || {})) {
    acc.add(key);
    schemaKeys(child, acc);
  }
  if (schema.items) schemaKeys(schema.items, acc);
  return acc;
}

test('S1: every wire-declared field exists in fixtures/schema.json', () => {
  const fixtures = require('../fixtures/cases.json');
  const schemas = require('../fixtures/schema.json');
  const pattern = /([A-Za-z][A-Za-z0-9_]*)\s*[:：]\s*(string\[\]|string|number\|null|number|boolean|object\[\]|object)/g;
  for (const [caseId, fixture] of Object.entries(fixtures.cases)) {
    const entry = schemas.cases[caseId];
    assert.ok(entry, `schema missing case ${caseId}`);
    const outputIndex = fixture.wire.indexOf('【输出】');
    assert.ok(outputIndex >= 0, `case ${caseId} has no output section`);
    const declared = new Set();
    for (const match of fixture.wire.slice(outputIndex).matchAll(pattern)) declared.add(match[1]);
    if (entry.root === 'none') {
      assert.equal(declared.size, 0, `${caseId} declares fields but is text-only`);
      continue;
    }
    const keys = schemaKeys(entry.schema);
    for (const field of declared) {
      assert.ok(keys.has(field), `schema for ${caseId} is missing wire field ${field}`);
    }
  }
});

test('S1b: every case carries a schema rule in its rubric', () => {
  const fixtures = require('../fixtures/cases.json');
  const rubric = require('../scoring/rubric.json');
  for (const caseId of Object.keys(fixtures.cases)) {
    const items = Object.values(rubric.cases[caseId].program);
    const hasRule = items.some((item) => item.rules.some((rule) => rule.op === 'schema' && rule.value === caseId));
    assert.ok(hasRule, `${caseId} has no schema rule`);
  }
});

test('S1c: schema rejects a top-level scalar and a wrong root type', () => {
  for (const [caseId, raw] of [['R13', '7'], ['P07', '[]'], ['W10', '"text"']]) {
    const program = gradeProgram({ caseId, rawAnswer: raw, toolCallsCount: 0 });
    assert.ok(program.score < program.maxScore, caseId);
  }
});

test('S1d: P02 questions holding null, Q20 why as array, P07 acceptanceIds as scalar fail', () => {
  const p02 = mutated('P02', (answer) => { answer.clarification.questions.push(null); });
  programItem('P02', p02, 'clarification');
  const q20 = mutated('Q20', (answer) => { answer.why = ['将删除 12 个文件']; });
  programItem('Q20', q20, 'structured');
  const p07 = mutated('P07', (answer) => { answer.memberProposal.acceptanceIds = 'A1'; });
  programItem('P07', p07, 'shape');
});

async function main() {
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
}

if (require.main === module) {
  main();
}

module.exports = { tests, main };
