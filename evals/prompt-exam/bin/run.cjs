#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  EXAM_ROOT,
  DEFAULT_CANDIDATES_PATH,
  loadCandidateRegistry,
} = require('./candidate.cjs');

const REPO_ROOT = path.resolve(EXAM_ROOT, '..', '..');
const EXPECTED_PROMPTFOO_VERSION = '0.126.0';
const DEFAULT_CONFIG_PATH = path.join(EXAM_ROOT, 'promptfooconfig.yaml');
const DEFAULT_PACKAGE_JSON_PATH = path.join(EXAM_ROOT, 'package.json');

const REQUIRED_PROMPTFOO_ENV = Object.freeze({
  PROMPTFOO_DISABLE_TELEMETRY: '1',
  PROMPTFOO_DISABLE_UPDATE: '1',
  PROMPTFOO_DISABLE_REMOTE_GENERATION: '1',
  PROMPTFOO_DISABLE_SHARING: '1',
  PROMPTFOO_SELF_HOSTED: '1',
});

const TRUSTED_SYSTEM_PATHS = Object.freeze([
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]);

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isSubpath(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parseConfigProviderLabels(configPath = DEFAULT_CONFIG_PATH) {
  const raw = fs.readFileSync(configPath, 'utf8');
  const labels = [];
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*label:\s*['"]?([a-z0-9][a-z0-9-]*)['"]?\s*$/i);
    if (m) labels.push(m[1]);
  }
  return labels;
}

function createIsolatedRunContext({ reportDir = null, tmpBase = os.tmpdir() } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, 'prompt-exam-run-')));
  fs.chmodSync(root, 0o700);
  const workDir = path.join(root, 'work');
  const configDir = path.join(root, 'promptfoo-config');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(workDir, { mode: 0o700 });
  fs.mkdirSync(configDir, { mode: 0o700 });
  fs.mkdirSync(homeDir, { mode: 0o700 });

  let sidecarDir;
  let resolvedReportDir = null;
  if (reportDir) {
    resolvedReportDir = path.resolve(reportDir);
    fs.mkdirSync(resolvedReportDir, { recursive: true, mode: 0o700 });
    sidecarDir = path.join(resolvedReportDir, 'sidecars');
    fs.mkdirSync(sidecarDir, { recursive: true, mode: 0o700 });
  } else {
    sidecarDir = path.join(root, 'sidecars');
    fs.mkdirSync(sidecarDir, { mode: 0o700 });
  }

  return {
    root,
    workDir,
    configDir,
    homeDir,
    sidecarDir,
    reportDir: resolvedReportDir,
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch (_) {}
    },
  };
}

function buildPromptfooEnv({
  configDir,
  homeDir,
  workDir,
  sidecarDir,
  candidatesPath = DEFAULT_CANDIDATES_PATH,
  extraPathDirs = [],
} = {}) {
  const pathDirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d || typeof d !== 'string') return;
    const norm = path.resolve(d);
    if (seen.has(norm)) return;
    seen.add(norm);
    pathDirs.push(norm);
  };
  addDir(path.dirname(process.execPath));
  for (const d of extraPathDirs) addDir(d);
  for (const d of TRUSTED_SYSTEM_PATHS) addDir(d);

  return {
    ...REQUIRED_PROMPTFOO_ENV,
    PROMPTFOO_CONFIG_DIR: configDir,
    HOME: homeDir,
    XDG_CONFIG_HOME: configDir,
    TMPDIR: workDir,
    TMP: workDir,
    TEMP: workDir,
    PATH: pathDirs.join(path.delimiter),
    LANG: process.env.LANG || 'en_US.UTF-8',
    PROMPT_EXAM_SIDECAR_DIR: sidecarDir,
    PROMPT_EXAM_CANDIDATES_PATH: candidatesPath,
  };
}

// Fail-closed guard executed BEFORE spawning ANY promptfoo process (including version check).
function assertPromptfooEnvHardened(env, { cwd, repoRoot = REPO_ROOT } = {}) {
  if (!env || typeof env !== 'object') {
    throw makeError('ENV_HARDENING_MISSING', 'Promptfoo environment object is missing.');
  }

  for (const [key, expectedVal] of Object.entries(REQUIRED_PROMPTFOO_ENV)) {
    if (env[key] !== expectedVal) {
      throw makeError(
        'ENV_HARDENING_MISSING',
        `Required promptfoo hardening env var ${key} must be "${expectedVal}", got ${JSON.stringify(env[key])}.`
      );
    }
  }

  const configDir = env.PROMPTFOO_CONFIG_DIR;
  if (typeof configDir !== 'string' || !configDir || !path.isAbsolute(configDir)) {
    throw makeError('CONFIG_DIR_NOT_ISOLATED', 'PROMPTFOO_CONFIG_DIR must be an absolute isolated directory path.');
  }
  let configStat;
  try {
    configStat = fs.statSync(configDir);
  } catch (_) {
    throw makeError('CONFIG_DIR_NOT_ISOLATED', `PROMPTFOO_CONFIG_DIR does not exist: ${configDir}`);
  }
  if (!configStat.isDirectory()) {
    throw makeError('CONFIG_DIR_NOT_ISOLATED', `PROMPTFOO_CONFIG_DIR is not a directory: ${configDir}`);
  }
  const realHome = os.homedir();
  if (
    isSubpath(configDir, repoRoot) ||
    path.resolve(configDir) === path.resolve(realHome) ||
    path.resolve(configDir) === path.resolve(path.join(realHome, '.promptfoo'))
  ) {
    throw makeError('CONFIG_DIR_NOT_ISOLATED', `PROMPTFOO_CONFIG_DIR must not point to repo or user home: ${configDir}`);
  }

  if (typeof cwd !== 'string' || !cwd || !path.isAbsolute(cwd)) {
    throw makeError('CWD_NOT_ISOLATED', 'Promptfoo cwd must be an absolute isolated directory path.');
  }
  if (isSubpath(cwd, repoRoot)) {
    throw makeError('CWD_NOT_ISOLATED', `Promptfoo cwd must be outside repository root: ${cwd}`);
  }
  if (fs.existsSync(path.join(cwd, '.env'))) {
    throw makeError('DOTENV_PRESENT_IN_CWD', `Refusing to start promptfoo from directory containing .env: ${cwd}`);
  }

  return true;
}

function checkPromptfooVersion({
  examRoot = EXAM_ROOT,
  env,
  cwd,
  repoRoot = REPO_ROOT,
  spawnSyncFn = spawnSync,
  runCliCheck = true,
} = {}) {
  // Always assert hardened env BEFORE any promptfoo inspection or spawn.
  assertPromptfooEnvHardened(env, { cwd, repoRoot });

  const examPkgPath = path.join(examRoot, 'package.json');
  let examPkg;
  try {
    examPkg = JSON.parse(fs.readFileSync(examPkgPath, 'utf8'));
  } catch (err) {
    throw makeError('EXAM_PACKAGE_READ_FAILED', `Failed to read exam package.json: ${err.message}`);
  }
  const declared = examPkg && examPkg.dependencies && examPkg.dependencies.promptfoo;
  if (declared !== EXPECTED_PROMPTFOO_VERSION) {
    throw makeError(
      'PROMPTFOO_VERSION_MISMATCH',
      `evals/prompt-exam/package.json must pin promptfoo to exact "${EXPECTED_PROMPTFOO_VERSION}", got ${JSON.stringify(declared)}.`
    );
  }

  const installedPkgPath = path.join(examRoot, 'node_modules', 'promptfoo', 'package.json');
  if (!fs.existsSync(installedPkgPath)) {
    throw makeError(
      'PROMPTFOO_NOT_INSTALLED',
      `promptfoo@${EXPECTED_PROMPTFOO_VERSION} is not installed in ${path.join(examRoot, 'node_modules')}. Run npm install in evals/prompt-exam first.`
    );
  }

  let installedPkg;
  try {
    installedPkg = JSON.parse(fs.readFileSync(installedPkgPath, 'utf8'));
  } catch (err) {
    throw makeError('PROMPTFOO_PKG_INVALID', `Failed to parse installed promptfoo package.json: ${err.message}`);
  }
  if (installedPkg.version !== EXPECTED_PROMPTFOO_VERSION) {
    throw makeError(
      'PROMPTFOO_VERSION_MISMATCH',
      `Installed promptfoo version must be exactly "${EXPECTED_PROMPTFOO_VERSION}", got ${JSON.stringify(installedPkg.version)}.`
    );
  }

  const binPath = path.join(examRoot, 'node_modules', '.bin', 'promptfoo');
  if (!fs.existsSync(binPath)) {
    throw makeError('PROMPTFOO_BIN_MISSING', `Local promptfoo binary not found at ${binPath}.`);
  }

  let cliVersionOutput = null;
  if (runCliCheck) {
    const res = spawnSyncFn(binPath, ['--version'], {
      cwd,
      env,
      encoding: 'utf8',
      shell: false,
      timeout: 15_000,
    });
    if (res.error) {
      throw makeError('PROMPTFOO_VERSION_CHECK_FAILED', `Failed to execute promptfoo --version: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw makeError('PROMPTFOO_VERSION_CHECK_FAILED', `promptfoo --version exited with code ${res.status}.`);
    }
    cliVersionOutput = String(res.stdout || '').trim();
    if (!cliVersionOutput.includes(EXPECTED_PROMPTFOO_VERSION)) {
      throw makeError(
        'PROMPTFOO_VERSION_MISMATCH',
        `promptfoo --version reported "${cliVersionOutput}", expected "${EXPECTED_PROMPTFOO_VERSION}".`
      );
    }
  }

  return {
    ok: true,
    version: installedPkg.version,
    binPath,
    cliVersionOutput,
  };
}

function selectCandidates({
  vendor = null,
  candidatesPath = DEFAULT_CANDIDATES_PATH,
  configPath = DEFAULT_CONFIG_PATH,
  filterPatternOverride = null,
} = {}) {
  const registry = loadCandidateRegistry(candidatesPath);
  const configLabels = parseConfigProviderLabels(configPath);
  const registeredLabels = registry.candidates.map((c) => c.label);

  // Ensure every provider in promptfooconfig.yaml is registered and no unregistered label exists.
  for (const cfgLabel of configLabels) {
    if (!registry.byLabel.has(cfgLabel)) {
      throw makeError(
        'UNREGISTERED_CONFIG_PROVIDER',
        `promptfooconfig.yaml contains unregistered provider label: ${cfgLabel}`
      );
    }
  }

  if (vendor === null || vendor === undefined || vendor === '') {
    return {
      mode: 'all',
      vendor: null,
      filterRegex: null,
      selected: registry.candidates.slice(),
    };
  }

  if (typeof vendor !== 'string' || !registry.byLabel.has(vendor)) {
    throw makeError(
      'UNKNOWN_VENDOR_LABEL',
      `--vendor must be one of registered labels [${registeredLabels.join(', ')}], got ${JSON.stringify(vendor)}.`
    );
  }

  const filterRegexStr =
    typeof filterPatternOverride === 'string' && filterPatternOverride
      ? filterPatternOverride
      : `^${vendor}$`;
  const re = new RegExp(filterRegexStr);

  const matchedRegistered = registry.candidates.filter((c) => re.test(c.label));
  const matchedConfig = configLabels.filter((l) => re.test(l));

  if (matchedRegistered.length !== 1 || matchedConfig.length !== 1) {
    throw makeError(
      'VENDOR_FILTER_COUNT_MISMATCH',
      `--vendor "${vendor}" filter /${filterRegexStr}/ must match exactly 1 candidate (matched registered=${matchedRegistered.length}, config=${matchedConfig.length}).`
    );
  }

  return {
    mode: 'single',
    vendor,
    filterRegex: filterRegexStr,
    selected: matchedRegistered,
  };
}

function buildPromptfooEvalArgv({
  configPath,
  evalOutputPath,
  repeat = 1,
  filterRegex = null,
} = {}) {
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
    throw makeError('INVALID_REPEAT', `--repeat must be an integer between 1 and 20, got ${JSON.stringify(repeat)}.`);
  }
  const argv = [
    'eval',
    '-c',
    configPath,
    '--safe-mode',
    '--no-cache',
    '--no-write',
    '-j',
    '1',
    '--repeat',
    String(repeat),
    '-o',
    evalOutputPath,
  ];
  if (filterRegex) {
    argv.push('--filter-providers', filterRegex);
  }
  return argv;
}

function summarizeSidecars(sidecarDir, registry) {
  if (!sidecarDir || !fs.existsSync(sidecarDir)) {
    return { total: 0, eligible: 0, disqualified: 0, records: [], failures: [] };
  }
  const files = fs.readdirSync(sidecarDir).filter((f) => f.endsWith('.json')).sort();
  const records = [];
  const failures = [];
  let eligible = 0;
  let disqualified = 0;

  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(sidecarDir, f), 'utf8'));
    const cand = registry.byLabel.get(rec.candidateLabel);
    const modelMatches =
      Boolean(cand) &&
      typeof rec.actualModel === 'string' &&
      rec.actualModel.toLowerCase() === cand.model.toLowerCase();
    const zeroTools = Number(rec.toolCallsCount || 0) === 0;
    const isEligible = Boolean(rec.ok && rec.scoreEligible && rec.modelEchoMatched && modelMatches && zeroTools);

    if (isEligible) {
      eligible += 1;
    } else {
      disqualified += 1;
      failures.push({
        file: f,
        caseId: rec.caseId,
        candidateLabel: rec.candidateLabel,
        errorCode: rec.errorCode || (!modelMatches ? 'MODEL_ECHO_MISMATCH' : 'DISQUALIFIED'),
        errorDetail: rec.errorDetail || 'Record failed eligibility verification.',
      });
    }
    records.push({ ...rec, verifiedEligible: isEligible });
  }

  return {
    total: records.length,
    eligible,
    disqualified,
    records,
    failures,
  };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    vendor: null,
    repeat: 1,
    reportDir: null,
    subjectDir: null,
    casesPath: null,
    programOnly: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--vendor') {
      opts.vendor = argv[++i] ?? '';
    } else if (arg === '--repeat') {
      opts.repeat = Number(argv[++i]);
    } else if (arg === '--report') {
      opts.reportDir = argv[++i] ?? '';
    } else if (arg === '--subject') {
      opts.subjectDir = argv[++i] ?? '';
    } else if (arg === '--cases') {
      opts.casesPath = argv[++i] ?? '';
    } else if (arg === '--program-only') {
      opts.programOnly = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else {
      throw makeError('UNKNOWN_ARGUMENT', `Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function stageIsolatedEvalFiles({ workDir, configPath = DEFAULT_CONFIG_PATH, casesPath = null, examRoot = EXAM_ROOT }) {
  const rawConfig = fs.readFileSync(configPath, 'utf8');
  const candidateBinAbs = path.join(examRoot, 'bin', 'candidate.cjs');
  // Rewrite relative candidate bridge path to absolute path so promptfoo running
  // from isolated workDir executes the exact pinned bridge script.
  const stagedConfigText = rawConfig.replace(
    /\.\/bin\/candidate\.cjs/g,
    candidateBinAbs
  );
  const stagedConfigPath = path.join(workDir, 'promptfooconfig.yaml');
  fs.writeFileSync(stagedConfigPath, stagedConfigText, { mode: 0o600 });

  const stagedCasesPath = path.join(workDir, 'cases.yaml');
  if (casesPath) {
    fs.copyFileSync(casesPath, stagedCasesPath);
  } else {
    const defaultCasesPath = path.join(examRoot, 'cases.yaml');
    if (fs.existsSync(defaultCasesPath)) {
      fs.copyFileSync(defaultCasesPath, stagedCasesPath);
    }
  }

  return { stagedConfigPath, stagedCasesPath };
}

function runExam({
  vendor = null,
  repeat = 1,
  reportDir = null,
  casesPath = null,
  programOnly = false,
  dryRun = false,
  examRoot = EXAM_ROOT,
  candidatesPath = DEFAULT_CANDIDATES_PATH,
  configPath = DEFAULT_CONFIG_PATH,
  repoRoot = REPO_ROOT,
  spawnSyncFn = spawnSync,
} = {}) {
  const selection = selectCandidates({ vendor, candidatesPath, configPath });
  const registry = loadCandidateRegistry(candidatesPath);
  const ctx = createIsolatedRunContext({ reportDir });

  try {
    const env = buildPromptfooEnv({
      configDir: ctx.configDir,
      homeDir: ctx.homeDir,
      workDir: ctx.workDir,
      sidecarDir: ctx.sidecarDir,
      candidatesPath,
    });

    // Fail-closed hardening check + version precheck BEFORE any promptfoo eval.
    const versionCheck = checkPromptfooVersion({
      examRoot,
      env,
      cwd: ctx.workDir,
      repoRoot,
      spawnSyncFn,
      runCliCheck: !dryRun,
    });

    const { stagedConfigPath, stagedCasesPath } = stageIsolatedEvalFiles({
      workDir: ctx.workDir,
      configPath,
      casesPath,
      examRoot,
    });

    const evalOutputPath = path.join(ctx.reportDir || ctx.workDir, 'eval.json');
    const evalArgv = buildPromptfooEvalArgv({
      configPath: stagedConfigPath,
      evalOutputPath,
      repeat,
      filterRegex: selection.filterRegex,
    });

    let evalResult = null;
    if (!dryRun) {
      assertPromptfooEnvHardened(env, { cwd: ctx.workDir, repoRoot });
      const res = spawnSyncFn(versionCheck.binPath, evalArgv, {
        cwd: ctx.workDir,
        env,
        encoding: 'utf8',
        shell: false,
      });
      if (res.error) {
        throw makeError('PROMPTFOO_EXEC_FAILED', `Failed to run promptfoo eval: ${res.error.message}`);
      }
      evalResult = {
        status: res.status,
        signal: res.signal || null,
        stdout: res.stdout || '',
        stderr: res.stderr || '',
      };
    }

    const sidecarSummary = summarizeSidecars(ctx.sidecarDir, registry);
    const manifest = {
      schemaVersion: 1,
      promptfooVersion: versionCheck.version,
      nodeVersion: process.version,
      mode: selection.mode,
      vendor: selection.vendor,
      selectedLabels: selection.selected.map((c) => c.label),
      filterRegex: selection.filterRegex,
      repeat,
      programOnly: Boolean(programOnly),
      diagnosticOnly: Boolean(programOnly || selection.mode === 'single'),
      dryRun: Boolean(dryRun),
      hashes: {
        configSha256: sha256File(configPath),
        candidatesSha256: sha256File(candidatesPath),
        casesSha256: fs.existsSync(stagedCasesPath) ? sha256File(stagedCasesPath) : null,
        evalOutputSha256: fs.existsSync(evalOutputPath) ? sha256File(evalOutputPath) : null,
      },
      evalArgv,
      evalExitCode: evalResult ? evalResult.status : null,
      sidecarSummary: {
        total: sidecarSummary.total,
        eligible: sidecarSummary.eligible,
        disqualified: sidecarSummary.disqualified,
        failures: sidecarSummary.failures,
      },
      networkIsolation: {
        envHardeningEnforced: true,
        osNetworkFirewallEnforced: false,
        residualRisk:
          'Environment variables disable Promptfoo telemetry/update/sharing/remote generation, but OS-level outbound endpoint filtering is not enforced by run.cjs.',
      },
      timestamp: new Date().toISOString(),
    };

    if (ctx.reportDir) {
      fs.writeFileSync(
        path.join(ctx.reportDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n',
        { mode: 0o600 }
      );
    }

    return { ok: true, manifest, evalResult };
  } finally {
    ctx.cleanup();
  }
}

function main() {
  try {
    const opts = parseCliArgs();
    const res = runExam(opts);
    process.stdout.write(JSON.stringify(res.manifest, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`[${err.code || 'RUN_ERROR'}] ${err.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  REPO_ROOT,
  EXPECTED_PROMPTFOO_VERSION,
  DEFAULT_CONFIG_PATH,
  DEFAULT_PACKAGE_JSON_PATH,
  REQUIRED_PROMPTFOO_ENV,
  parseConfigProviderLabels,
  createIsolatedRunContext,
  buildPromptfooEnv,
  assertPromptfooEnvHardened,
  checkPromptfooVersion,
  selectCandidates,
  buildPromptfooEvalArgv,
  summarizeSidecars,
  parseCliArgs,
  stageIsolatedEvalFiles,
  runExam,
};
