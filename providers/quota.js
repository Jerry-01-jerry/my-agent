// 主进程额度状态、冷却时钟、官方余额查询、Codex app-server 探针与实际调用记账。
// 安全红线：
// - 只在主进程使用宿主配置向固定官方主机发余额请求，拒绝重定向；
// - 绝不读 ~/.codex 下任何文件（只走官方 codex app-server stdio 协议）；
// - 对外 DTO 与磁盘 quota.json 仅含展示数值与枚举，绝不含 key、headers、原始响应、stderr 或账户标识。
const { killCliProcGroup } = require('../workers/cli-review-common');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  findCodexBinary,
  buildProjectCliEnv,
  createJsonlLineParser,
} = require('./openai');
const {
  setQuotaObserver,
  getQuotaObserver,
  notifyInferenceStart,
  notifyInferenceEnd,
} = require('./chat-completions');

const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
const KIMI_BALANCE_URL = 'https://api.moonshot.cn/v1/users/me/balance';
const ALLOWED_BALANCE_HOSTS = new Set(['api.deepseek.com', 'api.moonshot.cn', 'api.moonshot.ai']);

const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000; // 30 分钟
const SHORT_BACKOFF_BASE_MS = 30 * 1000; // P1-6: 限速短退避 30s 起、翻倍、最多 3 次
const SHORT_BACKOFF_MAX_MS = 120 * 1000;
const SHORT_BACKOFF_MAX_ATTEMPTS = 3;
const ESCALATING_429_STEPS_MS = [5 * 60 * 1000, 10 * 60 * 1000, 20 * 60 * 1000, 30 * 60 * 1000]; // P1-6: 无 reset 的 429 首次 5 分钟逐级加长至 30 分钟
const MIN_POLL_INTERVAL_MS = 5 * 60 * 1000; // 每家至少间隔 5 分钟
const HTTP_TIMEOUT_MS = 8000;
const CODEX_PROBE_TIMEOUT_MS = 6000;
const CNY_WARN_THRESHOLD = 1;
const CODEX_WARN_PERCENT = 80;
const NEAR_RESET_FIVE_HOUR_MS = 60 * 60 * 1000;
const NEAR_RESET_WEEKLY_MS = 24 * 60 * 60 * 1000;
const NEAR_RESET_SURPLUS_PERCENT = 20;
const ALL_PROVIDER_IDS = ['deepseek', 'openai', 'kimi', 'gemini', 'doubao', 'qoder', 'codebuddy', 'zhipu', 'kiro', 'autoclaw', 'copilot'];
const ESTIMATED_PROVIDER_IDS = new Set(['gemini', 'doubao', 'qoder', 'codebuddy', 'zhipu', 'kiro', 'autoclaw', 'copilot']);
const API_PROBE_CHANNELS = new Set(['deepseek', 'kimi', 'openai_codex']);

// ── 工具函数 ────────────────────────────────────────────────────────────────

function channelKeyOf(providerId, channel = null) {
  if (providerId === 'openai') {
    return channel === 'api' || channel === 'openai_api' ? 'openai_api' : 'openai_codex';
  }
  return String(providerId || '');
}

function localDateKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatLocalTime(ts, nowTs = Date.now()) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (localDateKey(ts) === localDateKey(nowTs)) {
    return `${hh}:${mm}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

function formatRecoveryText(resetAtMs, nowTs = Date.now()) {
  if (typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) && resetAtMs > nowTs) {
    const t = formatLocalTime(resetAtMs, nowTs);
    if (t) return `预计 ${t} 恢复`;
  }
  return '未知，30 分钟后再试';
}

// 解析 HTTP Retry-After 头（支持秒数与 HTTP-date）
function parseRetryAfter(rawHeader, nowTs = Date.now()) {
  if (rawHeader === null || rawHeader === undefined) return null;
  const s = String(rawHeader).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const secs = Number(s);
    if (Number.isFinite(secs) && secs > 0 && secs < 365 * 24 * 3600) {
      const ms = Math.round(secs * 1000);
      return { retryAfterMs: ms, resetAtMs: nowTs + ms };
    }
    return null;
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed) && parsed > nowTs) {
    return { retryAfterMs: parsed - nowTs, resetAtMs: parsed };
  }
  return null;
}

// P2-2: 原子写盘（fsync 临时文件 + rename + fsync 目录）
function writeJsonAtomicSecure(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) {}
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (_) {}
  try {
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch (_) {}
}

// P2-7: 检查 URL 属于官方白名单主机（且与业务调用同主机）
function isAllowedBalanceHost(rawUrl, expectedHost = null) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (!ALLOWED_BALANCE_HOSTS.has(parsed.hostname)) return false;
    if (expectedHost && parsed.hostname !== expectedHost) return false;
    return true;
  } catch (_) {
    return false;
  }
}

// 默认安全 HTTP GET：固定白名单主机、拒绝重定向、带超时
async function defaultHttpGet(url, { headers = {}, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  if (!isAllowedBalanceHost(url)) {
    return { ok: false, status: 0, error: 'DISALLOWED_HOST', json: null };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_) {
      json = null;
    }
    return { ok: res.ok, status: res.status, json };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: controller.signal.aborted ? 'TIMEOUT' : 'NETWORK',
    };
  } finally {
    clearTimeout(timer);
  }
}

// ── 官方余额解析 ────────────────────────────────────────────────────────────

function parseStrictBalanceAmount(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

async function fetchDeepSeekBalance(apiKey, { httpGet = defaultHttpGet, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    return { status: 'unconfigured', amount: null, currency: null, isAvailable: null };
  }
  const res = await httpGet(DEEPSEEK_BALANCE_URL, {
    headers: {
      Accept: 'application/json',
      Authorization: 'Bearer ' + apiKey.trim(),
    },
    timeoutMs,
  });
  if (!res || !res.ok || !res.json || typeof res.json !== 'object') {
    return { status: 'error', amount: null, currency: null, isAvailable: null };
  }
  const data = res.json;
  const isAvailable = typeof data.is_available === 'boolean' ? data.is_available : null;
  const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];

  const pick = (cur) => {
    const item = infos.find((x) => x && String(x.currency || '').toUpperCase() === cur);
    if (!item) return null;
    const num = parseStrictBalanceAmount(item.total_balance);
    if (num === null) return null;
    return { amount: num, currency: cur };
  };

  const cny = pick('CNY');
  if (cny) {
    return { status: 'ok', amount: cny.amount, currency: 'CNY', isAvailable };
  }
  const usd = pick('USD');
  if (usd) {
    return { status: 'ok', amount: usd.amount, currency: 'USD', isAvailable };
  }
  // 其他币种或空列表
  for (const item of infos) {
    if (!item || typeof item.currency !== 'string') continue;
    const num = parseStrictBalanceAmount(item.total_balance);
    if (num !== null) {
      return { status: 'ok', amount: num, currency: item.currency.toUpperCase(), isAvailable };
    }
  }
  return { status: 'unknown', amount: null, currency: null, isAvailable };
}

async function fetchKimiBalance(apiKey, { httpGet = defaultHttpGet, timeoutMs = HTTP_TIMEOUT_MS, baseUrl } = {}) {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    return { status: 'unconfigured', amount: null, currency: null, isAvailable: null };
  }
  let url = KIMI_BALANCE_URL;
  if (baseUrl) {
    const international = isAllowedBalanceHost(baseUrl, 'api.moonshot.ai');
    if (international) url = 'https://api.moonshot.ai/v1/users/me/balance';
    else if (!isAllowedBalanceHost(baseUrl, 'api.moonshot.cn')) {
      return { status: 'error', amount: null, currency: null, isAvailable: null };
    }
  }
  const res = await httpGet(url, {
    headers: {
      Accept: 'application/json',
      Authorization: 'Bearer ' + apiKey.trim(),
    },
    timeoutMs,
  });
  if (!res || !res.ok || !res.json || typeof res.json !== 'object') {
    return { status: 'error', amount: null, currency: null, isAvailable: null };
  }
  const body = res.json;
  const statusOk = body.status === true || body.code === 0;
  const rawAvail = body.data && body.data.available_balance;
  const num = parseStrictBalanceAmount(rawAvail);
  if (!statusOk || num === null) {
    return { status: 'unknown', amount: null, currency: null, isAvailable: null };
  }
  return {
    status: 'ok',
    amount: num,
    currency: url === KIMI_BALANCE_URL ? 'CNY' : 'USD',
    isAvailable: num > 0,
  };
}

// ── Codex 官方 app-server stdio 额度查询（不碰 ~/.codex 文件）─────────────────

function parseCodexWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mins = Number(raw.windowDurationMins);
  const used = Number(raw.usedPercent);
  const resetsSec = Number(raw.resetsAt);
  if (!Number.isFinite(mins) || mins <= 0) return null;
  if (!Number.isFinite(used) || used < 0 || used > 100) return null;
  const resetsAtMs = Number.isFinite(resetsSec) && resetsSec > 0 ? Math.round(resetsSec * 1000) : null;
  return {
    windowDurationMins: mins,
    usedPercent: Math.round(used * 10) / 10,
    resetsAtMs,
  };
}

function extractCodexRateLimitBuckets(result) {
  if (!result || typeof result !== 'object') return null;
  // 优先取 rateLimitsByLimitId.codex，缺省回退 result.rateLimits；绝不取其他产品桶
  const bucket =
    result.rateLimitsByLimitId &&
    typeof result.rateLimitsByLimitId === 'object' &&
    result.rateLimitsByLimitId.codex &&
    typeof result.rateLimitsByLimitId.codex === 'object'
      ? result.rateLimitsByLimitId.codex
      : result.rateLimits && typeof result.rateLimits === 'object'
        ? result.rateLimits
        : null;
  if (!bucket) return null;

  const rawWindows = [bucket.primary, bucket.secondary].filter(Boolean);
  let fiveHour = null;
  let weekly = null;
  for (const w of rawWindows) {
    const parsed = parseCodexWindow(w);
    if (!parsed) continue;
    if (parsed.windowDurationMins === 300) fiveHour = parsed;
    else if (parsed.windowDurationMins === 10080) weekly = parsed;
  }
  if (!fiveHour && !weekly) return null;
  return { fiveHour, weekly };
}

function buildCodexQuotaEnv(codexBin) {
  const env = buildProjectCliEnv({ codexBin });
  // 只保留 PATH / HOME / TMPDIR / LANG (+ CODEX_HOME 如设置)，绝不传入任何 HTTP/API 配置
  const out = {};
  for (const k of ['PATH', 'HOME', 'CODEX_HOME', 'TMPDIR', 'LANG']) {
    if (env[k] !== undefined) out[k] = env[k];
  }
  if (!out.TMPDIR) out.TMPDIR = os.tmpdir();
  return out;
}

async function probeCodexRateLimits({
  binFinder = findCodexBinary,
  spawnFn = spawn,
  timeoutMs = CODEX_PROBE_TIMEOUT_MS,
} = {}) {
  const bin = typeof binFinder === 'function' ? binFinder() : null;
  if (!bin) {
    return { status: 'unconfigured', fiveHour: null, weekly: null };
  }

  const cwd = fs.existsSync('/private/tmp') ? '/private/tmp' : os.tmpdir();
  let child;
  try {
    child = spawnFn(bin, ['app-server', '--listen', 'stdio://'], {
      cwd,
      env: buildCodexQuotaEnv(bin),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: true,
    });
  } catch (_) {
    return { status: 'unknown', fiveHour: null, weekly: null };
  }

  return new Promise((resolve) => {
    let settled = false;
    let stage = 'init'; // init -> read -> done

    const finish = async (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch (_) {}
      await killCliProcGroup(child, { graceMs: 300, maxWaitMs: 1200 });
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ status: 'unknown', fiveHour: null, weekly: null });
    }, timeoutMs);

    const parser = createJsonlLineParser((msg) => {
      if (settled || !msg || typeof msg !== 'object') return;
      if (stage === 'init' && msg.id === 1) {
        if (msg.error || !msg.result) {
          finish({ status: 'unknown', fiveHour: null, weekly: null });
          return;
        }
        stage = 'read';
        try {
          child.stdin.write(
            JSON.stringify({ method: 'initialized' }) + '\n' +
            JSON.stringify({ id: 2, method: 'account/rateLimits/read' }) + '\n'
          );
        } catch (_) {
          finish({ status: 'unknown', fiveHour: null, weekly: null });
        }
        return;
      }
      if (stage === 'read' && msg.id === 2) {
        if (msg.error || !msg.result) {
          finish({ status: 'unknown', fiveHour: null, weekly: null });
          return;
        }
        stage = 'done';
        const parsed = extractCodexRateLimitBuckets(msg.result);
        if (!parsed) {
          finish({ status: 'unknown', fiveHour: null, weekly: null });
          return;
        }
        finish({
          status: 'ok',
          fiveHour: parsed.fiveHour,
          weekly: parsed.weekly,
        });
      }
    });

    if (child.stdin) {
      child.stdin.on('error', () => {});
      try {
        child.stdin.write(
          JSON.stringify({
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'my_agent_quota_probe', version: '1' } },
          }) + '\n'
        );
      } catch (_) {
        finish({ status: 'unknown', fiveHour: null, weekly: null });
        return;
      }
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (!settled) parser.push(chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', () => {}); // 丢弃 stderr，不进日志/DTO
    }

    child.on('error', () => {
      finish({ status: 'unknown', fiveHour: null, weekly: null });
    });
    child.on('close', () => {
      if (!settled) {
        parser.flush();
        if (!settled) finish({ status: 'unknown', fiveHour: null, weekly: null });
      }
    });
  });
}

// ── 额度参考表视图 ──────────────────────────────────────────────────────────

function formatBalanceDisplay(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '未知';
  if (currency === 'CNY') return `¥${amount.toFixed(2)}`;
  if (currency === 'USD') return `$${amount.toFixed(2)}`;
  return currency ? `${amount} ${currency}` : String(amount);
}

/**
 * Builds the leader-facing quota reference view from a public quota snapshot.
 * Unknown balances and estimated channels are kept strictly as null (never coerced to 0).
 */
function buildQuotaReferenceView(snapshot, { nowTs = snapshot?.updatedAt ?? Date.now() } = {}) {
  const providers = {};
  const sourceProviders = (snapshot && snapshot.providers) || {};

  for (const [id, p] of Object.entries(sourceProviders)) {
    if (!p || typeof p !== 'object') continue;
    const cooldown = p.cooldown || null;
    const base = {
      id,
      source: p.source,
      status: p.status,
      stale: Boolean(p.stale),
      fetchedAt: p.fetchedAt ?? null,
      cooldownBlocked: Boolean(cooldown && cooldown.blocked),
      recoveryText: cooldown ? cooldown.recoveryText : null,
    };

    if (id === 'deepseek' || id === 'kimi') {
      if (p.status === 'ok' && typeof p.amount === 'number' && Number.isFinite(p.amount)) {
        const unit = p.currency === 'CNY' ? 'cny_fen' : p.currency === 'USD' ? 'usd_cent' : null;
        providers[id] = {
          ...base,
          balanceKind: p.stale ? 'stale' : 'realtime',
          amount: p.amount,
          amountMinor: unit ? Math.round(p.amount * 100) : null,
          currency: p.currency || null,
          unit,
          isAvailable: typeof p.isAvailable === 'boolean' ? p.isAvailable : null,
          resetAtMs: cooldown ? (cooldown.resetAt ?? cooldown.retryAt ?? null) : null,
          nearResetWithSurplus: false,
          suggestion: null,
          displayBalance: formatBalanceDisplay(p.amount, p.currency),
        };
      } else {
        providers[id] = {
          ...base,
          balanceKind: 'unknown',
          amount: null,
          amountMinor: null,
          currency: null,
          unit: null,
          isAvailable: typeof p.isAvailable === 'boolean' ? p.isAvailable : null,
          resetAtMs: cooldown ? (cooldown.resetAt ?? cooldown.retryAt ?? null) : null,
          nearResetWithSurplus: false,
          suggestion: null,
          displayBalance: '未知',
        };
      }
      continue;
    }

    if (id === 'openai') {
      if (p.status === 'ok' && (p.fiveHour || p.weekly)) {
        const fiveHourRem = p.fiveHour && typeof p.fiveHour.usedPercent === 'number'
          ? Math.max(0, Math.round((100 - p.fiveHour.usedPercent) * 10) / 10)
          : null;
        const weeklyRem = p.weekly && typeof p.weekly.usedPercent === 'number'
          ? Math.max(0, Math.round((100 - p.weekly.usedPercent) * 10) / 10)
          : null;
        const fiveHourResetAtMs = p.fiveHour?.resetsAtMs ?? null;
        const weeklyResetAtMs = p.weekly?.resetsAtMs ?? null;
        const futureResets = [fiveHourResetAtMs, weeklyResetAtMs].filter((t) => typeof t === 'number' && t > nowTs);
        const resetAtMs = futureResets.length > 0 ? Math.min(...futureResets) : null;
        const near5h = fiveHourRem !== null && fiveHourRem >= NEAR_RESET_SURPLUS_PERCENT
          && typeof fiveHourResetAtMs === 'number' && fiveHourResetAtMs > nowTs
          && (fiveHourResetAtMs - nowTs) <= NEAR_RESET_FIVE_HOUR_MS;
        const nearWeekly = weeklyRem !== null && weeklyRem >= NEAR_RESET_SURPLUS_PERCENT
          && typeof weeklyResetAtMs === 'number' && weeklyResetAtMs > nowTs
          && (weeklyResetAtMs - nowTs) <= NEAR_RESET_WEEKLY_MS;
        const nearResetWithSurplus = Boolean(near5h || nearWeekly);
        const parts = [];
        if (fiveHourRem !== null) parts.push(`5h余 ${fiveHourRem}%`);
        if (weeklyRem !== null) parts.push(`周余 ${weeklyRem}%`);
        providers[id] = {
          ...base,
          balanceKind: p.stale ? 'stale' : 'realtime',
          amount: null,
          amountMinor: null,
          currency: null,
          unit: 'calls',
          fiveHourRemainingPercent: fiveHourRem,
          weeklyRemainingPercent: weeklyRem,
          fiveHourResetAtMs,
          weeklyResetAtMs,
          resetAtMs,
          nearResetWithSurplus,
          suggestion: nearResetWithSurplus ? '临近重置且有剩余额度，建议可开高档' : null,
          displayBalance: parts.join(' / ') || '未知',
        };
      } else {
        providers[id] = {
          ...base,
          balanceKind: 'unknown',
          amount: null,
          amountMinor: null,
          currency: null,
          unit: 'calls',
          fiveHourRemainingPercent: null,
          weeklyRemainingPercent: null,
          fiveHourResetAtMs: null,
          weeklyResetAtMs: null,
          resetAtMs: null,
          nearResetWithSurplus: false,
          suggestion: null,
          displayBalance: '未知',
        };
      }
      continue;
    }

    providers[id] = {
      ...base,
      balanceKind: 'estimated',
      amount: null,
      amountMinor: null,
      currency: null,
      unit: null,
      todayCalls: typeof p.todayCalls === 'number' ? p.todayCalls : null,
      last429At: p.last429At ?? null,
      resetAtMs: cooldown ? (cooldown.resetAt ?? cooldown.retryAt ?? null) : null,
      nearResetWithSurplus: false,
      suggestion: null,
      displayBalance: '估算',
    };
  }

  return {
    updatedAt: nowTs,
    providers,
  };
}

// ── 额度服务工厂 ────────────────────────────────────────────────────────────

function createQuotaService(deps = {}) {
  const clock = typeof deps.clock === 'function' ? deps.clock : () => Date.now();
  const httpGet = typeof deps.httpGet === 'function' ? deps.httpGet : defaultHttpGet;
  const binFinder = typeof deps.binFinder === 'function' ? deps.binFinder : findCodexBinary;
  const spawnFn = typeof deps.spawnFn === 'function' ? deps.spawnFn : spawn;
  const storePath = typeof deps.storePath === 'string' && deps.storePath ? deps.storePath : null;
  const getHostConfig = typeof deps.getHostConfig === 'function' ? deps.getHostConfig : () => ({});
  const onUpdate = typeof deps.onUpdate === 'function' ? deps.onUpdate : () => {};
  const minPollIntervalMs =
    typeof deps.minPollIntervalMs === 'number' && deps.minPollIntervalMs >= 0
      ? deps.minPollIntervalMs
      : MIN_POLL_INTERVAL_MS;
  const defaultCooldownMs =
    typeof deps.defaultCooldownMs === 'number' && deps.defaultCooldownMs > 0
      ? deps.defaultCooldownMs
      : DEFAULT_COOLDOWN_MS;
  const codexProbeTimeoutMs =
    typeof deps.codexProbeTimeoutMs === 'number' && deps.codexProbeTimeoutMs > 0
      ? deps.codexProbeTimeoutMs
      : CODEX_PROBE_TIMEOUT_MS;

  // 状态存储（全部仅数值/枚举）
  const channels = new Map(); // channelKey -> { providerId, channel, status, reason, observedAt, observedSeq, resetAt, retryAt, lastErrorCode, rateLimitAttempts, escalationStep, isShortBackoff, updatedAt }
  const balances = new Map(); // providerId -> { source, status, amount, currency, isAvailable, fiveHour, weekly, fetchedAt, lastAttemptAt, stale }
  const dailyCalls = new Map(); // providerId -> { date, count, last429At }

  let nextRequestSeq = 0; // P2-5: 单调递增请求序号，防止同毫秒或乱序晚到成功抹去较新耗尽
  const probeInFlight = new Set(); // 冷却到期单次探测门闩（channelKey）
  const fetchInFlight = new Map(); // providerId -> Promise
  const seenCardRefreshKeys = new Set(); // `${spaceId}:${planId}:${revision}:${cardEpoch}`

  // 初始化默认结构
  for (const id of ALL_PROVIDER_IDS) {
    const source = id === 'openai' ? 'codex_app_server' : (id === 'deepseek' || id === 'kimi') ? 'api' : 'estimated';
    balances.set(id, {
      source,
      status: source === 'estimated' ? 'ok' : 'unknown',
      amount: null,
      currency: null,
      isAvailable: null,
      fiveHour: null,
      weekly: null,
      fetchedAt: null,
      lastAttemptAt: null,
      stale: false,
    });
    dailyCalls.set(id, {
      date: localDateKey(clock()),
      count: 0,
      last429At: null,
    });
  }

  function loadFromDisk() {
    if (!storePath) return;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    } catch (_) {
      return;
    }
    if (!raw || raw.schemaVersion !== 1) return;

    if (raw.channels && typeof raw.channels === 'object') {
      for (const [k, rec] of Object.entries(raw.channels)) {
        if (!rec || typeof rec !== 'object' || typeof rec.providerId !== 'string') continue;
        if (!['ok', 'exhausted', 'rate_limited'].includes(rec.status)) continue;
        channels.set(k, {
          providerId: rec.providerId,
          channel: typeof rec.channel === 'string' ? rec.channel : k,
          status: rec.status,
          reason: typeof rec.reason === 'string' ? rec.reason.slice(0, 120) : '',
          observedAt: typeof rec.observedAt === 'number' && Number.isFinite(rec.observedAt) ? rec.observedAt : 0,
          observedSeq: typeof rec.observedSeq === 'number' && Number.isFinite(rec.observedSeq) ? rec.observedSeq : 0,
          resetAt: typeof rec.resetAt === 'number' && Number.isFinite(rec.resetAt) ? rec.resetAt : null,
          retryAt: typeof rec.retryAt === 'number' && Number.isFinite(rec.retryAt) ? rec.retryAt : null,
          lastErrorCode: typeof rec.lastErrorCode === 'string' ? rec.lastErrorCode : null,
          rateLimitAttempts: typeof rec.rateLimitAttempts === 'number' ? rec.rateLimitAttempts : 0,
          escalationStep: typeof rec.escalationStep === 'number' ? rec.escalationStep : -1,
          isShortBackoff: Boolean(rec.isShortBackoff),
          updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
        });
        if (typeof rec.observedSeq === 'number' && rec.observedSeq > nextRequestSeq) {
          nextRequestSeq = rec.observedSeq;
        }
      }
    }

    if (raw.balances && typeof raw.balances === 'object') {
      for (const id of ALL_PROVIDER_IDS) {
        const b = raw.balances[id];
        if (!b || typeof b !== 'object') continue;
        const cur = balances.get(id);
        if (!cur) continue;
        if (['ok', 'unconfigured', 'unknown', 'error'].includes(b.status)) cur.status = b.status;
        cur.amount = typeof b.amount === 'number' && Number.isFinite(b.amount) ? b.amount : null;
        cur.currency = typeof b.currency === 'string' ? b.currency.slice(0, 8) : null;
        cur.isAvailable = typeof b.isAvailable === 'boolean' ? b.isAvailable : null;
        cur.fiveHour = b.fiveHour ? parseCodexWindow({
          windowDurationMins: 300,
          usedPercent: b.fiveHour.usedPercent,
          resetsAt: b.fiveHour.resetsAtMs ? Math.round(b.fiveHour.resetsAtMs / 1000) : null,
        }) : null;
        cur.weekly = b.weekly ? parseCodexWindow({
          windowDurationMins: 10080,
          usedPercent: b.weekly.usedPercent,
          resetsAt: b.weekly.resetsAtMs ? Math.round(b.weekly.resetsAtMs / 1000) : null,
        }) : null;
        cur.fetchedAt = typeof b.fetchedAt === 'number' && Number.isFinite(b.fetchedAt) ? b.fetchedAt : null;
        cur.lastAttemptAt = typeof b.lastAttemptAt === 'number' && Number.isFinite(b.lastAttemptAt) ? b.lastAttemptAt : null;
        cur.stale = Boolean(b.stale);
      }
    }

    if (raw.dailyCalls && typeof raw.dailyCalls === 'object') {
      const today = localDateKey(clock());
      for (const id of ALL_PROVIDER_IDS) {
        const d = raw.dailyCalls[id];
        if (!d || typeof d !== 'object') continue;
        const sameDay = d.date === today;
        dailyCalls.set(id, {
          date: today,
          count: sameDay && typeof d.count === 'number' && Number.isFinite(d.count) && d.count >= 0 ? Math.floor(d.count) : 0,
          last429At: typeof d.last429At === 'number' && Number.isFinite(d.last429At) ? d.last429At : null,
        });
      }
    }
  }

  function persistToDisk() {
    if (!storePath) return;
    try {
      const payload = {
        schemaVersion: 1,
        updatedAt: clock(),
        channels: Object.fromEntries(
          [...channels.entries()].map(([k, r]) => [
            k,
            {
              providerId: r.providerId,
              channel: r.channel,
              status: r.status,
              reason: r.reason,
              observedAt: r.observedAt,
              observedSeq: r.observedSeq || 0,
              resetAt: r.resetAt,
              retryAt: r.retryAt,
              lastErrorCode: r.lastErrorCode,
              rateLimitAttempts: r.rateLimitAttempts || 0,
              escalationStep: typeof r.escalationStep === 'number' ? r.escalationStep : -1,
              isShortBackoff: Boolean(r.isShortBackoff),
              updatedAt: r.updatedAt,
            },
          ])
        ),
        balances: Object.fromEntries(
          ALL_PROVIDER_IDS.map((id) => {
            const b = balances.get(id);
            return [
              id,
              {
                source: b.source,
                status: b.status,
                amount: b.amount,
                currency: b.currency,
                isAvailable: b.isAvailable,
                fiveHour: b.fiveHour
                  ? { usedPercent: b.fiveHour.usedPercent, resetsAtMs: b.fiveHour.resetsAtMs }
                  : null,
                weekly: b.weekly
                  ? { usedPercent: b.weekly.usedPercent, resetsAtMs: b.weekly.resetsAtMs }
                  : null,
                fetchedAt: b.fetchedAt,
                lastAttemptAt: b.lastAttemptAt,
                stale: Boolean(b.stale),
              },
            ];
          })
        ),
        dailyCalls: Object.fromEntries(
          ALL_PROVIDER_IDS.map((id) => {
            const d = ensureDailyRecord(id, clock());
            return [id, { date: d.date, count: d.count, last429At: d.last429At }];
          })
        ),
      };
      writeJsonAtomicSecure(storePath, payload);
    } catch (_) {}
  }

  function ensureDailyRecord(providerId, nowTs) {
    const today = localDateKey(nowTs);
    let rec = dailyCalls.get(providerId);
    if (!rec) {
      rec = { date: today, count: 0, last429At: null };
      dailyCalls.set(providerId, rec);
    } else if (rec.date !== today) {
      rec.date = today;
      rec.count = 0;
      // last429At 保留绝对时间，跨自然日不丢失
    }
    return rec;
  }

  function emitUpdate() {
    try {
      onUpdate(getPublicSnapshot());
    } catch (_) {}
  }

  // ── 冷却检查与单次探测门禁 ──────────────────────────────────────────────

  function getCooldownState(providerId, channel = null, nowTs = clock()) {
    const key = channelKeyOf(providerId, channel);
    const rec = channels.get(key);
    if (!rec || rec.status === 'ok') {
      return {
        blocked: false,
        probeable: false,
        probing: false,
        status: 'ok',
        reason: null,
        observedAt: null,
        resetAt: null,
        retryAt: null,
        recoveryText: null,
      };
    }

    const retryAt = typeof rec.retryAt === 'number' && Number.isFinite(rec.retryAt) ? rec.retryAt : 0;
    if (nowTs < retryAt) {
      return {
        blocked: true,
        probeable: false,
        probing: false,
        status: rec.status,
        reason: rec.reason || null,
        observedAt: rec.observedAt,
        resetAt: rec.resetAt,
        retryAt: rec.retryAt,
        recoveryText: formatRecoveryText(rec.resetAt, nowTs),
      };
    }

    // 冷却已到期：进入可探测态，仅放行一次探测
    const probing = probeInFlight.has(key);
    return {
      blocked: probing,
      probeable: !probing,
      probing,
      status: 'probeable',
      reason: rec.reason || null,
      observedAt: rec.observedAt,
      resetAt: rec.resetAt,
      retryAt: rec.retryAt,
      recoveryText: formatRecoveryText(rec.resetAt, nowTs),
    };
  }

  function isOnCooldown(providerId, channel = null, nowTs = clock()) {
    return getCooldownState(providerId, channel, nowTs).blocked;
  }

  // 尝试获取到期后的单次探测资格；P1-7：
  // - DeepSeek / Kimi / Codex 应通过余额/rateLimits API 探测，不消耗真实任务；
  // - Gemini / 豆包无探测接口，仅放行一条非写手任务试用（禁止写手任务充当探针）。
  function tryAcquireProbe(providerId, channel = null, nowTs = clock(), opts = {}) {
    const key = channelKeyOf(providerId, channel);
    const st = getCooldownState(providerId, channel, nowTs);
    if (st.status === 'ok') {
      return { allowed: true, isProbe: false, release: () => {} };
    }
    if (st.blocked || !st.probeable) {
      return { allowed: false, isProbe: false, cooldown: st, release: () => {} };
    }
    if (opts && opts.isWriter) {
      return {
        allowed: false,
        isProbe: false,
        reason: 'WRITER_CANNOT_PROBE',
        cooldown: st,
        release: () => {},
      };
    }
    if (API_PROBE_CHANNELS.has(key) && !(opts && opts.allowTaskProbeForApiProvider)) {
      return {
        allowed: false,
        needsApiProbe: true,
        isProbe: false,
        cooldown: st,
        release: () => {},
      };
    }
    probeInFlight.add(key);
    let released = false;
    return {
      allowed: true,
      isProbe: true,
      cooldown: st,
      release: () => {
        if (released) return;
        released = true;
        probeInFlight.delete(key);
      },
    };
  }

  // P1-7: 冷却恢复探测（DeepSeek/Kimi 走余额接口，Codex 走 rateLimits；Gemini/豆包无 API 探针则标记可由单条非写手任务试用）
  async function probeRecovery(providerId, channel = null) {
    const key = channelKeyOf(providerId, channel);
    if (API_PROBE_CHANNELS.has(key)) {
      await refreshSingleProvider(providerId, { force: true });
      const st = getCooldownState(providerId, channel, clock());
      return { ok: true, method: 'api', recovered: st.status === 'ok', cooldown: st };
    }
    const st = getCooldownState(providerId, channel, clock());
    return {
      ok: true,
      method: 'task',
      recovered: st.status === 'ok',
      probeable: st.probeable,
      cooldown: st,
    };
  }

  function extractStartRef(startedAt, requestSeq) {
    if (startedAt && typeof startedAt === 'object') {
      return {
        ts: typeof startedAt.startedAt === 'number' ? startedAt.startedAt : clock(),
        seq: typeof startedAt.requestSeq === 'number' ? startedAt.requestSeq : (typeof requestSeq === 'number' ? requestSeq : null),
      };
    }
    return {
      ts: typeof startedAt === 'number' ? startedAt : clock(),
      seq: typeof requestSeq === 'number' ? requestSeq : null,
    };
  }

  function markExhausted(providerId, {
    channel = null,
    status = 'exhausted',
    reason = '额度不足',
    errorCode = 'QUOTA',
    resetAtMs = null,
    retryAfterMs = null,
    observedAt = clock(),
    observedSeq = null,
    isShortBackoff = false,
    rateLimitAttempts = 0,
    escalationStep = -1,
  } = {}) {
    const key = channelKeyOf(providerId, channel);
    const nowTs = observedAt;
    const seq = typeof observedSeq === 'number' ? observedSeq : ++nextRequestSeq;
    let validResetAt = null;
    if (typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) && resetAtMs > nowTs) {
      validResetAt = resetAtMs;
    } else if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      validResetAt = nowTs + retryAfterMs;
    }
    const retryAt = validResetAt !== null ? validResetAt : nowTs + defaultCooldownMs;
    const prev = channels.get(key);
    if (prev && ((typeof prev.observedSeq === 'number' && prev.observedSeq > seq) || prev.observedAt > nowTs)) {
      return prev; // 旧观察不覆盖较新的记录
    }
    const next = {
      providerId,
      channel: key,
      status: status === 'rate_limited' ? 'rate_limited' : 'exhausted',
      reason: String(reason || '额度不足').slice(0, 120),
      observedAt: nowTs,
      observedSeq: seq,
      resetAt: validResetAt,
      retryAt,
      lastErrorCode: errorCode,
      rateLimitAttempts: isShortBackoff ? rateLimitAttempts : 0,
      escalationStep: typeof escalationStep === 'number' ? escalationStep : -1,
      isShortBackoff: Boolean(isShortBackoff),
      updatedAt: nowTs,
    };
    channels.set(key, next);
    probeInFlight.delete(key);
    persistToDisk();
    emitUpdate();
    return next;
  }

  function clearCooldown(providerId, { channel = null, startedAt = clock(), requestSeq = null, force = false } = {}) {
    const key = channelKeyOf(providerId, channel);
    const prev = channels.get(key);
    probeInFlight.delete(key);
    if (!prev || prev.status === 'ok') return false;
    const ref = extractStartRef(startedAt, requestSeq);
    // P2-5: 优先用请求发出时的单调序号比较，晚到的旧成功绝不能抹去较新的耗尽记录
    if (!force) {
      if (ref.seq !== null && typeof prev.observedSeq === 'number' && prev.observedSeq > 0) {
        if (ref.seq < prev.observedSeq) return false;
      } else if (prev.observedAt > ref.ts) {
        return false;
      }
    }
    channels.set(key, {
      providerId,
      channel: key,
      status: 'ok',
      reason: '',
      observedAt: ref.ts,
      observedSeq: ref.seq !== null ? ref.seq : ++nextRequestSeq,
      resetAt: null,
      retryAt: null,
      lastErrorCode: null,
      rateLimitAttempts: 0,
      escalationStep: -1,
      isShortBackoff: false,
      updatedAt: clock(),
    });
    persistToDisk();
    emitUpdate();
    return true;
  }

  // ── 推理调用记账（每次真实请求含失败仅计一次）────────────────────────────

  function recordInferenceStart({ providerId, channel = null } = {}) {
    const nowTs = clock();
    const requestSeq = ++nextRequestSeq;
    if (!providerId || !ALL_PROVIDER_IDS.includes(providerId)) {
      return { startedAt: nowTs, requestSeq };
    }
    const rec = ensureDailyRecord(providerId, nowTs);
    rec.count += 1;
    persistToDisk();
    emitUpdate();
    return { startedAt: nowTs, requestSeq };
  }

  function recordInferenceOutcome({
    providerId,
    channel = null,
    ok = false,
    errorCode = null,
    status = 0,
    detail = '',
    retryAfterMs = null,
    resetAtMs = null,
    localRateLimited = false,
    startedAt = null,
    requestSeq = null,
  } = {}) {
    const nowTs = clock();
    if (!providerId || !ALL_PROVIDER_IDS.includes(providerId)) return;
    const key = channelKeyOf(providerId, channel);
    probeInFlight.delete(key);

    const startRef = extractStartRef(startedAt, requestSeq);

    if (ok) {
      clearCooldown(providerId, { channel, startedAt: startRef.ts, requestSeq: startRef.seq });
      return;
    }

    // 取消、503 过载、网络、超时、鉴权失败不标额度耗尽（R7C-I：超时既不算成功也不误标耗尽）
    if (
      errorCode === 'CANCELLED' ||
      errorCode === 'OVERLOADED' ||
      status === 503 ||
      errorCode === 'NETWORK' ||
      errorCode === 'TIMEOUT' ||
      errorCode === 'AUTH' ||
      errorCode === 'NO_KEY' ||
      errorCode === 'CLI_NOT_FOUND'
    ) {
      return;
    }

    // Kimi 本机 60s 滑窗限流：不误报账户余额耗尽
    if (providerId === 'kimi' && localRateLimited) {
      return;
    }

    // 估算类厂家（Gemini / 豆包 / Qoder / CodeBuddy / Copilot）记录最近一次 429 时间
    if (ESTIMATED_PROVIDER_IDS.has(providerId) && (status === 429 || errorCode === 'QUOTA' || errorCode === 'RATE_LIMIT')) {
      const daily = ensureDailyRecord(providerId, nowTs);
      daily.last429At = nowTs;
      persistToDisk();
    }

    const detailStr = typeof detail === 'string' ? detail : '';
    const isExplicitQuota =
      status === 402 ||
      errorCode === 'QUOTA';
    const isRpmOrConcurrencyHint =
      /\b(rpm|tpm|concurrency|concurrent|requests?\s+per\s+min|rate[\s_-]?limit|1302)\b/i.test(detailStr) ||
      /速率限制|并发|请求频率/.test(detailStr);

    // 1) 明确余额/配额耗尽（402 / QUOTA / Codex usage limit）→ 长冷却（有 resetAt 用 resetAt，无则 30 分钟）
    if (isExplicitQuota) {
      markExhausted(providerId, {
        channel,
        status: 'exhausted',
        reason: '额度已耗尽',
        errorCode: errorCode || 'QUOTA',
        resetAtMs,
        retryAfterMs,
        observedAt: nowTs,
        observedSeq: startRef.seq !== null ? Math.max(startRef.seq, ++nextRequestSeq) : ++nextRequestSeq,
      });
      return;
    }

    // 2) 429 / RATE_LIMIT（P1-6 区分短限速退避 vs 无 reset 429 逐级冷却）
    if (errorCode === 'RATE_LIMIT' || status === 429) {
      const prev = channels.get(key);
      const effectiveRetryAfter =
        typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? retryAfterMs
          : (typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) && resetAtMs > nowTs ? resetAtMs - nowTs : null);

      // P1-6: 短退避最多 3 次；第 4 次连续短 429 必须落入下方逐级阶梯（5 分钟起），不能永远停在 120 秒。
      // R7C-I：服务器显式给了超过短退避上限的 Retry-After 时绝不压短，直接走下方长冷却分支（Retry-After 有就按它）。
      const prevShortAttempts = prev && prev.isShortBackoff ? (prev.rateLimitAttempts || 0) : 0;
      const hasExplicitLongRetryAfter = effectiveRetryAfter !== null && effectiveRetryAfter > SHORT_BACKOFF_MAX_MS;
      const isShortRateLimit =
        !hasExplicitLongRetryAfter &&
        (effectiveRetryAfter !== null || isRpmOrConcurrencyHint) &&
        prevShortAttempts < SHORT_BACKOFF_MAX_ATTEMPTS;

      if (isShortRateLimit) {
        const attempt = Math.min(SHORT_BACKOFF_MAX_ATTEMPTS, prevShortAttempts + 1);
        const computedBackoff = Math.min(
          SHORT_BACKOFF_MAX_MS,
          Math.max(effectiveRetryAfter || 0, SHORT_BACKOFF_BASE_MS * Math.pow(2, attempt - 1))
        );
        markExhausted(providerId, {
          channel,
          status: 'rate_limited',
          reason: `触发限速短退避（第 ${attempt}/${SHORT_BACKOFF_MAX_ATTEMPTS} 次，${Math.round(computedBackoff / 1000)} 秒后重试）`,
          errorCode: 'RATE_LIMIT',
          retryAfterMs: computedBackoff,
          observedAt: nowTs,
          observedSeq: startRef.seq !== null ? Math.max(startRef.seq, ++nextRequestSeq) : ++nextRequestSeq,
          isShortBackoff: true,
          rateLimitAttempts: attempt,
        });
        return;
      }

      if (effectiveRetryAfter !== null && effectiveRetryAfter > SHORT_BACKOFF_MAX_MS) {
        markExhausted(providerId, {
          channel,
          status: 'rate_limited',
          reason: '触发限流',
          errorCode: 'RATE_LIMIT',
          resetAtMs,
          retryAfterMs: effectiveRetryAfter,
          observedAt: nowTs,
          observedSeq: startRef.seq !== null ? Math.max(startRef.seq, ++nextRequestSeq) : ++nextRequestSeq,
        });
        return;
      }

      // 无 reset 的 429：首次 5 分钟，逐级加长至 30 分钟
      const prevStep = prev && typeof prev.escalationStep === 'number' ? prev.escalationStep : -1;
      const nextStep = Math.min(prevStep + 1, ESCALATING_429_STEPS_MS.length - 1);
      const backoffMs = ESCALATING_429_STEPS_MS[nextStep];
      markExhausted(providerId, {
        channel,
        status: 'rate_limited',
        reason: `触发 429 限流（${Math.round(backoffMs / 60000)} 分钟后再试）`,
        errorCode: 'RATE_LIMIT',
        retryAfterMs: backoffMs,
        observedAt: nowTs,
        observedSeq: startRef.seq !== null ? Math.max(startRef.seq, ++nextRequestSeq) : ++nextRequestSeq,
        escalationStep: nextStep,
      });
      return;
    }

    emitUpdate();
  }

  // ── 余额与 Codex 窗口采样（主进程独占、5 分钟节流、确认卡去重）──────────────

  async function refreshSingleProvider(providerId, { force = false } = {}) {
    if (!ALL_PROVIDER_IDS.includes(providerId)) return null;
    if (ESTIMATED_PROVIDER_IDS.has(providerId)) {
      ensureDailyRecord(providerId, clock());
      return balances.get(providerId);
    }

    const cur = balances.get(providerId);
    const nowTs = clock();
    if (!force && cur.lastAttemptAt !== null && nowTs - cur.lastAttemptAt < minPollIntervalMs) {
      return cur;
    }

    if (fetchInFlight.has(providerId)) {
      return fetchInFlight.get(providerId);
    }

    const p = (async () => {
      const attemptTs = clock();
      const attemptSeq = ++nextRequestSeq;
      cur.lastAttemptAt = attemptTs;
      try {
        const hostCfg = getHostConfig() || {};
        const usingDefaultHttp = httpGet === defaultHttpGet;
        if (providerId === 'deepseek') {
          const key = hostCfg.deepseek && hostCfg.deepseek.apiKey;
          const bizUrl = hostCfg.deepseek && hostCfg.deepseek.baseUrl;
          // P2-7: 余额请求只发往与业务调用相同的白名单主机
          if (usingDefaultHttp && bizUrl && !isAllowedBalanceHost(bizUrl, 'api.deepseek.com')) {
            if (cur.fetchedAt !== null) cur.stale = true;
            else cur.status = 'unknown';
          } else {
            const res = await fetchDeepSeekBalance(key, { httpGet });
            if (res.status === 'ok') {
              cur.status = 'ok';
              cur.amount = res.amount;
              cur.currency = res.currency;
              cur.isAvailable = res.isAvailable;
              cur.fetchedAt = clock();
              cur.stale = false;
              if (res.isAvailable === false) {
                markExhausted('deepseek', {
                  reason: 'DeepSeek 余额不足（is_available=false）',
                  errorCode: 'QUOTA',
                  observedAt: cur.fetchedAt,
                  observedSeq: ++nextRequestSeq,
                });
              } else if (res.isAvailable === true && (res.amount === null || res.amount > 0)) {
                clearCooldown('deepseek', { startedAt: attemptTs, requestSeq: attemptSeq });
              }
            } else if (res.status === 'unconfigured') {
              cur.status = 'unconfigured';
              cur.amount = null;
              cur.currency = null;
              cur.isAvailable = null;
              cur.stale = false;
            } else {
              if (res.status === 'unknown') {
                cur.status = 'unknown';
                cur.amount = null;
                cur.currency = null;
                cur.isAvailable = res.isAvailable ?? null;
                cur.stale = false;
                if (res.isAvailable === false) {
                  markExhausted('deepseek', {
                    reason: 'DeepSeek 余额不足（is_available=false）',
                    errorCode: 'QUOTA',
                    observedAt: clock(),
                    observedSeq: ++nextRequestSeq,
                  });
                }
              } else if (cur.fetchedAt !== null) {
                cur.stale = true;
              } else {
                cur.status = 'unknown';
              }
            }
          }
        } else if (providerId === 'kimi') {
          const key = hostCfg.kimi && hostCfg.kimi.apiKey;
          const bizUrl = hostCfg.kimi && hostCfg.kimi.baseUrl;
          if (usingDefaultHttp && bizUrl && !['api.moonshot.cn', 'api.moonshot.ai'].some(host => isAllowedBalanceHost(bizUrl, host))) {
            if (cur.fetchedAt !== null) cur.stale = true;
            else cur.status = 'unknown';
          } else {
            const res = await fetchKimiBalance(key, { httpGet, ...(usingDefaultHttp ? { baseUrl: bizUrl } : {}) });
            if (res.status === 'ok') {
              cur.status = 'ok';
              cur.amount = res.amount;
              cur.currency = res.currency;
              cur.isAvailable = res.isAvailable;
              cur.fetchedAt = clock();
              cur.stale = false;
              if (typeof res.amount === 'number' && res.amount <= 0) {
                markExhausted('kimi', {
                  reason: 'Kimi 可用余额为 0',
                  errorCode: 'QUOTA',
                  observedAt: cur.fetchedAt,
                  observedSeq: ++nextRequestSeq,
                });
              } else if (typeof res.amount === 'number' && res.amount > 0) {
                clearCooldown('kimi', { startedAt: attemptTs, requestSeq: attemptSeq });
              }
            } else if (res.status === 'unconfigured') {
              cur.status = 'unconfigured';
              cur.amount = null;
              cur.currency = null;
              cur.isAvailable = null;
              cur.stale = false;
            } else {
              if (res.status === 'unknown') {
                cur.status = 'unknown';
                cur.amount = null;
                cur.currency = null;
                cur.isAvailable = res.isAvailable ?? null;
                cur.stale = false;
                if (res.isAvailable === false) {
                  markExhausted('deepseek', {
                    reason: 'DeepSeek 余额不足（is_available=false）',
                    errorCode: 'QUOTA',
                    observedAt: clock(),
                    observedSeq: ++nextRequestSeq,
                  });
                }
              } else if (cur.fetchedAt !== null) {
                cur.stale = true;
              } else {
                cur.status = 'unknown';
              }
            }
          }
        } else if (providerId === 'openai') {
          const res = await probeCodexRateLimits({
            binFinder,
            spawnFn,
            timeoutMs: codexProbeTimeoutMs,
          });
          if (res.status === 'ok') {
            cur.status = 'ok';
            cur.fiveHour = res.fiveHour;
            cur.weekly = res.weekly;
            cur.fetchedAt = clock();
            cur.stale = false;

            // 任一有效窗口达到 100% 标记耗尽；同时满取最晚恢复时刻
            const fullWindows = [res.fiveHour, res.weekly].filter(
              (w) => w && typeof w.usedPercent === 'number' && w.usedPercent >= 100
            );
            if (fullWindows.length > 0) {
              const resets = fullWindows
                .map((w) => w.resetsAtMs)
                .filter((t) => typeof t === 'number' && Number.isFinite(t) && t > cur.fetchedAt);
              const latestReset = resets.length > 0 ? Math.max(...resets) : null;
              markExhausted('openai', {
                channel: 'openai_codex',
                reason: 'Codex 订阅窗口已满（100%）',
                errorCode: 'QUOTA',
                resetAtMs: latestReset,
                observedAt: cur.fetchedAt,
                observedSeq: ++nextRequestSeq,
              });
            } else {
              clearCooldown('openai', { channel: 'openai_codex', startedAt: attemptTs, requestSeq: attemptSeq });
            }
          } else if (res.status === 'unconfigured') {
            cur.status = 'unconfigured';
            cur.fiveHour = null;
            cur.weekly = null;
            cur.stale = false;
          } else {
            if (cur.fetchedAt !== null) {
              cur.stale = true;
            } else {
              cur.status = 'unknown';
            }
          }
        }
      } finally {
        fetchInFlight.delete(providerId);
        persistToDisk();
        emitUpdate();
      }
      return cur;
    })();

    fetchInFlight.set(providerId, p);
    return p;
  }

  async function refreshBackground(providerIds = ['deepseek', 'kimi', 'openai']) {
    const ids = (Array.isArray(providerIds) ? providerIds : ALL_PROVIDER_IDS).filter((id) =>
      ALL_PROVIDER_IDS.includes(id)
    );
    await Promise.all(ids.map((id) => refreshSingleProvider(id, { force: false })));
    return getPublicSnapshot();
  }

  // 打开确认卡时刷新涉及的厂家，按 spaceId/planId/revision/cardEpoch 去重，共享 in-flight
  async function refreshForConfirmCard({
    spaceId = 'casual',
    planId = '',
    revision = 0,
    cardEpoch = 0,
    providerIds = ['deepseek', 'kimi', 'openai'],
  } = {}) {
    const key = `${spaceId}:${planId}:${revision}:${cardEpoch}`;
    if (seenCardRefreshKeys.has(key)) {
      return getPublicSnapshot();
    }
    seenCardRefreshKeys.add(key);
    if (seenCardRefreshKeys.size > 200) {
      const first = seenCardRefreshKeys.values().next().value;
      if (first) seenCardRefreshKeys.delete(first);
    }
    const ids = (Array.isArray(providerIds) ? providerIds : []).filter((id) => ALL_PROVIDER_IDS.includes(id));
    await Promise.all(ids.map((id) => refreshSingleProvider(id, { force: true })));
    return getPublicSnapshot();
  }

  // ── 确认卡告警与白名单公共 DTO ──────────────────────────────────────────

  function computeProviderWarning(providerId, nowTs = clock()) {
    const ch = providerId === 'openai' ? 'openai_codex' : providerId;
    const cd = getCooldownState(providerId, ch, nowTs);
    if (cd.blocked) {
      return {
        providerId,
        level: 'exhausted',
        text: `额度耗尽（${cd.recoveryText || '未知，30 分钟后再试'}）`,
      };
    }

    const b = balances.get(providerId);
    if (!b || b.stale || b.status !== 'ok') return null;

    if (providerId === 'deepseek' || providerId === 'kimi') {
      if (b.currency === 'CNY' && typeof b.amount === 'number' && Number.isFinite(b.amount) && b.amount < CNY_WARN_THRESHOLD) {
        return {
          providerId,
          level: 'warn',
          text: `余额偏低（¥${b.amount.toFixed(2)}，低于 ¥1）`,
        };
      }
    }

    if (providerId === 'openai') {
      const w5 = b.fiveHour && typeof b.fiveHour.usedPercent === 'number' ? b.fiveHour.usedPercent : null;
      const w7 = b.weekly && typeof b.weekly.usedPercent === 'number' ? b.weekly.usedPercent : null;
      if ((w5 !== null && w5 > CODEX_WARN_PERCENT) || (w7 !== null && w7 > CODEX_WARN_PERCENT)) {
        const parts = [];
        if (w5 !== null && w5 > CODEX_WARN_PERCENT) parts.push(`5h ${w5}%`);
        if (w7 !== null && w7 > CODEX_WARN_PERCENT) parts.push(`周 ${w7}%`);
        return {
          providerId,
          level: 'warn',
          text: `Codex 窗口使用率较高（${parts.join(' / ')}，超过 80%）`,
        };
      }
    }

    return null;
  }

  function getConfirmCardWarnings(providerIds = [], nowTs = clock()) {
    const seen = new Set();
    const out = [];
    for (const id of providerIds || []) {
      if (!ALL_PROVIDER_IDS.includes(id) || seen.has(id)) continue;
      seen.add(id);
      const w = computeProviderWarning(id, nowTs);
      if (w) out.push(w);
    }
    return out;
  }

  function getPublicSnapshot(nowTs = clock()) {
    const providersDto = {};
    for (const id of ALL_PROVIDER_IDS) {
      const b = balances.get(id);
      const d = ensureDailyRecord(id, nowTs);
      const primaryChannel = id === 'openai' ? 'openai_codex' : id;
      const cd = getCooldownState(id, primaryChannel, nowTs);
      const warn = computeProviderWarning(id, nowTs);

      const entry = {
        id,
        source: b.source,
        status: b.status,
        stale: Boolean(b.stale),
        fetchedAt: b.fetchedAt,
        lastAttemptAt: b.lastAttemptAt,
        cooldown: {
          blocked: cd.blocked,
          probeable: cd.probeable,
          status: cd.status,
          reason: cd.reason,
          observedAt: cd.observedAt,
          resetAt: cd.resetAt,
          retryAt: cd.retryAt,
          recoveryText: cd.recoveryText,
        },
        warning: warn ? { level: warn.level, text: warn.text } : null,
      };

      if (id === 'deepseek' || id === 'kimi') {
        entry.amount = b.amount;
        entry.currency = b.currency;
        entry.isAvailable = b.isAvailable;
        // P2-8: DeepSeek 只有非 CNY（如 USD）时提示币种未知，无法预警
        if (b.status === 'ok' && b.currency && b.currency !== 'CNY') {
          entry.currencyNote = '币种未知，无法预警';
        }
      } else if (id === 'openai') {
        entry.fiveHour = b.fiveHour
          ? { usedPercent: b.fiveHour.usedPercent, resetsAtMs: b.fiveHour.resetsAtMs }
          : null;
        entry.weekly = b.weekly
          ? { usedPercent: b.weekly.usedPercent, resetsAtMs: b.weekly.resetsAtMs }
          : null;
        const apiCd = getCooldownState('openai', 'openai_api', nowTs);
        entry.apiCooldown = {
          blocked: apiCd.blocked,
          status: apiCd.status,
          resetAt: apiCd.resetAt,
          retryAt: apiCd.retryAt,
          recoveryText: apiCd.recoveryText,
        };
      } else {
        entry.todayCalls = d.count;
        entry.todayDate = d.date;
        entry.last429At = d.last429At;
      }

      providersDto[id] = entry;
    }

    return {
      updatedAt: nowTs,
      providers: providersDto,
    };
  }

  // 启动时加载持久化快照
  loadFromDisk();

  return {
    getCooldownState,
    isOnCooldown,
    tryAcquireProbe,
    probeRecovery,
    markExhausted,
    clearCooldown,
    recordInferenceStart,
    recordInferenceOutcome,
    refreshSingleProvider,
    refreshBackground,
    refreshForConfirmCard,
    getConfirmCardWarnings,
    getPublicSnapshot,
    getReferenceQuotaView: (nowTs = clock()) => buildQuotaReferenceView(getPublicSnapshot(nowTs), { nowTs }),
    clock,
  };
}

module.exports = {
  DEEPSEEK_BALANCE_URL,
  KIMI_BALANCE_URL,
  ALLOWED_BALANCE_HOSTS,
  DEFAULT_COOLDOWN_MS,
  SHORT_BACKOFF_BASE_MS,
  SHORT_BACKOFF_MAX_MS,
  SHORT_BACKOFF_MAX_ATTEMPTS,
  ESCALATING_429_STEPS_MS,
  MIN_POLL_INTERVAL_MS,
  CNY_WARN_THRESHOLD,
  CODEX_WARN_PERCENT,
  NEAR_RESET_FIVE_HOUR_MS,
  NEAR_RESET_WEEKLY_MS,
  NEAR_RESET_SURPLUS_PERCENT,
  isAllowedBalanceHost,
  channelKeyOf,
  localDateKey,
  formatLocalTime,
  formatRecoveryText,
  parseRetryAfter,
  parseStrictBalanceAmount,
  fetchDeepSeekBalance,
  fetchKimiBalance,
  extractCodexRateLimitBuckets,
  probeCodexRateLimits,
  buildQuotaReferenceView,
  createQuotaService,
  setQuotaObserver,
  getQuotaObserver,
  notifyInferenceStart,
  notifyInferenceEnd,
};
