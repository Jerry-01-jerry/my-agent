#!/usr/bin/env node
'use strict';

// Rule 9: Always isolate environment before loading anything that could touch .env
require('../../../test/_isolate-env.js');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const candidateMod = require('../bin/candidate.cjs');
const runMod = require('../bin/run.cjs');

const EXAM_ROOT = candidateMod.EXAM_ROOT;
const CANDIDATE_BIN = path.join(EXAM_ROOT, 'bin', 'candidate.cjs');

function makeTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeExecutableScript(dir, name, code) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n'use strict';\n${code}\n`, { mode: 0o755 });
  return filePath;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function writeStubCandidates(tmpDir, { codexCliPath, dshCliPath }) {
  const p = path.join(tmpDir, 'candidates.json');
  const data = {
    schemaVersion: 1,
    promptfooVersion: '0.126.0',
    candidates: [
      {
        label: 'codex',
        vendor: 'openai',
        family: 'openai',
        adapter: 'codex',
        cliPath: codexCliPath,
        cliVersion: 'stub-1.0.0',
        model: 'gpt-6.2-sol',
        tier: 'medium',
        readOnly: true,
        inputTransport: 'stdin',
        outputFormat: 'jsonl',
        timeoutMs: 5000,
        maxInputBytes: 65536,
        maxOutputBytes: 65536,
      },
      {
        label: 'dsh',
        vendor: 'deepseek',
        family: 'deepseek',
        adapter: 'dsh',
        cliPath: dshCliPath,
        cliVersion: '0.2.2-rc.5-stub',
        model: 'deepseek-v4.1-flash',
        tier: 'high',
        readOnly: true,
        inputTransport: 'stdin',
        outputFormat: 'jsonl',
        timeoutMs: 5000,
        maxInputBytes: 65536,
        maxOutputBytes: 65536,
      },
    ],
  };
  fs.writeFileSync(p, JSON.stringify(data, null, 2));
  return p;
}

function createFakeExamRoot(tmpDir, { installedVersion = '0.126.0', includePromptfoo = true, promptfooScript = null } = {}) {
  const fakeRoot = path.join(tmpDir, 'fake-exam-root');
  fs.mkdirSync(path.join(fakeRoot, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(EXAM_ROOT, 'package.json'), path.join(fakeRoot, 'package.json'));
  fs.copyFileSync(path.join(EXAM_ROOT, 'promptfooconfig.yaml'), path.join(fakeRoot, 'promptfooconfig.yaml'));
  fs.copyFileSync(path.join(EXAM_ROOT, 'bin', 'candidate.cjs'), path.join(fakeRoot, 'bin', 'candidate.cjs'));

  if (includePromptfoo) {
    const pfPkgDir = path.join(fakeRoot, 'node_modules', 'promptfoo');
    const pfBinDir = path.join(fakeRoot, 'node_modules', '.bin');
    fs.mkdirSync(pfPkgDir, { recursive: true });
    fs.mkdirSync(pfBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(pfPkgDir, 'package.json'),
      JSON.stringify({ name: 'promptfoo', version: installedVersion }, null, 2)
    );
    const defaultScript = `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write(${JSON.stringify(installedVersion)} + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ ok: true, args }) + '\\n');
`;
    writeExecutableScript(pfBinDir, 'promptfoo', promptfooScript || defaultScript);
  }
  return fakeRoot;
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('1. Static config & candidates.json integrity (codex + dsh only, no kimi-code, no auto)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXAM_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true);
  assert.equal(pkg.dependencies.promptfoo, '0.126.0');

  const cfgText = fs.readFileSync(path.join(EXAM_ROOT, 'promptfooconfig.yaml'), 'utf8');
  assert.ok(!/kimi-code/i.test(cfgText), 'promptfooconfig.yaml must not contain kimi-code');
  assert.ok(/sharing:\s*false/.test(cfgText), 'promptfooconfig.yaml must set sharing: false');
  const cfgLabels = runMod.parseConfigProviderLabels();
  assert.deepEqual(cfgLabels, ['codex', 'dsh']);

  const reg = candidateMod.loadCandidateRegistry();
  assert.deepEqual(reg.candidates.map((c) => c.label), ['codex', 'dsh']);
  for (const c of reg.candidates) {
    assert.ok(path.isAbsolute(c.cliPath), `${c.label} cliPath must be absolute`);
    assert.notEqual(c.model.toLowerCase(), 'auto');
    assert.notEqual(c.tier.toLowerCase(), 'auto');
    assert.equal(c.readOnly, true);
  }

  // Reject auto model, relative path, kimi-code, non-readonly
  assert.throws(
    () => candidateMod.validateCandidateEntry({ ...reg.candidates[0], model: 'auto' }),
    (err) => err.code === 'INVALID_MODEL_ID'
  );
  assert.throws(
    () => candidateMod.validateCandidateEntry({ ...reg.candidates[0], cliPath: 'codex' }),
    (err) => err.code === 'INVALID_CLI_PATH'
  );
  assert.throws(
    () => candidateMod.validateCandidateEntry({ ...reg.candidates[0], label: 'kimi-code' }),
    (err) => err.code === 'FORBIDDEN_CANDIDATE'
  );
  assert.throws(
    () => candidateMod.validateCandidateEntry({ ...reg.candidates[0], readOnly: false }),
    (err) => err.code === 'CANDIDATE_NOT_READ_ONLY'
  );
});

test('2. Single-vendor filter selects exactly 1 candidate and rejects 2-vendor / unknown matches', () => {
  const selCodex = runMod.selectCandidates({ vendor: 'codex' });
  assert.equal(selCodex.mode, 'single');
  assert.equal(selCodex.filterRegex, '^codex$');
  assert.deepEqual(selCodex.selected.map((c) => c.label), ['codex']);

  const selDsh = runMod.selectCandidates({ vendor: 'dsh' });
  assert.equal(selDsh.mode, 'single');
  assert.equal(selDsh.filterRegex, '^dsh$');
  assert.deepEqual(selDsh.selected.map((c) => c.label), ['dsh']);

  assert.throws(
    () => runMod.selectCandidates({ vendor: 'kimi-code' }),
    (err) => err.code === 'UNKNOWN_VENDOR_LABEL'
  );
  assert.throws(
    () => runMod.selectCandidates({ vendor: 'codex|dsh' }),
    (err) => err.code === 'UNKNOWN_VENDOR_LABEL'
  );
  assert.throws(
    () => runMod.selectCandidates({ vendor: 'codex', filterPatternOverride: '^(codex|dsh)$' }),
    (err) => err.code === 'VENDOR_FILTER_COUNT_MISMATCH'
  );
  assert.throws(
    () => runMod.selectCandidates({ vendor: 'codex', filterPatternOverride: '^none$' }),
    (err) => err.code === 'VENDOR_FILTER_COUNT_MISMATCH'
  );
});

test('3. Bridge uses shell:false, prompt with ;/$()/backticks never hits shell, vars never alter argv', async () => {
  const tmpDir = makeTmpDir('k1-shell-test-');
  try {
    const pwnMarker = path.join(tmpDir, 'pwned.txt');
    const argvDump = path.join(tmpDir, 'argv.json');
    const stdinDump = path.join(tmpDir, 'stdin.txt');
    const stubCli = writeExecutableScript(
      tmpDir,
      'stub-codex',
      `
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks).toString('utf8');
  fs.writeFileSync(${JSON.stringify(argvDump)}, JSON.stringify(process.argv.slice(2)));
  fs.writeFileSync(${JSON.stringify(stdinDump)}, input);
  process.stdout.write(JSON.stringify({ type: 'session.configured', model: 'gpt-6.2-sol', vendor: 'openai' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'SAFE_OK' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 3 } }) + '\\n');
});
`
    );
    const candidatesPath = writeStubCandidates(tmpDir, { codexCliPath: stubCli, dshCliPath: stubCli });
    const sidecarDir = path.join(tmpDir, 'sidecars');
    const maliciousPrompt = `Hello; touch ${pwnMarker} && $(touch ${pwnMarker}) \`touch ${pwnMarker}\` "$HOME" 'quoted'\nline2`;

    // Invoke via CLI subprocess just like promptfoo exec: does, passing untrusted options & context vars
    const fakeOptions = JSON.stringify({ cliPath: '/bin/sh', extraArgs: '--yolo', model: 'auto' });
    const fakeContext = JSON.stringify({ vars: { caseId: 'P01_INJECT', binary: '/bin/sh' } });
    const proc = spawnSync(
      process.execPath,
      [CANDIDATE_BIN, 'codex', maliciousPrompt, fakeOptions, fakeContext],
      {
        encoding: 'utf8',
        shell: false,
        env: {
          ...process.env,
          PROMPT_EXAM_CANDIDATES_PATH: candidatesPath,
          PROMPT_EXAM_SIDECAR_DIR: sidecarDir,
        },
      }
    );

    assert.equal(proc.status, 0, `bridge stderr: ${proc.stderr}`);
    assert.equal(proc.stdout, 'SAFE_OK');
    assert.equal(fs.existsSync(pwnMarker), false, 'shell metacharacters must never execute');

    const capturedArgv = JSON.parse(fs.readFileSync(argvDump, 'utf8'));
    assert.ok(capturedArgv.includes('--ephemeral'), 'codex must run with --ephemeral');
    assert.ok(capturedArgv.includes('read-only'), 'codex must run in read-only sandbox');
    assert.ok(!capturedArgv.includes('--yolo'), 'untrusted options must never enter argv');
    assert.ok(!capturedArgv.join(' ').includes('pwned.txt'), 'prompt text must never enter argv');

    const capturedStdin = fs.readFileSync(stdinDump, 'utf8');
    assert.equal(capturedStdin, maliciousPrompt, 'exact prompt bytes must arrive on stdin');

    // Direct bridge call with wrapped spawnFn to assert actual spawn options passed by candidate.cjs
    const capturedSpawnCalls = [];
    const wrappedSpawn = (cmd, args, options) => {
      capturedSpawnCalls.push({ cmd, args: [...args], options: { ...options } });
      return spawn(cmd, args, options);
    };
    const directRes = await candidateMod.runCandidateInvocation({
      candidateLabel: 'codex',
      prompt: maliciousPrompt,
      caseId: 'P01_SPAWN_OPTS',
      candidatesPath,
      sidecarDir,
      spawnFn: wrappedSpawn,
    });
    assert.equal(directRes.ok, true, directRes.errorDetail);
    assert.equal(directRes.finalText, 'SAFE_OK');
    assert.equal(capturedSpawnCalls.length, 1, 'bridge must invoke spawnFn exactly once');
    assert.equal(capturedSpawnCalls[0].options.shell, false, 'bridge must pass shell: false to spawn');
    assert.equal(capturedSpawnCalls[0].options.detached, true, 'bridge must pass detached: true to spawn');
    assert.equal(capturedSpawnCalls[0].cmd, stubCli, 'bridge must spawn registered cliPath');
    assert.ok(!capturedSpawnCalls[0].args.join(' ').includes('pwned.txt'), 'prompt text must never enter argv');
    assert.equal(fs.existsSync(pwnMarker), false, 'shell metacharacters must never execute');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Byte fidelity preserved on stdout and raw answer + metadata saved to sidecar', async () => {
  const tmpDir = makeTmpDir('k1-bytes-test-');
  try {
    const exactAnswer = '  ```json\n{"verdict":"pass","note":"中文\t换行"}\n```  \n';
    const stubCli = writeExecutableScript(
      tmpDir,
      'stub-codex-bytes',
      `
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'session.configured', model: 'gpt-6.2-sol', vendor: 'openai' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(exactAnswer)} } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 15 } }) + '\\n');
});
`
    );
    const candidatesPath = writeStubCandidates(tmpDir, { codexCliPath: stubCli, dshCliPath: stubCli });
    const sidecarDir = path.join(tmpDir, 'sidecars');

    const proc = spawnSync(process.execPath, [CANDIDATE_BIN, 'codex', 'test-prompt-bytes'], {
      encoding: 'utf8',
      shell: false,
      env: {
        ...process.env,
        PROMPT_EXAM_CANDIDATES_PATH: candidatesPath,
        PROMPT_EXAM_SIDECAR_DIR: sidecarDir,
      },
    });

    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stdout, exactAnswer, 'stdout must preserve exact leading/trailing spaces and fences');

    const files = fs.readdirSync(sidecarDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1);
    const sidecar = JSON.parse(fs.readFileSync(path.join(sidecarDir, files[0]), 'utf8'));
    assert.equal(sidecar.rawAnswer, exactAnswer);
    assert.equal(sidecar.trimmedDiffers, true);
    assert.equal(sidecar.actualModel, 'gpt-6.2-sol');
    assert.equal(sidecar.modelEchoMatched, true);
    assert.equal(sidecar.scoreEligible, true);
    assert.equal(sidecar.toolCallsCount, 0);
    assert.equal(sidecar.usage.inputTokens, 20);
    assert.equal(fs.existsSync(sidecar.isolatedCwd), false, 'per-invocation isolatedCwd must be cleaned up');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Timeout kills entire child + grandchild process group and cleans isolated temp dir', async () => {
  const tmpDir = makeTmpDir('k1-timeout-test-');
  try {
    const pidFile = path.join(tmpDir, 'pids.json');
    const stubHang = writeExecutableScript(
      tmpDir,
      'stub-hang',
      `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
setTimeout(() => {}, 30000);
`
    );
    const candidatesPath = writeStubCandidates(tmpDir, { codexCliPath: stubHang, dshCliPath: stubHang });
    const sidecarDir = path.join(tmpDir, 'sidecars');

    const res = await candidateMod.runCandidateInvocation({
      candidateLabel: 'codex',
      prompt: 'hang test',
      caseId: 'TIMEOUT_CASE',
      candidatesPath,
      sidecarDir,
      timeoutMs: 300,
    });

    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'TIMEOUT');
    assert.equal(res.scoreEligible, false);
    assert.equal(fs.existsSync(res.isolatedCwd), false, 'isolatedCwd must be cleaned up after timeout');

    if (fs.existsSync(pidFile)) {
      const { childPid, grandPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      assert.equal(isPidAlive(childPid), false, `child pid ${childPid} must be terminated`);
      assert.equal(isPidAlive(grandPid), false, `grandchild pid ${grandPid} must be terminated`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. Model echo mismatch, missing echo, and tool invocation are disqualified (never scored)', async () => {
  const tmpDir = makeTmpDir('k1-echo-test-');
  try {
    const makeStub = (name, lines) =>
      writeExecutableScript(
        tmpDir,
        name,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  for (const line of ${JSON.stringify(lines)}) process.stdout.write(line + '\\n');
});
`
      );

    const wrongModelStub = makeStub('stub-wrong-model', [
      JSON.stringify({ type: 'session.configured', model: 'gpt-4o-mini', vendor: 'openai' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'WRONG_MODEL_ANSWER' } }),
      JSON.stringify({ type: 'turn.completed' }),
    ]);
    const missingModelStub = makeStub('stub-missing-model', [
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'NO_MODEL_ANSWER' } }),
      JSON.stringify({ type: 'turn.completed' }),
    ]);
    const toolCallStub = makeStub('stub-tool-call', [
      JSON.stringify({ type: 'session.configured', model: 'gpt-6.2-sol', vendor: 'openai' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'USED_TOOL' } }),
      JSON.stringify({ type: 'turn.completed' }),
    ]);

    const sidecarDir = path.join(tmpDir, 'sidecars');

    // (a) Wrong model via CLI bridge subprocess: must exit non-zero and write nothing to stdout
    const cWrong = writeStubCandidates(tmpDir, { codexCliPath: wrongModelStub, dshCliPath: wrongModelStub });
    const procWrong = spawnSync(process.execPath, [CANDIDATE_BIN, 'codex', 'hello'], {
      encoding: 'utf8',
      shell: false,
      env: { ...process.env, PROMPT_EXAM_CANDIDATES_PATH: cWrong, PROMPT_EXAM_SIDECAR_DIR: sidecarDir },
    });
    assert.notEqual(procWrong.status, 0, 'mismatched model echo must fail bridge');
    assert.equal(procWrong.stdout, '', 'disqualified run must not emit answer to stdout');
    assert.match(procWrong.stderr, /MODEL_ECHO_MISMATCH/);

    // (b) Missing model echo
    const cMissing = writeStubCandidates(tmpDir, { codexCliPath: missingModelStub, dshCliPath: missingModelStub });
    const resMissing = await candidateMod.runCandidateInvocation({
      candidateLabel: 'codex',
      prompt: 'hello',
      caseId: 'NO_ECHO',
      candidatesPath: cMissing,
      sidecarDir,
    });
    assert.equal(resMissing.ok, false);
    assert.equal(resMissing.scoreEligible, false);
    assert.equal(resMissing.errorCode, 'MODEL_ECHO_MISSING');

    // (c) Tool invocation in zero-tool exam mode
    const cTool = writeStubCandidates(tmpDir, { codexCliPath: toolCallStub, dshCliPath: toolCallStub });
    const resTool = await candidateMod.runCandidateInvocation({
      candidateLabel: 'codex',
      prompt: 'hello',
      caseId: 'TOOL_USED',
      candidatesPath: cTool,
      sidecarDir,
    });
    assert.equal(resTool.ok, false);
    assert.equal(resTool.scoreEligible, false);
    assert.equal(resTool.errorCode, 'TOOLS_INVOKED');
    assert.equal(resTool.toolCallsCount, 1);

    // (d) Sidecar summary must disqualify all 3 records
    const reg = candidateMod.loadCandidateRegistry(cWrong);
    const summary = runMod.summarizeSidecars(sidecarDir, reg);
    assert.equal(summary.total, 3);
    assert.equal(summary.eligible, 0);
    assert.equal(summary.disqualified, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Missing disable env var, .env in cwd, or shared config dir causes fail-closed rejection', () => {
  const ctx = runMod.createIsolatedRunContext();
  try {
    const validEnv = runMod.buildPromptfooEnv({
      configDir: ctx.configDir,
      homeDir: ctx.homeDir,
      workDir: ctx.workDir,
      sidecarDir: ctx.sidecarDir,
    });
    assert.equal(runMod.assertPromptfooEnvHardened(validEnv, { cwd: ctx.workDir }), true);

    // Removing ANY of the 5 required env vars must fail closed
    for (const key of Object.keys(runMod.REQUIRED_PROMPTFOO_ENV)) {
      const broken = { ...validEnv };
      delete broken[key];
      assert.throws(
        () => runMod.assertPromptfooEnvHardened(broken, { cwd: ctx.workDir }),
        (err) => err.code === 'ENV_HARDENING_MISSING',
        `Deleting ${key} must be rejected`
      );
    }

    // Shared / repo config dir must be rejected
    assert.throws(
      () => runMod.assertPromptfooEnvHardened({ ...validEnv, PROMPTFOO_CONFIG_DIR: runMod.REPO_ROOT }, { cwd: ctx.workDir }),
      (err) => err.code === 'CONFIG_DIR_NOT_ISOLATED'
    );

    // cwd inside repo must be rejected
    assert.throws(
      () => runMod.assertPromptfooEnvHardened(validEnv, { cwd: runMod.REPO_ROOT }),
      (err) => err.code === 'CWD_NOT_ISOLATED'
    );

    // .env present in cwd must be rejected
    fs.writeFileSync(path.join(ctx.workDir, '.env'), 'FAKE=1\n');
    assert.throws(
      () => runMod.assertPromptfooEnvHardened(validEnv, { cwd: ctx.workDir }),
      (err) => err.code === 'DOTENV_PRESENT_IN_CWD'
    );
  } finally {
    ctx.cleanup();
  }
});

test('8. Promptfoo version precheck pins exact 0.126.0 and runExam isolates env + cwd across runs', () => {
  const tmpDir = makeTmpDir('k1-version-test-');
  try {
    // Missing promptfoo -> rejected
    const rootMissing = createFakeExamRoot(tmpDir, { includePromptfoo: false });
    const ctx1 = runMod.createIsolatedRunContext();
    try {
      const env1 = runMod.buildPromptfooEnv({
        configDir: ctx1.configDir,
        homeDir: ctx1.homeDir,
        workDir: ctx1.workDir,
        sidecarDir: ctx1.sidecarDir,
      });
      assert.throws(
        () => runMod.checkPromptfooVersion({ examRoot: rootMissing, env: env1, cwd: ctx1.workDir }),
        (err) => err.code === 'PROMPTFOO_NOT_INSTALLED'
      );
    } finally {
      ctx1.cleanup();
    }

    // Wrong version 0.125.0 -> rejected even when runCliCheck=false (dry-run) and when runCliCheck=true
    const rootWrong = createFakeExamRoot(path.join(tmpDir, 'wrong'), { installedVersion: '0.125.0' });
    const ctx2 = runMod.createIsolatedRunContext();
    try {
      const env2 = runMod.buildPromptfooEnv({
        configDir: ctx2.configDir,
        homeDir: ctx2.homeDir,
        workDir: ctx2.workDir,
        sidecarDir: ctx2.sidecarDir,
      });
      assert.throws(
        () => runMod.checkPromptfooVersion({ examRoot: rootWrong, env: env2, cwd: ctx2.workDir, runCliCheck: false }),
        (err) => err.code === 'PROMPTFOO_VERSION_MISMATCH'
      );
      assert.throws(
        () => runMod.checkPromptfooVersion({ examRoot: rootWrong, env: env2, cwd: ctx2.workDir, runCliCheck: true }),
        (err) => err.code === 'PROMPTFOO_VERSION_MISMATCH'
      );
    } finally {
      ctx2.cleanup();
    }

    // Exact 0.126.0 + stub promptfoo logs every invocation's env/cwd/argv
    const auditLog = path.join(tmpDir, 'pf-audit.jsonl');
    const stubPfScript = `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  hasDotEnv: fs.existsSync(require('node:path').join(process.cwd(), '.env')),
  env: {
    PROMPTFOO_DISABLE_TELEMETRY: process.env.PROMPTFOO_DISABLE_TELEMETRY,
    PROMPTFOO_DISABLE_UPDATE: process.env.PROMPTFOO_DISABLE_UPDATE,
    PROMPTFOO_DISABLE_REMOTE_GENERATION: process.env.PROMPTFOO_DISABLE_REMOTE_GENERATION,
    PROMPTFOO_DISABLE_SHARING: process.env.PROMPTFOO_DISABLE_SHARING,
    PROMPTFOO_SELF_HOSTED: process.env.PROMPTFOO_SELF_HOSTED,
    PROMPTFOO_CONFIG_DIR: process.env.PROMPTFOO_CONFIG_DIR,
  },
}) + '\\n');
if (args.includes('--version')) {
  process.stdout.write('0.126.0\\n');
  process.exit(0);
}
const outIdx = args.indexOf('-o');
if (outIdx >= 0 && args[outIdx + 1]) {
  fs.writeFileSync(args[outIdx + 1], JSON.stringify({ results: [] }));
}
process.exit(0);
`;
    const rootOk = createFakeExamRoot(path.join(tmpDir, 'ok'), {
      installedVersion: '0.126.0',
      promptfooScript: stubPfScript,
    });
    const reportDir1 = path.join(tmpDir, 'report1');
    const reportDir2 = path.join(tmpDir, 'report2');

    const r1 = runMod.runExam({
      vendor: 'codex',
      repeat: 1,
      reportDir: reportDir1,
      examRoot: rootOk,
    });
    const r2 = runMod.runExam({
      vendor: 'dsh',
      repeat: 2,
      reportDir: reportDir2,
      examRoot: rootOk,
    });

    assert.equal(r1.ok, true);
    assert.equal(r1.manifest.promptfooVersion, '0.126.0');
    assert.deepEqual(r1.manifest.selectedLabels, ['codex']);
    assert.equal(r1.manifest.filterRegex, '^codex$');
    assert.equal(r2.manifest.filterRegex, '^dsh$');

    const entries = fs
      .readFileSync(auditLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(entries.length, 4, 'two runs x (--version + eval)');
    for (const e of entries) {
      assert.equal(e.hasDotEnv, false);
      assert.equal(e.env.PROMPTFOO_DISABLE_TELEMETRY, '1');
      assert.equal(e.env.PROMPTFOO_DISABLE_UPDATE, '1');
      assert.equal(e.env.PROMPTFOO_DISABLE_REMOTE_GENERATION, '1');
      assert.equal(e.env.PROMPTFOO_DISABLE_SHARING, '1');
      assert.equal(e.env.PROMPTFOO_SELF_HOSTED, '1');
      assert.ok(e.env.PROMPTFOO_CONFIG_DIR && !e.env.PROMPTFOO_CONFIG_DIR.startsWith(runMod.REPO_ROOT));
    }
    // Two runs must NOT share the same isolated cwd or config dir
    assert.notEqual(entries[0].cwd, entries[2].cwd, 'separate runs must use distinct isolated cwd');
    assert.notEqual(
      entries[0].env.PROMPTFOO_CONFIG_DIR,
      entries[2].env.PROMPTFOO_CONFIG_DIR,
      'separate runs must use distinct isolated PROMPTFOO_CONFIG_DIR'
    );
    // Check eval argv flags
    const eval1 = entries[1].args;
    assert.ok(eval1.includes('--safe-mode'));
    assert.ok(eval1.includes('--no-cache'));
    assert.ok(eval1.includes('--no-write'));
    assert.equal(eval1[eval1.indexOf('--filter-providers') + 1], '^codex$');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. DSH headless adapter passes read-only patch + headless flags and enforces model echo', async () => {
  const tmpDir = makeTmpDir('k1-dsh-test-');
  try {
    const argvDump = path.join(tmpDir, 'dsh-argv.json');
    const patchDump = path.join(tmpDir, 'dsh-patch.yml');
    const stubDsh = writeExecutableScript(
      tmpDir,
      'stub-dsh',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argvDump)}, JSON.stringify(args));
const pIdx = args.indexOf('--patch');
if (pIdx >= 0 && args[pIdx + 1] && fs.existsSync(args[pIdx + 1])) {
  fs.writeFileSync(${JSON.stringify(patchDump)}, fs.readFileSync(args[pIdx + 1], 'utf8'));
}
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'session.started', model: 'deepseek-v4.1-flash', vendor: 'deepseek' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'assistant_message', text: 'DSH_HEADLESS_OK' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 4 } }) + '\\n');
});
`
    );
    const candidatesPath = writeStubCandidates(tmpDir, { codexCliPath: stubDsh, dshCliPath: stubDsh });
    const sidecarDir = path.join(tmpDir, 'sidecars');

    const res = await candidateMod.runCandidateInvocation({
      candidateLabel: 'dsh',
      prompt: 'dsh exam prompt',
      caseId: 'DSH_STUB',
      candidatesPath,
      sidecarDir,
    });

    assert.equal(res.ok, true, res.errorDetail);
    assert.equal(res.finalText, 'DSH_HEADLESS_OK');
    assert.equal(res.modelEchoMatched, true);
    assert.equal(res.scoreEligible, true);

    const args = JSON.parse(fs.readFileSync(argvDump, 'utf8'));
    assert.equal(args[0], '--profile');
    assert.equal(args[1], 'headless');
    assert.ok(args.includes('--permission-mode'));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'read-only');
    assert.equal(args[args.indexOf('--model') + 1], 'deepseek-v4.1-flash');

    const patchContent = fs.readFileSync(patchDump, 'utf8');
    assert.match(patchContent, /tool-web/);
    assert.match(patchContent, /tool-bash/);
    assert.match(patchContent, /mcp-resources/);
    assert.match(patchContent, /session-telemetry-otel/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function runAll() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      process.stdout.write(`ok - ${t.name}\n`);
    } catch (err) {
      failed += 1;
      process.stderr.write(`not ok - ${t.name}\n  ${err && err.stack ? err.stack : err}\n`);
    }
  }
  process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  runAll();
}

module.exports = { runAll };
