'use strict';

// A4：成员履历 + 选人参考（仅负责人内部使用，严禁做用户可见榜）。
//
// 职责：
// 1. 程序自动记录每家（memberId × model × role）每块活（blockType）的结果、轮数、花费与四类失败归因；
// 2. 负责人选人时产出「自家履历」与「本地排名」双参考列（自家履历跑满约 5 次后优先于本地排名）；
// 3. 支持只读载入本地排名 JSON（从公开仓库下载后放本地，本模块绝不发起联网请求、不读 .env）。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CREDENTIAL_SIGNATURES } = require('./candidate-gate');

const HISTORY_SCHEMA_VERSION = 1;
const OWN_HISTORY_PRIORITY_THRESHOLD = 5;
const DEFAULT_MAX_RECORDS = 2000;
const MAX_RANKING_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
const DEFAULT_MAX_SUMMARY_BYTES = 6144;

// 与 project/role-recovery.js 保持同一套四类失败归因枚举
const FAILURE_CATEGORIES = Object.freeze([
  'rate_limit',
  'environment',
  'task_too_large',
  'weak_capability',
]);

const FAILURE_CATEGORY_LABELS = Object.freeze({
  rate_limit: '限频',
  environment: '环境坏',
  task_too_large: '活太大',
  weak_capability: '成员不行',
});

const OUTCOME_VALUES = Object.freeze(['pass', 'fail', 'cancelled']);
const ROLE_VALUES = Object.freeze(['writer', 'reviewer', 'tester', 'leader']);

const BLOCK_TYPE_ALIASES = Object.freeze({
  code: 'code',
  coding: 'code',
  projectwrite: 'code',
  backend: 'code',
  logic: 'code',
  代码: 'code',
  开发: 'code',
  编程: 'code',
  ui: 'ui',
  frontend: 'ui',
  visual: 'ui',
  design: 'ui',
  web: 'ui',
  webpage: 'ui',
  界面: 'ui',
  视觉: 'ui',
  前端: 'ui',
  网页: 'ui',
  copy: 'copy',
  text: 'copy',
  writing: 'copy',
  content: 'copy',
  docs: 'copy',
  文案: 'copy',
  文字: 'copy',
  写作: 'copy',
  文档: 'copy',
  data: 'data',
  analytics: 'data',
  数据: 'data',
  ppt: 'ppt',
  pptx: 'ppt',
  slides: 'ppt',
  presentation: 'ppt',
  演示: 'ppt',
  幻灯片: 'ppt',
  report: 'report',
  docx: 'report',
  pdf: 'report',
  报告: 'report',
  review: 'review',
  audit: 'review',
  复核: 'review',
  审查: 'review',
  test: 'test',
  testing: 'test',
  qa: 'test',
  测试: 'test',
  general: 'general',
  other: 'general',
  通用: 'general',
});

const FAILURE_ALIASES = Object.freeze({
  rate_limit: 'rate_limit',
  ratelimit: 'rate_limit',
  rate_limited: 'rate_limit',
  quota: 'rate_limit',
  quota_exhausted: 'rate_limit',
  cooldown: 'rate_limit',
  '429': 'rate_limit',
  限频: 'rate_limit',
  限流: 'rate_limit',
  额度不足: 'rate_limit',

  environment: 'environment',
  env: 'environment',
  env_error: 'environment',
  env_fault: 'environment',
  startup_failed: 'environment',
  adapter_error: 'environment',
  network: 'environment',
  环境坏: 'environment',
  环境故障: 'environment',
  环境问题: 'environment',

  task_too_large: 'task_too_large',
  too_large: 'task_too_large',
  context_limit: 'task_too_large',
  context_limit_exceeded: 'task_too_large',
  output_limit: 'task_too_large',
  output_limit_exceeded: 'task_too_large',
  max_turns_exceeded: 'task_too_large',
  活太大: 'task_too_large',
  任务太大: 'task_too_large',
  上下文超限: 'task_too_large',

  weak_capability: 'weak_capability',
  capability: 'weak_capability',
  weak: 'weak_capability',
  model_weak: 'weak_capability',
  test_failed: 'weak_capability',
  review_failed: 'weak_capability',
  false_green: 'weak_capability',
  成员不行: 'weak_capability',
  成员能力弱: 'weak_capability',
  能力不足: 'weak_capability',
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function freezeDeep(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function redactText(text) {
  let out = String(text ?? '');
  for (const { kind, re } of CREDENTIAL_SIGNATURES) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    out = out.replace(new RegExp(re.source, flags), `[REDACTED:${kind}]`);
  }
  return out;
}

function sanitizeShortText(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  const cleaned = redactText(value)
    .replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function truncateUtf8ByBytes(text, maxBytes) {
  const s = String(text ?? '');
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const suffix = '\n...(已截断)';
  const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let end = 0;
  let bytes = 0;
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > limit) break;
    bytes += chBytes;
    end += ch.length;
  }
  return s.slice(0, end) + suffix;
}

function roundNum(value, decimals = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function toFiniteNonNeg(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeId(raw, fallback = '') {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  return trimmed || fallback;
}

function normalizeRole(raw) {
  const s = normalizeId(raw, 'writer').toLowerCase();
  return ROLE_VALUES.includes(s) ? s : 'writer';
}

function normalizeBlockType(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return 'general';
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  const key = cleaned.toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.hasOwn(BLOCK_TYPE_ALIASES, key)) return BLOCK_TYPE_ALIASES[key];
  const compact = key.replace(/_/g, '');
  if (Object.hasOwn(BLOCK_TYPE_ALIASES, compact)) return BLOCK_TYPE_ALIASES[compact];
  if (Object.hasOwn(BLOCK_TYPE_ALIASES, cleaned)) return BLOCK_TYPE_ALIASES[cleaned];
  return cleaned.slice(0, 48).toLowerCase();
}

function inferBlockType(input = {}) {
  if (!isPlainObject(input)) return 'general';
  const explicit = input.blockType || input.block || input.category;
  if (typeof explicit === 'string' && explicit.trim()) return normalizeBlockType(explicit);

  const role = typeof input.role === 'string' ? input.role.trim().toLowerCase() : '';
  if (role === 'reviewer') return 'review';
  if (role === 'tester') return 'test';

  const task = isPlainObject(input.task) ? input.task : input;
  const explicitTaskType = input.taskType || task.taskType || task.blockType;
  if (typeof explicitTaskType === 'string' && explicitTaskType.trim()) {
    const norm = normalizeBlockType(explicitTaskType);
    if (norm !== 'code' || !(task.title || task.writeScope)) {
      // If taskType is generic projectWrite, refine by files/title when UI/PPT/Report is obvious
      if (explicitTaskType.trim().toLowerCase() !== 'projectwrite') return norm;
    }
  }

  const scopes = Array.isArray(task.writeScope) ? task.writeScope.map((p) => String(p || '')) : [];
  const labelText = [task.title, task.feature, task.goal].filter(Boolean).join(' ');

  if (scopes.some((p) => /\.pptx?$/i.test(p)) || /\bppt\b|幻灯片|演示文稿/i.test(labelText)) return 'ppt';
  if (scopes.some((p) => /\.(?:docx?|pdf)$/i.test(p)) || /报告|说明书|论文/.test(labelText)) return 'report';
  if (scopes.some((p) => /\.(?:css|scss|less|html?|jsx|tsx|vue|svelte)$/i.test(p))
    || /界面|视觉|网页|排版|配色|样式|前端/.test(labelText)) {
    return 'ui';
  }
  if (scopes.some((p) => /\.(?:csv|tsv|sql|parquet|xlsx?)$/i.test(p)) || /数据清洗|数据分析|报表|数据集/.test(labelText)) {
    return 'data';
  }
  if (scopes.some((p) => /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p))) {
    return 'test';
  }
  if (task.capability === 'text' || /文案|宣传语|卖点|润色|翻译|文章/.test(labelText)) {
    return 'copy';
  }
  if (task.capability === 'projectWrite'
    || scopes.some((p) => /\.(?:[cm]?[jt]sx?|py|go|rs|java|c|cpp|h|sh|json|ya?ml)$/i.test(p))) {
    return 'code';
  }
  if (typeof explicitTaskType === 'string' && explicitTaskType.trim()) {
    return normalizeBlockType(explicitTaskType);
  }
  return 'general';
}

function normalizeFailureCategory(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (Object.hasOwn(FAILURE_ALIASES, cleaned)) return FAILURE_ALIASES[cleaned];
  const lowered = cleaned.toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.hasOwn(FAILURE_ALIASES, lowered)) return FAILURE_ALIASES[lowered];
  return null;
}

function normalizeOutcome(input = {}) {
  if (typeof input.outcome === 'string' && input.outcome.trim()) {
    const v = input.outcome.trim().toLowerCase();
    if (v === 'pass' || v === 'passed' || v === 'success' || v === 'succeeded' || v === 'ok') return 'pass';
    if (v === 'fail' || v === 'failed' || v === 'error' || v === 'reject' || v === 'rejected') return 'fail';
    if (v === 'cancelled' || v === 'canceled' || v === 'aborted' || v === 'stopped') return 'cancelled';
  }
  if (input.cancelled === true || input.aborted === true) return 'cancelled';
  if (typeof input.passed === 'boolean') return input.passed ? 'pass' : 'fail';
  if (typeof input.ok === 'boolean' && input.testPassed === undefined && input.reviewPassed === undefined) {
    return input.ok ? 'pass' : 'fail';
  }
  if (input.testPassed === false || input.reviewPassed === false || input.reviewVerdict === 'fail'
    || input.reviewVerdict === 'reject' || input.falseGreen === true) {
    return 'fail';
  }
  if (input.testPassed === true && input.reviewPassed !== false) return 'pass';
  if (input.ok === false || input.error || input.errorCode) return 'fail';
  if (input.ok === true) return 'pass';
  return 'fail';
}

/**
 * 将失败结果归入四类失败归因之一（rate_limit / environment / task_too_large / weak_capability）。
 * 若结果非 fail 返回 null；无法可靠归因时返回 null，不凭空编造归因。
 */
function classifyFailureAttribution(input = {}) {
  if (!isPlainObject(input)) return null;
  const outcome = normalizeOutcome(input);
  if (outcome !== 'fail') return null;

  const explicitRaw = input.failureAttribution
    ?? input.failureCategory
    ?? (isPlainObject(input.attribution) ? input.attribution.category : null);
  const explicit = normalizeFailureCategory(explicitRaw);
  if (explicit) {
    return {
      category: explicit,
      label: FAILURE_CATEGORY_LABELS[explicit],
      inferred: false,
    };
  }

  const errCode = String(input.errorCode || input.code || '').trim().toUpperCase();
  const errText = String(input.error || input.detail || input.message || '');
  const httpStatus = Number(input.httpStatus);

  // 1) 限频
  if (
    input.rateLimited === true
    || input.subscriptionQuotaExhausted === true
    || httpStatus === 429
    || ['RATE_LIMIT', 'QUOTA', 'COOLDOWN', 'TOO_MANY_REQUESTS'].includes(errCode)
    || /\b429\b|rate[\s_-]*limit|quota[\s_-]*exhausted|限频|限流|冷却中/i.test(errText)
  ) {
    return { category: 'rate_limit', label: FAILURE_CATEGORY_LABELS.rate_limit, inferred: true };
  }

  // 2) 环境坏
  if (
    input.startupFailed === true
    || input.preflightFailed === true
    || input.adapterHandshakeError === true
    || input.modelEnvError === true
    || input.envError === true
    || ['CLI_FAILED', 'SPAWN_FAILED', 'NETWORK', 'ENV_ERROR', 'ADAPTER_ERROR', 'ECONNREFUSED', 'ENOTFOUND'].includes(errCode)
    || /ENOENT|ECONNREFUSED|ECONNRESET|ENOTFOUND|spawn\s|handshake|环境坏|环境故障|启动失败|沙盒启动/i.test(errText)
  ) {
    return { category: 'environment', label: FAILURE_CATEGORY_LABELS.environment, inferred: true };
  }

  // 3) 活太大
  if (
    input.contextLimitExceeded === true
    || input.outputLimitExceeded === true
    || input.maxTurnsExceeded === true
    || ['CONTEXT_LIMIT', 'CONTEXT_LIMIT_EXCEEDED', 'OUTPUT_LIMIT', 'MAX_TURNS_EXCEEDED', 'TASK_TOO_LARGE'].includes(errCode)
    || /context[\s_-]*length|maximum[\s_-]*context|token[\s_-]*limit|output[\s_-]*limit|活太大|任务太大|上下文超限/i.test(errText)
  ) {
    return { category: 'task_too_large', label: FAILURE_CATEGORY_LABELS.task_too_large, inferred: true };
  }

  // 4) 成员不行
  if (
    input.falseGreen === true
    || input.testPassed === false
    || input.reviewPassed === false
    || input.reviewVerdict === 'fail'
    || input.reviewVerdict === 'reject'
    || input.reproducibleTestFailure === true
    || (Number.isFinite(input.reviewIssueCount) && input.reviewIssueCount > 0)
    || (Number.isFinite(input.p1Count) && input.p1Count > 0)
    || ['TEST_FAILED', 'REVIEW_FAILED', 'INVALID_OUTPUT', 'FORMAT_ERROR', 'WEAK_CAPABILITY'].includes(errCode)
    || /验收未通过|复核未通过|测试未通过|成员不行|能力不足/i.test(errText)
  ) {
    return { category: 'weak_capability', label: FAILURE_CATEGORY_LABELS.weak_capability, inferred: true };
  }

  return null;
}

function normalizeCost(input = {}) {
  const spendByUnit = {};
  const addUnit = (unit, amount) => {
    const u = normalizeId(unit);
    const n = Number(amount);
    if (!u || !Number.isFinite(n) || n < 0) return;
    spendByUnit[u] = roundNum((spendByUnit[u] || 0) + n, 6);
  };

  if (isPlainObject(input.spendByUnit)) {
    for (const [u, v] of Object.entries(input.spendByUnit)) addUnit(u, v);
  }
  if (isPlainObject(input.spendTotalsByUnit)) {
    for (const [u, v] of Object.entries(input.spendTotalsByUnit)) addUnit(u, v);
  }
  if (Array.isArray(input.spend)) {
    for (const item of input.spend) {
      if (isPlainObject(item)) addUnit(item.unit, item.amount);
    }
  } else if (isPlainObject(input.spend)) {
    if (typeof input.spend.unit === 'string' && input.spend.amount !== undefined) {
      addUnit(input.spend.unit, input.spend.amount);
    } else {
      for (const [u, v] of Object.entries(input.spend)) {
        if (typeof v === 'number') addUnit(u, v);
      }
    }
  }
  if (typeof input.unit === 'string' && input.amount !== undefined) {
    addUnit(input.unit, input.amount);
  }

  let costCny = null;
  if (Number.isFinite(Number(input.costCny)) && input.costCny !== null && input.costCny !== '') {
    const v = Number(input.costCny);
    if (v >= 0) costCny = roundNum(v, 6);
  } else if (Number.isFinite(Number(input.amountCny)) && input.amountCny !== null && input.amountCny !== '') {
    const v = Number(input.amountCny);
    if (v >= 0) costCny = roundNum(v, 6);
  } else if (typeof input.cost === 'number' && Number.isFinite(input.cost) && input.cost >= 0) {
    costCny = roundNum(input.cost, 6);
  } else if (typeof spendByUnit.cny_fen === 'number') {
    costCny = roundNum(spendByUnit.cny_fen / 100, 6);
  } else if (typeof spendByUnit.cny === 'number') {
    costCny = roundNum(spendByUnit.cny, 6);
  }

  if (costCny !== null && spendByUnit.cny_fen === undefined && Object.keys(spendByUnit).length === 0) {
    spendByUnit.cny_fen = roundNum(costCny * 100, 4);
  }

  const usage = isPlainObject(input.usage) ? input.usage : {};
  const rawIn = input.inputTokens ?? usage.inputTokens ?? usage.prompt_tokens;
  const rawOut = input.outputTokens ?? usage.outputTokens ?? usage.completion_tokens;
  const inNum = toFiniteNonNeg(rawIn);
  const outNum = toFiniteNonNeg(rawOut);
  const inputTokens = inNum !== null ? Math.trunc(inNum) : null;
  const outputTokens = outNum !== null ? Math.trunc(outNum) : null;
  const rawTotal = input.totalTokens ?? usage.totalTokens ?? usage.total_tokens;
  const totalNum = toFiniteNonNeg(rawTotal);
  const totalTokens = totalNum !== null
    ? Math.trunc(totalNum)
    : (inputTokens !== null || outputTokens !== null ? (inputTokens || 0) + (outputTokens || 0) : null);

  const validQualities = ['reported', 'estimated', 'calls_only', 'unknown'];
  let costQuality = typeof input.costQuality === 'string' && validQualities.includes(input.costQuality)
    ? input.costQuality
    : null;
  if (!costQuality) {
    if (costCny !== null || Object.keys(spendByUnit).some((u) => u !== 'calls')) costQuality = 'reported';
    else if (spendByUnit.calls !== undefined) costQuality = 'calls_only';
    else costQuality = 'unknown';
  }

  return { costCny, spendByUnit, inputTokens, outputTokens, totalTokens, costQuality };
}

function emptyFailureBreakdown() {
  return {
    rate_limit: 0,
    environment: 0,
    task_too_large: 0,
    weak_capability: 0,
    unattributed: 0,
  };
}

function makeAggregateKey(memberId, model, role, blockType) {
  return `${memberId}::${model}::${role}::${blockType}`;
}

function emptyAggregate(memberId, model, role, blockType) {
  return {
    memberId,
    model,
    role,
    blockType,
    samples: 0,
    passCount: 0,
    failCount: 0,
    cancelledCount: 0,
    totalRounds: 0,
    roundSamples: 0,
    minRounds: null,
    maxRounds: null,
    costSamples: 0,
    totalCostCny: 0,
    spendByUnit: {},
    failureBreakdown: emptyFailureBreakdown(),
    falseGreenCount: 0,
    reviewSamples: 0,
    reviewIssueTotal: 0,
    updatedAt: null,
  };
}

function mergeAggregates(list) {
  const merged = {
    samples: 0,
    passCount: 0,
    failCount: 0,
    cancelledCount: 0,
    totalRounds: 0,
    roundSamples: 0,
    minRounds: null,
    maxRounds: null,
    costSamples: 0,
    totalCostCny: 0,
    spendByUnit: {},
    failureBreakdown: emptyFailureBreakdown(),
    falseGreenCount: 0,
    reviewSamples: 0,
    reviewIssueTotal: 0,
    updatedAt: null,
  };

  for (const agg of list) {
    if (!agg) continue;
    merged.samples += Number(agg.samples) || 0;
    merged.passCount += Number(agg.passCount) || 0;
    merged.failCount += Number(agg.failCount) || 0;
    merged.cancelledCount += Number(agg.cancelledCount) || 0;
    merged.totalRounds += Number(agg.totalRounds) || 0;
    merged.roundSamples += Number(agg.roundSamples) || 0;
    if (Number.isFinite(agg.minRounds)) {
      merged.minRounds = merged.minRounds === null ? agg.minRounds : Math.min(merged.minRounds, agg.minRounds);
    }
    if (Number.isFinite(agg.maxRounds)) {
      merged.maxRounds = merged.maxRounds === null ? agg.maxRounds : Math.max(merged.maxRounds, agg.maxRounds);
    }
    merged.costSamples += Number(agg.costSamples) || 0;
    merged.totalCostCny = roundNum(merged.totalCostCny + (Number(agg.totalCostCny) || 0), 6) || 0;
    if (isPlainObject(agg.spendByUnit)) {
      for (const [u, amt] of Object.entries(agg.spendByUnit)) {
        if (Number.isFinite(Number(amt))) {
          merged.spendByUnit[u] = roundNum((merged.spendByUnit[u] || 0) + Number(amt), 6);
        }
      }
    }
    if (isPlainObject(agg.failureBreakdown)) {
      for (const k of [...FAILURE_CATEGORIES, 'unattributed']) {
        merged.failureBreakdown[k] += Number(agg.failureBreakdown[k]) || 0;
      }
    }
    merged.falseGreenCount += Number(agg.falseGreenCount) || 0;
    merged.reviewSamples += Number(agg.reviewSamples) || 0;
    merged.reviewIssueTotal += Number(agg.reviewIssueTotal) || 0;
    if (Number.isFinite(agg.updatedAt)) {
      merged.updatedAt = merged.updatedAt === null ? agg.updatedAt : Math.max(merged.updatedAt, agg.updatedAt);
    }
  }

  return {
    samples: merged.samples,
    passCount: merged.passCount,
    failCount: merged.failCount,
    cancelledCount: merged.cancelledCount,
    passRate: merged.samples > 0 ? roundNum(merged.passCount / merged.samples, 4) : null,
    totalRounds: merged.totalRounds,
    avgRounds: merged.roundSamples > 0 ? roundNum(merged.totalRounds / merged.roundSamples, 2) : null,
    minRounds: merged.minRounds,
    maxRounds: merged.maxRounds,
    costSamples: merged.costSamples,
    totalCostCny: merged.costSamples > 0 ? roundNum(merged.totalCostCny, 4) : null,
    avgCostCny: merged.costSamples > 0 ? roundNum(merged.totalCostCny / merged.costSamples, 4) : null,
    spendByUnit: merged.spendByUnit,
    failureAttribution: merged.failureBreakdown,
    falseGreenCount: merged.falseGreenCount,
    avgReviewIssues: merged.reviewSamples > 0 ? roundNum(merged.reviewIssueTotal / merged.reviewSamples, 2) : null,
    updatedAt: merged.updatedAt,
  };
}

// ---------------------------------------------------------------- 本地排名 JSON 解析

function parseRankingEntry(raw, fallbackKey = null) {
  if (!isPlainObject(raw)) return null;
  let memberId = normalizeId(raw.memberId || raw.providerId || raw.provider || '');
  let model = normalizeId(raw.model || raw.modelId || raw.name || '');

  if (!model && typeof fallbackKey === 'string' && fallbackKey.trim()) {
    const parts = fallbackKey.trim().split(':');
    if (parts.length >= 2) {
      if (!memberId) memberId = normalizeId(parts[0]);
      model = normalizeId(parts.slice(1).join(':'));
    } else {
      model = normalizeId(fallbackKey);
    }
  }

  if (!model && !memberId) return null;

  const rankRaw = toFiniteNonNeg(raw.rank);
  const rank = rankRaw !== null && Number.isInteger(rankRaw) && rankRaw >= 1 ? rankRaw : null;
  const rawScore = raw.score ?? raw.rating ?? raw.passRate ?? raw.elo;
  const scoreNum = (rawScore === null || rawScore === undefined || rawScore === '' || typeof rawScore === 'boolean')
    ? NaN
    : Number(rawScore);
  const score = Number.isFinite(scoreNum) ? roundNum(scoreNum, 4) : null;

  const scoresByBlock = {};
  const ranksByBlock = {};
  const blockObj = isPlainObject(raw.byBlock) ? raw.byBlock : (isPlainObject(raw.blocks) ? raw.blocks : null);
  if (blockObj) {
    for (const [bKey, bVal] of Object.entries(blockObj)) {
      const nb = normalizeBlockType(bKey);
      if (typeof bVal === 'number' && Number.isFinite(bVal)) {
        scoresByBlock[nb] = roundNum(bVal, 4);
      } else if (isPlainObject(bVal)) {
        const bs = bVal.score ?? bVal.rating ?? bVal.passRate;
        if (bs !== null && bs !== undefined && bs !== '' && typeof bs !== 'boolean' && Number.isFinite(Number(bs))) {
          scoresByBlock[nb] = roundNum(Number(bs), 4);
        }
        const br = toFiniteNonNeg(bVal.rank);
        if (br !== null && Number.isInteger(br) && br >= 1) {
          ranksByBlock[nb] = br;
        }
      }
    }
  }
  if (isPlainObject(raw.scoresByBlock)) {
    for (const [bKey, bVal] of Object.entries(raw.scoresByBlock)) {
      const nb = normalizeBlockType(bKey);
      if (bVal !== null && bVal !== undefined && bVal !== '' && typeof bVal !== 'boolean' && Number.isFinite(Number(bVal))) {
        scoresByBlock[nb] = roundNum(Number(bVal), 4);
      }
    }
  }
  if (isPlainObject(raw.ranksByBlock)) {
    for (const [bKey, bVal] of Object.entries(raw.ranksByBlock)) {
      const nb = normalizeBlockType(bKey);
      const br = toFiniteNonNeg(bVal);
      if (br !== null && Number.isInteger(br) && br >= 1) {
        ranksByBlock[nb] = br;
      }
    }
  }

  const category = typeof raw.blockType === 'string' || typeof raw.category === 'string'
    ? normalizeBlockType(raw.blockType || raw.category)
    : null;

  return {
    memberId: memberId || null,
    model: model || null,
    rank,
    score,
    scoresByBlock,
    ranksByBlock,
    category,
    notes: sanitizeShortText(raw.notes || raw.note || '', 100) || null,
  };
}

/**
 * 解析本地排名 JSON（纯本地对象，绝不发起联网）。
 * 兼容数组、{ rankings: [...] }、{ entries: [...] }、{ models: [...] } 或键值映射格式。
 */
function parseLocalRankings(rawData) {
  if (!rawData || (typeof rawData !== 'object')) {
    return { ok: false, loaded: false, error: 'INVALID_RANKING_JSON', detail: '排名数据不是有效 JSON 对象或数组', entries: [] };
  }

  let source = null;
  let updatedAt = null;
  let license = null;
  let rawItems = null;

  if (Array.isArray(rawData)) {
    rawItems = rawData;
  } else if (isPlainObject(rawData)) {
    source = sanitizeShortText(rawData.source || rawData.name || rawData.benchmark || '', 80) || null;
    updatedAt = sanitizeShortText(String(rawData.updatedAt || rawData.date || rawData.asOf || ''), 40) || null;
    license = sanitizeShortText(rawData.license || '', 40) || null;
    rawItems = rawData.rankings ?? rawData.entries ?? rawData.models ?? null;
    if (rawItems === null) {
      return { ok: false, loaded: false, error: 'INVALID_RANKING_SCHEMA', detail: '缺少 rankings/entries/models 字段', entries: [] };
    }
  } else {
    return { ok: false, loaded: false, error: 'INVALID_RANKING_JSON', detail: '排名数据格式无效', entries: [] };
  }

  const entries = [];
  if (Array.isArray(rawItems)) {
    for (const item of rawItems) {
      const parsed = parseRankingEntry(item);
      if (parsed) entries.push(parsed);
    }
  } else if (isPlainObject(rawItems)) {
    for (const [k, v] of Object.entries(rawItems)) {
      const parsed = parseRankingEntry(v, k);
      if (parsed) entries.push(parsed);
    }
  } else {
    return { ok: false, loaded: false, error: 'INVALID_RANKING_SCHEMA', detail: 'rankings 字段必须为数组或对象映射', entries: [] };
  }

  return {
    ok: true,
    loaded: true,
    source: source || 'local-ranking',
    updatedAt,
    license,
    entries,
  };
}

function loadLocalRankings(rankingPath, { maxBytes = MAX_RANKING_FILE_BYTES } = {}) {
  if (typeof rankingPath !== 'string' || !rankingPath.trim()) {
    return { ok: true, loaded: false, source: null, updatedAt: null, license: null, entries: [] };
  }
  const resolved = path.resolve(rankingPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, loaded: false, source: null, updatedAt: null, license: null, entries: [] };
    }
    return {
      ok: false,
      loaded: false,
      error: 'RANKING_READ_FAILED',
      detail: sanitizeShortText(err.message || String(err), 120),
      source: null,
      updatedAt: null,
      license: null,
      entries: [],
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      loaded: false,
      error: 'RANKING_NOT_REGULAR_FILE',
      detail: '本地排名路径必须是普通文件（不接受符号链接或目录）',
      source: null,
      updatedAt: null,
      license: null,
      entries: [],
    };
  }
  if (stat.size > maxBytes) {
    return {
      ok: false,
      loaded: false,
      error: 'RANKING_FILE_TOO_LARGE',
      detail: `本地排名文件超过上限 (${maxBytes} 字节)`,
      source: null,
      updatedAt: null,
      license: null,
      entries: [],
    };
  }
  let parsedJson;
  try {
    parsedJson = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      loaded: false,
      error: 'INVALID_RANKING_JSON',
      detail: sanitizeShortText(err.message || 'JSON 解析失败', 120),
      source: null,
      updatedAt: null,
      license: null,
      entries: [],
    };
  }
  return parseLocalRankings(parsedJson);
}

function lookupLocalRanking(rankingBundle, { memberId, model, blockType = null } = {}) {
  if (!rankingBundle || !rankingBundle.loaded || !Array.isArray(rankingBundle.entries) || rankingBundle.entries.length === 0) {
    return {
      loaded: Boolean(rankingBundle && rankingBundle.loaded),
      matched: false,
      source: rankingBundle?.source || null,
      updatedAt: rankingBundle?.updatedAt || null,
      rank: null,
      score: null,
      blockMatched: false,
      notes: null,
      summary: '无',
    };
  }

  const mId = normalizeId(memberId).toLowerCase();
  const mod = normalizeId(model).toLowerCase();
  const blk = blockType ? normalizeBlockType(blockType) : null;

  const candidates = rankingBundle.entries.filter((e) => {
    const eMember = (e.memberId || '').toLowerCase();
    const eModel = (e.model || '').toLowerCase();
    if (mId && mod && eMember === mId && eModel === mod) return true;
    if (mod && eModel === mod && (!eMember || !mId || eMember === mId)) return true;
    if (mId && eMember === mId && !eModel) return true;
    return false;
  });

  // 优先级：精确 memberId+model + 匹配块类 > 精确 memberId+model > 仅 model + 匹配块类 > 仅 model > 仅 memberId
  candidates.sort((a, b) => {
    const rankMatch = (e) => {
      const eMember = (e.memberId || '').toLowerCase();
      const eModel = (e.model || '').toLowerCase();
      let pts = 0;
      if (mId && mod && eMember === mId && eModel === mod) pts += 100;
      else if (mod && eModel === mod) pts += 60;
      else if (mId && eMember === mId) pts += 20;
      if (blk && (e.category === blk || Object.hasOwn(e.scoresByBlock, blk) || Object.hasOwn(e.ranksByBlock, blk))) {
        pts += 15;
      }
      return pts;
    };
    return rankMatch(b) - rankMatch(a);
  });

  const hit = candidates[0] || null;
  if (!hit) {
    return {
      loaded: true,
      matched: false,
      source: rankingBundle.source,
      updatedAt: rankingBundle.updatedAt,
      rank: null,
      score: null,
      blockMatched: false,
      notes: null,
      summary: `未收录(${rankingBundle.source})`,
    };
  }

  const hasBlockScore = Boolean(blk && Object.hasOwn(hit.scoresByBlock, blk));
  const hasBlockRank = Boolean(blk && Object.hasOwn(hit.ranksByBlock, blk));
  const blockMatched = Boolean(hasBlockScore || hasBlockRank || (blk && hit.category === blk));
  const score = hasBlockScore ? hit.scoresByBlock[blk] : hit.score;
  const rank = hasBlockRank ? hit.ranksByBlock[blk] : hit.rank;

  const parts = [];
  if (rank !== null) parts.push(`#${rank}`);
  if (score !== null) parts.push(`${score}分`);
  if (blockMatched && blk) parts.push(`[${blk}]`);
  if (rankingBundle.source) parts.push(`来源:${rankingBundle.source}`);
  const summary = parts.length > 0 ? parts.join(' ') : `已收录(${rankingBundle.source || 'local'})`;

  return {
    loaded: true,
    matched: true,
    source: rankingBundle.source,
    updatedAt: rankingBundle.updatedAt,
    rank,
    score,
    blockMatched,
    notes: hit.notes,
    summary,
  };
}

// ---------------------------------------------------------------- 参考分与排序（仅负责人内部排序建议）

function normalizeExternalScore(ranking) {
  if (!ranking || !ranking.matched) return null;
  let score = null;
  if (typeof ranking.score === 'number' && Number.isFinite(ranking.score)) {
    if (ranking.score >= 0 && ranking.score <= 1) score = ranking.score * 100;
    else if (ranking.score > 1 && ranking.score <= 100) score = ranking.score;
    else if (ranking.score > 100) {
      // 例如 Elo 类分数（1000..1500）温和映射到 0..100
      score = Math.max(0, Math.min(100, ((ranking.score - 900) / 600) * 100));
    }
  } else if (typeof ranking.rank === 'number' && ranking.rank >= 1) {
    score = Math.max(10, 95 - (ranking.rank - 1) * 6);
  }
  return score === null ? null : roundNum(Math.max(0, Math.min(100, score)), 2);
}

function computeOwnHistoryScore(stats, sufficient) {
  if (!stats || stats.samples <= 0 || typeof stats.passRate !== 'number') return null;
  let score = stats.passRate * 85;
  // 轮数效率加分（1 轮最优，>=5 轮无加分）
  if (typeof stats.avgRounds === 'number' && stats.avgRounds > 0) {
    const roundBonus = Math.max(0, Math.min(8, ((5 - stats.avgRounds) / 4) * 8));
    score += roundBonus;
  }
  // 四类失败归因差异化扣分：成员不行扣最重，限频次之，活太大与环境坏扣最轻
  const fb = stats.failureAttribution || emptyFailureBreakdown();
  const denom = Math.max(1, stats.samples);
  score -= (fb.weak_capability / denom) * 18;
  score -= (fb.rate_limit / denom) * 6;
  score -= (fb.task_too_large / denom) * 3;
  score -= (fb.environment / denom) * 2;
  // 假绿额外惩罚
  if (stats.falseGreenCount > 0) {
    score -= Math.min(15, stats.falseGreenCount * 5);
  }
  // 跑满阈值且通过率过半的成熟履历略加稳定分
  if (sufficient && stats.passRate >= 0.6) {
    score += 5;
  }
  return roundNum(Math.max(0, Math.min(100, score)), 2);
}

function formatFailureBreakdownBrief(fb) {
  if (!fb) return '';
  const items = [];
  for (const cat of FAILURE_CATEGORIES) {
    if ((fb[cat] || 0) > 0) items.push(`${FAILURE_CATEGORY_LABELS[cat]}${fb[cat]}`);
  }
  if ((fb.unattributed || 0) > 0) items.push(`未归因${fb.unattributed}`);
  return items.length ? `失败(${items.join('/')})` : '';
}

function formatOwnHistorySummary(stats, { threshold, scope, overallSamples }) {
  if (!stats || stats.samples === 0) {
    if (overallSamples > 0) return `本块0次(总${overallSamples}次)`;
    return '暂无记录';
  }
  const parts = [`${stats.samples}次`];
  if (typeof stats.passRate === 'number') parts.push(`通过${Math.round(stats.passRate * 100)}%`);
  if (typeof stats.avgRounds === 'number') parts.push(`均${stats.avgRounds}轮`);
  if (typeof stats.avgCostCny === 'number') parts.push(`均¥${roundNum(stats.avgCostCny, 3)}`);
  const failText = formatFailureBreakdownBrief(stats.failureAttribution);
  if (failText) parts.push(failText);
  if (scope === 'block' && stats.samples >= threshold) parts.push('已满优先');
  else if (stats.samples >= threshold) parts.push('已满优先');
  return parts.join(' ');
}

// ---------------------------------------------------------------- 文件持久化

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

function readHistoryState(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) {
      return { state: createEmptyState(), corrupted: true, error: 'NOT_REGULAR_FILE' };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isPlainObject(raw) || raw.schemaVersion !== HISTORY_SCHEMA_VERSION
      || !isPlainObject(raw.aggregates) || !Array.isArray(raw.records)) {
      return { state: createEmptyState(), corrupted: true, error: 'INVALID_SCHEMA' };
    }
    return { state: raw, corrupted: false, error: null };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { state: createEmptyState(), corrupted: false, error: null };
    }
    return { state: createEmptyState(), corrupted: true, error: err?.code || 'READ_FAILED' };
  }
}

function createEmptyState() {
  return {
    schemaVersion: HISTORY_SCHEMA_VERSION,
    audience: 'leader_internal',
    userVisibleLeaderboard: false,
    aggregates: {},
    records: [],
    updatedAt: null,
  };
}

// ---------------------------------------------------------------- 主存储工厂

/**
 * 打开成员履历存储（<dataDir>/member-history.json）。
 * 仅用于负责人内部选人参考，不做用户可见榜。
 */
function openMemberHistoryStore({
  dataDir = null,
  filePath = null,
  rankingPath = null,
  minOwnSamples = OWN_HISTORY_PRIORITY_THRESHOLD,
  maxRecords = DEFAULT_MAX_RECORDS,
  now = Date.now,
} = {}) {
  const resolvedFilePath = typeof filePath === 'string' && filePath.trim()
    ? path.resolve(filePath)
    : (typeof dataDir === 'string' && dataDir.trim()
      ? path.join(path.resolve(dataDir), 'member-history.json')
      : null);

  if (!resolvedFilePath) {
    throw Object.assign(new Error('INVALID_MEMBER_HISTORY_OPTIONS: dataDir or filePath is required'), {
      code: 'INVALID_MEMBER_HISTORY_OPTIONS',
    });
  }

  const defaultRankingPath = typeof rankingPath === 'string' && rankingPath.trim()
    ? path.resolve(rankingPath)
    : (typeof dataDir === 'string' && dataDir.trim()
      ? path.join(path.resolve(dataDir), 'local-model-rankings.json')
      : null);

  const threshold = Number.isInteger(minOwnSamples) && minOwnSamples >= 1
    ? minOwnSamples
    : OWN_HISTORY_PRIORITY_THRESHOLD;
  const recordCap = Number.isInteger(maxRecords) && maxRecords >= 10
    ? maxRecords
    : DEFAULT_MAX_RECORDS;

  function recordBlockOutcome(input = {}) {
    if (!isPlainObject(input)) {
      return { ok: false, error: 'INVALID_OUTCOME', detail: '记录参数必须是对象' };
    }
    const memberId = normalizeId(input.memberId || input.providerId || input.provider);
    if (!memberId) {
      return { ok: false, error: 'INVALID_MEMBER_ID', detail: '缺少 memberId' };
    }
    const model = normalizeId(input.model || input.actualModel || input.observedModel, memberId);
    const role = normalizeRole(input.role);
    const blockType = inferBlockType(input);
    const outcome = normalizeOutcome(input);
    const rawRounds = toFiniteNonNeg(input.rounds ?? input.attempts ?? input.turns);
    const rounds = rawRounds !== null
      ? Math.trunc(rawRounds)
      : (outcome === 'cancelled' ? 0 : 1);
    const cost = normalizeCost(input);
    const attribution = classifyFailureAttribution({ ...input, outcome });
    const rawRecordedAt = toFiniteNonNeg(input.recordedAt);
    const recordedAt = rawRecordedAt !== null ? rawRecordedAt : now();
    const rawReviewIssues = toFiniteNonNeg(input.reviewIssueCount);

    const record = {
      id: `mh-${crypto.randomBytes(6).toString('hex')}`,
      memberId,
      model,
      role,
      blockType,
      outcome,
      rounds,
      costCny: cost.costCny,
      spendByUnit: cost.spendByUnit,
      costQuality: cost.costQuality,
      inputTokens: cost.inputTokens,
      outputTokens: cost.outputTokens,
      totalTokens: cost.totalTokens,
      failureAttribution: attribution ? attribution.category : null,
      failureAttributionLabel: attribution ? attribution.label : null,
      failureAttributionInferred: attribution ? attribution.inferred : null,
      falseGreen: Boolean(input.falseGreen),
      reviewIssueCount: rawReviewIssues !== null ? Math.trunc(rawReviewIssues) : null,
      taskId: normalizeId(input.taskId || input.task?.id) || null,
      feature: sanitizeShortText(input.feature || input.task?.feature || '', 80) || null,
      runId: normalizeId(input.runId) || null,
      spaceId: normalizeId(input.spaceId) || null,
      detail: sanitizeShortText(input.detail || '', 160) || null,
      recordedAt,
    };

    const { state } = readHistoryState(resolvedFilePath);
    const key = makeAggregateKey(memberId, model, role, blockType);
    const agg = isPlainObject(state.aggregates[key])
      ? state.aggregates[key]
      : emptyAggregate(memberId, model, role, blockType);

    if (outcome === 'cancelled') {
      agg.cancelledCount += 1;
    } else {
      agg.samples += 1;
      if (outcome === 'pass') agg.passCount += 1;
      else agg.failCount += 1;

      if (rounds > 0) {
        agg.roundSamples += 1;
        agg.totalRounds += rounds;
        agg.minRounds = agg.minRounds === null ? rounds : Math.min(agg.minRounds, rounds);
        agg.maxRounds = agg.maxRounds === null ? rounds : Math.max(agg.maxRounds, rounds);
      }

      if (outcome === 'fail') {
        if (!isPlainObject(agg.failureBreakdown)) agg.failureBreakdown = emptyFailureBreakdown();
        if (record.failureAttribution && Object.hasOwn(agg.failureBreakdown, record.failureAttribution)) {
          agg.failureBreakdown[record.failureAttribution] += 1;
        } else {
          agg.failureBreakdown.unattributed += 1;
        }
      }
    }

    if (cost.costCny !== null) {
      agg.costSamples += 1;
      agg.totalCostCny = roundNum((Number(agg.totalCostCny) || 0) + cost.costCny, 6) || 0;
    }
    if (!isPlainObject(agg.spendByUnit)) agg.spendByUnit = {};
    for (const [u, amt] of Object.entries(cost.spendByUnit)) {
      agg.spendByUnit[u] = roundNum((agg.spendByUnit[u] || 0) + amt, 6);
    }
    if (record.falseGreen) agg.falseGreenCount = (agg.falseGreenCount || 0) + 1;
    if (record.reviewIssueCount !== null) {
      agg.reviewSamples = (agg.reviewSamples || 0) + 1;
      agg.reviewIssueTotal = (agg.reviewIssueTotal || 0) + record.reviewIssueCount;
    }
    agg.updatedAt = recordedAt;

    state.aggregates[key] = agg;
    state.records.push(record);
    if (state.records.length > recordCap) {
      state.records = state.records.slice(state.records.length - recordCap);
    }
    state.updatedAt = recordedAt;

    writeJsonAtomic(resolvedFilePath, state);
    return { ok: true, key, record: freezeDeep({ ...record }), aggregate: mergeAggregates([agg]) };
  }

  function getMemberSummary({ memberId, model = null, role = null, blockType = null, recentLimit = 5 } = {}) {
    const mId = normalizeId(memberId);
    if (!mId) return null;
    const mod = model ? normalizeId(model) : null;
    const rl = role ? normalizeRole(role) : null;
    const blk = blockType ? normalizeBlockType(blockType) : null;

    const { state } = readHistoryState(resolvedFilePath);
    const allAggs = Object.values(state.aggregates).filter((a) => {
      if (!a || a.memberId !== mId) return false;
      if (mod && a.model !== mod) return false;
      if (rl && a.role !== rl) return false;
      return true;
    });

    const blockAggs = blk ? allAggs.filter((a) => a.blockType === blk) : allAggs;
    const overall = mergeAggregates(allAggs);
    const block = mergeAggregates(blockAggs);

    const byBlock = {};
    for (const a of allAggs) {
      if (!byBlock[a.blockType]) byBlock[a.blockType] = [];
      byBlock[a.blockType].push(a);
    }
    const blocks = Object.fromEntries(
      Object.entries(byBlock).map(([b, list]) => [b, mergeAggregates(list)])
    );

    const matchingRecords = state.records.filter((r) => (
      r.memberId === mId
      && (!mod || r.model === mod)
      && (!rl || r.role === rl)
      && (!blk || r.blockType === blk)
    ));
    const recentRecords = recentLimit > 0 ? matchingRecords.slice(-recentLimit) : [];

    return {
      memberId: mId,
      model: mod,
      role: rl,
      blockType: blk,
      threshold,
      sufficient: (blk ? block.samples : overall.samples) >= threshold,
      stats: blk ? block : overall,
      overall,
      blocks,
      recentRecords,
    };
  }

  function listRecords({
    memberId = null,
    model = null,
    role = null,
    blockType = null,
    outcome = null,
    failureAttribution = null,
    limit = 100,
  } = {}) {
    const { state } = readHistoryState(resolvedFilePath);
    const mId = memberId ? normalizeId(memberId) : null;
    const mod = model ? normalizeId(model) : null;
    const rl = role ? normalizeRole(role) : null;
    const blk = blockType ? normalizeBlockType(blockType) : null;
    const out = outcome ? normalizeOutcome({ outcome }) : null;
    const fa = failureAttribution ? normalizeFailureCategory(failureAttribution) : null;

    const matched = state.records.filter((r) => (
      (!mId || r.memberId === mId)
      && (!mod || r.model === mod)
      && (!rl || r.role === rl)
      && (!blk || r.blockType === blk)
      && (!out || r.outcome === out)
      && (!fa || r.failureAttribution === fa)
    ));
    if (Number.isInteger(limit) && limit >= 0) {
      return matched.slice(-limit);
    }
    return matched;
  }

  function buildSelectionReference({
    candidates = [],
    blockType = null,
    role = 'writer',
    rankingPath: overrideRankingPath = undefined,
    rankingData = null,
    minOwnSamples: overrideMinOwnSamples = undefined,
    nowTs = now(),
  } = {}) {
    const rl = normalizeRole(role);
    const blk = blockType ? normalizeBlockType(blockType) : null;
    const effThreshold = Number.isInteger(overrideMinOwnSamples) && overrideMinOwnSamples >= 1
      ? overrideMinOwnSamples
      : threshold;

    const rankingBundle = rankingData !== null && rankingData !== undefined
      ? parseLocalRankings(rankingData)
      : loadLocalRankings(overrideRankingPath !== undefined ? overrideRankingPath : defaultRankingPath);

    const { state, corrupted, error: storeError } = readHistoryState(resolvedFilePath);
    const allAggs = Object.values(state.aggregates);

    const entries = (Array.isArray(candidates) ? candidates : [])
      .filter((c) => isPlainObject(c) && normalizeId(c.memberId || c.id || c.providerId))
      .map((cand) => {
        const memberId = normalizeId(cand.memberId || cand.id || cand.providerId);
        const model = normalizeId(cand.model, memberId);
        const label = sanitizeShortText(cand.label || `${memberId}/${model}`, 64);
        const eligible = cand.eligible !== false && cand.ready !== false;

        const matchingRoleAggs = allAggs.filter((a) => (
          a.memberId === memberId
          && (a.model === model || !cand.model)
          && a.role === rl
        ));
        const overallStats = mergeAggregates(matchingRoleAggs);
        const blockStats = blk
          ? mergeAggregates(matchingRoleAggs.filter((a) => a.blockType === blk))
          : overallStats;

        const blockSufficient = Boolean(blk && blockStats.samples >= effThreshold);
        const overallSufficient = overallStats.samples >= effThreshold;
        const activeStats = blk
          ? (blockStats.samples > 0 ? blockStats : overallStats)
          : overallStats;
        const ownScope = blk
          ? (blockSufficient ? 'block' : (blockStats.samples > 0 ? 'block_early' : (overallStats.samples > 0 ? 'overall_fallback' : 'none')))
          : (overallSufficient ? 'overall' : (overallStats.samples > 0 ? 'overall_early' : 'none'));
        const ownSufficient = blk ? blockSufficient : overallSufficient;

        const localRanking = lookupLocalRanking(rankingBundle, { memberId, model, blockType: blk });
        const ownScore = computeOwnHistoryScore(activeStats, ownSufficient);
        const extScore = normalizeExternalScore(localRanking);

        let prioritySource = 'none';
        let advisoryScore = 50; // 无数据时中位兜底
        if (ownSufficient) {
          // 自家履历跑满约 5 次后优先：完全以自家履历为准，不受外部本地排名覆盖
          prioritySource = 'own_history';
          advisoryScore = ownScore;
        } else if (extScore !== null) {
          prioritySource = 'local_ranking';
          const extScaled = extScore * 0.92;
          const earlySamples = blk ? blockStats.samples : overallStats.samples;
          if (ownScore !== null && earlySamples > 0) {
            const ownWeight = (earlySamples / effThreshold) * 0.45;
            advisoryScore = roundNum(ownScore * ownWeight + extScaled * (1 - ownWeight), 2);
          } else {
            advisoryScore = roundNum(extScaled, 2);
          }
        } else if (ownScore !== null) {
          prioritySource = 'own_history_early';
          advisoryScore = ownScore;
        }

        const ownHistory = {
          samples: blk ? blockStats.samples : overallStats.samples,
          blockSamples: blockStats.samples,
          overallSamples: overallStats.samples,
          threshold: effThreshold,
          sufficient: ownSufficient,
          overallSufficient,
          scope: ownScope,
          passRate: activeStats.passRate,
          avgRounds: activeStats.avgRounds,
          avgCostCny: activeStats.avgCostCny,
          totalCostCny: activeStats.totalCostCny,
          spendByUnit: activeStats.spendByUnit,
          failureAttribution: activeStats.failureAttribution,
          falseGreenCount: activeStats.falseGreenCount,
          summary: formatOwnHistorySummary(blk ? blockStats : overallStats, {
            threshold: effThreshold,
            scope: ownScope,
            overallSamples: overallStats.samples,
          }),
        };

        return {
          memberId,
          model,
          label,
          role: rl,
          blockType: blk || 'all',
          eligible,
          prioritySource,
          priorityLabel: prioritySource === 'own_history'
            ? `自家履历优先(≥${effThreshold}次)`
            : prioritySource === 'local_ranking'
              ? `样本不足(${ownHistory.samples}/${effThreshold})，参考本地排名`
              : prioritySource === 'own_history_early'
                ? `早期自家履历(${ownHistory.samples}/${effThreshold})`
                : '冷启动(无履历与本地排名)',
          advisoryScore,
          ownHistory,
          localRanking,
        };
      });

    const recommended = entries
      .filter((e) => e.eligible)
      .slice()
      .sort((a, b) => {
        if (b.advisoryScore !== a.advisoryScore) return b.advisoryScore - a.advisoryScore;
        if (b.ownHistory.sufficient !== a.ownHistory.sufficient) return Number(b.ownHistory.sufficient) - Number(a.ownHistory.sufficient);
        return b.ownHistory.samples - a.ownHistory.samples;
      })
      .map((e, idx) => ({
        rank: idx + 1,
        memberId: e.memberId,
        model: e.model,
        prioritySource: e.prioritySource,
        advisoryScore: e.advisoryScore,
      }));

    return freezeDeep({
      schemaVersion: HISTORY_SCHEMA_VERSION,
      audience: 'leader_internal',
      userVisibleLeaderboard: false,
      advisoryOnly: true,
      role: rl,
      blockType: blk || 'all',
      minOwnSamples: effThreshold,
      generatedAt: nowTs,
      storeHealth: { corrupted, error: storeError },
      rankingMeta: {
        loaded: Boolean(rankingBundle.loaded),
        ok: Boolean(rankingBundle.ok),
        source: rankingBundle.source || null,
        updatedAt: rankingBundle.updatedAt || null,
        license: rankingBundle.license || null,
        error: rankingBundle.ok ? null : (rankingBundle.error || 'UNKNOWN'),
      },
      columns: ['ownHistory', 'localRanking'],
      recommended,
      entries,
    });
  }

  function formatSelectionReference(inputOrTable, { maxBytes = DEFAULT_MAX_SUMMARY_BYTES } = {}) {
    const table = isPlainObject(inputOrTable) && Array.isArray(inputOrTable.entries) && inputOrTable.audience === 'leader_internal'
      ? inputOrTable
      : buildSelectionReference(inputOrTable || {});
    if (!table.entries.length) return '';

    const blockLabel = table.blockType && table.blockType !== 'all' ? ` · 块类:${table.blockType}` : '';
    const rankingHeader = table.rankingMeta.loaded
      ? `本地排名:${table.rankingMeta.source}${table.rankingMeta.updatedAt ? `(${table.rankingMeta.updatedAt})` : ''}`
      : '本地排名:未加载';

    const lines = [
      `【成员选人参考（仅负责人内部选人用，非用户榜单；自家履历满${table.minOwnSamples}次后优先${blockLabel}｜${rankingHeader}）】`,
      '成员/模型 | 自家履历列 | 本地排名列 | 参考口径',
    ];
    for (const e of table.entries) {
      const statusTag = e.eligible ? '' : '[不可用]';
      lines.push(
        `- ${e.memberId}/${e.model}${statusTag} | ${e.ownHistory.summary} | ${e.localRanking.summary} | ${e.priorityLabel}`
      );
    }
    return truncateUtf8ByBytes(lines.join('\n'), maxBytes);
  }

  return {
    filePath: resolvedFilePath,
    defaultRankingPath,
    minOwnSamples: threshold,
    recordBlockOutcome,
    getMemberSummary,
    listRecords,
    buildSelectionReference,
    formatSelectionReference,
  };
}

/**
 * 供 project/run.js（A3 接线）单行调用的便捷适配函数：
 * 自动兼容 feature-run 任务结果、旧 recordMemberTrackRecord 形态及通用块结果。
 */
function recordFromRunOutcome(store, payload = {}) {
  if (!store || typeof store.recordBlockOutcome !== 'function' || !isPlainObject(payload)) {
    return { ok: false, error: 'INVALID_STORE_OR_PAYLOAD' };
  }
  return store.recordBlockOutcome(payload);
}

module.exports = {
  HISTORY_SCHEMA_VERSION,
  OWN_HISTORY_PRIORITY_THRESHOLD,
  DEFAULT_MAX_RECORDS,
  MAX_RANKING_FILE_BYTES,
  FAILURE_CATEGORIES,
  FAILURE_CATEGORY_LABELS,
  OUTCOME_VALUES,
  ROLE_VALUES,
  normalizeBlockType,
  inferBlockType,
  normalizeFailureCategory,
  classifyFailureAttribution,
  normalizeCost,
  parseLocalRankings,
  loadLocalRankings,
  lookupLocalRanking,
  openMemberHistoryStore,
  recordFromRunOutcome,
};
