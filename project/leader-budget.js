'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { canonicalize } = require('./member-events');
const { freezeAutonomyCard } = require('./autonomy-events');
const { buildQuotaReferenceView } = require('../providers/quota');
const { resolveModelVendorPolicy, listMemberModelDescriptors } = require('../workers');

const PRICING_REVISION = 1;

// Native per-channel pricing bounds used for pre-dispatch reservation and settlement fallback.
// Monetary rates are expressed in the channel's smallest integer unit per 1M tokens (e.g. cny_fen).
const DEFAULT_PRICING_TABLE = Object.freeze({
  'openai:codex-cli': Object.freeze({
    billingMode: 'subscription', paid: false, unit: 'calls',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 16000,
  }),
  'deepseek:deepseek-v4-pro': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 200, outputPer1M: 800, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'deepseek:deepseek-flash': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 100, outputPer1M: 200, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'kimi:kimi-k3.1-pro': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 400, outputPer1M: 1600, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 16000,
  }),
  'doubao:doubao-seed-2-1-pro-260915': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 80, outputPer1M: 200, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'gemini:gemini-3.8-flash': Object.freeze({
    billingMode: 'free_tier_or_api', paid: false, unit: 'calls',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'qoder:Qwen4-Max': Object.freeze({
    billingMode: 'subscription_or_credits', paid: false, unit: 'credits',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'zhipu:glm-4.7-flash': Object.freeze({
    billingMode: 'free', paid: false, unit: 'cny_fen',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'zhipu:glm-4-flash-250414': Object.freeze({
    billingMode: 'free', paid: false, unit: 'cny_fen',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'zhipu:glm-z1-flash': Object.freeze({
    billingMode: 'free', paid: false, unit: 'cny_fen',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'zhipu:glm-4.7-flashx': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 50, outputPer1M: 300, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'zhipu:glm-4.5-air': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 80, outputPer1M: 600, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'zhipu:glm-4.7': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 400, outputPer1M: 1600, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'zhipu:glm-5': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 600, outputPer1M: 2200, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'zhipu:glm-5.3': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 800, outputPer1M: 2800, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'codebuddy:hy4flash-free': Object.freeze({
    billingMode: 'credits', paid: false, unit: 'credits',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'codebuddy:*': Object.freeze({
    billingMode: 'credits', paid: true, unit: 'credits',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 1, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'kiro:claude-sonnet-4.5': Object.freeze({
    billingMode: 'credits', paid: true, unit: 'credits',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 2, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'copilot:auto': Object.freeze({
    billingMode: 'subscription', paid: false, unit: 'calls',
    inputPer1M: 0, outputPer1M: 0, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
});

// Cold-start B-layer baselines (programmatic evaluation metrics only; used solely for leader dispatch reference).
const COLD_START_BASELINES = Object.freeze({
  'openai:codex-cli': Object.freeze({ reviewAccuracy: null, leaderPassRate: 0.9, avgLatencyMs: 39000, longDiffOk: true, notes: '负责人/写手主力' }),
  'kimi:kimi-k3.1-pro': Object.freeze({ reviewAccuracy: 1.0, leaderPassRate: null, avgLatencyMs: 7300, longDiffOk: true, notes: '复核首选，长 diff 稳定' }),
  'qoder:Qwen4-Max': Object.freeze({ reviewAccuracy: 1.0, leaderPassRate: null, avgLatencyMs: 8200, longDiffOk: true, notes: '复核第二，建议具体' }),
  'doubao:doubao-seed-2-1-pro-260915': Object.freeze({ reviewAccuracy: 1.0, leaderPassRate: null, avgLatencyMs: 4300, longDiffOk: true, notes: '复核第三，速度最快' }),
  'deepseek:deepseek-v4-pro': Object.freeze({ reviewAccuracy: 0.83, leaderPassRate: 0.7, avgLatencyMs: 21000, longDiffOk: false, notes: '备用负责人，长 diff 易超时' }),
  'codebuddy:hy4std': Object.freeze({ reviewAccuracy: 0.83, leaderPassRate: null, avgLatencyMs: 41000, longDiffOk: false, notes: '输出较长，适合中小 diff' }),
  'zhipu:glm-4.7-flash': Object.freeze({ reviewAccuracy: 0.5, leaderPassRate: null, avgLatencyMs: 60000, longDiffOk: false, notes: '免费并发低，池底备选' }),
  'gemini:gemini-3.8-flash': Object.freeze({ reviewAccuracy: 1.0, leaderPassRate: null, avgLatencyMs: 10500, longDiffOk: true, notes: '候补模型' }),
});

const DEFAULT_FALLBACK_INPUT_TOKENS = 8000;
const inProcessLocks = new Map();

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hashRef(kind, payload) {
  return {
    kind,
    sha256: createHash('sha256').update(canonicalize(payload)).digest('hex'),
  };
}

function freezeDeep(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch (_) {}
}

function ensureSpaceSubdir(dataDir, spaceId, subdir) {
  const root = fs.realpathSync(dataDir);
  const spacesDir = path.join(root, 'spaces');
  const spaceDir = path.join(spacesDir, spaceId);
  const targetDir = path.join(spaceDir, subdir);
  ensurePrivateDir(spacesDir);
  ensurePrivateDir(spaceDir);
  ensurePrivateDir(targetDir);
  return targetDir;
}

function syncDir(dirPath) {
  try {
    const fd = fs.openSync(dirPath, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {}
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmp = `${filePath}.pending-${process.pid}-${randomUUID()}`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (_) {}
  syncDir(dir);
}

function readJsonOrNull(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function withLedgerLock(lockKey, lockFilePath, fn) {
  const prev = inProcessLocks.get(lockKey) || Promise.resolve();
  let releaseQueue;
  const current = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  inProcessLocks.set(lockKey, current);
  await prev;

  let lockFd = null;
  const deadline = Date.now() + 5000;
  try {
    while (lockFd === null) {
      try {
        lockFd = fs.openSync(lockFilePath, 'wx', 0o600);
      } catch (err) {
        if (err && err.code === 'EEXIST' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
          continue;
        }
        throw err;
      }
    }
    return await fn();
  } finally {
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch (_) {}
      try { fs.unlinkSync(lockFilePath); } catch (_) {}
    }
    releaseQueue();
    if (inProcessLocks.get(lockKey) === current) {
      inProcessLocks.delete(lockKey);
    }
  }
}

function lookupPricing(provider, model, pricingTable = DEFAULT_PRICING_TABLE) {
  const table = pricingTable && typeof pricingTable === 'object' ? pricingTable : DEFAULT_PRICING_TABLE;
  const exact = table[`${provider}:${model}`];
  if (exact) return exact;
  const wildcard = table[`${provider}:*`];
  if (wildcard) return wildcard;
  const fallback = DEFAULT_PRICING_TABLE[`${provider}:${model}`] || DEFAULT_PRICING_TABLE[`${provider}:*`];
  if (fallback) return fallback;
  return {
    billingMode: 'unknown',
    paid: true,
    unit: 'cny_fen',
    inputPer1M: 0,
    outputPer1M: 0,
    perCallAmount: 0,
    enforceableCap: false,
    defaultMaxOutputTokens: 8000,
  };
}

function estimateCallCostBound({
  provider,
  model,
  maxInputTokens = DEFAULT_FALLBACK_INPUT_TOKENS,
  maxOutputTokens = null,
  maxTurns = 1,
  channelHardLimit = null,
  pricingTable = DEFAULT_PRICING_TABLE,
} = {}) {
  const entry = lookupPricing(provider, model, pricingTable);
  const hasChannelHardLimit = Number.isSafeInteger(channelHardLimit) && channelHardLimit >= 0;

  if (entry.paid && !entry.enforceableCap) {
    if (!hasChannelHardLimit) {
      return {
        ok: false,
        error: 'UNBOUNDED_COST_CHANNEL',
        enforceable: false,
        paid: true,
        unit: entry.unit,
        detail: `${provider}:${model} 无法约束单次花费上界且无渠道侧硬限额，不可进自动候选。`,
      };
    }
    return {
      ok: true,
      enforceable: true,
      paid: true,
      unit: entry.unit,
      upperBoundAmount: channelHardLimit,
      pricingRevision: PRICING_REVISION,
    };
  }

  if (!entry.paid) {
    return {
      ok: true,
      enforceable: true,
      paid: false,
      unit: entry.unit,
      upperBoundAmount: 0,
      pricingRevision: PRICING_REVISION,
    };
  }

  const turns = Number.isSafeInteger(maxTurns) && maxTurns > 0 ? maxTurns : 1;
  const inTok = typeof maxInputTokens === 'number' && Number.isFinite(maxInputTokens) && maxInputTokens >= 0
    ? maxInputTokens
    : DEFAULT_FALLBACK_INPUT_TOKENS;
  const outTok = typeof maxOutputTokens === 'number' && Number.isFinite(maxOutputTokens) && maxOutputTokens >= 0
    ? maxOutputTokens
    : (entry.defaultMaxOutputTokens || 8000);

  const tokenBound = ((inTok * (entry.inputPer1M || 0)) + (outTok * (entry.outputPer1M || 0))) / 1_000_000;
  const rawBound = Math.ceil((tokenBound + (entry.perCallAmount || 0)) * turns);
  const bounded = hasChannelHardLimit ? Math.min(rawBound, channelHardLimit) : rawBound;

  if (!Number.isSafeInteger(bounded) || bounded < 0) {
    return { ok: false, error: 'UNBOUNDED_COST_CHANNEL', enforceable: false, paid: true, unit: entry.unit };
  }
  return {
    ok: true,
    enforceable: true,
    paid: true,
    unit: entry.unit,
    upperBoundAmount: bounded,
    pricingRevision: PRICING_REVISION,
  };
}

function computeActualSpend({
  provider,
  model,
  inputTokens = null,
  outputTokens = null,
  reportedAmount = null,
  reportedUnit = null,
  pricingTable = DEFAULT_PRICING_TABLE,
} = {}) {
  const entry = lookupPricing(provider, model, pricingTable);
  const unit = reportedUnit || entry.unit;
  if (Number.isSafeInteger(reportedAmount) && reportedAmount >= 0) {
    return { amount: reportedAmount, unit, quality: 'reported' };
  }
  if (!entry.paid) {
    return { amount: 0, unit, quality: 'estimated' };
  }
  if (typeof inputTokens === 'number' && Number.isFinite(inputTokens) && inputTokens >= 0
    && typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens >= 0) {
    const raw = ((inputTokens * (entry.inputPer1M || 0)) + (outputTokens * (entry.outputPer1M || 0))) / 1_000_000
      + (entry.perCallAmount || 0);
    return { amount: Math.ceil(raw), unit, quality: 'estimated' };
  }
  return { amount: null, unit, quality: 'unknown' };
}

function normalizeSpendList(items = []) {
  const map = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.unit !== 'string' || !item.unit) continue;
    const prev = map.get(item.unit) ?? 0;
    if (item.amount === null) {
      map.set(item.unit, null);
    } else if (Number.isSafeInteger(item.amount) && item.amount >= 0) {
      map.set(item.unit, prev === null ? null : prev + item.amount);
    }
  }
  return [...map.entries()].map(([unit, amount]) => ({ unit, amount }));
}

function buildCardBudget({
  estimatedCalls = null,
  estimatedSpend = [],
  maxCalls = 0,
  maxSpend = [],
  acceptanceReserve = { calls: 0, spend: [] },
  estimateRevision = PRICING_REVISION,
  draftingUsed = { calls: 0, spend: [] },
} = {}) {
  return {
    estimatedCalls: estimatedCalls === null ? null : Math.max(0, Math.floor(estimatedCalls)),
    estimatedSpend: normalizeSpendList(estimatedSpend),
    maxCalls: Math.max(0, Math.floor(maxCalls)),
    maxSpend: normalizeSpendList(maxSpend),
    acceptanceReserve: {
      calls: Math.max(0, Math.floor(acceptanceReserve?.calls || 0)),
      spend: normalizeSpendList(acceptanceReserve?.spend || []),
    },
    estimateRevision,
    draftingUsed: {
      calls: Math.max(0, Math.floor(draftingUsed?.calls || 0)),
      spend: normalizeSpendList(draftingUsed?.spend || []),
    },
  };
}

function checkPaidAuthorization({
  provider,
  model,
  family,
  strength = 'default',
  purpose,
  unit,
  upperBoundAmount = 0,
  paid = true,
  paidGrants = [],
  usedByGrantIndex = new Map(),
} = {}) {
  if (!paid) {
    return { ok: true, paid: false, grantIndex: -1 };
  }
  const grants = Array.isArray(paidGrants) ? paidGrants : [];
  let sawMatchingGrant = false;
  for (let i = 0; i < grants.length; i++) {
    const g = grants[i];
    if (!g || typeof g !== 'object') continue;
    if (g.provider !== provider || g.model !== model || g.family !== family
      || g.strength !== strength || g.purpose !== purpose || g.unit !== unit) {
      continue;
    }
    sawMatchingGrant = true;
    const alreadyUsed = usedByGrantIndex.get(i) ?? 0;
    if (alreadyUsed + upperBoundAmount <= g.maxSpend) {
      return { ok: true, paid: true, grantIndex: i };
    }
  }
  if (sawMatchingGrant) {
    return {
      ok: false,
      error: 'PAID_GRANT_EXCEEDED',
      detail: `${provider}:${model} 超出确认卡批准的专项付费额度。`,
    };
  }
  return {
    ok: false,
    error: 'PAID_MODEL_UNAUTHORIZED',
    detail: `未经确认卡授权的付费模型 ${provider}:${model}（用途 ${purpose}）不可调用。`,
  };
}

function authorizeDraftingCall({
  provider,
  model,
  family,
  strength = 'default',
  maxInputTokens = DEFAULT_FALLBACK_INPUT_TOKENS,
  maxOutputTokens = 4096,
  channelHardLimit = null,
  paidGrants = [],
  draftingBudget = null,
  pricingTable = DEFAULT_PRICING_TABLE,
} = {}) {
  const bound = estimateCallCostBound({
    provider,
    model,
    strength,
    maxInputTokens,
    maxOutputTokens,
    maxTurns: 1,
    channelHardLimit,
    pricingTable,
  });
  if (!bound.ok) return bound;

  if (draftingBudget && Number.isSafeInteger(draftingBudget.maxCalls)) {
    const usedCalls = Number.isSafeInteger(draftingBudget.callsUsed) ? draftingBudget.callsUsed : 0;
    if (usedCalls + 1 > draftingBudget.maxCalls) {
      return { ok: false, error: 'CALL_BUDGET_EXCEEDED', detail: '只读起草调用次数已达上限。' };
    }
  }

  if (!bound.paid) {
    return { ok: true, paid: false, unit: bound.unit, upperBoundAmount: 0, grantIndex: -1 };
  }

  const usedSpend = Number.isSafeInteger(draftingBudget?.spendUsedByUnit?.[bound.unit])
    ? draftingBudget.spendUsedByUnit[bound.unit]
    : 0;
  const usedByGrantIndex = new Map(
    (Array.isArray(paidGrants) ? paidGrants : []).map((g, i) => [
      i,
      Number.isSafeInteger(draftingBudget?.spendUsedByUnit?.[g?.unit])
        ? draftingBudget.spendUsedByUnit[g.unit]
        : 0,
    ])
  );
  const auth = checkPaidAuthorization({
    provider,
    model,
    family,
    strength,
    purpose: 'drafting',
    unit: bound.unit,
    upperBoundAmount: bound.upperBoundAmount,
    paid: true,
    paidGrants,
    usedByGrantIndex,
  });
  if (!auth.ok) {
    return {
      ok: false,
      error: auth.error === 'PAID_GRANT_EXCEEDED' ? 'SPEND_BUDGET_EXCEEDED' : 'PAID_DRAFTING_UNAUTHORIZED',
      detail: '未经确认卡授权的付费模型禁止用于起草/规划。',
    };
  }

  if (draftingBudget && isPlainObject(draftingBudget.maxSpendByUnit)) {
    const limit = draftingBudget.maxSpendByUnit[bound.unit];
    if (!Number.isSafeInteger(limit)) {
      return { ok: false, error: 'UNDECLARED_SPEND_UNIT', detail: `起草卡未声明计费单位 ${bound.unit}。` };
    }
    if (usedSpend + bound.upperBoundAmount > limit) {
      return { ok: false, error: 'SPEND_BUDGET_EXCEEDED', detail: `只读起草 ${bound.unit} 额度不足。` };
    }
  }

  return {
    ok: true,
    paid: true,
    unit: bound.unit,
    upperBoundAmount: bound.upperBoundAmount,
    grantIndex: auth.grantIndex,
  };
}

function summarizeLedgerState(state, card) {
  const maxSpendMap = new Map((card.budget.maxSpend || []).map((s) => [s.unit, s.amount]));
  const reserveSpendMap = new Map((card.budget.acceptanceReserve.spend || []).map((s) => [s.unit, s.amount]));
  const draftingSpendMap = new Map((card.budget.draftingUsed.spend || []).map((s) => [s.unit, s.amount]));

  let callsUsed = 0;
  let callsInFlight = 0;
  let acceptanceCallsConsumed = 0;
  let unknownSpendCount = 0;
  const spendTotalsByUnit = {};
  const inFlightSpendByUnit = {};
  const unknownHeldByUnit = {};
  const acceptanceSpendConsumedByUnit = {};
  const usedByGrantIndex = new Map();

  for (const unit of maxSpendMap.keys()) {
    spendTotalsByUnit[unit] = draftingSpendMap.get(unit) ?? 0;
    inFlightSpendByUnit[unit] = 0;
    unknownHeldByUnit[unit] = 0;
    acceptanceSpendConsumedByUnit[unit] = 0;
  }

  for (const r of Object.values(state.reservations || {})) {
    if (!r || r.status === 'aborted_unsent') continue;
    if (r.status === 'reserved' || r.status === 'intended') {
      callsInFlight += 1;
      inFlightSpendByUnit[r.unit] = (inFlightSpendByUnit[r.unit] ?? 0) + r.upperBoundAmount;
      if (r.isAcceptance) {
        acceptanceCallsConsumed += 1;
        acceptanceSpendConsumedByUnit[r.unit] = (acceptanceSpendConsumedByUnit[r.unit] ?? 0) + r.upperBoundAmount;
      }
      if (Number.isSafeInteger(r.grantIndex) && r.grantIndex >= 0) {
        usedByGrantIndex.set(r.grantIndex, (usedByGrantIndex.get(r.grantIndex) ?? 0) + r.upperBoundAmount);
      }
    } else if (r.status === 'settled') {
      callsUsed += 1;
      const effective = r.settledQuality === 'unknown' ? r.upperBoundAmount : r.settledAmount;
      if (r.settledQuality === 'unknown') {
        unknownSpendCount += 1;
        unknownHeldByUnit[r.unit] = (unknownHeldByUnit[r.unit] ?? 0) + r.upperBoundAmount;
      } else {
        spendTotalsByUnit[r.unit] = (spendTotalsByUnit[r.unit] ?? 0) + r.settledAmount;
      }
      if (r.isAcceptance) {
        acceptanceCallsConsumed += 1;
        acceptanceSpendConsumedByUnit[r.unit] = (acceptanceSpendConsumedByUnit[r.unit] ?? 0) + effective;
      }
      if (Number.isSafeInteger(r.grantIndex) && r.grantIndex >= 0) {
        usedByGrantIndex.set(r.grantIndex, (usedByGrantIndex.get(r.grantIndex) ?? 0) + effective);
      }
    }
  }

  const callsDrafted = card.budget.draftingUsed.calls || 0;
  const callsReservedAndUsed = callsDrafted + callsUsed + callsInFlight;
  const remainingAcceptanceCalls = Math.max(0, (card.budget.acceptanceReserve.calls || 0) - acceptanceCallsConsumed);
  const callsRemainingForWork = Math.max(0, card.budget.maxCalls - callsReservedAndUsed - remainingAcceptanceCalls);
  const callsRemainingTotal = Math.max(0, card.budget.maxCalls - callsReservedAndUsed);

  const remainingSpendByUnit = {};
  for (const [unit, limit] of maxSpendMap.entries()) {
    const usedAndHeld = (spendTotalsByUnit[unit] ?? 0) + (unknownHeldByUnit[unit] ?? 0) + (inFlightSpendByUnit[unit] ?? 0);
    const remainingReserve = Math.max(0, (reserveSpendMap.get(unit) ?? 0) - (acceptanceSpendConsumedByUnit[unit] ?? 0));
    remainingSpendByUnit[unit] = {
      limit,
      settledReportedOrEstimated: spendTotalsByUnit[unit] ?? 0,
      unknownHeld: unknownHeldByUnit[unit] ?? 0,
      inFlight: inFlightSpendByUnit[unit] ?? 0,
      remainingAcceptanceReserve: remainingReserve,
      availableForWork: Math.max(0, limit - usedAndHeld - remainingReserve),
      availableTotal: Math.max(0, limit - usedAndHeld),
    };
  }

  return {
    maxSpendMap,
    reserveSpendMap,
    usedByGrantIndex,
    callsDrafted,
    callsUsed,
    callsInFlight,
    callsReservedAndUsed,
    acceptanceCallsConsumed,
    remainingAcceptanceCalls,
    callsRemainingForWork,
    callsRemainingTotal,
    acceptanceSpendConsumedByUnit,
    unknownSpendCount,
    unknownHeldByUnit,
    spendTotalsByUnit,
    inFlightSpendByUnit,
    remainingSpendByUnit,
    localTests: (state.localTests || []).map((t) => ({ ...t })),
  };
}

/**
 * Opens a durable, concurrency-safe budget ledger for a single run.
 * Synchronizes cross-window reservations via an O_EXCL file lock and records v2 events if provided.
 */
function openBudgetLedger({
  dataDir,
  spaceId,
  runId,
  bindingEpoch = 0,
  card,
  autonomyStore = null,
  spendHistoryStore = null,
  now = Date.now,
} = {}) {
  if (typeof dataDir !== 'string' || !spaceId || !runId || !card || card.cardVersion !== 2) {
    throw Object.assign(new Error('INVALID_LEDGER_OPTIONS'), { code: 'INVALID_LEDGER_OPTIONS' });
  }
  const safeRunId = String(runId).replace(/[^A-Za-z0-9_.-]/g, '_');
  const budgetsDir = ensureSpaceSubdir(dataDir, spaceId, 'budgets');
  const ledgerPath = path.join(budgetsDir, `${safeRunId}.json`);
  const lockFilePath = path.join(budgetsDir, `${safeRunId}.lock`);
  const lockKey = ledgerPath;
  const runScope = { spaceId, bindingEpoch, runId, round: null, taskId: null, attempt: null };

  function loadOrInitState() {
    const existing = readJsonOrNull(ledgerPath);
    if (existing && existing.schemaVersion === 1 && existing.runId === runId) {
      return existing;
    }
    return {
      schemaVersion: 1,
      spaceId,
      runId,
      bindingEpoch,
      cardId: card.cardId,
      reservations: {},
      localTests: [],
      updatedAt: now(),
    };
  }

  function saveState(state) {
    state.updatedAt = now();
    writeJsonAtomic(ledgerPath, state);
  }

  async function reserve(request) {
    if (!isPlainObject(request) || typeof request.reservationId !== 'string' || !request.reservationId.trim()) {
      return { ok: false, error: 'INVALID_RESERVATION' };
    }
    const {
      reservationId,
      purpose = 'work',
      provider,
      model,
      family = provider,
      strength = 'default',
      unit,
      upperBoundAmount,
      paid = false,
      isAcceptance = false,
      round = null,
    } = request;

    if (!provider || !model || typeof unit !== 'string' || !Number.isSafeInteger(upperBoundAmount) || upperBoundAmount < 0) {
      return { ok: false, error: 'INVALID_RESERVATION' };
    }

    const digestPayload = {
      reservationId, purpose, provider, model, family, strength, unit, upperBoundAmount,
      paid: Boolean(paid), isAcceptance: Boolean(isAcceptance),
    };
    const digest = hashRef('reservation', digestPayload).sha256;

    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      const prev = state.reservations[reservationId];
      if (prev) {
        if (prev.digest !== digest) {
          return { ok: false, error: 'RESERVATION_CONFLICT', detail: `预留键 ${reservationId} 内容冲突。` };
        }
        return { ok: true, repeated: true, reservation: structuredClone(prev) };
      }

      const summary = summarizeLedgerState(state, card);

      // 1) Call count inequality (acceptanceReserve calls are drawn once without double-counting)
      const nextAcceptanceCalls = summary.acceptanceCallsConsumed + (isAcceptance ? 1 : 0);
      const remAcceptanceCalls = Math.max(0, (card.budget.acceptanceReserve.calls || 0) - nextAcceptanceCalls);
      if (summary.callsReservedAndUsed + 1 + remAcceptanceCalls > card.budget.maxCalls) {
        return { ok: false, error: 'CALL_BUDGET_EXCEEDED', detail: '已达到确认卡总调用次数上限（需保留必需验收次数）。' };
      }

      // 2) Per-native-unit spend inequality (cross-unit conversion is strictly forbidden)
      if (!summary.maxSpendMap.has(unit)) {
        return { ok: false, error: 'UNDECLARED_SPEND_UNIT', detail: `确认卡未声明计费单位 ${unit}。` };
      }
      const unitLimit = summary.maxSpendMap.get(unit);
      const currentUnitUsedAndHeld = (summary.spendTotalsByUnit[unit] ?? 0)
        + (summary.unknownHeldByUnit[unit] ?? 0)
        + (summary.inFlightSpendByUnit[unit] ?? 0);
      const nextAccSpend = (summary.acceptanceSpendConsumedByUnit[unit] ?? 0) + (isAcceptance ? upperBoundAmount : 0);
      const remAccSpend = Math.max(0, (summary.reserveSpendMap.get(unit) ?? 0) - nextAccSpend);
      if (currentUnitUsedAndHeld + upperBoundAmount + remAccSpend > unitLimit) {
        return { ok: false, error: 'SPEND_BUDGET_EXCEEDED', detail: `单位 ${unit} 费用超出确认卡硬上限。` };
      }

      // 3) Paid authorization grant check
      const auth = checkPaidAuthorization({
        provider,
        model,
        family,
        strength,
        purpose,
        unit,
        upperBoundAmount,
        paid: Boolean(paid),
        paidGrants: card.paidGrants,
        usedByGrantIndex: summary.usedByGrantIndex,
      });
      if (!auth.ok) return auth;

      let reservedEventId = null;
      if (autonomyStore) {
        const receipt = autonomyStore.appendInternal({
          action: 'usage.reserved',
          scope: runScope,
          causationId: null,
          host: {
            reservationId,
            purpose,
            reservationRef: hashRef('usage-reservation', digestPayload),
          },
        });
        reservedEventId = receipt.eventId;
      }

      const record = {
        reservationId,
        digest,
        status: 'reserved',
        purpose,
        provider,
        model,
        family,
        strength,
        unit,
        upperBoundAmount,
        paid: Boolean(paid),
        isAcceptance: Boolean(isAcceptance),
        grantIndex: auth.grantIndex,
        round,
        reservedEventId,
        effectId: null,
        intendedEventId: null,
        doNotResend: false,
        callId: null,
        outcome: null,
        settledAmount: null,
        settledQuality: null,
        released: 0,
        createdAt: now(),
        updatedAt: now(),
      };
      state.reservations[reservationId] = record;
      saveState(state);
      return { ok: true, repeated: false, reservation: structuredClone(record) };
    });
  }

  async function markIntended(reservationId, { effectId = randomUUID(), round = null } = {}) {
    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      const rec = state.reservations[reservationId];
      if (!rec) return { ok: false, error: 'RESERVATION_NOT_FOUND' };
      if (rec.status === 'intended' && rec.effectId === effectId) {
        return { ok: true, repeated: true, reservation: structuredClone(rec) };
      }
      if (rec.status !== 'reserved') {
        return { ok: false, error: 'INVALID_RESERVATION_STATE' };
      }

      const targetRound = round !== null ? round : rec.round;
      const scope = targetRound !== null ? { ...runScope, round: targetRound } : runScope;
      let intendedEventId = null;
      if (autonomyStore) {
        const receipt = autonomyStore.appendInternal({
          action: 'effect.intended',
          scope,
          causationId: rec.reservedEventId || null,
          host: {
            effectId,
            kind: 'model_call',
            subjectRef: hashRef('effect-subject', { reservationId, provider: rec.provider, model: rec.model }),
          },
        });
        intendedEventId = receipt.eventId;
      }

      rec.status = 'intended';
      rec.effectId = effectId;
      rec.round = targetRound;
      rec.intendedEventId = intendedEventId;
      rec.updatedAt = now();
      saveState(state);
      return { ok: true, repeated: false, reservation: structuredClone(rec) };
    });
  }

  async function abortUnsent(reservationId, { reason = 'unsent_abort' } = {}) {
    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      const rec = state.reservations[reservationId];
      if (!rec) return { ok: false, error: 'RESERVATION_NOT_FOUND' };
      if (rec.status === 'aborted_unsent') {
        return { ok: true, repeated: true, released: rec.upperBoundAmount };
      }
      if (rec.status === 'intended') {
        return { ok: false, error: 'SEND_STATE_AMBIGUOUS', detail: '外调意图已记录，不可当作未发送释放。' };
      }
      if (rec.status !== 'reserved') {
        return { ok: false, error: 'INVALID_RESERVATION_STATE' };
      }
      rec.status = 'aborted_unsent';
      rec.outcome = reason;
      rec.released = rec.upperBoundAmount;
      rec.updatedAt = now();
      saveState(state);
      return { ok: true, repeated: false, released: rec.upperBoundAmount };
    });
  }

  async function settle(reservationId, {
    callId = null,
    outcome = 'ok',
    amount = null,
    unit = null,
    quality = null,
    inputTokens = null,
    outputTokens = null,
    durationMs = 0,
    taskType = null,
  } = {}) {
    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      const rec = state.reservations[reservationId];
      if (!rec) return { ok: false, error: 'RESERVATION_NOT_FOUND' };
      if (rec.status === 'settled') {
        return {
          ok: true,
          repeated: true,
          reservationId,
          callId: rec.callId,
          amount: rec.settledAmount,
          unit: rec.unit,
          quality: rec.settledQuality,
          released: rec.released,
        };
      }
      if (rec.status !== 'reserved' && rec.status !== 'intended') {
        return { ok: false, error: 'INVALID_RESERVATION_STATE' };
      }

      const settledUnit = unit || rec.unit;
      const isUnknown = amount === null || amount === undefined || callId === null || quality === 'unknown';
      let settledAmount = null;
      let settledQuality = 'unknown';
      let released = 0;

      if (!isUnknown) {
        if (!Number.isSafeInteger(amount) || amount < 0) {
          return { ok: false, error: 'INVALID_SETTLEMENT_AMOUNT' };
        }
        settledAmount = amount;
        settledQuality = quality === 'reported' ? 'reported' : 'estimated';
        released = Math.max(0, rec.upperBoundAmount - settledAmount);
      }

      if (autonomyStore) {
        if (rec.effectId) {
          const effectScope = rec.round !== null ? { ...runScope, round: rec.round } : runScope;
          autonomyStore.appendInternal({
            action: 'effect.resolved',
            scope: effectScope,
            causationId: rec.intendedEventId || null,
            host: {
              effectId: rec.effectId,
              outcome: String(outcome || 'ok'),
              evidenceRef: hashRef('effect-evidence', {
                reservationId, callId, outcome, settledAmount, settledQuality,
              }),
            },
          });
        }
        autonomyStore.appendInternal({
          action: 'usage.settled',
          scope: runScope,
          causationId: rec.reservedEventId || null,
          host: {
            reservationId,
            callId: callId ?? null,
            amount: settledAmount,
            unit: settledUnit,
            quality: settledQuality,
            released,
          },
        });
      }

      rec.status = 'settled';
      rec.callId = callId ?? null;
      rec.outcome = String(outcome || 'ok');
      rec.settledAmount = settledAmount;
      rec.settledQuality = settledQuality;
      rec.released = released;
      rec.durationMs = typeof durationMs === 'number' && Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
      rec.updatedAt = now();
      saveState(state);

      if (spendHistoryStore && typeof spendHistoryStore.recordSettledSpend === 'function') {
        spendHistoryStore.recordSettledSpend({
          taskType: taskType || rec.purpose,
          provider: rec.provider,
          model: rec.model,
          strength: rec.strength,
          unit: settledUnit,
          amount: settledAmount,
          quality: settledQuality,
          calls: 1,
          inputTokens,
          outputTokens,
        });
      }

      return {
        ok: true,
        repeated: false,
        reservationId,
        callId: rec.callId,
        amount: settledAmount,
        unit: settledUnit,
        quality: settledQuality,
        released,
      };
    });
  }

  function recordLocalTest({ testId, durationMs = 0, passed = false } = {}) {
    const state = loadOrInitState();
    state.localTests.push({
      testId: String(testId || randomUUID()),
      durationMs: Math.max(0, Number(durationMs) || 0),
      passed: Boolean(passed),
      modelCalls: 0,
      recordedAt: now(),
    });
    saveState(state);
    return { ok: true, localTestsCount: state.localTests.length };
  }

  function reconcileOnRestart() {
    const state = loadOrInitState();
    let changed = false;
    const inFlightIntended = [];
    for (const rec of Object.values(state.reservations || {})) {
      if (rec && rec.status === 'intended') {
        if (!rec.doNotResend) {
          rec.doNotResend = true;
          rec.updatedAt = now();
          changed = true;
        }
        inFlightIntended.push(structuredClone(rec));
      }
    }
    if (changed) saveState(state);
    const summary = summarizeLedgerState(state, card);
    return {
      inFlightIntended,
      callsReservedAndUsed: summary.callsReservedAndUsed,
      unknownHeldByUnit: summary.unknownHeldByUnit,
    };
  }

  function getSnapshot() {
    const state = loadOrInitState();
    const summary = summarizeLedgerState(state, card);
    return {
      runId,
      spaceId,
      cardId: card.cardId,
      maxCalls: card.budget.maxCalls,
      callsDrafted: summary.callsDrafted,
      callsUsed: summary.callsUsed,
      callsInFlight: summary.callsInFlight,
      callsReservedAndUsed: summary.callsReservedAndUsed,
      callsRemainingForWork: summary.callsRemainingForWork,
      callsRemainingTotal: summary.callsRemainingTotal,
      unknownSpendCount: summary.unknownSpendCount,
      unknownHeldByUnit: summary.unknownHeldByUnit,
      spendTotalsByUnit: summary.spendTotalsByUnit,
      inFlightSpendByUnit: summary.inFlightSpendByUnit,
      remainingSpendByUnit: summary.remainingSpendByUnit,
      localTests: summary.localTests,
    };
  }

  return {
    reserve,
    markIntended,
    abortUnsent,
    settle,
    recordLocalTest,
    reconcileOnRestart,
    getSnapshot,
  };
}

function statsForAmounts(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted[Math.floor(sorted.length / 2)];
  const high = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.9))];
  return {
    samples: values.length,
    recent: values[values.length - 1],
    typical: mid,
    high,
  };
}

/**
 * Opens the B-layer settled spend history store (<dataDir>/autonomy-spend-history.json).
 * Distinguishes reported vs estimated vs calls-only vs unknown records; missing history returns null fields, never 0.
 */
function openSpendHistoryStore({ dataDir, now = Date.now } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) {
    throw Object.assign(new Error('INVALID_SPEND_HISTORY_OPTIONS'), { code: 'INVALID_STORE_OPTIONS' });
  }
  const root = fs.realpathSync(dataDir);
  const filePath = path.join(root, 'autonomy-spend-history.json');

  function load() {
    const data = readJsonOrNull(filePath);
    if (data && data.schemaVersion === 1 && Array.isArray(data.records)) return data;
    return { schemaVersion: 1, records: [] };
  }

  function recordSettledSpend({
    taskType = 'general',
    provider,
    model,
    strength = 'default',
    unit = null,
    amount = null,
    quality = 'unknown',
    calls = 1,
    inputTokens = null,
    outputTokens = null,
  } = {}) {
    if (!provider || !model) return { ok: false, error: 'INVALID_SPEND_RECORD' };
    const store = load();
    const entry = {
      taskType: String(taskType || 'general'),
      provider: String(provider),
      model: String(model),
      strength: String(strength || 'default'),
      unit: typeof unit === 'string' && unit ? unit : null,
      amount: Number.isSafeInteger(amount) && amount >= 0 ? amount : null,
      quality: ['reported', 'estimated', 'calls_only', 'unknown'].includes(quality) ? quality : 'unknown',
      calls: Number.isSafeInteger(calls) && calls > 0 ? calls : 1,
      inputTokens: Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? inputTokens : null,
      outputTokens: Number.isSafeInteger(outputTokens) && outputTokens >= 0 ? outputTokens : null,
      recordedAt: now(),
    };
    store.records.push(entry);
    if (store.records.length > 2000) {
      store.records = store.records.slice(-2000);
    }
    writeJsonAtomic(filePath, store);
    return { ok: true };
  }

  function summarizeSpendHistory({ taskType = null, provider, model, strength = null } = {}) {
    const store = load();
    const matched = store.records.filter((r) => {
      if (r.provider !== provider || r.model !== model) return false;
      if (taskType && r.taskType !== taskType) return false;
      if (strength && r.strength !== strength) return false;
      return true;
    });

    if (matched.length === 0) {
      return {
        hasHistory: false,
        samples: 0,
        callsOnlyCount: 0,
        unknownSpendCount: 0,
        recentCalls: null,
        typicalCalls: null,
        reported: null,
        estimated: null,
      };
    }

    const callCounts = matched.map((r) => r.calls || 1);
    const callStats = statsForAmounts(callCounts);
    const reportedByUnit = {};
    const estimatedByUnit = {};
    let callsOnlyCount = 0;
    let unknownSpendCount = 0;

    for (const r of matched) {
      if (r.quality === 'calls_only') {
        callsOnlyCount += 1;
        continue;
      }
      if (r.quality === 'unknown' || r.amount === null || !r.unit) {
        unknownSpendCount += 1;
        continue;
      }
      const bucket = r.quality === 'reported' ? reportedByUnit : estimatedByUnit;
      if (!bucket[r.unit]) bucket[r.unit] = [];
      bucket[r.unit].push(r.amount);
    }

    const buildMap = (byUnit) => {
      const entries = Object.entries(byUnit);
      if (!entries.length) return null;
      return Object.fromEntries(entries.map(([u, vals]) => [u, statsForAmounts(vals)]));
    };

    return {
      hasHistory: true,
      samples: matched.length,
      callsOnlyCount,
      unknownSpendCount,
      recentCalls: callStats ? callStats.recent : null,
      typicalCalls: callStats ? callStats.typical : null,
      reported: buildMap(reportedByUnit),
      estimated: buildMap(estimatedByUnit),
    };
  }

  return {
    recordSettledSpend,
    summarizeSpendHistory,
  };
}

/**
 * Opens the B-layer member x model programmatic track record store (<dataDir>/autonomy-track-record.json).
 * Strictly internal to leader selection (never a user-facing leaderboard).
 */
function openTrackRecordStore({ dataDir, now = Date.now } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) {
    throw Object.assign(new Error('INVALID_TRACK_RECORD_OPTIONS'), { code: 'INVALID_STORE_OPTIONS' });
  }
  const root = fs.realpathSync(dataDir);
  const filePath = path.join(root, 'autonomy-track-record.json');

  function load() {
    const data = readJsonOrNull(filePath);
    if (data && data.schemaVersion === 1 && isPlainObject(data.entries)) return data;
    return { schemaVersion: 1, entries: {} };
  }

  function recordDispatchOutcome({
    memberId,
    model,
    role = 'writer',
    taskType = 'general',
    testRan = false,
    testPassed = null,
    reviewIssueCount = null,
    falseGreen = false,
    rateLimited = false,
    timedOut = false,
  } = {}) {
    if (!memberId || !model) return { ok: false, error: 'INVALID_TRACK_OUTCOME' };
    const key = `${memberId}:${model}`;
    const store = load();
    const prev = store.entries[key] || {
      memberId,
      model,
      samples: 0,
      testRanCount: 0,
      testPassCount: 0,
      reviewSamples: 0,
      reviewIssueTotal: 0,
      falseGreenCount: 0,
      rateLimitCount: 0,
      timeoutCount: 0,
      lastRole: role,
      lastTaskType: taskType,
      updatedAt: null,
    };

    prev.samples += 1;
    if (testRan) {
      prev.testRanCount += 1;
      if (testPassed === true) prev.testPassCount += 1;
    }
    if (typeof reviewIssueCount === 'number' && Number.isFinite(reviewIssueCount) && reviewIssueCount >= 0) {
      prev.reviewSamples += 1;
      prev.reviewIssueTotal += reviewIssueCount;
    }
    if (falseGreen) prev.falseGreenCount += 1;
    if (rateLimited) prev.rateLimitCount += 1;
    if (timedOut) prev.timeoutCount += 1;
    prev.lastRole = role;
    prev.lastTaskType = taskType;
    prev.updatedAt = now();

    store.entries[key] = prev;
    writeJsonAtomic(filePath, store);
    return { ok: true, key };
  }

  function getTrackRecord(memberId, model) {
    const key = `${memberId}:${model}`;
    const store = load();
    const rec = store.entries[key] || null;
    const coldStart = COLD_START_BASELINES[key] || null;

    const live = rec && rec.samples > 0
      ? {
          samples: rec.samples,
          testRanCount: rec.testRanCount,
          testPassRate: rec.testRanCount > 0 ? Math.round((rec.testPassCount / rec.testRanCount) * 1000) / 1000 : null,
          avgReviewIssues: rec.reviewSamples > 0 ? Math.round((rec.reviewIssueTotal / rec.reviewSamples) * 100) / 100 : null,
          falseGreenCount: rec.falseGreenCount,
          rateLimitCount: rec.rateLimitCount,
          timeoutCount: rec.timeoutCount,
          updatedAt: rec.updatedAt,
        }
      : {
          samples: 0,
          testRanCount: 0,
          testPassRate: null,
          avgReviewIssues: null,
          falseGreenCount: 0,
          rateLimitCount: 0,
          timeoutCount: 0,
          updatedAt: null,
        };

    const source = live.samples > 0 && coldStart
      ? 'live_and_cold_start'
      : live.samples > 0
        ? 'live'
        : coldStart
          ? 'cold_start'
          : 'none';

    return {
      memberId,
      model,
      source,
      coldStart: coldStart ? { ...coldStart } : null,
      live,
    };
  }

  return {
    recordDispatchOutcome,
    getTrackRecord,
  };
}

function matchesPaidGrant(descriptor, strength, role, paidGrants) {
  if (!descriptor.paid) return true;
  const purpose = role === 'leader' ? 'drafting' : role === 'reviewer' ? 'review' : role;
  return (Array.isArray(paidGrants) ? paidGrants : []).some((g) => (
    g && g.provider === descriptor.memberId
    && g.model === descriptor.model
    && g.family === descriptor.vendor
    && g.strength === strength
    && g.purpose === purpose
    && g.unit === descriptor.nativeUnit
  ));
}

function scoreCandidateEntry(entry, role) {
  let score = 0;
  if (entry.trackRecord.live.samples > 0 && entry.trackRecord.live.testPassRate !== null) {
    score += entry.trackRecord.live.testPassRate * 50;
  } else if (entry.trackRecord.coldStart) {
    const base = role === 'reviewer'
      ? entry.trackRecord.coldStart.reviewAccuracy
      : entry.trackRecord.coldStart.leaderPassRate;
    if (typeof base === 'number') score += base * 40;
  }
  if (!entry.paid) score += 10;
  if (entry.quota.balanceKind === 'realtime') score += 5;
  if (entry.quota.nearResetWithSurplus) score += 5;
  score -= (entry.trackRecord.live.falseGreenCount * 15);
  score -= (entry.trackRecord.live.rateLimitCount * 5);
  score -= (entry.trackRecord.live.timeoutCount * 5);
  return score;
}

/**
 * Builds the leader's internal, advisory-only reference table over member x model combinations.
 * Filters eligibility by capability, readiness, cross-vendor policy, cooldown, and paid grants.
 */
function buildLeaderReferenceTable({
  descriptors = listMemberModelDescriptors({ includeMultiModels: false }),
  quotaSnapshot = null,
  spendHistoryStore = null,
  trackRecordStore = null,
  role = 'reviewer',
  taskType = 'review',
  readyMemberIds = null,
  writerFamily = null,
  paidGrants = [],
  nowTs = Date.now(),
  pricingTable = DEFAULT_PRICING_TABLE,
} = {}) {
  const readySet = Array.isArray(readyMemberIds) ? new Set(readyMemberIds) : null;
  const quotaRef = quotaSnapshot
    ? buildQuotaReferenceView(quotaSnapshot, { nowTs })
    : { updatedAt: nowTs, providers: {} };

  const entries = descriptors.map((desc) => {
    const policy = resolveModelVendorPolicy(desc.model, desc.vendor);
    const quota = quotaRef.providers[desc.memberId] || {
      id: desc.memberId,
      balanceKind: 'unknown',
      amount: null,
      amountMinor: null,
      currency: null,
      unit: null,
      resetAtMs: null,
      nearResetWithSurplus: false,
      suggestion: null,
      cooldownBlocked: false,
      displayBalance: '未知',
    };
    const strength = desc.defaultStrength || 'default';
    const bound = estimateCallCostBound({
      provider: desc.memberId,
      model: desc.model,
      strength,
      pricingTable,
    });
    const spendHistory = spendHistoryStore
      ? spendHistoryStore.summarizeSpendHistory({
          taskType,
          provider: desc.memberId,
          model: desc.model,
          strength,
        })
      : {
          hasHistory: false,
          samples: 0,
          callsOnlyCount: 0,
          unknownSpendCount: 0,
          recentCalls: null,
          typicalCalls: null,
          reported: null,
          estimated: null,
        };
    const trackRecord = trackRecordStore
      ? trackRecordStore.getTrackRecord(desc.memberId, desc.model)
      : {
          memberId: desc.memberId,
          model: desc.model,
          source: COLD_START_BASELINES[`${desc.memberId}:${desc.model}`] ? 'cold_start' : 'none',
          coldStart: COLD_START_BASELINES[`${desc.memberId}:${desc.model}`] || null,
          live: {
            samples: 0,
            testRanCount: 0,
            testPassRate: null,
            avgReviewIssues: null,
            falseGreenCount: 0,
            rateLimitCount: 0,
            timeoutCount: 0,
            updatedAt: null,
          },
        };

    const ineligibleReasons = [];
    if (readySet && !readySet.has(desc.memberId)) ineligibleReasons.push('NOT_READY');
    if (quota.cooldownBlocked) ineligibleReasons.push('COOLDOWN');
    if (role === 'reviewer') {
      if (!desc.capabilities.includes('review')) ineligibleReasons.push('NO_REVIEW_CAPABILITY');
      if (!policy.reviewEligible) ineligibleReasons.push('VENDOR_UNKNOWN_OR_AUTO');
      if (writerFamily && policy.vendor === writerFamily) ineligibleReasons.push('SAME_VENDOR_AS_WRITER');
    } else if (role === 'writer' && !desc.capabilities.includes('projectWrite')) {
      ineligibleReasons.push('NO_WRITE_CAPABILITY');
    }
    if (!bound.ok) ineligibleReasons.push(bound.error);
    if (desc.paid && !matchesPaidGrant(desc, strength, role, paidGrants)) {
      ineligibleReasons.push('PAID_MODEL_UNAUTHORIZED');
    }

    return {
      memberId: desc.memberId,
      label: desc.label,
      model: desc.model,
      family: policy.vendor,
      vendor: policy.vendor,
      vendorKnown: policy.vendorKnown,
      isAuto: policy.isAuto,
      reviewEligible: policy.reviewEligible,
      reviewPolicy: policy.reviewPolicy,
      reviewPolicyLabel: policy.reviewPolicyLabel,
      supportedStrengths: desc.supportedStrengths.slice(),
      defaultStrength: strength,
      paid: Boolean(desc.paid),
      nativeUnit: desc.nativeUnit,
      estimatedUpperBound: bound.ok ? bound.upperBoundAmount : null,
      quota,
      spendHistory,
      trackRecord,
      eligible: ineligibleReasons.length === 0,
      ineligibleReasons,
    };
  });

  const recommended = entries
    .filter((e) => e.eligible)
    .sort((a, b) => scoreCandidateEntry(b, role) - scoreCandidateEntry(a, role))
    .map((e, idx) => ({
      rank: idx + 1,
      memberId: e.memberId,
      model: e.model,
      family: e.family,
      defaultStrength: e.defaultStrength,
      paid: e.paid,
      reviewPolicyLabel: e.reviewPolicyLabel,
    }));

  const snapshot = freezeDeep({
    schemaVersion: 1,
    audience: 'leader_internal',
    advisoryOnly: true,
    role,
    taskType,
    writerFamily: writerFamily || null,
    generatedAt: nowTs,
    recommended,
    entries,
  });

  return {
    snapshot,
    referenceSnapshotRef: freezeDeep(hashRef('reference-snapshot', snapshot)),
  };
}

/**
 * Validates the leader's candidate choice against the reference snapshot, enforcing
 * eligibility, supported strengths, and mandatory deviationReason when departing from rank #1.
 */
function validateSelectionDeviation({
  referenceSnapshot,
  selected,
  selectionReason,
  deviationReason = null,
} = {}) {
  if (!referenceSnapshot || !Array.isArray(referenceSnapshot.entries)) {
    return { ok: false, error: 'INVALID_REFERENCE_SNAPSHOT' };
  }
  if (!selected || !selected.memberId || !selected.model) {
    return { ok: false, error: 'INVALID_SELECTION' };
  }
  if (typeof selectionReason !== 'string' || !selectionReason.trim()) {
    return { ok: false, error: 'SELECTION_REASON_REQUIRED' };
  }

  const entry = referenceSnapshot.entries.find(
    (e) => e.memberId === selected.memberId && e.model === selected.model
  );
  if (!entry) {
    return { ok: false, error: 'SELECTION_NOT_IN_REFERENCE' };
  }
  if (!entry.eligible) {
    return {
      ok: false,
      error: 'INELIGIBLE_SELECTION',
      reasons: entry.ineligibleReasons,
      detail: `${selected.memberId}:${selected.model} 不符合资格：${entry.ineligibleReasons.join(', ')}`,
    };
  }
  const chosenStrength = selected.strength || entry.defaultStrength;
  if (!entry.supportedStrengths.includes(chosenStrength)) {
    return {
      ok: false,
      error: 'UNSUPPORTED_STRENGTH',
      detail: `${selected.memberId}:${selected.model} 不支持推理强度 ${chosenStrength}。`,
    };
  }

  const top = referenceSnapshot.recommended?.[0] || null;
  const deviated = Boolean(top && (top.memberId !== entry.memberId || top.model !== entry.model));
  if (deviated && (typeof deviationReason !== 'string' || !deviationReason.trim())) {
    return {
      ok: false,
      error: 'DEVIATION_REASON_REQUIRED',
      detail: `偏离推荐首位 ${top.memberId}:${top.model} 时必须在 deviationReason 说明证据与代价。`,
    };
  }

  return {
    ok: true,
    deviated,
    entry,
    strength: chosenStrength,
  };
}

module.exports = {
  PRICING_REVISION,
  DEFAULT_PRICING_TABLE,
  COLD_START_BASELINES,
  lookupPricing,
  estimateCallCostBound,
  computeActualSpend,
  buildCardBudget,
  checkPaidAuthorization,
  authorizeDraftingCall,
  openBudgetLedger,
  openSpendHistoryStore,
  openTrackRecordStore,
  buildLeaderReferenceTable,
  validateSelectionDeviation,
  freezeAutonomyCard,
};
