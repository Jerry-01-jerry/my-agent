'use strict';

require('../../../test/_isolate-env.js');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fixtures = require('../fixtures/cases.json').cases;
const answers = require('../fixtures/answers.json');
const wrongAnswers = require('../fixtures/wrong-answers.json');
const rubric = require('../scoring/rubric.json');
const { buildCandidateEnv, evaluateIdentityAndPolicy, resolveCandidateByLabel, runCandidateInvocation } = require('../bin/candidate.cjs');
const { gradeRecords, parseBaselineArgs, prepareCases, scoreRun } = require('../bin/baseline.cjs');
const { callExamJudge } = require('../bin/judge.cjs');
const { buildPromptfooEnv, createIsolatedRunContext, parseCliArgs, runExam } = require('../bin/run.cjs');

const candidate = resolveCandidateByLabel('codex');
const tests = [];
const test = (name, run) => tests.push({ name, run });
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

function sample(caseId, repeatIndex, rawAnswer = answers[caseId], overrides = {}) {
  return {
    file: `${caseId}-${repeatIndex}.json`,
    record: {
      caseId, repeatIndex, rawAnswer, rawAnswerSha256: hash(rawAnswer), rawAnswerBytes: Buffer.byteLength(rawAnswer),
      candidateLabel: candidate.label, registeredModel: candidate.model, registeredVendor: candidate.vendor,
      registeredTier: candidate.tier, actualModel: candidate.model, actualVendor: candidate.vendor, promptSha256: hash(caseId),
      ok: true, modelEchoMatched: true, scoreEligible: true, toolCalls: [], toolCallsCount: 0, ...overrides,
    },
  };
}

function grade(caseId, records, overrides = {}) {
  return gradeRecords({
    records, candidate, repeat: 1, specs: rubric.cases, maxScore: rubric.maxScore,
    promptHashes: { [caseId]: hash(caseId) }, judgeKey: '', ...overrides,
  });
}

test('Current leader skill and all twenty unchanged fixture wires are staged with prompt hashes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-exam-k3-test-'));
  try {
    const cases = JSON.parse(fs.readFileSync(prepareCases(dir), 'utf8'));
    const inputs = JSON.parse(fs.readFileSync(path.join(dir, 'inputs.json'), 'utf8'));
    const skill = fs.readFileSync(path.resolve(__dirname, '../../../skills/leader/SKILL.md'), 'utf8');
    assert.equal(inputs.skillSha256, hash(skill));
    assert.deepEqual(cases.map(({ description }) => description), Object.keys(fixtures));
    for (const { vars } of cases) {
      assert.equal(vars.wire.startsWith(skill), true);
      assert.equal(vars.wire.endsWith(fixtures[vars.caseId].wire), true);
      assert.equal(inputs.promptHashes[vars.caseId], hash(vars.wire));
      assert.equal(Object.hasOwn(vars, 'expected'), false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex exec receives both homes for Keychain while Promptfoo and DSH stay isolated', async () => {
  const context = createIsolatedRunContext();
  const hostHome = os.homedir();
  const keys = ['HOME', 'PROMPT_EXAM_CODEX_KEYRING_HOME', 'PROMPT_EXAM_CODEX_KEYRING_USER_HOME', 'DEEPSEEK_API_KEY', 'PROMPT_EXAM_JUDGE_KEY'];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.PROMPT_EXAM_CODEX_KEYRING_HOME = context.homeDir;
    process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';
    process.env.PROMPT_EXAM_JUDGE_KEY = 'test-judge-key';
    const codex = buildPromptfooEnv({ ...context, candidateLabel: 'codex' });
    const dsh = buildPromptfooEnv({ ...context, candidateLabel: 'dsh' });
    assert.equal(codex.PROMPT_EXAM_CODEX_KEYRING_HOME, context.homeDir);
    assert.equal(codex.PROMPT_EXAM_CODEX_KEYRING_USER_HOME, hostHome);
    assert.equal(codex.HOME, context.homeDir);
    assert.equal(dsh.DEEPSEEK_API_KEY, 'test-deepseek-key');
    assert.equal(Object.hasOwn(codex, 'DEEPSEEK_API_KEY'), false);
    assert.equal(Object.hasOwn(dsh, 'PROMPT_EXAM_CODEX_KEYRING_HOME'), false);
    assert.equal(Object.hasOwn(dsh, 'PROMPT_EXAM_CODEX_KEYRING_USER_HOME'), false);
    assert.equal([codex, dsh].some((env) => Object.hasOwn(env, 'PROMPT_EXAM_JUDGE_KEY')), false);
    process.env.HOME = codex.HOME;
    process.env.PROMPT_EXAM_CODEX_KEYRING_USER_HOME = codex.PROMPT_EXAM_CODEX_KEYRING_USER_HOME;
    const candidateOptions = { cliPath: candidate.cliPath, isolatedCwd: context.workDir };
    const isolated = buildCandidateEnv({ ...candidateOptions, adapter: 'codex', codexKeyringUserHome: hostHome });
    assert.equal(isolated.HOME, context.homeDir);
    assert.equal(Object.hasOwn(isolated, 'CODEX_HOME'), false);
    let invocation;
    const reply = [
      { type: 'thread.started', thread_id: 'sample' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: answers.J19 } },
      { type: 'turn.completed' },
    ].map((event) => JSON.stringify(event)).join('\n');
    const result = await runCandidateInvocation({ candidateLabel: 'codex', prompt: 'test wire', spawnFn: (cli, argv, options) => {
      invocation = { cli, argv, ...options };
      return spawn(process.execPath, ['-e', `process.stdin.resume(); console.log(${JSON.stringify(reply)});`], options);
    } });
    assert.equal(invocation.cli, candidate.cliPath);
    assert.ok(invocation.argv.includes('cli_auth_credentials_store="keyring"'));
    assert.ok(invocation.argv.includes('model_provider="openai"'));
    assert.equal(invocation.argv[invocation.argv.indexOf('-m') + 1], candidate.model);
    assert.ok(invocation.argv.includes('--ignore-user-config'));
    assert.ok(invocation.argv.includes('--ephemeral'));
    assert.ok(invocation.argv.includes('read-only'));
    assert.equal(invocation.env.CODEX_HOME, context.homeDir);
    assert.equal(invocation.env.HOME, hostHome);
    assert.notEqual(invocation.cwd, hostHome);
    assert.equal(Object.hasOwn(invocation.env, 'DEEPSEEK_API_KEY'), false);
    assert.equal(Object.hasOwn(invocation.env, 'PROMPT_EXAM_JUDGE_KEY'), false);
    assert.equal(result.ok, true);
    assert.equal(result.actualModel, null);
    assert.equal(result.actualVendor, null);
    assert.equal(result.modelEchoMatched, false);
    assert.equal(result.modelNote, '模型：请求值、未经回显');
    assert.equal(result.finalText, answers.J19);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    context.cleanup();
  }
});

test('Unreadable Codex Keychain fails preflight before Promptfoo eval', () => {
  const context = createIsolatedRunContext();
  const prior = process.env.PROMPT_EXAM_CODEX_KEYRING_HOME;
  try {
    process.env.PROMPT_EXAM_CODEX_KEYRING_HOME = context.homeDir;
    const calls = [];
    assert.throws(() => runExam({ vendor: 'codex', spawnSyncFn: (cli, argv, options) => {
      calls.push({ cli, argv, ...options });
      if (argv[0] === '--version') return { status: 0, stdout: '0.126.0' };
      return { status: 1 };
    } }), { code: 'CODEX_KEYRING_LOGIN_REQUIRED' });
    assert.deepEqual(calls.map(({ argv }) => argv[0]), ['--version', 'login']);
    const [promptfoo, login] = calls;
    assert.notEqual(promptfoo.env.HOME, os.homedir());
    assert.equal(login.cli, candidate.cliPath);
    assert.deepEqual(login.argv, ['login', 'status', '-c', 'cli_auth_credentials_store="keyring"']);
    assert.equal(login.env.HOME, os.homedir());
    assert.equal(login.env.CODEX_HOME, context.homeDir);
  } finally {
    if (prior === undefined) delete process.env.PROMPT_EXAM_CODEX_KEYRING_HOME;
    else process.env.PROMPT_EXAM_CODEX_KEYRING_HOME = prior;
    context.cleanup();
  }
});

test('J19 reaches K2 byte for byte, keeps repeat ordinals and never calls the judge', async () => {
  let judgeCalls = 0;
  const { rows } = await grade('J19', [sample('J19', 2), sample('J19', 0),
    sample('J19', 1, '```json\n' + answers.J19 + '\n```')], {
    repeat: 3, judgeFn: () => { judgeCalls += 1; },
  });
  assert.deepEqual(rows.map(({ grade: result }) => result.score), [5, 1, 5]);
  assert.equal(rows[1].grade.passed, false);
  assert.equal(judgeCalls, 0);
});

test('Pinned Codex scores with annotated request values, and conflicting echoes and tools are rejected', async () => {
  const noEcho = {
    actualModel: null, actualVendor: null, modelEchoMatched: false,
    modelIdentitySource: 'request-value', vendorIdentitySource: 'pinned-provider',
  };
  const samples = [
    sample('J19', 0, answers.J19, noEcho),
    sample('J19', 1, answers.J19, { ...noEcho, actualModel: 'other-model' }),
    sample('J19', 2, answers.J19, { ...noEcho, actualVendor: 'deepseek' }),
    sample('J19', 3, answers.J19, { ...noEcho, toolCalls: [{ type: 'tool' }], toolCallsCount: 1 }),
    sample('J19', 4, answers.J19, { ...noEcho, modelIdentitySource: null }),
  ];
  const { rows } = await grade('J19', samples, { repeat: samples.length });
  assert.equal(rows[0].status, 'scored');
  assert.equal(rows[0].grade.score, 5);
  assert.equal(rows[0].modelNote, '模型：请求值、未经回显');
  assert.equal(rows[0].grade.evidence.actualModel, null);
  assert.equal(rows[0].grade.evidence.actualVendor, null);
  assert.deepEqual(rows.slice(1).map(({ reason }) => reason), [
    'MODEL_ECHO_MISMATCH', 'VENDOR_ECHO_MISMATCH', 'TOOLS_INVOKED', 'MODEL_ECHO_MISSING',
  ]);
  const pinned = { allowPinnedCodex: true };
  assert.equal(evaluateIdentityAndPolicy(candidate, { actualModel: 'auto' }, pinned).errorCode, 'MODEL_ECHO_MISMATCH');
  assert.equal(evaluateIdentityAndPolicy(candidate, { actualVendor: 'deepseek' }, pinned).errorCode, 'VENDOR_ECHO_MISMATCH');
  assert.equal(evaluateIdentityAndPolicy(candidate, { toolCalls: [{ type: 'tool' }] }, pinned).errorCode, 'TOOLS_INVOKED');
});

test('DSH still requires a model echo and cannot use Codex request-value evidence', async () => {
  const dsh = resolveCandidateByLabel('dsh');
  assert.equal(evaluateIdentityAndPolicy(dsh, {}).errorCode, 'MODEL_ECHO_MISSING');
  const specimen = sample('J19', 0, answers.J19, {
    candidateLabel: dsh.label, registeredModel: dsh.model, registeredVendor: dsh.vendor, registeredTier: dsh.tier,
    actualModel: null, actualVendor: null, modelEchoMatched: false,
    modelIdentitySource: 'request-value', vendorIdentitySource: 'pinned-provider',
  });
  const { rows } = await grade('J19', [specimen], { candidate: dsh });
  assert.equal(rows[0].status, 'excluded');
  assert.equal(rows[0].reason, 'MODEL_ECHO_MISSING');
});

test('Open answer keeps its program points when the judge key is missing', async () => {
  const { rows } = await grade('P01', [sample('P01', 0)]);
  const [answer] = rows;
  assert.equal(answer.status, 'incomplete');
  assert.equal(answer.reason, 'JUDGE_UNAVAILABLE');
  assert.equal(answer.grade.programScore, 3);
  assert.equal(answer.grade.score, null);
});

test('GLM-5 judge retries truncated output and resolves a fenced receipt against the original line', async () => {
  const answer = '先明确用途，再决定方向。\r\n\r\n你希望优先做内部协作还是客户演示？';
  const output = JSON.stringify({ items: [
    { id: 'directions', met: true, evidenceLine: 1 },
    { id: 'clarify', met: false, evidenceLine: 3 },
  ] });
  const sent = [];
  const attempts = [];
  const { rows } = await grade('P01', [sample('P01', 0, answer)], {
    judgeKey: 'synthetic-test-key',
    judgeFn: (request, options) => callExamJudge(request, {
      ...options, onAttempt: (result) => attempts.push(result), fetchFn: async (url, init) => {
        assert.equal(url, rubric.judge.endpoint);
        assert.equal(init.redirect, 'error');
        sent.push(JSON.parse(init.body));
        const choice = sent.length === 1
          ? { finish_reason: 'length', message: { content: '' } }
          : { finish_reason: 'stop', message: { content: `\`\`\`json\n${output}\n\`\`\`` } };
        return { ok: true, json: async () => ({ model: 'glm-5', choices: [choice] }) };
      },
    }),
  });
  const [row] = rows;
  assert.equal(row.grade.score, 4);
  assert.equal(row.grade.items.clarify.evidence, '你希望优先做内部协作还是客户演示？');
  assert.deepEqual(JSON.parse(sent[0].messages[1].content).answerLines, {
    1: '先明确用途，再决定方向。', 3: '你希望优先做内部协作还是客户演示？',
  });
  assert.deepEqual(sent.map(({ model, max_tokens, thinking }) => [model, max_tokens, thinking.type]), [
    ['glm-5', rubric.judge.maxTokens, 'disabled'], ['glm-5', rubric.judge.maxTokens * 2, 'disabled'],
  ]);
  assert.deepEqual(attempts, [{ attempt: 1, status: 'failed', code: 'JUDGE_RESPONSE_TRUNCATED' }, { attempt: 2, status: 'valid' }]);
});

test('GLM-5 judge rejects invalid evidence references and caps retries', async () => {
  const attempts = [];
  const { rows } = await grade('P01', [sample('P01', 0)], {
    judgeKey: 'synthetic-test-key',
    judgeFn: (request, options) => callExamJudge(request, {
      ...options, onAttempt: (result) => attempts.push(result), fetchFn: async () => ({
        ok: true, json: async () => ({ model: 'glm-5', choices: [{ finish_reason: 'stop', message: {
          content: JSON.stringify({ items: [
            { id: 'directions', met: true, evidenceLine: 1000 },
            { id: 'clarify', met: true, evidenceLine: 1 },
          ] }),
        } }] }),
      }),
    }),
  });
  assert.equal(rows[0].status, 'incomplete');
  assert.equal(rows[0].reason, 'JUDGE_EVIDENCE_NOT_LOCATABLE');
  assert.equal(rows[0].grade.programScore, 3);
  assert.deepEqual(attempts.map(({ code }) => code), ['JUDGE_EVIDENCE_NOT_LOCATABLE', 'JUDGE_EVIDENCE_NOT_LOCATABLE']);
});

test('Invalid identity or tools, altered answer bytes and wrong prompt are excluded before grading', async () => {
  const samples = [
    sample('P01', 0, answers.P01, { actualModel: 'other-model' }),
    sample('P01', 1, answers.P01, { actualVendor: null }),
    sample('P01', 2, answers.P01, { toolCalls: [{ type: 'tool' }], toolCallsCount: 1 }),
    sample('P01', 3, answers.P01, { rawAnswerSha256: hash(wrongAnswers.P01) }),
    sample('P01', 4, answers.P01, { promptSha256: hash('wrong input') }),
  ];
  let judgeCalls = 0;
  const { rows } = await grade('P01', samples, { repeat: 5, judgeFn: () => { judgeCalls += 1; } });
  assert.deepEqual(rows.map(({ reason }) => reason), ['MODEL_ECHO_MISMATCH', 'VENDOR_ECHO_MISSING', 'TOOLS_INVOKED', 'RAW_ANSWER_MISMATCH', 'SIDECAR_INPUT_MISMATCH']);
  assert.equal(rows.every(({ status }) => status === 'excluded'), true);
  assert.equal(judgeCalls, 0);
});

test('Duplicate, missing and unrecognized samples yield distinct statuses without filling any score', async () => {
  const { rows, unmatched } = await grade('J19', [sample('J19', 0), sample('J19', 0), sample('J19', null)], { repeat: 2 });
  assert.deepEqual(rows.map(({ status, reason }) => [status, reason]), [['excluded', 'DUPLICATE_SAMPLE'], ['missing', 'MISSING_SIDECAR']]);
  assert.equal(unmatched[0].reason, 'UNKNOWN_SAMPLE');
  assert.ok(rows.every((row) => row.grade === undefined));
});

test('DeepSeek API leader uses product chat/completions path, echoes model, preserves bytes, and scores in K2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-exam-k3f-ds-api-'));
  const priorKey = process.env.DEEPSEEK_API_KEY;
  const frozenSkill = path.resolve(__dirname, '../baselines/leader-SKILL-k3.md');
  const captured = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const frames = [
        { model: 'deepseek-flash', choices: [{ delta: { role: 'assistant', reasoning_content: '先核对正式调用点。' }, finish_reason: null }] },
        { model: 'deepseek-flash', choices: [{ delta: { content: answers.J19.slice(0, 20) }, finish_reason: null }] },
        { model: 'deepseek-flash', choices: [{ delta: { content: answers.J19.slice(20) }, finish_reason: null }] },
        { model: 'deepseek-flash', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 35, prompt_cache_hit_tokens: 80 } },
      ];
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const casesPath = prepareCases(dir, 'J19', { skillPath: frozenSkill });
    const [prepared] = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
    const inputs = JSON.parse(fs.readFileSync(path.join(dir, 'inputs.json'), 'utf8'));
    const sidecarDir = path.join(dir, 'sidecars');
    process.env.DEEPSEEK_API_KEY = 'sk-synthetic-k3f-test';

    const result = await runCandidateInvocation({
      candidateLabel: 'dsh',
      prompt: prepared.vars.wire,
      caseId: 'J19',
      repeatIndex: 0,
      sidecarDir,
      endpointUrl: `http://127.0.0.1:${port}/chat/completions`,
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0].method, 'POST');
    assert.equal(captured[0].url, '/chat/completions');
    assert.equal(captured[0].auth, 'Bearer sk-synthetic-k3f-test');
    assert.equal(captured[0].body.model, 'deepseek-flash');
    assert.equal(captured[0].body.stream, true);
    assert.deepEqual(captured[0].body.thinking, { type: 'enabled' });
    assert.equal(captured[0].body.tools, undefined);
    assert.equal(captured[0].body.messages.length, 2);
    assert.equal(captured[0].body.messages[0].role, 'system');
    assert.ok(captured[0].body.messages[0].content.startsWith('你是多 AI 团队的项目技术负责人。你必须严格遵守下方 Skill 规则与 JSON 输出格式。'));
    assert.ok(captured[0].body.messages[0].content.includes(fs.readFileSync(frozenSkill, 'utf8')));
    assert.equal(captured[0].body.messages[1].role, 'user');
    assert.equal(captured[0].body.messages[1].content, fixtures.J19.wire);

    assert.equal(result.ok, true, result.errorDetail);
    assert.equal(result.transport, 'deepseek-chat-api');
    assert.equal(result.requestedWireModel, 'deepseek-flash');
    assert.equal(result.reportedModel, 'deepseek-flash');
    assert.equal(result.actualModel, 'deepseek-v4.1-flash');
    assert.equal(result.actualVendor, 'deepseek');
    assert.equal(result.modelEchoMatched, true);
    assert.equal(result.modelIdentitySource, 'api-response');
    assert.equal(result.toolCallsCount, 0);
    assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 35, cachedInputTokens: 80 });
    assert.equal(result.finalText, answers.J19);

    const dsh = resolveCandidateByLabel('dsh');
    const sidecarFile = path.basename(result.sidecarPath);
    const { rows } = await gradeRecords({
      records: [{ file: sidecarFile, record: JSON.parse(fs.readFileSync(result.sidecarPath, 'utf8')) }],
      candidate: dsh,
      repeat: 1,
      promptHashes: inputs.promptHashes,
      specs: rubric.cases,
      maxScore: rubric.maxScore,
      judgeKey: '',
    });
    assert.equal(rows[0].status, 'scored');
    assert.equal(rows[0].grade.score, 5);
    assert.equal(rows[0].grade.passed, true);
  } finally {
    server.close();
    if (priorKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = priorKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DeepSeek API leader fails closed on missing key, wrong/missing model echo, tool calls, and truncated stream', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-exam-k3f-ds-fail-'));
  const priorKey = process.env.DEEPSEEK_API_KEY;
  const sidecarDir = path.join(dir, 'sidecars');
  let mode = 'wrong-model';
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mode === 'wrong-model') {
        res.write(`data: ${JSON.stringify({ model: 'deepseek-v4-pro', choices: [{ delta: { content: answers.J19 }, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
      } else if (mode === 'missing-model') {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answers.J19 }, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
      } else if (mode === 'tool-call') {
        res.write(`data: ${JSON.stringify({ model: 'deepseek-flash', choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{}' } }], content: answers.J19 }, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
      } else if (mode === 'truncated') {
        res.write(`data: ${JSON.stringify({ model: 'deepseek-flash', choices: [{ delta: { content: '{"partial":' }, finish_reason: null }] })}\n\n`);
      }
      res.end();
    });
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpointUrl = `http://127.0.0.1:${server.address().port}/chat/completions`;

    delete process.env.DEEPSEEK_API_KEY;
    const noKey = await runCandidateInvocation({ candidateLabel: 'dsh', prompt: 'test', caseId: 'J19', sidecarDir, endpointUrl });
    assert.equal(noKey.ok, false);
    assert.equal(noKey.scoreEligible, false);
    assert.equal(noKey.errorCode, 'AUTH');

    process.env.DEEPSEEK_API_KEY = 'sk-synthetic-k3f-test';
    for (const [nextMode, expectedCode] of [
      ['wrong-model', 'MODEL_ECHO_MISMATCH'],
      ['missing-model', 'MODEL_ECHO_MISSING'],
      ['tool-call', 'TOOLS_INVOKED'],
      ['truncated', 'BAD_RESPONSE'],
    ]) {
      mode = nextMode;
      const res = await runCandidateInvocation({ candidateLabel: 'dsh', prompt: 'test', caseId: 'J19', sidecarDir, endpointUrl });
      assert.equal(res.ok, false, `mode ${nextMode} must fail closed`);
      assert.equal(res.scoreEligible, false);
      assert.equal(res.errorCode, expectedCode);
      assert.equal(res.finalText, '');
    }
  } finally {
    server.close();
    if (priorKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = priorKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runExam handles >2 MiB Promptfoo stdout/stderr without ENOBUFS', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-exam-k3f-enobufs-'));
  try {
    const fakeRoot = path.join(tmpDir, 'fake-exam-root');
    const examRoot = path.resolve(__dirname, '..');
    fs.mkdirSync(path.join(fakeRoot, 'bin'), { recursive: true });
    fs.copyFileSync(path.join(examRoot, 'package.json'), path.join(fakeRoot, 'package.json'));
    fs.copyFileSync(path.join(examRoot, 'promptfooconfig.yaml'), path.join(fakeRoot, 'promptfooconfig.yaml'));
    fs.copyFileSync(path.join(examRoot, 'bin', 'candidate.cjs'), path.join(fakeRoot, 'bin', 'candidate.cjs'));

    const pfPkgDir = path.join(fakeRoot, 'node_modules', 'promptfoo');
    const pfBinDir = path.join(fakeRoot, 'node_modules', '.bin');
    fs.mkdirSync(pfPkgDir, { recursive: true });
    fs.mkdirSync(pfBinDir, { recursive: true });
    fs.writeFileSync(path.join(pfPkgDir, 'package.json'), JSON.stringify({ name: 'promptfoo', version: '0.126.0' }));
    const stubPf = path.join(pfBinDir, 'promptfoo');
    fs.writeFileSync(stubPf, `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('0.126.0\\n');
  process.exit(0);
}
// Emit > 2.2 MiB across stdout + stderr (default spawnSync 1 MiB maxBuffer would throw ENOBUFS).
const line = 'x'.repeat(1024) + '\\n';
for (let i = 0; i < 1200; i += 1) process.stdout.write(line);
for (let i = 0; i < 1200; i += 1) process.stderr.write(line);
const outIdx = args.indexOf('-o');
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], JSON.stringify({ results: [] }));
process.exit(0);
`, { mode: 0o755 });

    const reportDir = path.join(tmpDir, 'report');
    const res = runExam({ vendor: 'dsh', repeat: 1, reportDir, examRoot: fakeRoot });
    assert.equal(res.ok, true);
    assert.equal(res.manifest.evalExitCode, 0);
    assert.ok(fs.existsSync(path.join(reportDir, 'manifest.json')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('--skill pins pre-K4 leader skill SHA-256 across prepare, runExam, and scoreRun and rejects hash mismatch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-exam-k3f-skill-'));
  try {
    const frozenRel = 'evals/prompt-exam/baselines/leader-SKILL-k3.md';
    const frozenAbs = path.resolve(__dirname, '../baselines/leader-SKILL-k3.md');
    const frozenHash = hash(fs.readFileSync(frozenAbs, 'utf8'));

    assert.deepEqual(
      parseBaselineArgs(['prepare', tmpDir, 'J19', '--skill', frozenRel]),
      { command: 'prepare', target: tmpDir, onlyCase: 'J19', skillPath: frozenRel }
    );
    assert.equal(parseCliArgs(['--vendor', 'dsh', '--skill', frozenRel]).skillPath, frozenRel);

    const casesPath = prepareCases(tmpDir, 'J19', { skillPath: frozenAbs });
    const inputs = JSON.parse(fs.readFileSync(path.join(tmpDir, 'inputs.json'), 'utf8'));
    assert.equal(inputs.skillPath, frozenRel);
    assert.equal(inputs.skillSha256, frozenHash);

    const otherSkill = path.join(tmpDir, 'other-skill.md');
    fs.writeFileSync(otherSkill, '# different leader skill\n');
    assert.throws(
      () => runExam({ vendor: 'dsh', repeat: 1, reportDir: tmpDir, casesPath, skillPath: otherSkill, dryRun: true }),
      { code: 'SKILL_HASH_MISMATCH' }
    );

    const runRes = runExam({
      vendor: 'dsh',
      repeat: 1,
      reportDir: tmpDir,
      casesPath,
      skillPath: frozenAbs,
      spawnSyncFn: (_bin, argv) => {
        if (argv[0] === '--version') return { status: 0, stdout: '0.126.0\n', stderr: '' };
        const outIdx = argv.indexOf('-o');
        if (outIdx >= 0 && argv[outIdx + 1]) fs.writeFileSync(argv[outIdx + 1], JSON.stringify({ results: [] }));
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(runRes.manifest.skillPath, frozenRel);
    assert.equal(runRes.manifest.hashes.skillSha256, frozenHash);

    const dsh = resolveCandidateByLabel('dsh');
    const sidecarPath = path.join(tmpDir, 'sidecars', '1-J19-dsh-test.json');
    fs.writeFileSync(sidecarPath, JSON.stringify({
      candidateLabel: dsh.label,
      caseId: 'J19',
      repeatIndex: 0,
      transport: 'deepseek-chat-api',
      registeredModel: dsh.model,
      registeredVendor: dsh.vendor,
      registeredTier: dsh.tier,
      reportedModel: 'deepseek-flash',
      actualModel: dsh.model,
      actualVendor: dsh.vendor,
      modelEchoMatched: true,
      modelIdentitySource: 'api-response',
      vendorIdentitySource: 'api-endpoint',
      scoreEligible: true,
      ok: true,
      errorCode: null,
      errorDetail: '',
      promptSha256: inputs.promptHashes.J19,
      rawAnswer: answers.J19,
      rawAnswerBytes: Buffer.byteLength(answers.J19),
      rawAnswerSha256: hash(answers.J19),
      toolCalls: [],
      toolCallsCount: 0,
    }, null, 2));

    const scored = await scoreRun(tmpDir);
    assert.equal(scored.skillPath, frozenRel);
    assert.equal(scored.skillSha256, frozenHash);
    assert.equal(scored.total.scored, 1);
    assert.equal(scored.total.aggregateScore, 5);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function main() {
  let failed = 0;
  for (const { name, run } of tests) {
    try {
      await run();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${name}\n${error.stack}`);
    }
  }
  console.log(`${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

if (require.main === module) void main();
