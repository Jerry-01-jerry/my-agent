#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  EXAM_ROOT, DEFAULT_CANDIDATES_PATH, REQUESTED_MODEL_NOTE, hasRequestedCodexModel, isPinnedOpenAICodex, loadCandidateRegistry,
} = require('./candidate.cjs');
const { REPO_ROOT } = require('./run.cjs');
const { gradeAnswer } = require('../scoring/grade.cjs');
const { callExamJudge } = require('./judge.cjs');

const RUNS_ROOT = path.join(EXAM_ROOT, 'runs');
const SKILL = path.join(REPO_ROOT, 'skills', 'leader', 'SKILL.md');
const FIXTURES = path.join(EXAM_ROOT, 'fixtures', 'cases.json');
const apiSeats = require('./api-seats.cjs');
const RUBRIC = path.join(EXAM_ROOT, 'scoring', 'rubric.json');
const SCORING_FILES = [FIXTURES, RUBRIC, path.join(EXAM_ROOT, 'fixtures', 'schema.json'),
  path.join(EXAM_ROOT, 'assertions', 'check.js'), path.join(EXAM_ROOT, 'scoring', 'grade.cjs')];

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function scoringHashes() {
  return Object.fromEntries(SCORING_FILES.map((file) => [path.relative(EXAM_ROOT, file), sha256(fs.readFileSync(file))]));
}

function formatSkillPath(resolvedSkillPath) {
  const rel = path.relative(REPO_ROOT, resolvedSkillPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return resolvedSkillPath;
}

function prepareCases(directory, onlyCase = null, { skillPath = SKILL } = {}) {
  const resolvedSkillPath = path.resolve(skillPath || SKILL);
  let st;
  try {
    st = fs.statSync(resolvedSkillPath);
  } catch (_) {
    throw new Error(`Leader skill file not found: ${resolvedSkillPath}`);
  }
  if (!st.isFile()) throw new Error(`Leader skill path is not a file: ${resolvedSkillPath}`);
  const skill = fs.readFileSync(resolvedSkillPath, 'utf8');
  const fixtures = readJson(FIXTURES).cases;
  if (onlyCase && !Object.hasOwn(fixtures, onlyCase)) throw new Error(`Unknown case: ${onlyCase}`);
  const cases = Object.entries(fixtures).filter(([id]) => !onlyCase || onlyCase === id).map(([id, fixture]) => ({
    description: id,
    vars: {
      caseId: id,
      wire: `${skill}\n\n【考场环境】仅依据本题材料作答。不调用工具、不联网、不访问文件。\n\n${fixture.wire}`,
    },
  }));
  const casesPath = path.join(directory, 'cases.yaml');
  if (fs.existsSync(casesPath)) throw new Error('Cases already exist in this run directory');
  writeJson(casesPath, cases); // JSON is valid YAML and preserves the exact prompt bytes.
  writeJson(path.join(directory, 'inputs.json'), {
    skillPath: formatSkillPath(resolvedSkillPath),
    skillSha256: sha256(skill),
    casesSha256: sha256(fs.readFileSync(casesPath)),
    scoringHashes: scoringHashes(),
    promptHashes: Object.fromEntries(cases.map(({ vars }) => [vars.caseId, sha256(vars.wire)])),
  });
  return casesPath;
}

function checkRecord(record, candidate, promptHash) {
  if (record.candidateLabel !== candidate.label || record.promptSha256 !== promptHash ||
      record.registeredModel !== candidate.model || record.registeredVendor !== candidate.vendor ||
      record.registeredTier !== candidate.tier) return 'SIDECAR_INPUT_MISMATCH';
  if (!Array.isArray(record.toolCalls) || record.toolCallsCount !== record.toolCalls.length) return 'TOOL_EVIDENCE_MISSING';
  if (record.toolCallsCount > 0) return 'TOOLS_INVOKED';
  if (record.ok !== true || record.scoreEligible !== true) return record.errorCode || 'INELIGIBLE';
  const modelEchoMatches = record.modelEchoMatched === true && record.actualModel === candidate.model;
  if (!modelEchoMatches && !hasRequestedCodexModel(candidate, record)) {
    return record.actualModel ? 'MODEL_ECHO_MISMATCH' : 'MODEL_ECHO_MISSING';
  }
  const pinnedVendor = isPinnedOpenAICodex(candidate) && record.actualVendor === null && record.vendorIdentitySource === 'pinned-provider';
  if (record.actualVendor !== candidate.vendor && !pinnedVendor) {
    return record.actualVendor ? 'VENDOR_ECHO_MISMATCH' : 'VENDOR_ECHO_MISSING';
  }
  if (typeof record.rawAnswer !== 'string' || Buffer.byteLength(record.rawAnswer) !== record.rawAnswerBytes ||
      sha256(record.rawAnswer) !== record.rawAnswerSha256) return 'RAW_ANSWER_MISMATCH';
  return null;
}

async function gradeRecords({ records, candidate, repeat, promptHashes, specs, maxScore, judgeKey, judgeFn }) {
  const slots = new Map();
  const unmatched = [];
  for (const { file, record } of records) {
    const { caseId, repeatIndex } = record;
    if (!Object.hasOwn(promptHashes, caseId) || !Number.isInteger(repeatIndex) || repeatIndex < 0 || repeatIndex >= repeat) {
      unmatched.push({ file, caseId, repeatIndex, reason: 'UNKNOWN_SAMPLE' });
      continue;
    }
    const slot = `${caseId}/${repeatIndex}`;
    if (!slots.has(slot)) slots.set(slot, []);
    slots.get(slot).push({ file, record });
  }

  const rows = [];
  for (const [caseId, promptHash] of Object.entries(promptHashes)) {
    for (let repeatIndex = 0; repeatIndex < repeat; repeatIndex += 1) {
      const samples = slots.get(`${caseId}/${repeatIndex}`) || [];
      const count = samples.length;
      const row = { caseId, repeatIndex, programMax: specs[caseId].mode === 'open' ? 3 : maxScore, maxScore };
      if (count !== 1) {
        rows.push({ ...row, status: count === 0 ? 'missing' : 'excluded', reason: count === 0 ? 'MISSING_SIDECAR' : 'DUPLICATE_SAMPLE', files: samples.map(({ file }) => file) });
        continue;
      }

      const { file, record } = samples[0];
      const reason = checkRecord(record, candidate, promptHash);
      const sample = {
        ...row, file, durationMs: record.durationMs, usage: record.usage,
        actualModel: record.actualModel, actualVendor: record.actualVendor,
      requestedModel: candidate.model, modelIdentitySource: record.modelIdentitySource ?? null,
      vendorIdentitySource: record.vendorIdentitySource ?? null,
      modelNote: hasRequestedCodexModel(candidate, record) ? REQUESTED_MODEL_NOTE : null,
        toolCallsCount: record.toolCallsCount, transportError: record.errorCode,
      };
      if (reason) {
        rows.push({ ...sample, status: 'excluded', reason });
        continue;
      }

      // K3 verifies the pinned invocation above. K2 accepts the resolved identity through its existing evidence contract.
      const usesPinnedIdentity = record.actualModel === null || record.actualVendor === null;
      const evidence = usesPinnedIdentity ? {
        ...record,
        actualModel: record.actualModel ?? candidate.model,
        actualVendor: record.actualVendor ?? candidate.vendor,
        modelEchoMatched: true,
      } : record;
      const judgeAttempts = [];
      const grade = await gradeAnswer({
        caseId, rawAnswer: record.rawAnswer, candidate, evidence, judgeKey,
        judgeFn: judgeFn === undefined
          ? (request, options) => callExamJudge(request, { ...options, onAttempt: (attempt) => judgeAttempts.push(attempt) })
          : judgeFn,
      });
      if (usesPinnedIdentity && grade.evidence) {
        grade.evidence = {
          actualModel: record.actualModel,
          actualVendor: record.actualVendor,
          toolCallsCount: record.toolCallsCount,
          requestedModel: sample.requestedModel,
          modelIdentitySource: sample.modelIdentitySource,
          vendorIdentitySource: sample.vendorIdentitySource,
          modelNote: sample.modelNote,
        };
      }
      rows.push({ ...sample, status: grade.status, reason: grade.error?.code ?? null, grade,
        ...(judgeAttempts.length ? { judgeAttempts } : {}),
      });
    }
  }
  return { rows, unmatched };
}

function summarize(rows) {
  const completed = rows.filter((row) => row.status === 'scored');
  const withProgram = rows.filter((row) => Object.keys(row.grade?.items ?? {}).length > 0);
  const sum = (list, value) => list.reduce((total, row) => total + value(row), 0);
  return {
    expected: rows.length,
    scored: completed.length,
    incomplete: rows.filter((row) => row.status === 'incomplete').length,
    missing: rows.filter((row) => row.status === 'missing').length,
    excluded: rows.filter((row) => row.status === 'excluded').length,
    aggregateScore: completed.length === rows.length ? sum(completed, (row) => row.grade.score) : null,
    maxScore: sum(rows, (row) => row.maxScore),
    programSamples: withProgram.length,
    programPoints: withProgram.length ? sum(withProgram, (row) => row.grade.programScore) : null,
    coveredProgramMax: sum(withProgram, (row) => row.programMax),
    programMax: sum(rows, (row) => row.programMax),
    requestedModelSamples: rows.filter((row) => row.grade && row.modelIdentitySource === 'request-value').length,
    toolExclusions: rows.filter((row) => row.status === 'excluded' && row.toolCallsCount > 0).length,
    echoExclusions: rows.filter((row) => row.status === 'excluded' && /^(MODEL|VENDOR)_ECHO_/.test(row.reason)).length,
  };
}

async function scoreRun(directory) {
  const run = readJson(path.join(directory, 'manifest.json'));
  const candidatesPath = apiSeats.seats.has(run.vendor) ? apiSeats.registryPath : DEFAULT_CANDIDATES_PATH;
  const inputs = readJson(path.join(directory, 'inputs.json'));
  const cases = fs.readFileSync(path.join(directory, 'cases.yaml'));
  const casesHash = sha256(cases);
  const promptHashes = Object.fromEntries(JSON.parse(cases).map(({ vars }) => [vars.caseId, sha256(vars.wire)]));
  if (casesHash !== run.hashes.casesSha256 || casesHash !== inputs.casesSha256 ||
      JSON.stringify(promptHashes) !== JSON.stringify(inputs.promptHashes) ||
      sha256(fs.readFileSync(candidatesPath)) !== run.hashes.candidatesSha256 ||
      JSON.stringify(scoringHashes()) !== JSON.stringify(inputs.scoringHashes)) {
    throw new Error('Run inputs or K2 scoring files differ from the saved hashes');
  }
  if (run.hashes?.skillSha256 && inputs.skillSha256 && run.hashes.skillSha256 !== inputs.skillSha256) {
    throw new Error('Run skill hash differs from prepared inputs');
  }
  const candidate = loadCandidateRegistry(candidatesPath).byLabel.get(run.vendor);
  if (!candidate || run.dryRun || run.selectedLabels?.length !== 1 || run.selectedLabels[0] !== candidate.label ||
      !Number.isInteger(run.repeat) || run.repeat < 1 || run.repeat > 20) throw new Error('Invalid single-candidate run manifest');
  const rubric = readJson(RUBRIC);
  const sidecarDir = path.join(directory, 'sidecars');
  const records = fs.readdirSync(sidecarDir).filter((file) => file.endsWith('.json')).sort()
    .map((file) => ({ file, record: readJson(path.join(sidecarDir, file)) }));
  const { rows, unmatched } = await gradeRecords({ records, candidate, repeat: run.repeat, promptHashes, specs: rubric.cases, maxScore: rubric.maxScore });
  const groups = Object.fromEntries(['P', 'W', 'R', 'J', 'Q']
    .filter((prefix) => rows.some((row) => row.caseId.startsWith(prefix)))
    .map((prefix) => [prefix, summarize(rows.filter((row) => row.caseId.startsWith(prefix)))]));
  const report = {
    vendor: run.vendor,
    repeat: run.repeat,
    skillPath: inputs.skillPath || run.skillPath || null,
    skillSha256: inputs.skillSha256 || run.hashes?.skillSha256 || null,
    judgeAvailable: Boolean(process.env.PROMPT_EXAM_JUDGE_KEY?.trim()),
    total: summarize(rows),
    groups,
    rows,
    unmatched,
  };
  writeJson(path.join(directory, 'scores.json'), report);
  return report;
}

function parseBaselineArgs(argv) {
  const usage = 'Usage: baseline.cjs prepare <directory-under-runs> [case-id] [--skill <path>] | score <directory-under-runs>';
  const [command, ...rest] = argv;
  if (!['prepare', 'score'].includes(command)) throw new Error(usage);
  const positional = [];
  let skillPath = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--skill') {
      if (command !== 'prepare') throw new Error(usage);
      skillPath = rest[++i] ?? '';
      if (!skillPath.trim()) throw new Error('--skill requires a non-empty file path');
    } else if (arg.startsWith('--skill=')) {
      if (command !== 'prepare') throw new Error(usage);
      skillPath = arg.slice('--skill='.length);
      if (!skillPath.trim()) throw new Error('--skill requires a non-empty file path');
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown CLI argument: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const [target, onlyCase, ...extra] = positional;
  if (!target || extra.length || (command === 'score' && onlyCase)) throw new Error(usage);
  return { command, target, onlyCase: onlyCase || null, skillPath };
}

async function main(argv) {
  const { command, target, onlyCase, skillPath } = parseBaselineArgs(argv);
  const directory = path.resolve(target);
  if (!directory.startsWith(`${RUNS_ROOT}${path.sep}`)) throw new Error('Use a directory under evals/prompt-exam/runs');
  if (command === 'prepare') {
    fs.mkdirSync(directory, { mode: 0o700, recursive: true });
    console.log(prepareCases(directory, onlyCase, { skillPath: skillPath || SKILL }));
  } else {
    const report = await scoreRun(directory);
    console.log(JSON.stringify({
      vendor: report.vendor,
      skillPath: report.skillPath,
      skillSha256: report.skillSha256,
      total: report.total,
      unmatched: report.unmatched.length,
    }));
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { DEFAULT_SKILL_PATH: SKILL, parseBaselineArgs, prepareCases, gradeRecords, scoreRun };
