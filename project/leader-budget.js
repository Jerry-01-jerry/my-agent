'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { canonicalize } = require('./member-events');
const { freezeAutonomyCard } = require('./autonomy-events');
const { buildQuotaReferenceView, localDateKey } = require('../providers/quota');
const { resolveModelVendorPolicy, listMemberModelDescriptors } = require('../workers');

const PRICING_REVISION = 2;

// Standard Gemini Developer API text pricing, in US cents per million tokens.
// https://ai.google.dev/gemini-api/docs/pricing#gemini-3.6-flash
const geminiFlashRate = Object.freeze({ billingMode: 'per_token', paid: true, unit: 'usd_cent',
  inputPer1M: 150, outputPer1M: 750, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000 });
const geminiFlashPromo = Object.freeze({ ...geminiFlashRate, inputPer1M: 75, outputPer1M: 375 });
function geminiFlashPricing() {
  return Date.now() < Date.UTC(2027, 0, 1) ? geminiFlashPromo : geminiFlashRate;
}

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
  get 'gemini:gemini-3.6-flash'() { return geminiFlashPricing(); },
  get 'gemini:gemini-3.8-flash'() { return geminiFlashPricing(); },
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
  // MiniMax 开放平台国内站官方定价（docs/handoff-x6.md ③，2026-12-05 核实：https://platform.minimaxi.com/docs/pricing/overview）
  // 单位 cny_fen / 百万 token：M4 输入 ¥5 / 输出 ¥20 / 缓存读取 ¥0.30；M3.1-Flash 输入 ¥1 / 输出 ¥4 / 缓存读取 ¥0.10
  'minimax:MiniMax-M4': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 500, outputPer1M: 2000, cacheHitPer1M: 30, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
  }),
  'minimax:MiniMax-M3.1-Flash': Object.freeze({
    billingMode: 'per_token', paid: true, unit: 'cny_fen',
    inputPer1M: 100, outputPer1M: 400, cacheHitPer1M: 10, perCallAmount: 0, enforceableCap: true, defaultMaxOutputTokens: 8000,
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
const DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_STALE_EMPTY_LOCK_GRACE_MS = 2000;
const inProcessLocks = new Map();

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function estimatePromptInputTokens(messagesOrText) {
  if (typeof messagesOrText === 'string') {
    const chars = messagesOrText.length;
    const bytes = Buffer.byteLength(messagesOrText, 'utf8');
    return Math.max(chars, Math.ceil(bytes / 2)) + 256;
  }
  if (Array.isArray(messagesOrText)) {
    let total = 256;
    for (const msg of messagesOrText) {
      if (!msg || typeof msg !== 'object') continue;
      const content = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('')
          : '';
      const chars = content.length;
      const bytes = Buffer.byteLength(content, 'utf8');
      total += Math.max(chars, Math.ceil(bytes / 2)) + 64;
    }
    return total;
  }
  return DEFAULT_FALLBACK_INPUT_TOKENS;
}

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

function hasActiveLockReclaimer(lockFilePath, ownDir = null) {
  const prefix = `${path.basename(lockFilePath)}.reclaim-`;
  const dir = path.dirname(lockFilePath);
  return fs.readdirSync(dir).some(name => {
    if (!name.startsWith(prefix)) return false;
    const reclaimDir = path.join(dir, name);
    if (reclaimDir === ownDir) return false;
    const restorePath = path.join(reclaimDir, 'restore');
    if (fs.existsSync(restorePath)) return !restoreParkedLock(restorePath, lockFilePath, reclaimDir);
    if (defaultIsPidAlive(Number(name.slice(prefix.length).split('-')[0]))) return true;
    // A reclaimer may have exited immediately after parking the lock. Restore it for normal stale checks.
    return !restoreParkedLock(path.join(reclaimDir, 'lock'), lockFilePath, reclaimDir);
  });
}

function restoreParkedLock(parkedPath, lockFilePath, reclaimDir) {
  try {
    fs.linkSync(parkedPath, lockFilePath);
    fs.unlinkSync(parkedPath);
  } catch (err) {
    if (err.code !== 'ENOENT') return false;
  }
  try { fs.rmdirSync(reclaimDir); } catch (_) {}
  return true;
}

function readLockSnapshot(lockPath) {
  const fd = fs.openSync(lockPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const raw = fs.readFileSync(fd);
    let owner = null;
    try { owner = JSON.parse(raw.toString('utf8')); } catch (_) {}
    return { stat, raw, owner };
  } finally {
    fs.closeSync(fd);
  }
}

async function tryReclaimStaleLock(lockFilePath, { isPidAlive, staleEmptyLockGraceMs }, deadline) {
  // Announce the recovery before sampling the lock. A competing reclaimer backs off.
  const reclaimDir = fs.mkdtempSync(`${lockFilePath}.reclaim-${process.pid}-`);
  const parkedPath = path.join(reclaimDir, 'lock');
  try {
    if (hasActiveLockReclaimer(lockFilePath, reclaimDir)) return false;
    const before = readLockSnapshot(lockFilePath);
    // Older writers could leave a truncated JSON record with a complete PID field.
    const partialPid = /^\s*\{\s*"pid"\s*:\s*(\d+)\s*[,}]/.exec(before.raw.toString('utf8'))?.[1];
    const pid = before.owner?.pid ?? Number(partialPid);
    if (Number.isInteger(pid) && pid > 0) {
      if (isPidAlive(pid)) return false;
    } else if (Date.now() - before.stat.mtimeMs < staleEmptyLockGraceMs) {
      return false;
    }

    fs.renameSync(lockFilePath, parkedPath);
    const after = readLockSnapshot(parkedPath);
    if (!after.raw.equals(before.raw) || after.stat.dev !== before.stat.dev || after.stat.ino !== before.stat.ino) {
      // Restoring by link preserves any lock already at the original path.
      const restorePath = path.join(reclaimDir, 'restore');
      fs.renameSync(parkedPath, restorePath);
      while (!restoreParkedLock(restorePath, lockFilePath, reclaimDir) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      return false;
    }
    fs.unlinkSync(parkedPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
    return false;
  } finally {
    // Keep the parked inode if restoration failed.
    try { fs.rmdirSync(reclaimDir); } catch (_) {}
  }
}

function releaseLedgerLock(lockFilePath, lockToken) {
  try {
    if (readLockSnapshot(lockFilePath).owner?.token === lockToken) fs.unlinkSync(lockFilePath);
  } catch (_) {}
}

async function withLedgerLock(lockKey, lockFilePath, fn, {
  now = Date.now,
  isPidAlive = defaultIsPidAlive,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  staleEmptyLockGraceMs = DEFAULT_STALE_EMPTY_LOCK_GRACE_MS,
} = {}) {
  const prev = inProcessLocks.get(lockKey) || Promise.resolve();
  let releaseQueue;
  const current = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  inProcessLocks.set(lockKey, current);
  await prev;

  const lockToken = randomUUID();
  let acquired = false;
  const pendingPath = `${lockFilePath}.pending-${lockToken}`;
  const deadline = Date.now() + Math.max(10, lockTimeoutMs);
  try {
    const fd = fs.openSync(pendingPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: now(), token: lockToken }) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    while (true) {
      if (!hasActiveLockReclaimer(lockFilePath)) {
        if (acquired) break;
        try {
          // Publish only complete locks, without replacing the current owner.
          fs.linkSync(pendingPath, lockFilePath);
          acquired = true;
          continue;
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
          if (await tryReclaimStaleLock(lockFilePath, { isPidAlive, staleEmptyLockGraceMs }, deadline)) continue;
        }
      } else if (acquired) {
        releaseLedgerLock(lockFilePath, lockToken);
        acquired = false;
      }
      if (Date.now() >= deadline) throw Object.assign(new Error('LEDGER_LOCK_BUSY'), { code: 'LOCK_BUSY' });
      await new Promise((r) => setTimeout(r, 5));
    }
    return await fn();
  } finally {
    try { fs.unlinkSync(pendingPath); } catch (_) {}
    if (acquired) releaseLedgerLock(lockFilePath, lockToken);
    releaseQueue();
    if (inProcessLocks.get(lockKey) === current) {
      inProcessLocks.delete(lockKey);
    }
  }
}

function lookupPricingInTable(table, provider, model) {
  if (!table || typeof table !== 'object') return null;
  const exact = table[`${provider}:${model}`];
  if (exact) return exact;
  const pLow = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  const mLow = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (pLow && mLow) {
    const target = `${pLow}:${mLow}`;
    for (const k of Object.keys(table)) {
      if (k.toLowerCase() === target) return table[k];
    }
  }
  const wildcard = table[`${provider}:*`] || (pLow ? table[`${pLow}:*`] : null);
  return wildcard || null;
}

function lookupPricing(provider, model, pricingTable = DEFAULT_PRICING_TABLE) {
  const table = pricingTable && typeof pricingTable === 'object' ? pricingTable : DEFAULT_PRICING_TABLE;
  const hit = lookupPricingInTable(table, provider, model)
    || (table !== DEFAULT_PRICING_TABLE ? lookupPricingInTable(DEFAULT_PRICING_TABLE, provider, model) : null);
  if (hit) return hit;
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
  maxInputTokens = null,
  maxOutputTokens = null,
  maxTurns = 1,
  messages = null,
  promptText = null,
  pricingTable = DEFAULT_PRICING_TABLE,
} = {}) {
  const entry = lookupPricing(provider, model, pricingTable);
  const { channelHardLimit } = entry;
  const hasChannelHardLimit = Number.isSafeInteger(channelHardLimit) && channelHardLimit >= 0;
  const derivedInput = (messages !== null || typeof promptText === 'string')
    ? estimatePromptInputTokens(messages !== null ? messages : promptText)
    : null;
  const inTok = derivedInput !== null
    ? Math.max(derivedInput, typeof maxInputTokens === 'number' && Number.isFinite(maxInputTokens) && maxInputTokens >= 0 ? maxInputTokens : 0)
    : (typeof maxInputTokens === 'number' && Number.isFinite(maxInputTokens) && maxInputTokens >= 0
      ? maxInputTokens
      : DEFAULT_FALLBACK_INPUT_TOKENS);
  const outTok = Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0
    ? maxOutputTokens
    : (entry.defaultMaxOutputTokens || 8000);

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
      maxInputTokens: inTok,
      maxOutputTokens: outTok,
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
      maxInputTokens: inTok,
      maxOutputTokens: outTok,
      pricingRevision: PRICING_REVISION,
    };
  }

  const turns = Number.isSafeInteger(maxTurns) && maxTurns > 0 ? maxTurns : 1;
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
    maxInputTokens: inTok,
    maxOutputTokens: outTok,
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

/**
 * R11 分工卡的必需验收预留计算：至少保留最终异厂复核（>=1 次）+ 盲测（testerCalls）+ 可选架构审查（archReviewCalls）。
 * 必需验收次数不可被写手或讨论借用。
 */
function computeRoleSplitAcceptanceReserve({
  testerCalls = 0,
  finalReviewCalls = 1,
  archReviewCalls = 0,
  acceptanceSpend = [],
} = {}) {
  const safeTester = Number.isSafeInteger(testerCalls) && testerCalls >= 0 ? testerCalls : 0;
  const safeFinal = Number.isSafeInteger(finalReviewCalls) && finalReviewCalls >= 1 ? finalReviewCalls : 1;
  const safeArch = Number.isSafeInteger(archReviewCalls) && archReviewCalls >= 0 ? archReviewCalls : 0;
  const calls = safeTester + safeFinal + safeArch;
  return {
    calls,
    spend: normalizeSpendList(acceptanceSpend),
  };
}

function buildRoleSplitCardBudget({
  estimatedCalls = null,
  estimatedSpend = [],
  maxCalls = 0,
  maxSpend = [],
  testerCalls = 1,
  finalReviewCalls = 1,
  archReviewCalls = 0,
  acceptanceSpend = [],
  draftingUsed = { calls: 0, spend: [] },
} = {}) {
  const acceptanceReserve = computeRoleSplitAcceptanceReserve({
    testerCalls,
    finalReviewCalls,
    archReviewCalls,
    acceptanceSpend,
  });
  return buildCardBudget({
    estimatedCalls,
    estimatedSpend,
    maxCalls,
    maxSpend,
    acceptanceReserve,
    draftingUsed,
  });
}

function matchesSpendGrant(grant, { provider, model, family, strength, purpose, unit }) {
  return grant && grant.provider === provider && grant.model === model && grant.family === family
    && grant.strength === strength && grant.purpose === purpose && grant.unit === unit;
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
    if (!matchesSpendGrant(g, { provider, model, family, strength, purpose, unit })) continue;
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
  family = null,
  strength = 'default',
  maxInputTokens = null,
  maxOutputTokens = DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS,
  messages = null,
  promptText = null,
  paidGrants = [],
  draftingBudget = null,
  pricingTable = DEFAULT_PRICING_TABLE,
} = {}) {
  const derivedPolicy = resolveModelVendorPolicy(model, family);
  const effectiveFamily = derivedPolicy.vendorKnown ? derivedPolicy.vendor : (family || provider);
  const bound = estimateCallCostBound({
    provider,
    model,
    strength,
    maxInputTokens,
    maxOutputTokens,
    messages,
    promptText,
    maxTurns: 1,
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
    return {
      ok: true,
      paid: false,
      unit: bound.unit,
      upperBoundAmount: 0,
      maxInputTokens: bound.maxInputTokens,
      maxOutputTokens: bound.maxOutputTokens,
      grantIndex: -1,
    };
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
    family: effectiveFamily,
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
    maxInputTokens: bound.maxInputTokens,
    maxOutputTokens: bound.maxOutputTokens,
    grantIndex: auth.grantIndex,
  };
}

/**
 * Host-owned registry of owner-approved drafting cards.
 * Binds each approval to spaceId, bindingEpoch, cardRef, approvalRef, and a persistent budget ledger.
 */
function createDraftingApprovalStore({
  spaceId,
  dataDir,
  getAutonomyStore = () => null,
  getSpendHistoryStore = () => null,
  getBindingEpoch = () => 0,
  getModeRevision = () => 0,
  pricingTable = DEFAULT_PRICING_TABLE,
  now = Date.now,
} = {}) {
  const byApprovalSha = new Map();
  const byCardId = new Map();

  function buildFreeDefaultLedger(runId, bindingEpoch, maxCalls = 1, ownerChatDailyCapFen = null, work = null) {
    const maxSpend = work ? [{ unit: 'cny_fen', amount: work.capFen }] : ownerChatDailyCapFen === null
      ? [{ unit: 'calls', amount: 0 }]
      : [{ unit: 'cny_fen', amount: ownerChatDailyCapFen }];
    const freeCard = freezeAutonomyCard({
      cardId: runId,
      cardVersion: 2,
      planRevision: 1,
      priorApprovalRef: null,
      source: 'owner',
      spaceId,
      bindingEpoch,
      modeRevision: 0,
      goal: work ? '已确认开工的项目' : ownerChatDailyCapFen !== null ? '项目每日聊天和计划额度' : '默认免费/订阅负责人调用',
      acceptanceIds: ['draft'],
      testFingerprint: '0'.repeat(64),
      risks: [work || ownerChatDailyCapFen !== null ? '费用受账本硬上限约束' : '仅允许零增量费用调用'],
      deadline: new Date(now() + 24 * 3600 * 1000).toISOString(),
      roundLeader: { provider: 'openai', model: 'codex-cli', family: 'openai', settingsRevision: 1, round: 0 },
      scopePolicy: { paths: ['.'], acceptanceIds: ['draft'], capabilities: ['projectRead'], quality: 'balanced' },
      selections: [{
        role: 'leader',
        selected: { memberId: 'openai', provider: 'openai', model: 'codex-cli', family: 'openai', strength: 'default', quotaSource: 'ChatGPT Plus 订阅', paid: false },
        alternatives: [],
        selectionReason: '免费/订阅默认负责人',
        deviationReason: null,
      }],
      referenceSnapshotRef: { kind: 'reference-snapshot', sha256: '0'.repeat(64) },
      budget: {
        estimatedCalls: maxCalls,
        estimatedSpend: maxSpend,
        maxCalls,
        maxSpend,
        acceptanceReserve: { calls: work?.reviewCalls || 0, spend: [] },
        estimateRevision: PRICING_REVISION,
        draftingUsed: { calls: 0, spend: [] },
      },
      paidGrants: work?.grants || [],
      collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
      alternatives: null,
      assumptions: [work ? '老板已在计划卡确认开工' : ownerChatDailyCapFen !== null ? '按项目日账本计费' : '默认免费或订阅额度'],
      decompositionReason: work ? '按计划执行并复核交付' : '负责人只读起草或规划',
      clarificationRef: null,
    }).card;
    const rootDir = typeof dataDir === 'function' ? dataDir() : dataDir;
    return openBudgetLedger({
      dataDir: rootDir,
      spaceId,
      runId,
      bindingEpoch,
      card: freeCard,
      autonomyStore: null,
      spendHistoryStore: getSpendHistoryStore(),
      pricingTable,
      now,
      ownerChatDailyCapFen,
    });
  }

  function buildDailyDiscussionLedger(bindingEpoch, configuredMaxCalls) {
    const maxCalls = Number.isSafeInteger(configuredMaxCalls) && configuredMaxCalls > 0 ? configuredMaxCalls : 20;
    return buildFreeDefaultLedger(`discuss-free-${bindingEpoch}-${localDateKey(now())}`, bindingEpoch, maxCalls);
  }

  function buildOwnerChatLedger(configuredMaxCalls, dailyCapFen) {
    const maxCalls = Number.isSafeInteger(configuredMaxCalls) && configuredMaxCalls > 0 ? configuredMaxCalls : 20;
    return buildFreeDefaultLedger(`owner-chat-${localDateKey(now())}`, 0, maxCalls, dailyCapFen);
  }

  function buildOwnerWorkLedger(runId, bindingEpoch, maxCalls, work) {
    return buildFreeDefaultLedger(runId, bindingEpoch, maxCalls, null, work);
  }

  function approveDraftingCard({ card, ownerWho = { id: 'project-owner', role: 'owner' }, requestId = randomUUID() } = {}) {
    if (!card || typeof card !== 'object') {
      return { ok: false, error: 'INVALID_CARD' };
    }
    const currentEpoch = getBindingEpoch();
    if (currentEpoch === null || currentEpoch === undefined) {
      return { ok: false, error: 'INVALID_BINDING', detail: '未绑定有效目录。' };
    }
    if (card.spaceId !== spaceId || card.bindingEpoch !== currentEpoch) {
      return { ok: false, error: 'OUT_OF_SCOPE', detail: '起草卡与当前项目群或绑定代次不匹配。' };
    }
    if (Date.parse(card.deadline) <= now()) {
      return { ok: false, error: 'APPROVAL_EXPIRED', detail: '起草卡已过期。' };
    }
    const modeRevision = getModeRevision();
    const frozen = freezeAutonomyCard(card);
    const rootDir = typeof dataDir === 'function' ? dataDir() : dataDir;
    const autonomyStore = getAutonomyStore();
    let approvalRef;

    if (autonomyStore) {
      const draftScope = { spaceId, bindingEpoch: currentEpoch, runId: null, round: null, taskId: frozen.card.cardId, attempt: null };
      const reqReceipt = autonomyStore.appendInternal({
        action: 'approval.requested',
        scope: draftScope,
        causationId: null,
        host: { card: frozen.card },
      });
      const decPayload = {
        schemaVersion: 2,
        requestId,
        scope: draftScope,
        to: null,
        action: 'approval.decided',
        causationId: reqReceipt.eventId,
        result: { cardId: frozen.card.cardId, cardVersion: 2, decision: 'approve' },
      };
      const decReceipt = autonomyStore.append(JSON.stringify(decPayload), ownerWho);
      approvalRef = decReceipt.event.host.approvalRef;
    } else {
      approvalRef = hashRef('approval', {
        spaceId, bindingEpoch: currentEpoch, cardId: frozen.card.cardId, cardRef: frozen.cardRef, ownerWho, requestId,
      });
    }

    const ledgerRunId = `draft-${frozen.card.cardId}`;
    const ledger = openBudgetLedger({
      dataDir: rootDir,
      spaceId,
      runId: ledgerRunId,
      bindingEpoch: currentEpoch,
      card: frozen.card,
      autonomyStore,
      approvalRef,
      recordV2: false,
      spendHistoryStore: getSpendHistoryStore(),
      pricingTable,
      now,
    });
    const entry = {
      card: frozen.card,
      cardRef: frozen.cardRef,
      approvalRef,
      bindingEpoch: currentEpoch,
      modeRevision,
      deadline: frozen.card.deadline,
      ledgerRunId,
      ledger,
    };
    byApprovalSha.set(approvalRef.sha256, entry);
    byCardId.set(frozen.card.cardId, entry);
    return {
      ok: true,
      cardId: frozen.card.cardId,
      cardRef: frozen.cardRef,
      approvalRef,
      deadline: frozen.card.deadline,
    };
  }

  function resolveApprovedDrafting({ approvalRef = null, cardId = null, modeRevision } = {}) {
    const currentEpoch = getBindingEpoch();
    if (currentEpoch === null || currentEpoch === undefined) {
      return { ok: false, error: 'INVALID_BINDING' };
    }
    const sha = approvalRef && typeof approvalRef === 'object' ? approvalRef.sha256 : null;
    const entry = (sha && byApprovalSha.get(sha)) || (typeof cardId === 'string' && byCardId.get(cardId)) || null;
    if (!entry) {
      return { ok: false, error: 'PAID_DRAFTING_UNAUTHORIZED', detail: '找不到费用确认，回计划卡重新确认。' };
    }
    if (entry.bindingEpoch !== currentEpoch) {
      return { ok: false, error: 'STALE_BINDING_EPOCH', detail: '项目目录绑定代次已变更，原起草批准失效。' };
    }
    if (entry.modeRevision !== modeRevision) {
      return { ok: false, error: 'STALE_REVISION', detail: '协作模式已切换，旧模式的付费起草卡已失效。' };
    }
    if (Date.parse(entry.deadline) <= now()) {
      return { ok: false, error: 'APPROVAL_EXPIRED', detail: '起草批准已过期。' };
    }
    const autonomyStore = getAutonomyStore();
    if (autonomyStore) {
      const events = autonomyStore.read().events;
      const verified = events.some((e) => (
        e.action === 'approval.decided'
        && e.result?.decision === 'approve'
        && e.scope?.spaceId === spaceId
        && e.scope?.bindingEpoch === currentEpoch
        && e.host?.cardRef?.sha256 === entry.cardRef.sha256
        && e.host?.approvalRef?.sha256 === entry.approvalRef.sha256
      ));
      if (!verified) {
        return { ok: false, error: 'PAID_DRAFTING_UNAUTHORIZED', detail: 'v2 审批日志中未核实到该起草批准回执。' };
      }
    }
    return {
      ok: true,
      card: entry.card,
      cardRef: entry.cardRef,
      approvalRef: entry.approvalRef,
      modeRevision: entry.modeRevision,
      ledgerRunId: entry.ledgerRunId,
      ledger: entry.ledger,
    };
  }

  return {
    approveDraftingCard,
    resolveApprovedDrafting,
    buildFreeDefaultLedger,
    buildDailyDiscussionLedger,
    buildOwnerChatLedger,
    buildOwnerWorkLedger,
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
  let hasRecoveryHold = false;
  let hasOverage = false;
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
    const inFlight = r.status === 'reserved' || r.status === 'intended';
    const unknown = r.status === 'settled' && r.settledQuality === 'unknown';
    const recoveryHold = r.recoveredFromV2 || (r.unknownRecoveryHold && (inFlight || unknown));
    hasRecoveryHold ||= Boolean(recoveryHold);
    hasOverage ||= r.overageAmount > 0 || r.recoveredOverage === true;
    if (r.countCall !== false) {
      if (inFlight) callsInFlight += 1;
      else if (r.status === 'settled') callsUsed += 1;
    }
    if (unknown || recoveryHold) unknownSpendCount += 1;
    if (r.isAcceptance) acceptanceCallsConsumed += 1;
    if (r.recoveredFromV2) {
      if (r.status === 'settled' && !unknown) {
        spendTotalsByUnit[r.unit] = (spendTotalsByUnit[r.unit] ?? 0) + r.settledAmount;
      }
      continue;
    }
    if (r.status === 'reserved' || r.status === 'intended') {
      inFlightSpendByUnit[r.unit] = (inFlightSpendByUnit[r.unit] ?? 0) + r.upperBoundAmount;
      if (r.isAcceptance) {
        acceptanceSpendConsumedByUnit[r.unit] = (acceptanceSpendConsumedByUnit[r.unit] ?? 0) + r.upperBoundAmount;
      }
    } else if (r.status === 'settled') {
      const effective = r.settledQuality === 'unknown' ? r.upperBoundAmount : r.settledAmount;
      if (r.settledQuality === 'unknown') {
        unknownHeldByUnit[r.unit] = (unknownHeldByUnit[r.unit] ?? 0) + r.upperBoundAmount;
      } else {
        spendTotalsByUnit[r.unit] = (spendTotalsByUnit[r.unit] ?? 0) + r.settledAmount;
      }
      if (r.isAcceptance) {
        acceptanceSpendConsumedByUnit[r.unit] = (acceptanceSpendConsumedByUnit[r.unit] ?? 0) + effective;
      }
    }
    const charged = inFlight || unknown ? r.upperBoundAmount : r.settledAmount;
    for (const index of r.recoveredGrantIndexes || [r.grantIndex]) {
      if (Number.isSafeInteger(index) && index >= 0) usedByGrantIndex.set(index, (usedByGrantIndex.get(index) ?? 0) + charged);
    }
  }

  const callsDrafted = card.budget.draftingUsed.calls || 0;
  const callsReservedAndUsed = callsDrafted + callsUsed + callsInFlight;
  const remainingAcceptanceCalls = Math.max(0, (card.budget.acceptanceReserve.calls || 0) - acceptanceCallsConsumed);
  const callsRemainingForWork = Math.max(0, card.budget.maxCalls - callsReservedAndUsed - remainingAcceptanceCalls);
  const callsRemainingTotal = Math.max(0, card.budget.maxCalls - callsReservedAndUsed);

  const remainingSpendByUnit = {};
  for (const [unit, limit] of maxSpendMap.entries()) {
    if (hasRecoveryHold) {
      const used = spendTotalsByUnit[unit] + inFlightSpendByUnit[unit];
      unknownHeldByUnit[unit] = Math.max(unknownHeldByUnit[unit], limit - used);
    }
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
    hasRecoveryHold,
    hasOverage,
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
  ledgerRunId = runId,
  bindingEpoch = 0,
  card,
  autonomyStore = null,
  approvalRef = null,
  recordV2 = Boolean(autonomyStore),
  ownerChatDailyCapFen = null,
  spendHistoryStore = null,
  pricingTable = DEFAULT_PRICING_TABLE,
  now = Date.now,
  isPidAlive = defaultIsPidAlive,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  staleEmptyLockGraceMs = DEFAULT_STALE_EMPTY_LOCK_GRACE_MS,
} = {}) {
  if (typeof dataDir !== 'string' || !spaceId || !runId || !card || card.cardVersion !== 2) {
    throw Object.assign(new Error('INVALID_LEDGER_OPTIONS'), { code: 'INVALID_LEDGER_OPTIONS' });
  }
  const safeRunId = String(ledgerRunId).replace(/[^A-Za-z0-9_.-]/g, '_');
  const budgetsDir = ensureSpaceSubdir(dataDir, spaceId, 'budgets');
  const ledgerPath = path.join(budgetsDir, `${safeRunId}.json`);
  const lockFilePath = path.join(budgetsDir, `${safeRunId}.lock`);
  const lockKey = ledgerPath;
  const runScope = { spaceId, bindingEpoch, runId, round: null, taskId: null, attempt: null };
  const lockOpts = { now, isPidAlive, lockTimeoutMs, staleEmptyLockGraceMs };

  function loadOrInitState() {
    const existing = readJsonOrNull(ledgerPath);
    if (existing && existing.schemaVersion === 1 && existing.runId === ledgerRunId) {
      return existing;
    }
    return {
      schemaVersion: 1,
      spaceId,
      runId: ledgerRunId,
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

  function readCommittedRunV2Events() {
    if (!autonomyStore || typeof autonomyStore.read !== 'function') return [];
    const { events } = autonomyStore.read();
    const scopedEvents = (Array.isArray(events) ? events : []).filter((e) => (
      e?.scope?.spaceId === spaceId && e.scope.bindingEpoch === bindingEpoch
    ));
    const runIds = new Set([runId]);
    if (approvalRef) {
      for (const e of scopedEvents) {
        if (e.action === 'run.started' && e.host.approvalRef.sha256 === approvalRef.sha256) runIds.add(e.scope.runId);
      }
    }
    return scopedEvents.filter(e => runIds.has(e.scope.runId));
  }

  function restoreGrantIndexes(record) {
    if (!record.paid) return [];
    // The journal hash proves request details, but older facts omit the selected index.
    // If several grants could have been charged, debit each candidate conservatively.
    return card.paidGrants.flatMap((grant, index) => (
      matchesSpendGrant(grant, record) && record.upperBoundAmount <= grant.maxSpend ? [index] : []
    ));
  }

  function restoreSettledReservation(rec, intendedEvent) {
    const upperBoundAmount = rec.settledAmount + rec.released;
    const grants = card.paidGrants.map((grant, index) => ({ grant, index }))
      .filter(({ grant }) => grant.purpose === rec.purpose && grant.unit === rec.unit);
    const subjectMatches = grants.filter(({ grant: { provider, model } }) =>
      hashRef('effect-subject', { reservationId: rec.reservationId, provider, model }).sha256 === intendedEvent.host.subjectRef.sha256);
    const candidates = subjectMatches.length ? subjectMatches : grants;
    let verifiedDetails = null;
    for (const { grant: { provider, model, family, strength } } of candidates) {
      for (const isAcceptance of [false, true]) {
        const details = { provider, model, family, strength, upperBoundAmount, paid: true, isAcceptance };
        const candidate = { reservationId: rec.reservationId, purpose: rec.purpose, unit: rec.unit, ...details };
        if (hashRef('usage-reservation', candidate).sha256 === rec.reservationRefSha256) verifiedDetails = details;
      }
      if (verifiedDetails) break;
    }
    if (verifiedDetails) {
      Object.assign(rec, verifiedDetails);
      rec.recoveredGrantIndexes = restoreGrantIndexes(rec);
    } else {
      // A journal-only record does not reveal which bucket was used. Debit every compatible
      // grant. A positive settlement with no release and a matching paid subject may be an overage.
      rec.recoveredGrantIndexes = candidates.map(({ index }) => index);
      rec.recoveredOverage = rec.released === 0 && rec.settledAmount > 0 && subjectMatches.length > 0;
    }
    rec.grantIndex = rec.recoveredGrantIndexes[0] ?? -1;
    rec.digest = rec.reservationRefSha256;
    rec.recoveredFromV2 = false;
    rec.unknownRecoveryHold = false;
  }

  function syncFromAutonomyEvents(state) {
    const events = readCommittedRunV2Events();
    if (!events.length) return false;
    let changed = false;

    const reservedByResId = new Map();
    const intendedByResEventId = new Map();
    const intendedByEffectId = new Map();
    const resolvedByEffectId = new Map();
    const settledByResEventId = new Map();

    for (const ev of events) {
      if (ev.action === 'usage.reserved' && ev.host?.reservationId) {
        reservedByResId.set(ev.host.reservationId, ev);
      } else if (ev.action === 'effect.intended' && ev.host?.effectId) {
        intendedByEffectId.set(ev.host.effectId, ev);
        if (ev.causationId) intendedByResEventId.set(ev.causationId, ev);
      } else if (ev.action === 'effect.resolved' && ev.host?.effectId) {
        resolvedByEffectId.set(ev.host.effectId, ev);
      } else if (ev.action === 'usage.settled' && ev.causationId) {
        const previous = settledByResEventId.get(ev.causationId);
        if (!previous || previous.host.quality === 'unknown') settledByResEventId.set(ev.causationId, ev);
      }
    }

    for (const [resId, revEv] of reservedByResId.entries()) {
      let rec = state.reservations[resId];
      if (!rec) {
        rec = {
          reservationId: resId,
          digest: null,
          reservationRefSha256: revEv.host.reservationRef?.sha256 || null,
          status: 'reserved',
          purpose: revEv.host.purpose || 'work',
          provider: 'unknown',
          model: 'unknown',
          family: 'unknown',
          strength: 'default',
          unit: null,
          upperBoundAmount: null,
          paid: null,
          isAcceptance: false,
          grantIndex: -1,
          round: null,
          reservedEventId: revEv.host.eventId,
          effectId: null,
          intendedEventId: null,
          resolvedEventId: null,
          settledEventId: null,
          doNotResend: false,
          callId: null,
          outcome: null,
          settledAmount: null,
          settledQuality: null,
          released: 0,
          settlementDigest: null,
          recoveredFromV2: true,
          unknownRecoveryHold: true,
          createdAt: Date.parse(revEv.host.recordedAt) || now(),
          updatedAt: now(),
        };
        state.reservations[resId] = rec;
        changed = true;
      } else if (!rec.reservedEventId) {
        rec.reservedEventId = revEv.host.eventId;
        changed = true;
      }

      if (rec.recoveredFromV2 && rec.upperBoundAmount !== null) {
        // Normalize placeholders written by older recovery to an explicit unknown.
        rec.upperBoundAmount = null;
        rec.paid = null;
        if (rec.status !== 'settled') rec.unit = null;
        rec.unknownRecoveryHold = true;
        changed = true;
      }
      if (!rec.recoveredFromV2 && rec.paid && rec.grantIndex === -1) {
        const indexes = restoreGrantIndexes(rec);
        rec.grantIndex = indexes[0] ?? -1;
        rec.recoveredGrantIndexes = indexes;
        rec.recoveredFromV2 = indexes.length === 0;
        rec.unknownRecoveryHold = true;
        rec.overageAmount = rec.settledAmount === null ? 0 : Math.max(0, rec.settledAmount - rec.upperBoundAmount);
        changed = true;
      }

      const intEv = intendedByResEventId.get(revEv.host.eventId)
        || (rec.effectId ? intendedByEffectId.get(rec.effectId) : null);
      if (intEv && rec.status === 'reserved') {
        rec.status = 'intended';
        rec.effectId = intEv.host.effectId;
        rec.intendedEventId = intEv.host.eventId;
        rec.round = intEv.scope.round;
        rec.doNotResend = true;
        rec.updatedAt = now();
        changed = true;
      }

      const reslEv = rec.effectId ? resolvedByEffectId.get(rec.effectId) : null;
      if (reslEv && !rec.resolvedEventId) {
        rec.outcome = reslEv.host.outcome;
        rec.resolvedEventId = reslEv.host.eventId;
        changed = true;
      }

      const settled = settledByResEventId.get(revEv.host.eventId);
      const setEv = settled?.host.reservationId === resId && intEv?.host.kind === 'model_call' &&
        (rec.unit === null || rec.unit === settled.host.unit) ? settled : null;
      const knownSettlement = setEv && setEv.host.quality !== 'unknown' && setEv.host.amount !== null && setEv.host.callId !== null;
      if (setEv && (rec.status === 'intended' || (rec.status === 'settled' && rec.settledQuality === 'unknown' && knownSettlement))) {
        const outcomeVal = reslEv ? reslEv.host.outcome : (rec.outcome || 'ok');
        rec.status = 'settled';
        rec.callId = setEv.host.callId ?? null;
        rec.outcome = outcomeVal;
        rec.unit = setEv.host.unit;
        rec.settledAmount = setEv.host.amount;
        rec.settledQuality = setEv.host.quality;
        rec.released = setEv.host.released;
        if (rec.upperBoundAmount !== null && rec.settledAmount !== null) {
          rec.overageAmount = Math.max(0, rec.settledAmount - rec.upperBoundAmount);
        }
        rec.settledEventId = setEv.host.eventId;
        rec.settlementDigest = hashRef('settlement', {
          reservationId: resId,
          callId: rec.callId,
          outcome: outcomeVal,
          amount: rec.settledAmount,
          unit: rec.unit,
          quality: rec.settledQuality,
        }).sha256;
        rec.updatedAt = now();
        changed = true;
      }
      if (knownSettlement && rec.recoveredFromV2 && rec.settledEventId === setEv.host.eventId) {
        restoreSettledReservation(rec, intEv);
        rec.updatedAt = now();
        changed = true;
      }
    }
    return changed;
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
      strength = 'default',
      maxInputTokens = null,
      maxOutputTokens = null,
      maxTurns = 1,
      messages = null,
      promptText = null,
      isAcceptance = false,
      countCall = true,
      round = null,
    } = request;

    if (!provider || !model) {
      return { ok: false, error: 'INVALID_RESERVATION' };
    }

    // Host always derives family, paid, unit, and upperBoundAmount from channel policy & pricing.
    const vendorPolicy = resolveModelVendorPolicy(model, request.family || provider);
    const family = vendorPolicy.vendorKnown ? vendorPolicy.vendor : (request.family || provider);
    const bound = estimateCallCostBound({
      provider,
      model,
      maxInputTokens,
      maxOutputTokens,
      maxTurns,
      messages,
      promptText,
      pricingTable,
    });
    if (!bound.ok) return bound;

    const { paid, unit, upperBoundAmount } = bound;
    const effectiveCountCall = countCall !== false;
    const digestPayload = {
      reservationId, purpose, provider, model, family, strength, unit, upperBoundAmount,
      paid: Boolean(paid), isAcceptance: Boolean(isAcceptance),
      ...(effectiveCountCall ? {} : { countCall: false }),
    };
    const reservationRef = hashRef('usage-reservation', digestPayload);
    const digest = reservationRef.sha256;

    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      const synced = syncFromAutonomyEvents(state);
      const prev = state.reservations[reservationId];
      if (prev) {
        if (prev.recoveredFromV2) {
          if (prev.reservationRefSha256 && prev.reservationRefSha256 !== digest) {
            if (synced) saveState(state);
            return { ok: false, error: 'RESERVATION_CONFLICT', detail: `预留键 ${reservationId} 内容冲突。` };
          }
          const recoveredGrantIndexes = restoreGrantIndexes(digestPayload);
          if (paid && recoveredGrantIndexes.length === 0) {
            if (synced) saveState(state);
            return { ok: false, error: 'SPEND_RECOVERY_NEEDS_OWNER', detail: '无法恢复确认卡的原付费授权。' };
          }
          Object.assign(prev, {
            digest,
            reservationRefSha256: digest,
            provider,
            model,
            family,
            strength,
            unit,
            upperBoundAmount,
            maxInputTokens: bound.maxInputTokens,
            maxOutputTokens: bound.maxOutputTokens,
            paid: Boolean(paid),
            isAcceptance: Boolean(isAcceptance),
            grantIndex: recoveredGrantIndexes[0] ?? -1,
            recoveredGrantIndexes,
            overageAmount: prev.settledAmount === null ? 0 : Math.max(0, prev.settledAmount - upperBoundAmount),
            unknownRecoveryHold: Boolean(paid),
            recoveredFromV2: false,
            updatedAt: now(),
          });
          saveState(state);
          return { ok: true, repeated: true, reservation: structuredClone(prev) };
        }
        if (synced) saveState(state);
        if (prev.digest !== digest) {
          return { ok: false, error: 'RESERVATION_CONFLICT', detail: `预留键 ${reservationId} 内容冲突。` };
        }
        return { ok: true, repeated: true, reservation: structuredClone(prev) };
      }

      const summary = summarizeLedgerState(state, card);
      const ownerChat = ownerChatDailyCapFen !== null && unit === 'cny_fen'
        && ['owner_chat', 'drafting', 'discussion', 'plan_review'].includes(purpose);

      if (approvalRef && Date.parse(card.deadline) <= now()) {
        if (synced) saveState(state);
        return { ok: false, error: 'APPROVAL_EXPIRED', detail: '确认卡已过期。' };
      }

      if (paid && (summary.hasOverage || summary.hasRecoveryHold)) {
        if (synced) saveState(state);
        return summary.hasOverage
          ? { ok: false, error: 'SPEND_OVERAGE_NEEDS_OWNER', detail: '单笔实报已超出预留上界，需要老板处理后才能继续付费。' }
          : { ok: false, error: 'SPEND_RECOVERY_NEEDS_OWNER', detail: '补回的费用金额未知，已占满卡上额度，请先结算或由老板处理。' };
      }

      // Fail closed on paid calls without approved paidGrants before call-count/unit checks.
      if (paid && !ownerChat && (!Array.isArray(card.paidGrants) || card.paidGrants.length === 0)) {
        if (synced) saveState(state);
        return { ok: false, error: 'PAID_MODEL_UNAUTHORIZED', detail: '未经确认卡授权的付费模型禁止调用。' };
      }

      // 1) Call count inequality (acceptanceReserve calls are drawn once without double-counting)
      // X7 ②：写手工具循环的后续轮次传 countCall:false，不单独占确认卡调用次数（仍严格受下方 ¥ 上限与 paidGrants 约束）。
      if (effectiveCountCall) {
        const nextAcceptanceCalls = summary.acceptanceCallsConsumed + (isAcceptance ? 1 : 0);
        const remAcceptanceCalls = Math.max(0, (card.budget.acceptanceReserve.calls || 0) - nextAcceptanceCalls);
        if (summary.callsReservedAndUsed + 1 + remAcceptanceCalls > card.budget.maxCalls) {
          if (synced) saveState(state);
          return { ok: false, error: 'CALL_BUDGET_EXCEEDED', detail: '已达到确认卡总调用次数上限（需保留必需验收次数）。' };
        }
      }

      // 2) Per-native-unit spend inequality (cross-unit conversion is strictly forbidden)
      if (paid || upperBoundAmount > 0) {
        if (!summary.maxSpendMap.has(unit)) {
          if (synced) saveState(state);
          return { ok: false, error: 'UNDECLARED_SPEND_UNIT', detail: `确认卡未声明计费单位 ${unit}。` };
        }
        const unitLimit = summary.maxSpendMap.get(unit);
        const currentUnitUsedAndHeld = (summary.spendTotalsByUnit[unit] ?? 0)
          + (summary.unknownHeldByUnit[unit] ?? 0)
          + (summary.inFlightSpendByUnit[unit] ?? 0);
        const nextAccSpend = (summary.acceptanceSpendConsumedByUnit[unit] ?? 0) + (isAcceptance ? upperBoundAmount : 0);
        const remAccSpend = Math.max(0, (summary.reserveSpendMap.get(unit) ?? 0) - nextAccSpend);
        if (currentUnitUsedAndHeld + upperBoundAmount + remAccSpend > unitLimit) {
          if (synced) saveState(state);
          return { ok: false, error: 'SPEND_BUDGET_EXCEEDED', detail: `单位 ${unit} 费用超出确认卡硬上限。` };
        }
      }

      // 3) Paid authorization grant check
      const auth = ownerChat ? { ok: true, grantIndex: -1 } : checkPaidAuthorization({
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
      if (!auth.ok) {
        if (synced) saveState(state);
        return auth;
      }

      let reservedEventId = null;
      if (recordV2) {
        const existingReserved = readCommittedRunV2Events().find(
          (e) => e.action === 'usage.reserved' && e.host?.reservationId === reservationId
        );
        if (existingReserved) {
          reservedEventId = existingReserved.host.eventId;
        } else {
          const receipt = autonomyStore.appendInternal({
            action: 'usage.reserved',
            scope: runScope,
            causationId: null,
            host: {
              reservationId,
              purpose,
              reservationRef,
            },
          });
          reservedEventId = receipt.eventId;
        }
      }

      const record = {
        reservationId,
        digest,
        reservationRefSha256: digest,
        status: 'reserved',
        purpose,
        provider,
        model,
        family,
        strength,
        unit,
        upperBoundAmount,
        maxInputTokens: bound.maxInputTokens,
        maxOutputTokens: bound.maxOutputTokens,
        paid: Boolean(paid),
        isAcceptance: Boolean(isAcceptance),
        countCall: effectiveCountCall,
        grantIndex: auth.grantIndex,
        round,
        reservedEventId,
        effectId: null,
        intendedEventId: null,
        resolvedEventId: null,
        settledEventId: null,
        doNotResend: false,
        callId: null,
        outcome: null,
        settledAmount: null,
        settledQuality: null,
        released: 0,
        overageAmount: 0,
        settlementDigest: null,
        recoveredFromV2: false,
        createdAt: now(),
        updatedAt: now(),
      };
      state.reservations[reservationId] = record;
      saveState(state);
      return { ok: true, repeated: false, reservation: structuredClone(record) };
    }, lockOpts);
  }

  async function markIntended(reservationId, { effectId = randomUUID(), round = null } = {}) {
    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      const synced = syncFromAutonomyEvents(state);
      const rec = state.reservations[reservationId];
      if (!rec) {
        if (synced) saveState(state);
        return { ok: false, error: 'RESERVATION_NOT_FOUND' };
      }
      if (rec.status === 'intended' && rec.effectId === effectId) {
        if (synced) saveState(state);
        return { ok: true, repeated: true, reservation: structuredClone(rec) };
      }
      if (rec.status !== 'reserved' || rec.recoveredFromV2 || rec.unknownRecoveryHold) {
        if (synced) saveState(state);
        return { ok: false, error: 'INVALID_RESERVATION_STATE' };
      }

      const targetRound = round !== null ? round : rec.round;
      const scope = targetRound !== null ? { ...runScope, round: targetRound } : runScope;
      let intendedEventId = null;
      if (recordV2) {
        const existingInt = readCommittedRunV2Events().find(
          (e) => e.action === 'effect.intended'
            && (e.host?.effectId === effectId || (rec.reservedEventId && e.causationId === rec.reservedEventId))
        );
        if (existingInt) {
          intendedEventId = existingInt.host.eventId;
        } else {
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
      }

      rec.status = 'intended';
      rec.effectId = effectId;
      rec.round = targetRound;
      rec.intendedEventId = intendedEventId;
      rec.updatedAt = now();
      saveState(state);
      return { ok: true, repeated: false, reservation: structuredClone(rec) };
    }, lockOpts);
  }

  async function abortUnsent(reservationId, { reason = 'unsent_abort', failedDiscussion = false } = {}) {
    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      const synced = syncFromAutonomyEvents(state);
      const rec = state.reservations[reservationId];
      if (!rec) {
        if (synced) saveState(state);
        return { ok: false, error: 'RESERVATION_NOT_FOUND' };
      }
      if (rec.status === 'aborted_unsent') {
        if (synced) saveState(state);
        return { ok: true, repeated: true, released: rec.upperBoundAmount };
      }
      // Only zero-cost discussion failures can release an intended call.
      const releaseFailedDiscussion = failedDiscussion && !recordV2
        && ['drafting', 'owner_chat'].includes(rec.purpose) && rec.paid === false;
      if (rec.status === 'intended' && !releaseFailedDiscussion) {
        if (synced) saveState(state);
        return { ok: false, error: 'SEND_STATE_AMBIGUOUS', detail: '外调意图已记录，不可当作未发送释放。' };
      }
      if (rec.status !== 'reserved' && rec.status !== 'intended') {
        if (synced) saveState(state);
        return { ok: false, error: 'INVALID_RESERVATION_STATE' };
      }
      rec.status = 'aborted_unsent';
      rec.outcome = reason;
      rec.released = rec.upperBoundAmount;
      rec.updatedAt = now();
      saveState(state);
      return { ok: true, repeated: false, released: rec.upperBoundAmount };
    }, lockOpts);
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
      const synced = syncFromAutonomyEvents(state);
      const rec = state.reservations[reservationId];
      if (!rec) {
        if (synced) saveState(state);
        return { ok: false, error: 'RESERVATION_NOT_FOUND' };
      }

      if (rec.recoveredFromV2 && rec.status !== 'settled') {
        if (synced) saveState(state);
        return { ok: false, error: 'SPEND_RECOVERY_NEEDS_OWNER', detail: '请先核对原预留及其结算单位。' };
      }
      if (unit !== null && unit !== undefined && unit !== rec.unit) {
        if (synced) saveState(state);
        return { ok: false, error: 'UNIT_MISMATCH', detail: `结算单位 ${unit} 与预留单位 ${rec.unit} 不一致。` };
      }

      const settledUnit = rec.unit;
      const isUnknown = amount === null || amount === undefined || callId === null || quality === 'unknown';
      if (!isUnknown && (!Number.isSafeInteger(amount) || amount < 0)) {
        if (synced) saveState(state);
        return { ok: false, error: 'INVALID_SETTLEMENT_AMOUNT' };
      }
      const nextSettledAmount = isUnknown ? null : amount;
      const nextSettledQuality = isUnknown ? 'unknown' : (quality === 'reported' ? 'reported' : 'estimated');
      const nextOutcome = String(outcome || 'ok');
      const settlementDigest = hashRef('settlement', {
        reservationId,
        callId: callId ?? null,
        outcome: nextOutcome,
        amount: nextSettledAmount,
        unit: settledUnit,
        quality: nextSettledQuality,
      }).sha256;

      if (rec.status === 'settled') {
        if (synced) saveState(state);
        if (rec.settlementDigest && rec.settlementDigest !== settlementDigest) {
          return { ok: false, error: 'SETTLEMENT_CONFLICT', detail: `预留 ${reservationId} 结算异文冲突。` };
        }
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
      if (rec.status === 'reserved') {
        if (synced) saveState(state);
        return { ok: false, error: 'INTENT_NOT_RECORDED', detail: '未记录外调发出意图前不可结算。' };
      }
      if (rec.status !== 'intended') {
        if (synced) saveState(state);
        return { ok: false, error: 'INVALID_RESERVATION_STATE' };
      }

      const released = isUnknown ? 0 : Math.max(0, rec.upperBoundAmount - nextSettledAmount);
      const overageAmount = isUnknown ? 0 : Math.max(0, nextSettledAmount - rec.upperBoundAmount);

      let resolvedEventId = rec.resolvedEventId || null;
      let settledEventId = rec.settledEventId || null;
      if (recordV2) {
        const committed = readCommittedRunV2Events();
        if (rec.effectId) {
          const existingResolved = committed.find(
            (e) => e.action === 'effect.resolved' && e.host?.effectId === rec.effectId
          );
          if (existingResolved) {
            resolvedEventId = existingResolved.host.eventId;
          } else {
            const effectScope = rec.round !== null ? { ...runScope, round: rec.round } : runScope;
            resolvedEventId = autonomyStore.appendInternal({
              action: 'effect.resolved',
              scope: effectScope,
              causationId: rec.intendedEventId || null,
              host: {
                effectId: rec.effectId,
                outcome: nextOutcome,
                evidenceRef: hashRef('effect-evidence', {
                  reservationId, callId, outcome: nextOutcome, settledAmount: nextSettledAmount, settledQuality: nextSettledQuality,
                }),
              },
            }).eventId;
          }
        }
        const existingSettled = committed.find(
          (e) => e.action === 'usage.settled' && e.host?.reservationId === reservationId
        );
        if (existingSettled) {
          settledEventId = existingSettled.host.eventId;
        } else {
          settledEventId = autonomyStore.appendInternal({
            action: 'usage.settled',
            scope: runScope,
            causationId: rec.reservedEventId || null,
            host: {
              reservationId,
              callId: callId ?? null,
              amount: nextSettledAmount,
              unit: settledUnit,
              quality: nextSettledQuality,
              released,
            },
          }).eventId;
        }
      }

      rec.status = 'settled';
      rec.callId = callId ?? null;
      rec.outcome = nextOutcome;
      rec.settledAmount = nextSettledAmount;
      rec.settledQuality = nextSettledQuality;
      rec.released = released;
      rec.overageAmount = overageAmount;
      rec.settlementDigest = settlementDigest;
      rec.resolvedEventId = resolvedEventId;
      rec.settledEventId = settledEventId;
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
          amount: nextSettledAmount,
          quality: nextSettledQuality,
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
        amount: nextSettledAmount,
        unit: settledUnit,
        quality: nextSettledQuality,
        released,
        overageAmount,
      };
    }, lockOpts);
  }

  async function recordLocalTest({ testId, durationMs = 0, passed = false } = {}) {
    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      syncFromAutonomyEvents(state);
      state.localTests.push({
        testId: String(testId || randomUUID()),
        durationMs: Math.max(0, Number(durationMs) || 0),
        passed: Boolean(passed),
        modelCalls: 0,
        recordedAt: now(),
      });
      saveState(state);
      return { ok: true, localTestsCount: state.localTests.length };
    }, lockOpts);
  }

  async function reconcileOnRestart() {
    return withLedgerLock(lockKey, lockFilePath, () => {
      const state = loadOrInitState();
      let changed = syncFromAutonomyEvents(state);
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
    }, lockOpts);
  }

  function previewWork(requests, { requiredReviewCalls = 0 } = {}) {
    const summary = summarizeLedgerState(loadOrInitState(), card);
    const shortCalls = Math.max(0, requests.length - summary.callsRemainingForWork,
      requests.length + requiredReviewCalls - summary.callsRemainingTotal);
    if (shortCalls) return { ok: false, error: 'CALL_BUDGET_EXCEEDED', addedCalls: shortCalls };
    const usedByGrantIndex = new Map(summary.usedByGrantIndex);
    const spend = new Map();
    for (const request of requests) {
      const bound = estimateCallCostBound({ ...request, pricingTable });
      if (!bound.ok) return bound;
      if (!bound.paid) continue;
      if (summary.hasRecoveryHold || summary.hasOverage) return { ok: false, error: 'SPEND_RECOVERY_NEEDS_OWNER' };
      const family = resolveModelVendorPolicy(request.model, request.provider).vendor;
      const auth = checkPaidAuthorization({ ...request, ...bound, family, paidGrants: card.paidGrants, usedByGrantIndex });
      if (!auth.ok) return auth;
      const { unit, upperBoundAmount } = bound;
      const amount = (spend.get(unit) || 0) + upperBoundAmount;
      const available = summary.remainingSpendByUnit[unit]?.availableForWork || 0;
      if (amount > available) return { ok: false, error: 'SPEND_BUDGET_EXCEEDED', unit, addedSpend: amount - available };
      spend.set(unit, amount);
      usedByGrantIndex.set(auth.grantIndex, (usedByGrantIndex.get(auth.grantIndex) || 0) + upperBoundAmount);
    }
    return { ok: true };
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
    previewWork,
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

function matchesPaidGrant(descriptor, strength, role, paidGrants, unit) {
  const purpose = role === 'leader' ? 'drafting' : role === 'reviewer' ? 'review' : 'work';
  return (Array.isArray(paidGrants) ? paidGrants : []).some((g) => (
    g && g.provider === descriptor.memberId
    && g.model === descriptor.model
    && g.family === descriptor.vendor
    && g.strength === strength
    && g.purpose === purpose
    && g.unit === unit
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
    if (bound.paid && !desc.supportedStrengths.some(level => matchesPaidGrant(desc, level, role, paidGrants, bound.unit))) {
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
      paid: bound.paid,
      nativeUnit: bound.unit,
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
  allowPendingPaidApproval = false,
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
  const requiresPaidApproval = !entry.eligible && allowPendingPaidApproval
    && entry.ineligibleReasons.length === 1 && entry.ineligibleReasons[0] === 'PAID_MODEL_UNAUTHORIZED';
  if (!entry.eligible && !requiresPaidApproval) {
    return {
      ok: false,
      error: 'INELIGIBLE_SELECTION',
      reasons: entry.ineligibleReasons,
      detail: `${selected.memberId}:${selected.model} 不符合资格：${entry.ineligibleReasons.join(', ')}`,
    };
  }
  // S3F2：负责人常把示例里的 strength:'default' 照抄给没有 default 档的模型
  // （如 deepseek-v4-pro 只有 low/medium/high），真跑整单因此失败、已花的钱白花。
  // 约定：档位只做纠正不做拒绝——不在该模型 supportedStrengths 里就换成它的默认档，
  // 并通过 strengthAdjusted 让调用方记一笔。
  const requestedStrength = selected.strength || entry.defaultStrength;
  let chosenStrength = requestedStrength;
  let strengthAdjusted = null;
  if (!entry.supportedStrengths.includes(chosenStrength)) {
    const fallback = entry.defaultStrength || entry.supportedStrengths[0] || null;
    if (!fallback) {
      return {
        ok: false,
        error: 'UNSUPPORTED_STRENGTH',
        detail: `${selected.memberId}:${selected.model} 不支持推理强度 ${chosenStrength}，且没有可回退的默认档位。`,
      };
    }
    strengthAdjusted = { from: chosenStrength, to: fallback, supported: entry.supportedStrengths.slice() };
    chosenStrength = fallback;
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
    ...(strengthAdjusted ? { strengthAdjusted } : {}),
    ...(requiresPaidApproval ? { requiresPaidApproval: true } : {}),
  };
}

/**
 * Builds the cost/call multiplier plan and card summary for independent candidate generation.
 */
function buildIndependentAlternativesPlan({
  members = [],
  comparisonCalls = 1,
  reviewCalls = 1,
  reviewSpec = null,
  baselineTreeHash,
  pricingTable = DEFAULT_PRICING_TABLE,
} = {}) {
  if (!Array.isArray(members) || members.length < 1 || members.length > 16) {
    return { ok: false, error: 'INVALID_ALTERNATIVE_MEMBERS', detail: '各自独立模式必须指定 1 到 16 名成员。' };
  }
  if (typeof baselineTreeHash !== 'string' || !/^[a-f0-9]{64}$/.test(baselineTreeHash)) {
    return { ok: false, error: 'INVALID_BASELINE_HASH', detail: '缺少有效的基线树散列。' };
  }

  const seen = new Set();
  const perCandidate = [];
  const memberIds = [];
  const totalSpendMap = new Map();
  let writerTotalCalls = 0;

  for (const raw of members) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, error: 'INVALID_ALTERNATIVE_MEMBERS' };
    }
    const memberId = typeof raw.memberId === 'string' && raw.memberId.trim() ? raw.memberId.trim() : '';
    const provider = typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : memberId;
    const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : provider;
    const strength = typeof raw.strength === 'string' && raw.strength.trim() ? raw.strength.trim() : 'default';
    const estimatedCalls = Number.isSafeInteger(raw.estimatedCalls) && raw.estimatedCalls >= 1 ? raw.estimatedCalls : 2;
    if (!memberId || seen.has(memberId)) {
      return { ok: false, error: 'DUPLICATE_ALTERNATIVE_MEMBER', detail: `成员 ${memberId || '(空)'} 重复或无效。` };
    }
    seen.add(memberId);
    memberIds.push(memberId);

    const bound = estimateCallCostBound({
      provider,
      model,
      promptText: raw.promptText || '',
      maxOutputTokens: Number.isSafeInteger(raw.maxOutputTokens) ? raw.maxOutputTokens : DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS,
      pricingTable,
    });
    if (!bound.ok) return bound;

    const spend = bound.paid
      ? [{ unit: bound.unit, amount: bound.upperBoundAmount * estimatedCalls }]
      : [{ unit: 'calls', amount: 0 }];
    for (const s of spend) {
      totalSpendMap.set(s.unit, (totalSpendMap.get(s.unit) || 0) + s.amount);
    }
    writerTotalCalls += estimatedCalls;
    perCandidate.push({
      memberId,
      provider,
      model,
      strength,
      paid: Boolean(bound.paid),
      calls: estimatedCalls,
      spend,
    });
  }

  const compCalls = Number.isSafeInteger(comparisonCalls) && comparisonCalls >= 0 ? comparisonCalls : 1;
  const revCalls = Number.isSafeInteger(reviewCalls) && reviewCalls >= 0 ? reviewCalls : 1;
  const overheadCalls = compCalls + revCalls;
  const overheadSpendMap = new Map();
  if (reviewSpec && reviewSpec.provider && reviewSpec.model && revCalls > 0) {
    const revBound = estimateCallCostBound({
      provider: reviewSpec.provider,
      model: reviewSpec.model,
      promptText: reviewSpec.promptText || '',
      maxOutputTokens: DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS,
      pricingTable,
    });
    if (!revBound.ok) return revBound;
    if (revBound.paid) {
      const revAmt = revBound.upperBoundAmount * revCalls;
      overheadSpendMap.set(revBound.unit, (overheadSpendMap.get(revBound.unit) || 0) + revAmt);
      totalSpendMap.set(revBound.unit, (totalSpendMap.get(revBound.unit) || 0) + revAmt);
    }
  }
  if (overheadSpendMap.size === 0) overheadSpendMap.set('calls', 0);

  const count = members.length;
  const totalCalls = writerTotalCalls + overheadCalls;
  const spendList = (m) => [...m.entries()].map(([unit, amount]) => ({ unit, amount }));
  const singleBaseline = { calls: perCandidate[0].calls, spend: perCandidate[0].spend.map((s) => ({ ...s })) };
  const comparisonAndReviewEstimate = {
    calls: overheadCalls,
    comparisonCalls: compCalls,
    reviewCalls: revCalls,
    spend: spendList(overheadSpendMap),
  };
  const totalEstimate = { calls: totalCalls, spend: spendList(totalSpendMap) };
  const multiplierNotice = `同规格约 ${count} 倍额度`;
  const summaryText = `${count} 人，写手用量约 ${count} 倍，预计共 ${totalCalls} 次（比较与最终异厂复核另占 ${overheadCalls} 次）；${multiplierNotice}`;

  return {
    ok: true,
    count,
    multiplier: count,
    memberIds,
    singleBaseline,
    perCandidate,
    comparisonAndReviewEstimate,
    totalEstimate,
    multiplierNotice,
    summaryText,
    alternatives: {
      count,
      perCandidate: perCandidate.map(({ memberId, calls, spend }) => ({ memberId, calls, spend })),
      multiplier: count,
      baselineRef: { kind: 'baseline', sha256: baselineTreeHash },
      selectionRule: 'one',
      candidates: [],
    },
  };
}

/**
 * Builds and freezes a v2 autonomy confirmation card for owner-initiated independent mode.
 */
function buildIndependentAutonomyCard({
  cardId,
  spaceId,
  bindingEpoch,
  modeRevision = 0,
  goal,
  acceptanceIds = ['A1'],
  testFingerprint = '0'.repeat(64),
  deadline,
  roundLeader = { provider: 'openai', model: 'codex-cli', family: 'openai', settingsRevision: 0, round: 1 },
  allowedPaths = ['.'],
  capabilities = ['projectWrite', 'projectRead', 'text'],
  quality = 'balanced',
  selections = [],
  referenceSnapshotRef = { kind: 'reference-snapshot', sha256: '0'.repeat(64) },
  plan,
  paidGrants = [],
  maxCalls = null,
  maxSpend = null,
  risks = ['各自独立副本分别生成候选，只选中唯一候选进入测试、复核与发布'],
  assumptions = ['由老板显式选择 N 名成员，互不可见且不自动转派'],
  decompositionReason = '各自独立生成候选，由老板按候选 ID 选定唯一一份进入最终测试、异厂复核与发布',
} = {}) {
  const effectiveMaxCalls = Number.isSafeInteger(maxCalls) && maxCalls >= plan.totalEstimate.calls
    ? maxCalls
    : plan.totalEstimate.calls + 4;
  const effectiveMaxSpend = Array.isArray(maxSpend) && maxSpend.length > 0
    ? maxSpend
    : plan.totalEstimate.spend;
  const revCalls = plan.comparisonAndReviewEstimate.reviewCalls;
  const budget = buildCardBudget({
    estimatedCalls: plan.totalEstimate.calls,
    estimatedSpend: plan.totalEstimate.spend,
    maxCalls: effectiveMaxCalls,
    maxSpend: effectiveMaxSpend,
    acceptanceReserve: { calls: revCalls, spend: [] },
    draftingUsed: { calls: 0, spend: [] },
  });
  const finalSelections = Array.isArray(selections) && selections.length > 0
    ? selections
    : plan.perCandidate.map((c) => {
        const fam = resolveModelVendorPolicy(c.model, c.provider).vendor;
        return {
          role: 'writer',
          selected: {
            memberId: c.memberId,
            provider: c.provider,
            model: c.model,
            family: fam,
            strength: c.strength,
            quotaSource: c.paid ? '按量计费' : '免费/订阅',
            paid: c.paid,
          },
          alternatives: [],
          selectionReason: '老板各自独立模式显式指定',
          deviationReason: null,
        };
      });

  const card = {
    cardId,
    cardVersion: 2,
    planRevision: 1,
    priorApprovalRef: null,
    source: 'owner',
    spaceId,
    bindingEpoch,
    modeRevision,
    goal,
    acceptanceIds,
    testFingerprint,
    risks,
    deadline,
    roundLeader,
    scopePolicy: { paths: allowedPaths, acceptanceIds, capabilities, quality },
    selections: finalSelections,
    referenceSnapshotRef,
    budget,
    paidGrants,
    collaboration: {
      mode: 'independent',
      source: 'owner',
      memberIds: plan.memberIds,
      discussionMaxCalls: 0,
    },
    alternatives: plan.alternatives,
    assumptions,
    decompositionReason,
    clarificationRef: null,
  };
  return freezeAutonomyCard(card);
}

module.exports = {
  PRICING_REVISION,
  DEFAULT_PRICING_TABLE,
  DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS,
  COLD_START_BASELINES,
  defaultIsPidAlive,
  estimatePromptInputTokens,
  lookupPricing,
  estimateCallCostBound,
  computeActualSpend,
  buildCardBudget,
  computeRoleSplitAcceptanceReserve,
  buildRoleSplitCardBudget,
  checkPaidAuthorization,
  authorizeDraftingCall,
  createDraftingApprovalStore,
  openBudgetLedger,
  openSpendHistoryStore,
  openTrackRecordStore,
  buildLeaderReferenceTable,
  validateSelectionDeviation,
  buildIndependentAlternativesPlan,
  buildIndependentAutonomyCard,
  freezeAutonomyCard,
};
