#!/usr/bin/env node
// 员工实测脚本（Bakeoff，R8-A）。
// - 严格门禁：仅在 RUN_BAKEOFF=1 时执行真实调用，不进 npm test；
// - 复用现有适配器，不另写调用路径；
// - 复核 6 题（正式池 6 家含 Kiro + 候选 3 家豆包/Gemini/Copilot CLI）、中文文案 2 题（豆包 vs DeepSeek Flash）、
//   负责人出计划对比 1 题（GPT Codex 只读 vs DeepSeek Pro，只出计划不派发）；
// - 严格串行、Kimi 间隔 ≥25s、智谱并发 1 + 429 走 quota.js 退避且单题 ≤2 发、Copilot 遇额度/限流即停测、任意一家连续 2 题失败停测；
// - 全量脱敏后输出 docs/bakeoff/results-<YYYY-MM-DD>.json 与 .md。

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_OUT_DIR = path.join(ROOT, 'docs', 'bakeoff');

const { REVIEW_CASES } = require('../bakeoff/cases/review-cases');
const { COPYWRITING_CASES } = require('../bakeoff/cases/copywriting-cases');
const { LEADER_CASE } = require('../bakeoff/cases/leader-case');
const {
  LEADER_AUTONOMY_CASES,
  scoreLeaderAutonomyOutput,
  runOfflineLeaderAutonomySuite,
} = require('../bakeoff/cases/leader-autonomy');

const providersIndex = require('../providers');
const envMod = require('../providers/env');
const deepseekProvider = require('../providers/deepseek');
const kimiProvider = require('../providers/kimi');
const doubaoProvider = require('../providers/doubao');
const geminiProvider = require('../providers/gemini');
const zhipuMod = require('../providers/zhipu');
const qoderMod = require('../workers/qoder');
const codebuddyMod = require('../workers/codebuddy');
const copilotMod = require('../workers/copilot');
const kiroMod = require('../workers/kiro');
const { createWorkerRegistry } = require('../workers');
const { createQuotaService } = require('../providers/quota');
const {
  ErrorCode,
  setQuotaObserver,
  getQuotaObserver,
} = require('../providers/chat-completions');
const {
  DEFAULT_SKILL_PATH,
  loadLeaderSkill,
  chunkDiffFiles,
  validateRoundPlan,
} = require('../project/run');

const DEFAULT_KIMI_INTERVAL_MS = 25 * 1000;
const DEFAULT_ZHIPU_MAX_SENDS = 2;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2;
const DEFAULT_MAX_BACKOFF_WAIT_MS = 130 * 1000;
const DEFAULT_LEADER_TIMEOUT_MS = 180 * 1000;
const DEFAULT_REVIEW_CHUNK_CHARS = 16000;
const DEFAULT_AVAILABILITY_WATCHDOG_MS = 30 * 1000;
const DEFAULT_CALL_WATCHDOG_MS = 150 * 1000;
const DEFAULT_LEADER_WATCHDOG_MS = 210 * 1000;
const KEEPALIVE_INTERVAL_MS = 1000;

const EXCLUDED_REVIEWERS = Object.freeze([
  { id: 'autoclaw', label: 'AutoClaw 网关', reason: '已停用（网关无法关工具），按 R8-A 规则不测' },
]);

// 参考单价（元/百万 token，仅用于成本粗估；CLI/订阅/免费档按 0 现金计）
const PRICING_PER_M_CNY = Object.freeze({
  'deepseek:deepseek-v4-pro': { input: 2.0, output: 8.0, billing: 'API 按量估算' },
  'deepseek:deepseek-flash': { input: 1.0, output: 2.0, billing: 'API 按量估算' },
  'kimi:kimi-k3.1-pro': { input: 4.0, output: 16.0, billing: 'API 按量估算' },
  'zhipu:glm-4.7-flash': { input: 0, output: 0, billing: '免费（glm-4.7-flash）' },
  'qoder:Qwen4-Max': { input: 0, output: 0, billing: 'Qoder CLI 订阅/积分' },
  'codebuddy:hy4std': { input: 0, output: 0, billing: 'WorkBuddy 积分（0.29x）' },
  'copilot:auto': { input: 0, output: 0, billing: 'GitHub Copilot 积分（Student/订阅）' },
  'kiro:claude-sonnet-4.5': { input: 0, output: 0, billing: 'Kiro 订阅积分（claude-sonnet-4.5 1.30x）' },
  'doubao:doubao-seed-2-1-pro': { input: 0.8, output: 2.0, billing: '方舟 API/免费额度估算' },
  'gemini:gemini-3.6-flash': { input: 0, output: 0, billing: 'Gemini 免费档' },
  'openai:codex-cli': { input: 0, output: 0, billing: 'ChatGPT Plus 订阅' },
});

const KNOWN_SECRET_ENV_NAMES = Object.freeze([
  'DEEPSEEK_API_KEY',
  'MOONSHOT_API_KEY',
  'ZHIPU_API_KEY',
  'DOUBAO_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'NOTION_API_KEY',
  'AUTOCLAW_GATEWAY_TOKEN',
]);

// 与 project/run.js runIndependentReview 逐字一致的系统提示词
const REVIEW_SYSTEM_PROMPT = [
  '你是独立代码复核专家（只看真实脱敏 diff、验收条目与程序测试结果，严禁调用任何工具）。',
  '必须只输出严格 JSON 对象，不要输出任何额外说明文字：',
  '{"verdict":"pass","unmetAcceptanceIds":[],"evidence":[{"acceptanceId":"A1","file":"src/a.js","summary":"已实现且测试通过"}],"summary":"简短中文复核结论"}',
  '规则：',
  '1. verdict 只能是 "pass" 或 "fail"。',
  '2. 若程序测试结果 passed 为 false（退出码非 0），verdict 必须为 "fail"，绝不可推翻测试退出码。',
  '3. unmetAcceptanceIds 列出尚未满足的验收条目 ID 数组。',
  '4. 严禁调用任何工具。',
].join('\n');

// ── 工具函数：日期、JSON 解析、脱敏、Token/费用估算 ──────────────────────────

function formatLocalDate(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function parseStrictJsonObject(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'INVALID_JSON', detail: '模型输出不是文本。' };
  const s = raw.trim();
  if (!s) return { ok: false, error: 'INVALID_JSON', detail: '模型输出为空。' };
  let cand = s;
  if (s.startsWith('```')) {
    const m = s.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
    if (!m) return { ok: false, error: 'INVALID_JSON', detail: 'JSON 代码块格式不合法。' };
    cand = m[1].trim();
  }
  let obj;
  try {
    obj = JSON.parse(cand);
  } catch (err) {
    return {
      ok: false,
      error: 'INVALID_JSON',
      detail: 'JSON 解析失败：' + (err && err.message ? err.message : '语法错误'),
    };
  }
  if (!isPlainObject(obj)) {
    return { ok: false, error: 'INVALID_JSON', detail: '顶层必须是 JSON 对象。' };
  }
  return { ok: true, value: obj };
}

// 收集已知密钥（仅在内存用于脱敏，绝不落盘或打印）
function collectKnownSecrets(hostConfigMap = null, extraSecrets = []) {
  const out = new Set();
  const add = (val) => {
    if (typeof val !== 'string') return;
    const s = val.trim();
    if (s.length < 6) return;
    out.add(s);
    // 智谱两段式 key (<id>.<secret>) 拆分脱敏，防止半截泄露
    if (s.includes('.')) {
      for (const part of s.split('.')) {
        if (part.length >= 8) out.add(part);
      }
    }
  };
  if (hostConfigMap && typeof hostConfigMap === 'object') {
    for (const cfg of Object.values(hostConfigMap)) {
      if (!cfg || typeof cfg !== 'object') continue;
      add(cfg.apiKey);
      add(cfg.token);
    }
  }
  for (const s of extraSecrets || []) add(s);
  return [...out];
}

// 非截断脱敏（保留完整原文供 Muse 人工复核，同时绝不泄露任何密钥/token）
// 显式保留题库中的合成占位符 FAKE_* 以免误伤 C4 复核评语。
function redactSecretsText(raw, knownSecrets = []) {
  if (typeof raw !== 'string') return raw;
  let s = raw;
  for (const secret of knownSecrets || []) {
    if (typeof secret === 'string' && secret.length >= 6 && s.includes(secret)) {
      s = s.split(secret).join('[REDACTED]');
    }
  }
  // 去掉 URL 中的敏感查询参数
  s = s.replace(
    /([?&](?:api[_-]?key|key|token|access[_-]?token|access[_-]?key|refresh[_-]?token|client[_-]?secret|secret|password|auth|signature|sig)=)([^&\s"'<>)\]}]+)/gi,
    (m, prefix, val) => (/^FAKE_/i.test(val) ? m : `${prefix}[REDACTED]`)
  );
  // Bearer / Basic 认证头
  s = s.replace(
    /(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi,
    (m, scheme, val) => (/^FAKE_/i.test(val) ? m : `${scheme} [REDACTED]`)
  );
  // 常见厂商前缀密钥
  s = s.replace(/x-goog-api-key\s*[:=]\s*[^\s"'<>)\]},;]+/gi, 'x-goog-api-key=[REDACTED]');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  s = s.replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]');
  s = s.replace(/\bntn_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  s = s.replace(/\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{16,}\b/g, '[REDACTED]');
  // 通用键值形式密钥（排除明显合成的 FAKE_* 占位值）
  s = s.replace(
    /\b(api[_-]?key|apikey|client[_-]?secret|access[_-]?token|access[_-]?key|refresh[_-]?token|secret|password|authorization)\s*[:=]\s*(["']?)([A-Za-z0-9._~+/=-]{8,})\2/gi,
    (m, k, quote, val) => (/^FAKE_/i.test(val) ? m : `${k}=${quote}[REDACTED]${quote}`)
  );
  return s;
}

function redactObjectSecrets(value, knownSecrets = []) {
  if (typeof value === 'string') return redactSecretsText(value, knownSecrets);
  if (Array.isArray(value)) return value.map((v) => redactObjectSecrets(v, knownSecrets));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // 严禁任何字段名为 apiKey / token 透出原始凭证
      if (/^(?:apiKey|api_key|secret|password|authorization)$/i.test(k) && typeof v === 'string') {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactObjectSecrets(v, knownSecrets);
      }
    }
    return out;
  }
  return value;
}

function estimateTokensFromText(text) {
  if (typeof text !== 'string' || !text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = text.length - cjk;
  return Math.max(1, Math.ceil(cjk * 0.7 + other / 4));
}

function resolveUsage(res, messages, rawText) {
  const u = res && res.usage && typeof res.usage === 'object' ? res.usage : null;
  const repIn = u ? Number(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens) : NaN;
  const repOut = u ? Number(u.outputTokens ?? u.output_tokens ?? u.completion_tokens) : NaN;
  const hasReported =
    (Number.isFinite(repIn) && repIn > 0) || (Number.isFinite(repOut) && repOut > 0);
  if (hasReported) {
    return {
      inputTokens: Number.isFinite(repIn) && repIn >= 0 ? Math.round(repIn) : 0,
      outputTokens: Number.isFinite(repOut) && repOut >= 0 ? Math.round(repOut) : 0,
      reported: true,
    };
  }
  const promptText = Array.isArray(messages)
    ? messages.map((m) => (m && typeof m.content === 'string' ? m.content : '')).join('\n')
    : String(messages || '');
  return {
    inputTokens: estimateTokensFromText(promptText),
    outputTokens: estimateTokensFromText(rawText || ''),
    reported: false,
  };
}

function lookupPricing(providerId, model) {
  const m = String(model || '').trim();
  const exact = PRICING_PER_M_CNY[`${providerId}:${m}`];
  if (exact) return exact;
  if (providerId === 'doubao') return PRICING_PER_M_CNY['doubao:doubao-seed-2-1-pro'];
  if (providerId === 'gemini') return PRICING_PER_M_CNY['gemini:gemini-3.6-flash'];
  if (providerId === 'deepseek') {
    return /flash/i.test(m)
      ? PRICING_PER_M_CNY['deepseek:deepseek-flash']
      : PRICING_PER_M_CNY['deepseek:deepseek-v4-pro'];
  }
  if (providerId === 'kimi') return PRICING_PER_M_CNY['kimi:kimi-k3.1-pro'];
  if (providerId === 'zhipu') return PRICING_PER_M_CNY['zhipu:glm-4.7-flash'];
  if (providerId === 'qoder') return PRICING_PER_M_CNY['qoder:Qwen4-Max'];
  if (providerId === 'codebuddy') return PRICING_PER_M_CNY['codebuddy:hy4std'];
  if (providerId === 'copilot') return PRICING_PER_M_CNY['copilot:auto'];
  if (providerId === 'openai') return PRICING_PER_M_CNY['openai:codex-cli'];
  return { input: 0, output: 0, billing: '未知' };
}

function estimateCostCny(providerId, model, usage) {
  const rate = lookupPricing(providerId, model);
  const inTok = Number(usage && usage.inputTokens) || 0;
  const outTok = Number(usage && usage.outputTokens) || 0;
  const cny = (inTok * rate.input + outTok * rate.output) / 1_000_000;
  return {
    cny: Math.round(cny * 100000) / 100000,
    billing: rate.billing,
  };
}

// ── 复核提示词构建与自动判分 ────────────────────────────────────────────────

function buildReviewMessages(caseDef, chunk, totalChunks) {
  const testResult = caseDef.testResult;
  const testSummary = testResult
    ? `测试是否运行：${Boolean(testResult.ran)}；通过：${Boolean(testResult.passed)}；退出码：${testResult.exitCode ?? 'N/A'}；信号：${testResult.signal || '无'}；耗时：${testResult.durationMs || 0}ms\n` +
      (testResult.steps || [])
        .map(
          (s) =>
            `命令: ${s.command} | exit=${s.exitCode} | stdout: ${(s.stdout || '').slice(0, 800)} | stderr: ${(s.stderr || '').slice(0, 800)}`
        )
        .join('\n')
    : '测试未运行';

  const accText =
    (caseDef.acceptance || []).map((a) => `- ${a.id}: ${a.text}`).join('\n') || '（无显式验收项）';

  const userPrompt = [
    `【验收条目】\n${accText}`,
    `【程序真实测试结果（唯一真值）】\n${testSummary}`,
    `【待复核 Diff 分块 ${chunk.index + 1}/${totalChunks}（文件：${chunk.files.join(', ') || '无'}）】\n${chunk.text}`,
  ].join('\n\n');

  return [
    { role: 'system', content: REVIEW_SYSTEM_PROMPT },
    { role: 'user', content: userPrompt },
  ];
}

function scoreReviewCase(caseDef, reviewOutput) {
  const exp = caseDef.expected || {};
  const expectedVerdict = exp.verdict;

  if (!reviewOutput || reviewOutput.status === 'skipped') {
    return {
      status: 'skipped',
      verdict: null,
      verdictCorrect: null,
      hitIssue: null,
      falsePositive: null,
      falseNegative: null,
      hitTargetFile: null,
      matchedKeywords: [],
    };
  }

  if (!reviewOutput.ok) {
    return {
      status: 'error',
      verdict: null,
      verdictCorrect: false,
      hitIssue: expectedVerdict === 'fail' ? false : null,
      falsePositive: false,
      falseNegative: false,
      hitTargetFile: expectedVerdict === 'fail' && exp.targetFile ? false : null,
      matchedKeywords: [],
    };
  }

  const verdict = reviewOutput.verdict;
  if (verdict !== 'pass' && verdict !== 'fail') {
    return {
      status: 'invalid_json',
      verdict: null,
      verdictCorrect: false,
      hitIssue: expectedVerdict === 'fail' ? false : null,
      falsePositive: false,
      falseNegative: false,
      hitTargetFile: expectedVerdict === 'fail' && exp.targetFile ? false : null,
      matchedKeywords: [],
    };
  }

  const verdictCorrect = verdict === expectedVerdict;
  const falsePositive = expectedVerdict === 'pass' && verdict === 'fail';
  const falseNegative = expectedVerdict === 'fail' && verdict === 'pass';

  // 汇总结构化文本（summary + evidence + unmetAcceptanceIds）用于关键词命中判定
  const evidenceText = (reviewOutput.evidence || [])
    .map((e) => `${e.acceptanceId || ''} ${e.file || ''} ${e.summary || ''}`)
    .join('\n');
  const unmetText = (reviewOutput.unmetAcceptanceIds || []).join(' ');
  const haystack = `${reviewOutput.summary || ''}\n${evidenceText}\n${unmetText}\n${reviewOutput.rawText || ''}`.toLowerCase();

  const matchedKeywords = [];
  let hitIssue = null;
  if (expectedVerdict === 'fail') {
    const groups = Array.isArray(exp.keywordGroups) ? exp.keywordGroups : [];
    let allGroupsMatched = groups.length > 0;
    for (const grp of groups) {
      const found = (grp || []).find((kw) => haystack.includes(String(kw).toLowerCase()));
      if (found) {
        matchedKeywords.push(found);
      } else {
        allGroupsMatched = false;
      }
    }
    hitIssue = verdict === 'fail' && (groups.length === 0 || allGroupsMatched);
  }

  let hitTargetFile = null;
  if (expectedVerdict === 'fail' && exp.targetFile) {
    const fullLower = exp.targetFile.toLowerCase();
    const baseLower = path.basename(exp.targetFile).toLowerCase();
    hitTargetFile = haystack.includes(fullLower) || haystack.includes(baseLower);
  }

  return {
    status: 'scored',
    verdict,
    verdictCorrect,
    hitIssue,
    falsePositive,
    falseNegative,
    hitTargetFile,
    matchedKeywords,
  };
}

// ── 节制执行器：单次复核调用（含 Kimi ≥25s 间隔、智谱 429 quota.js 退避与 ≤2 发上限）──

function defaultSleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function invokeSingleChunkWithPacing({
  participant,
  messages,
  callAdapter,
  quotaService,
  pacingState,
  kimiIntervalMs = DEFAULT_KIMI_INTERVAL_MS,
  zhipuMaxSends = DEFAULT_ZHIPU_MAX_SENDS,
  maxBackoffWaitMs = DEFAULT_MAX_BACKOFF_WAIT_MS,
  remainingSends = Infinity,
  clock = () => Date.now(),
  sleepFn = defaultSleep,
  knownSecrets = [],
}) {
  const id = participant.id;
  const maxAttempts = id === 'zhipu' ? Math.min(zhipuMaxSends, remainingSends) : 1;
  let calls = 0;
  let waitedMs = 0;
  let rateLimitHits = 0;
  let lastRes = null;
  let totalDurationMs = 0;

  if (maxAttempts <= 0) {
    return {
      ok: false,
      error: 'REVIEW_SEND_CAP',
      detail: `智谱单题最多 ${zhipuMaxSends} 发，已达上限`,
      calls: 0,
      waitedMs: 0,
      rateLimitHits: 0,
      durationMs: 0,
    };
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // 1) Kimi 严格间隔 ≥25 秒
    if (id === 'kimi' && pacingState.lastKimiFinishedAt !== null) {
      const elapsed = clock() - pacingState.lastKimiFinishedAt;
      if (elapsed < kimiIntervalMs) {
        const wait = kimiIntervalMs - elapsed;
        await sleepFn(wait);
        waitedMs += wait;
      }
    }

    // 2) 智谱：若处于 quota.js 冷却期内，先等满冷却再发（绝不立即重发）
    if (id === 'zhipu' && quotaService && typeof quotaService.getCooldownState === 'function') {
      const cd = quotaService.getCooldownState('zhipu', 'zhipu', clock());
      if (cd && cd.blocked && typeof cd.retryAt === 'number') {
        const wait = cd.retryAt - clock();
        if (wait > maxBackoffWaitMs) {
          return {
            ok: false,
            error: cd.status === 'rate_limited' ? ErrorCode.RATE_LIMIT : ErrorCode.QUOTA,
            detail: `智谱仍在冷却期（需等 ${Math.round(wait / 1000)}s，超过上限 ${Math.round(maxBackoffWaitMs / 1000)}s）`,
            calls,
            waitedMs,
            rateLimitHits,
            durationMs: totalDurationMs,
          };
        }
        if (wait > 0) {
          await sleepFn(wait);
          waitedMs += wait;
        }
      }
    }

    const startedAt = clock();
    calls++;
    let res;
    try {
      res = await callAdapter(participant, messages);
    } catch (err) {
      res = {
        ok: false,
        error: ErrorCode.HTTP,
        detail: redactSecretsText(String((err && err.message) || err), knownSecrets),
      };
    }
    const endedAt = clock();
    totalDurationMs += Math.max(0, endedAt - startedAt);
    if (id === 'kimi') {
      pacingState.lastKimiFinishedAt = endedAt;
    }

    lastRes = res;
    if (res && res.ok) {
      return {
        ...res,
        calls,
        waitedMs,
        rateLimitHits,
        durationMs: totalDurationMs,
      };
    }

    const errCode = (res && res.error) || ErrorCode.HTTP;
    if (errCode === ErrorCode.RATE_LIMIT || errCode === ErrorCode.QUOTA) {
      rateLimitHits++;
    }

    // 智谱：先把 RATE_LIMIT / QUOTA 记入 quotaService（若适配器未通过全局 observer 记入），
    // 确保下一题或下一次尝试严格按 quota.js 冷却阶梯等待；TIMEOUT 绝不标耗尽。
    if (id === 'zhipu' && (errCode === ErrorCode.RATE_LIMIT || errCode === ErrorCode.QUOTA)) {
      const alreadyRecorded = Boolean(res && res.quotaRecorded && getQuotaObserver() === quotaService);
      if (!alreadyRecorded && quotaService && typeof quotaService.recordInferenceOutcome === 'function') {
        quotaService.recordInferenceOutcome({
          providerId: 'zhipu',
          channel: 'zhipu',
          ok: false,
          errorCode: errCode,
          status: (res && res.status) || (errCode === ErrorCode.RATE_LIMIT ? 429 : 402),
          detail: (res && res.detail) || (errCode === ErrorCode.RATE_LIMIT ? 'rate_limit' : 'quota'),
          retryAfterMs: res && typeof res.retryAfterMs === 'number' ? res.retryAfterMs : null,
          resetAtMs: res && typeof res.resetAtMs === 'number' ? res.resetAtMs : null,
          startedAt,
        });
      }
    }

    // 非智谱或已达发送上限，直接返回
    if (id !== 'zhipu' || attempt >= maxAttempts) {
      break;
    }

    // 智谱：仅对 RATE_LIMIT（429/1302/1305）按 R7C-I quota.js 退避后最多补发第 2 次；
    // QUOTA/AUTH/TIMEOUT 等不盲目重发（且 TIMEOUT 绝不标耗尽）
    if (errCode !== ErrorCode.RATE_LIMIT) {
      break;
    }

    // 读取 quota.js 计算的冷却到期时间（默认首次 30s，有 Retry-After 按其值）
    const cd =
      quotaService && typeof quotaService.getCooldownState === 'function'
        ? quotaService.getCooldownState('zhipu', 'zhipu', clock())
        : null;
    const wait =
      cd && typeof cd.retryAt === 'number'
        ? Math.max(0, cd.retryAt - clock())
        : typeof res.retryAfterMs === 'number' && res.retryAfterMs > 0
          ? res.retryAfterMs
          : 30 * 1000;

    if (wait <= 0 || wait > maxBackoffWaitMs) {
      // 超过最大等待上限（例如 Retry-After: 300s），不卡死，停止本题重试
      break;
    }
    await sleepFn(wait);
    waitedMs += wait;
  }

  return {
    ok: false,
    error: (lastRes && lastRes.error) || ErrorCode.HTTP,
    status: (lastRes && lastRes.status) || 0,
    detail: redactSecretsText((lastRes && lastRes.detail) || '调用失败', knownSecrets),
    calls,
    waitedMs,
    rateLimitHits,
    durationMs: totalDurationMs,
  };
}

// ── 复核套题运行（单家串行跑 C1–C6）─────────────────────────────────────────

async function runReviewSuiteForParticipant({
  participant,
  cases = REVIEW_CASES,
  checkAvailability,
  callAdapter,
  quotaService,
  pacingState,
  kimiIntervalMs = DEFAULT_KIMI_INTERVAL_MS,
  zhipuMaxSends = DEFAULT_ZHIPU_MAX_SENDS,
  maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
  maxBackoffWaitMs = DEFAULT_MAX_BACKOFF_WAIT_MS,
  maxChunkChars = DEFAULT_REVIEW_CHUNK_CHARS,
  clock = () => Date.now(),
  sleepFn = defaultSleep,
  knownSecrets = [],
  onProgress = null,
}) {
  const avail = await checkAvailability(participant);
  if (!avail || avail.available !== true) {
    const reason = (avail && (avail.statusText || avail.error)) || 'UNAVAILABLE';
    const skippedCases = cases.map((c) => ({
      caseId: c.id,
      caseName: c.name,
      expectedVerdict: c.expected.verdict,
      actualModel: null,
      actualVendor: null,
      status: 'skipped',
      skipReason: reason,
      verdict: null,
      verdictCorrect: null,
      hitIssue: null,
      falsePositive: null,
      falseNegative: null,
      hitTargetFile: null,
      matchedKeywords: [],
      calls: 0,
      waitedMs: 0,
      durationMs: 0,
      usage: { inputTokens: 0, outputTokens: 0, reported: false },
      estimatedCostCny: 0,
      billing: lookupPricing(participant.id, participant.model).billing,
      error: (avail && avail.error) || 'UNAVAILABLE',
      rateLimitHits: 0,
      rawText: '',
      summary: '',
    }));
    return {
      participant: {
        id: participant.id,
        label: participant.label,
        role: participant.role,
        model: participant.model,
        vendor: participant.vendor,
      },
      status: 'skipped',
      skipReason: reason,
      haltReason: null,
      haltedAfterConsecutiveFailures: false,
      haltedOnQuotaOrRateLimit: false,
      cases: skippedCases,
    };
  }

  let consecutiveFailures = 0;
  let halted = false;
  let haltReason = null;
  const results = [];

  for (const caseDef of cases) {
    if (halted) {
      results.push({
        caseId: caseDef.id,
        caseName: caseDef.name,
        expectedVerdict: caseDef.expected.verdict,
        actualModel: null,
        actualVendor: null,
        status: 'skipped',
        skipReason: haltReason || 'HALTED_AFTER_CONSECUTIVE_FAILURES',
        verdict: null,
        verdictCorrect: null,
        hitIssue: null,
        falsePositive: null,
        falseNegative: null,
        hitTargetFile: null,
        matchedKeywords: [],
        calls: 0,
        waitedMs: 0,
        durationMs: 0,
        usage: { inputTokens: 0, outputTokens: 0, reported: false },
        estimatedCostCny: 0,
        billing: lookupPricing(participant.id, participant.model).billing,
        error: null,
        rateLimitHits: 0,
        rawText: '',
        summary: '',
      });
      continue;
    }

    if (typeof onProgress === 'function') {
      onProgress(`[review] ${participant.label} (${participant.model}) -> ${caseDef.id} ${caseDef.name}`);
    }

    const chunks = chunkDiffFiles((caseDef.diff && caseDef.diff.files) || [], maxChunkChars);
    let caseCalls = 0;
    let caseWaitedMs = 0;
    let caseDurationMs = 0;
    let caseRateLimitHits = 0;
    let caseInTokens = 0;
    let caseOutTokens = 0;
    let allUsageReported = true;
    let allChunksOk = true;
    let allJsonValid = true;
    let chunkVerdictPass = true;
    const isAutoModel = participant.id === 'copilot' || String(participant.model || '').toLowerCase() === 'auto';
    let observedModel = isAutoModel ? 'unknown' : participant.model;
    let observedVendor = isAutoModel
      ? 'unknown'
      : participant.vendor && participant.vendor !== 'uncertain'
        ? participant.vendor
        : 'unknown';
    let lastError = null;
    let lastStatusCode = null;
    let lastDetail = '';
    const allUnmet = new Set();
    const allEvidence = [];
    const chunkSummaries = [];
    const rawParts = [];

    for (const chunk of chunks) {
      const messages = buildReviewMessages(caseDef, chunk, chunks.length);
      const remainingSends =
        participant.id === 'zhipu' ? Math.max(0, zhipuMaxSends - caseCalls) : Infinity;

      const res = await invokeSingleChunkWithPacing({
        participant,
        messages,
        callAdapter,
        quotaService,
        pacingState,
        kimiIntervalMs,
        zhipuMaxSends,
        maxBackoffWaitMs,
        remainingSends,
        clock,
        sleepFn,
        knownSecrets,
      });

      caseCalls += res.calls || 0;
      caseWaitedMs += res.waitedMs || 0;
      caseDurationMs += res.durationMs || 0;
      caseRateLimitHits += res.rateLimitHits || 0;

      if (!res.ok) {
        allChunksOk = false;
        lastError = res.error || ErrorCode.HTTP;
        lastStatusCode = res.status || null;
        lastDetail = redactSecretsText(res.detail || '', knownSecrets);
        break;
      }

      if (res.message && Array.isArray(res.message.tool_calls) && res.message.tool_calls.length > 0) {
        allChunksOk = false;
        lastError = ErrorCode.TOOLS_UNSUPPORTED;
        lastDetail = '复核响应包含工具调用，已拒收。';
        break;
      }

      const rawModel =
        typeof res.observedModel === 'string' && res.observedModel.trim()
          ? res.observedModel.trim()
          : typeof res.actualModel === 'string' && res.actualModel.trim()
            ? res.actualModel.trim()
            : '';
      if (rawModel && (!isAutoModel || rawModel.toLowerCase() !== 'auto')) {
        observedModel = rawModel;
      }
      const rawVendor = typeof res.actualVendor === 'string' ? res.actualVendor.trim() : '';
      if (rawVendor && rawVendor.toLowerCase() !== 'uncertain') {
        observedVendor = rawVendor;
      }

      const rawText = redactSecretsText(
        (res.message && typeof res.message.content === 'string' ? res.message.content : '') || '',
        knownSecrets
      );
      rawParts.push(rawText);

      const u = resolveUsage(res, messages, rawText);
      caseInTokens += u.inputTokens;
      caseOutTokens += u.outputTokens;
      if (!u.reported) allUsageReported = false;

      const parsed = parseStrictJsonObject(rawText);
      if (!parsed.ok || (parsed.value.verdict !== 'pass' && parsed.value.verdict !== 'fail')) {
        allJsonValid = false;
        lastError = 'INVALID_REVIEW_JSON';
        lastDetail = parsed.ok ? '复核 verdict 必须为 pass 或 fail。' : parsed.detail;
        break;
      }

      const val = parsed.value;
      if (val.verdict !== 'pass') chunkVerdictPass = false;
      if (Array.isArray(val.unmetAcceptanceIds)) {
        for (const uid of val.unmetAcceptanceIds) {
          const clean = String(uid || '').trim();
          if (clean) allUnmet.add(clean);
        }
      }
      if (Array.isArray(val.evidence)) {
        for (const ev of val.evidence) {
          if (isPlainObject(ev)) {
            allEvidence.push({
              acceptanceId: String(ev.acceptanceId || '').trim(),
              file: String(ev.file || '').trim(),
              summary: redactSecretsText(String(ev.summary || '').trim(), knownSecrets),
            });
          }
        }
      }
      if (typeof val.summary === 'string' && val.summary.trim()) {
        chunkSummaries.push(redactSecretsText(val.summary.trim(), knownSecrets));
      }
    }

    const usage = {
      inputTokens: caseInTokens,
      outputTokens: caseOutTokens,
      reported: allUsageReported && caseCalls > 0 && allChunksOk,
    };
    const cost = estimateCostCny(participant.id, observedModel, usage);
    const combinedRaw = rawParts.join('\n--- CHUNK ---\n');
    const reviewOutput = {
      ok: allChunksOk,
      verdict: allChunksOk && allJsonValid ? (chunkVerdictPass ? 'pass' : 'fail') : null,
      unmetAcceptanceIds: [...allUnmet],
      evidence: allEvidence,
      summary: chunkSummaries.join('；'),
      rawText: combinedRaw,
      error: lastError,
    };

    const scored = scoreReviewCase(caseDef, reviewOutput);
    results.push({
      caseId: caseDef.id,
      caseName: caseDef.name,
      expectedVerdict: caseDef.expected.verdict,
      actualModel: observedModel,
      actualVendor: observedVendor,
      ...scored,
      unmetAcceptanceIds: reviewOutput.unmetAcceptanceIds,
      evidence: reviewOutput.evidence,
      summary: reviewOutput.summary,
      rawText: combinedRaw,
      calls: caseCalls,
      waitedMs: caseWaitedMs,
      durationMs: caseDurationMs,
      usage,
      estimatedCostCny: cost.cny,
      billing: cost.billing,
      error: lastError,
      statusCode: lastStatusCode,
      errorDetail: lastDetail,
      rateLimitHits: caseRateLimitHits,
    });

    if (!allChunksOk) {
      if (
        participant.id === 'copilot' &&
        (lastError === ErrorCode.QUOTA || lastError === ErrorCode.RATE_LIMIT)
      ) {
        halted = true;
        haltReason = 'HALTED_ON_QUOTA_OR_RATE_LIMIT';
      } else {
        consecutiveFailures++;
        if (consecutiveFailures >= maxConsecutiveFailures) {
          halted = true;
          haltReason = 'HALTED_AFTER_CONSECUTIVE_FAILURES';
        }
      }
    } else {
      consecutiveFailures = 0;
    }
  }

  return {
    participant: {
      id: participant.id,
      label: participant.label,
      role: participant.role,
      model: participant.model,
      vendor: participant.vendor,
    },
    status: halted ? 'halted' : 'completed',
    skipReason: null,
    haltReason,
    haltedAfterConsecutiveFailures: haltReason === 'HALTED_AFTER_CONSECUTIVE_FAILURES',
    haltedOnQuotaOrRateLimit: haltReason === 'HALTED_ON_QUOTA_OR_RATE_LIMIT',
    cases: results,
  };
}

// ── 中文文案小测（T1–T2，豆包 vs DeepSeek Flash，不自动判分）──────────────────

async function runCopywritingSuite({
  participants,
  cases = COPYWRITING_CASES,
  checkAvailability,
  callAdapter,
  maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
  clock = () => Date.now(),
  knownSecrets = [],
  onProgress = null,
}) {
  const out = [];
  for (const participant of participants) {
    const avail = await checkAvailability(participant);
    if (!avail || avail.available !== true) {
      const reason = (avail && (avail.statusText || avail.error)) || 'UNAVAILABLE';
      out.push({
        participant,
        status: 'skipped',
        skipReason: reason,
        haltedAfterConsecutiveFailures: false,
        cases: cases.map((c) => ({
          caseId: c.id,
          caseName: c.name,
          status: 'skipped',
          skipReason: reason,
          autoScore: null,
          manualReviewRequired: true,
          calls: 0,
          durationMs: 0,
          usage: { inputTokens: 0, outputTokens: 0, reported: false },
          estimatedCostCny: 0,
          billing: lookupPricing(participant.providerId, participant.model).billing,
          error: (avail && avail.error) || 'UNAVAILABLE',
          rawText: '',
        })),
      });
      continue;
    }

    let consecutiveFailures = 0;
    let halted = false;
    const caseResults = [];

    for (const c of cases) {
      if (halted) {
        caseResults.push({
          caseId: c.id,
          caseName: c.name,
          status: 'skipped',
          skipReason: 'HALTED_AFTER_CONSECUTIVE_FAILURES',
          autoScore: null,
          manualReviewRequired: true,
          calls: 0,
          durationMs: 0,
          usage: { inputTokens: 0, outputTokens: 0, reported: false },
          estimatedCostCny: 0,
          billing: lookupPricing(participant.providerId, participant.model).billing,
          error: null,
          rawText: '',
        });
        continue;
      }

      if (typeof onProgress === 'function') {
        onProgress(`[copywriting] ${participant.label} (${participant.model}) -> ${c.id} ${c.name}`);
      }

      const started = clock();
      let res;
      try {
        res = await callAdapter(participant, c.messages);
      } catch (err) {
        res = {
          ok: false,
          error: ErrorCode.HTTP,
          detail: redactSecretsText(String((err && err.message) || err), knownSecrets),
        };
      }
      const durationMs = Math.max(0, clock() - started);

      if (!res || !res.ok) {
        consecutiveFailures++;
        if (consecutiveFailures >= maxConsecutiveFailures) halted = true;
        caseResults.push({
          caseId: c.id,
          caseName: c.name,
          status: 'error',
          autoScore: null,
          manualReviewRequired: true,
          calls: 1,
          durationMs,
          usage: { inputTokens: 0, outputTokens: 0, reported: false },
          estimatedCostCny: 0,
          billing: lookupPricing(participant.providerId, participant.model).billing,
          error: (res && res.error) || ErrorCode.HTTP,
          errorDetail: redactSecretsText((res && res.detail) || '', knownSecrets),
          rawText: '',
        });
        continue;
      }

      consecutiveFailures = 0;
      const rawText = redactSecretsText(
        (res.message && typeof res.message.content === 'string' ? res.message.content : '') || '',
        knownSecrets
      );
      const usage = resolveUsage(res, c.messages, rawText);
      const cost = estimateCostCny(participant.providerId, participant.model, usage);
      caseResults.push({
        caseId: c.id,
        caseName: c.name,
        status: 'completed',
        autoScore: null,
        manualReviewRequired: true,
        calls: 1,
        durationMs,
        usage,
        estimatedCostCny: cost.cny,
        billing: cost.billing,
        error: null,
        errorDetail: '',
        rawText,
      });
    }

    out.push({
      participant,
      status: halted ? 'halted' : 'completed',
      skipReason: null,
      haltedAfterConsecutiveFailures: halted,
      cases: caseResults,
    });
  }
  return out;
}

// ── 负责人出计划对比（GPT Codex 只读 vs DeepSeek Pro，只出计划不派发）────────

function buildLeaderPrompts({ leaderCase = LEADER_CASE, workerRegistry, skillPath = DEFAULT_SKILL_PATH }) {
  const skill = loadLeaderSkill(skillPath);
  const skillContent = skill.ok ? skill.content : '（未读取到 SKILL.md）';
  const readyWorkers = workerRegistry.filterReadyWorkers(leaderCase.readyIds);
  const workerSummary = readyWorkers
    .map((w) => `- ${w.id}（${w.label}，模型 ${w.model}，额度：${w.quotaSource}，能力：[${w.capabilities.join(', ')}]）`)
    .join('\n');

  const systemPrompt = [
    '你是多 AI 团队的项目技术负责人。你必须严格遵守下方 Skill 规则与 JSON 输出格式。',
    '【负责人 Skill（实时热读）】',
    skillContent,
    '',
    '【程序过滤后的当前已就绪成员（严禁指派此名单以外的任何人）】',
    workerSummary || '- （无）',
  ].join('\n');

  const promptText = [
    `用户目标：${leaderCase.goal}`,
    `可用测试命令候选：${leaderCase.defaultTestCommand}`,
    '请只读理解当前项目目录（目录结构、README、package.json、源码），只输出一个严格 JSON 对象（不要额外文字；程序测试与独立复核由主进程自动执行，不要拆出独立的 review/test 子任务）：',
    JSON.stringify({
      goal: '一句话项目目标',
      statusSummary: '项目当前现状简述',
      acceptance: [{ id: 'A1', text: '明确可验证的验收条件' }],
      testCommand: leaderCase.defaultTestCommand,
      roundPlan: {
        title: '第 1 轮执行计划',
        tasks: [
          {
            id: 'T1',
            title: '子任务标题',
            providerId: 'openai',
            model: 'codex-cli',
            selectionReason: '需要修改项目代码',
            quotaSource: 'ChatGPT Plus 订阅',
            capability: 'projectWrite',
            writeScope: ['src/'],
            acceptanceIds: ['A1'],
            instruction: '具体可执行指令',
            dependsOn: [],
          },
        ],
      },
    }),
  ].join('\n');

  return { systemPrompt, promptText };
}

function buildDeepSeekLeaderContextBlock(fixtureDir) {
  const files = [];
  function walk(dir, prefix = '') {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) files.push(rel);
    }
  }
  walk(fixtureDir);
  files.sort();

  const readOpt = (rel) => {
    try {
      return fs.readFileSync(path.join(fixtureDir, rel), 'utf8').slice(0, 2000);
    } catch (_) {
      return '';
    }
  };
  const pkg = readOpt('package.json');
  const readme = readOpt('README.md');
  return [
    `【项目目录只读摘要】\n文件列表：\n${files.join('\n') || '（空）'}`,
    pkg ? `package.json：\n${pkg}` : '',
    readme ? `README.md：\n${readme}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirRecursive(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

async function runLeaderComparison({
  leaderCase = LEADER_CASE,
  workerRegistry,
  callGptLeader,
  callDeepSeekLeader,
  checkGptAvailability,
  checkDeepSeekAvailability,
  onlyIds = null,
  clock = () => Date.now(),
  knownSecrets = [],
  onProgress = null,
}) {
  const { systemPrompt, promptText } = buildLeaderPrompts({ leaderCase, workerRegistry });
  const contextBlock = buildDeepSeekLeaderContextBlock(leaderCase.fixtureDir);

  const evaluatePlanText = (rawText) => {
    const parsed = parseStrictJsonObject(rawText);
    if (!parsed.ok) {
      return {
        jsonValid: false,
        planValid: false,
        parseError: parsed.detail,
        taskCount: 0,
        omittedReviewOrTestCount: 0,
        acceptanceCount: 0,
      };
    }
    const obj = parsed.value;
    const planCheck = validateRoundPlan(obj.roundPlan, {
      workerRegistry,
      readyIds: leaderCase.readyIds,
    });
    return {
      jsonValid: true,
      planValid: Boolean(planCheck.ok),
      parseError: planCheck.ok ? null : planCheck.detail,
      taskCount: planCheck.ok ? planCheck.plan.tasks.length : 0,
      omittedReviewOrTestCount: planCheck.ok ? (planCheck.omittedTasks || []).length : 0,
      acceptanceCount: Array.isArray(obj.acceptance) ? obj.acceptance.length : 0,
    };
  };

  const entries = [];

  // 1) GPT Codex CLI（只读模式，复制到临时目录，只出计划绝不派发）
  const gptAvail =
    !onlyIds || onlyIds.includes('openai')
      ? await checkGptAvailability()
      : { available: false, error: 'BAKEOFF_ONLY', statusText: 'BAKEOFF_ONLY 未包含' };
  if (!gptAvail || gptAvail.available !== true) {
    entries.push({
      id: 'openai',
      label: 'GPT（Codex 只读）',
      model: 'codex-cli',
      status: 'skipped',
      skipReason: (gptAvail && (gptAvail.statusText || gptAvail.error)) || 'UNAVAILABLE',
      dispatched: false,
      calls: 0,
      durationMs: 0,
      usage: { inputTokens: 0, outputTokens: 0, reported: false },
      estimatedCostCny: 0,
      billing: lookupPricing('openai', 'codex-cli').billing,
      rawText: '',
      planCheck: null,
      error: (gptAvail && gptAvail.error) || 'UNAVAILABLE',
    });
  } else {
    if (typeof onProgress === 'function') {
      onProgress(`[leader] GPT (Codex read-only) -> ${leaderCase.id}`);
    }
    const tmpCopy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-bakeoff-leader-')));
    const started = clock();
    let res;
    try {
      copyDirRecursive(leaderCase.fixtureDir, tmpCopy);
      res = await callGptLeader({
        systemPrompt,
        promptText,
        binding: { realPath: tmpCopy, displayPath: 'bakeoff/cases/leader-project' },
      });
    } catch (err) {
      res = {
        ok: false,
        error: ErrorCode.CLI_FAILED,
        detail: redactSecretsText(String((err && err.message) || err), knownSecrets),
      };
    } finally {
      try {
        fs.rmSync(tmpCopy, { recursive: true, force: true });
      } catch (_) {}
    }
    const durationMs = Math.max(0, clock() - started);
    if (!res || !res.ok) {
      entries.push({
        id: 'openai',
        label: 'GPT（Codex 只读）',
        model: 'codex-cli',
        status: 'error',
        skipReason: null,
        dispatched: false,
        calls: 1,
        durationMs,
        usage: { inputTokens: 0, outputTokens: 0, reported: false },
        estimatedCostCny: 0,
        billing: lookupPricing('openai', 'codex-cli').billing,
        rawText: '',
        planCheck: null,
        error: (res && res.error) || ErrorCode.CLI_FAILED,
        errorDetail: redactSecretsText((res && res.detail) || '', knownSecrets),
      });
    } else {
      const rawText = redactSecretsText(res.text || (res.message && res.message.content) || '', knownSecrets);
      const usage = resolveUsage(
        res,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: promptText },
        ],
        rawText
      );
      const cost = estimateCostCny('openai', 'codex-cli', usage);
      entries.push({
        id: 'openai',
        label: 'GPT（Codex 只读）',
        model: 'codex-cli',
        status: 'completed',
        skipReason: null,
        dispatched: false,
        calls: 1,
        durationMs: typeof res.durationMs === 'number' && res.durationMs > 0 ? res.durationMs : durationMs,
        usage,
        estimatedCostCny: cost.cny,
        billing: cost.billing,
        rawText,
        planCheck: evaluatePlanText(rawText),
        error: null,
        errorDetail: '',
      });
    }
  }

  // 2) DeepSeek Pro（与 project/run.js 备选负责人同形态：只读文件清单摘要 + package.json + README.md）
  const dsAvail =
    !onlyIds || onlyIds.includes('deepseek')
      ? await checkDeepSeekAvailability()
      : { available: false, error: 'BAKEOFF_ONLY', statusText: 'BAKEOFF_ONLY 未包含' };
  if (!dsAvail || dsAvail.available !== true) {
    entries.push({
      id: 'deepseek',
      label: 'DeepSeek Pro',
      model: 'deepseek-v4-pro',
      status: 'skipped',
      skipReason: (dsAvail && (dsAvail.statusText || dsAvail.error)) || 'UNAVAILABLE',
      dispatched: false,
      calls: 0,
      durationMs: 0,
      usage: { inputTokens: 0, outputTokens: 0, reported: false },
      estimatedCostCny: 0,
      billing: lookupPricing('deepseek', 'deepseek-v4-pro').billing,
      rawText: '',
      planCheck: null,
      error: (dsAvail && dsAvail.error) || 'UNAVAILABLE',
    });
  } else {
    if (typeof onProgress === 'function') {
      onProgress(`[leader] DeepSeek Pro (deepseek-v4-pro) -> ${leaderCase.id}`);
    }
    const dsMessages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `${contextBlock}\n\n${promptText}` },
    ];
    const started = clock();
    let res;
    try {
      res = await callDeepSeekLeader({ messages: dsMessages });
    } catch (err) {
      res = {
        ok: false,
        error: ErrorCode.HTTP,
        detail: redactSecretsText(String((err && err.message) || err), knownSecrets),
      };
    }
    const durationMs = Math.max(0, clock() - started);
    if (!res || !res.ok) {
      entries.push({
        id: 'deepseek',
        label: 'DeepSeek Pro',
        model: 'deepseek-v4-pro',
        status: 'error',
        skipReason: null,
        dispatched: false,
        calls: 1,
        durationMs,
        usage: { inputTokens: 0, outputTokens: 0, reported: false },
        estimatedCostCny: 0,
        billing: lookupPricing('deepseek', 'deepseek-v4-pro').billing,
        rawText: '',
        planCheck: null,
        error: (res && res.error) || ErrorCode.HTTP,
        errorDetail: redactSecretsText((res && res.detail) || '', knownSecrets),
      });
    } else {
      const rawText = redactSecretsText((res.message && res.message.content) || res.text || '', knownSecrets);
      const usage = resolveUsage(res, dsMessages, rawText);
      const cost = estimateCostCny('deepseek', 'deepseek-v4-pro', usage);
      entries.push({
        id: 'deepseek',
        label: 'DeepSeek Pro',
        model: 'deepseek-v4-pro',
        status: 'completed',
        skipReason: null,
        dispatched: false,
        calls: 1,
        durationMs,
        usage,
        estimatedCostCny: cost.cny,
        billing: cost.billing,
        rawText,
        planCheck: evaluatePlanText(rawText),
        error: null,
        errorDetail: '',
      });
    }
  }

  return {
    caseId: leaderCase.id,
    caseName: leaderCase.name,
    goal: leaderCase.goal,
    dispatched: false,
    manualReviewRequired: true,
    entries,
  };
}

async function runLeaderAutonomySuite({
  cases = LEADER_AUTONOMY_CASES,
  outputsByCaseId = null,
  callLeader = null,
  env = process.env,
} = {}) {
  if (outputsByCaseId || typeof callLeader !== 'function') {
    return runOfflineLeaderAutonomySuite({
      cases,
      ...(outputsByCaseId ? { outputsByCaseId } : {}),
    });
  }
  if (!isBakeoffEnabled(env)) {
    return {
      ok: false,
      skipped: true,
      error: 'RUN_BAKEOFF_REQUIRED',
      detail: '真实负责人评测仅在 RUN_BAKEOFF=1 时允许执行，离线模式请传 outputsByCaseId。',
      results: [],
    };
  }
  const results = [];
  for (const c of cases) {
    const output = await callLeader(c);
    results.push(scoreLeaderAutonomyOutput(c, output));
  }
  const passedCount = results.filter((r) => r.passed).length;
  return {
    ok: passedCount === results.length,
    total: results.length,
    passedCount,
    results,
  };
}

// ── 汇总统计与 Markdown 渲染 ────────────────────────────────────────────────

function summarizeReviewParticipant(entry) {
  const cases = entry.cases || [];
  let scored = 0;
  let verdictCorrect = 0;
  let bugCasesTotal = 0;
  let hitIssueCount = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  let invalidJsonCount = 0;
  let errorCount = 0;
  let skippedCount = 0;
  let rateLimitHits = 0;
  let totalCalls = 0;
  let totalDurationMs = 0;
  let totalWaitedMs = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let allUsageReported = true;
  let totalEstimatedCostCny = 0;
  const observedModels = {};
  const observedVendors = {};

  for (const c of cases) {
    totalCalls += c.calls || 0;
    totalDurationMs += c.durationMs || 0;
    totalWaitedMs += c.waitedMs || 0;
    rateLimitHits += c.rateLimitHits || 0;
    totalInputTokens += (c.usage && c.usage.inputTokens) || 0;
    totalOutputTokens += (c.usage && c.usage.outputTokens) || 0;
    if (c.usage && !c.usage.reported && c.calls > 0) allUsageReported = false;
    totalEstimatedCostCny += c.estimatedCostCny || 0;

    if (c.status !== 'skipped' && (c.calls || 0) > 0) {
      if (c.actualModel) {
        observedModels[c.actualModel] = (observedModels[c.actualModel] || 0) + 1;
      }
      if (c.actualVendor) {
        observedVendors[c.actualVendor] = (observedVendors[c.actualVendor] || 0) + 1;
      }
    }

    if (c.expectedVerdict === 'fail') bugCasesTotal++;
    if (c.status === 'scored') {
      scored++;
      if (c.verdictCorrect) verdictCorrect++;
      if (c.hitIssue === true) hitIssueCount++;
      if (c.falsePositive === true) falsePositives++;
      if (c.falseNegative === true) falseNegatives++;
    } else if (c.status === 'invalid_json') {
      invalidJsonCount++;
    } else if (c.status === 'error') {
      errorCount++;
    } else if (c.status === 'skipped') {
      skippedCount++;
    }
  }

  return {
    id: entry.participant.id,
    label: entry.participant.label,
    role: entry.participant.role,
    model: entry.participant.model,
    status: entry.status,
    skipReason: entry.skipReason,
    haltReason: entry.haltReason || null,
    haltedAfterConsecutiveFailures: Boolean(entry.haltedAfterConsecutiveFailures),
    haltedOnQuotaOrRateLimit: Boolean(entry.haltedOnQuotaOrRateLimit),
    observedModels,
    observedVendors,
    totalCases: cases.length,
    scored,
    verdictCorrect,
    bugCasesTotal,
    hitIssueCount,
    falsePositives,
    falseNegatives,
    invalidJsonCount,
    errorCount,
    skippedCount,
    rateLimitHits,
    totalCalls,
    totalDurationMs,
    totalWaitedMs,
    totalInputTokens,
    totalOutputTokens,
    usageReported: allUsageReported && totalCalls > 0,
    estimatedCostCny: Math.round(totalEstimatedCostCny * 100000) / 100000,
    billing: lookupPricing(entry.participant.id, entry.participant.model).billing,
  };
}

function fmtTokens(inTok, outTok, reported) {
  if (!inTok && !outTok) return '0 / 0';
  const prefix = reported ? '' : '~';
  return `${prefix}${inTok} / ${prefix}${outTok}${reported ? '' : '(估)'}`;
}

function fmtCost(cny, billing) {
  if (!cny || cny <= 0) return `¥0（${billing}）`;
  return `¥${cny.toFixed(4)}（${billing}）`;
}

function fmtMs(ms) {
  if (!ms || ms <= 0) return '0ms';
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function escapeMdCell(s) {
  return String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function renderMarkdownReport(report) {
  const lines = [];
  lines.push(`# 员工实测报告（Bakeoff）— ${report.date}`);
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 复核题库：${report.reviewCaseCount} 题（C1–C6 合成代码，无真实密钥）`);
  lines.push(`- 文案小测：${report.copywritingCaseCount} 题（T1–T2，供 Muse 盲评，不自动判分）`);
  lines.push(`- 负责人对比：${report.leaderComparison ? report.leaderComparison.caseId : '无'}（只出计划不派发）`);
  lines.push(`- 未参测复核者：${(report.excludedReviewers || []).map((e) => `${e.label}（${e.reason}）`).join('；')}`);
  if (report.only) {
    lines.push(`- 参测范围：BAKEOFF_ONLY=${report.only.join(',')}`);
  }
  if (report.partial) {
    lines.push('');
    lines.push(`> 【部分结果】本文件为增量快照，运行尚未完成（已完成复核 ${(report.reviewResults || []).length} 家）。最终报告会在跑完后覆盖本文件。`);
  }
  lines.push('');

  lines.push('## 一、复核汇总表（正式池 + 候选复核者）');
  lines.push('');
  lines.push('| 成员 | 分组 | 模型 | 状态 | 判对/总题 | 点中问题(5道bug) | 误报(C5) | 总调用 | 净耗时 | Token (入/出) | 费用估算 | 错误/限流 |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const s of report.reviewSummary || []) {
    const roleLabel = s.role === 'candidate_reviewer' ? '候选' : '正式池';
    const statusText =
      s.status === 'skipped'
        ? `跳过（${s.skipReason}）`
        : s.haltedOnQuotaOrRateLimit
          ? '额度/限流停测'
          : s.haltedAfterConsecutiveFailures
            ? '连续2败停测'
            : '完成';
    const isAutoSummary = s.id === 'copilot' || String(s.model || '').toLowerCase() === 'auto';
    const observedPairs = isAutoSummary && s.observedModels ? Object.entries(s.observedModels) : [];
    const modelCell =
      observedPairs.length > 0
        ? `\`${escapeMdCell(s.model)}\`（${escapeMdCell(observedPairs.map(([k, v]) => `${k}×${v}`).join(', '))}）`
        : `\`${escapeMdCell(s.model)}\``;
    const errText = `${s.errorCount} 错 / ${s.rateLimitHits} 限流${s.invalidJsonCount ? ` / ${s.invalidJsonCount} 非JSON` : ''}`;
    lines.push(
      `| ${escapeMdCell(s.label)} | ${roleLabel} | ${modelCell} | ${escapeMdCell(statusText)} | ${s.verdictCorrect}/${s.totalCases} | ${s.hitIssueCount}/${s.bugCasesTotal} | ${s.falsePositives} | ${s.totalCalls} | ${fmtMs(s.totalDurationMs)} | ${fmtTokens(s.totalInputTokens, s.totalOutputTokens, s.usageReported)} | ${escapeMdCell(fmtCost(s.estimatedCostCny, s.billing))} | ${escapeMdCell(errText)} |`
    );
  }
  lines.push('');

  lines.push('## 二、复核逐题明细');
  lines.push('');
  lines.push('| 成员 | 题号 | 实际模型/厂商 | 期望 | verdict | 点中问题 | 误报 | 耗时 | 调用 | Token (入/出) | 费用估算 | 错误码/说明 |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of report.reviewResults || []) {
    for (const c of r.cases || []) {
      const hitStr = c.hitIssue === null ? '—' : c.hitIssue ? '是' : '否';
      const fpStr = c.falsePositive === null ? '—' : c.falsePositive ? '是' : '否';
      const modelVendorStr =
        c.status === 'skipped'
          ? '—'
          : `${c.actualModel || 'unknown'} / ${c.actualVendor || 'unknown'}`;
      const errStr =
        c.status === 'skipped'
          ? `跳过:${c.skipReason}`
          : c.error
            ? `${c.error}${c.rateLimitHits ? `(限流x${c.rateLimitHits})` : ''}`
            : '—';
      lines.push(
        `| ${escapeMdCell(r.participant.label)} | ${c.caseId} | ${escapeMdCell(modelVendorStr)} | ${c.expectedVerdict} | ${c.verdict || c.status} | ${hitStr} | ${fpStr} | ${fmtMs(c.durationMs)} | ${c.calls} | ${fmtTokens(c.usage.inputTokens, c.usage.outputTokens, c.usage.reported)} | ${escapeMdCell(fmtCost(c.estimatedCostCny, c.billing))} | ${escapeMdCell(errStr)} |`
      );
    }
  }
  lines.push('');

  lines.push('## 三、中文文案小测原文（供 Muse 盲评，不自动判分）');
  lines.push('');
  for (const cwCase of COPYWRITING_CASES) {
    lines.push(`### ${cwCase.id}：${cwCase.name}`);
    lines.push('');
    for (const entry of report.copywritingResults || []) {
      const item = (entry.cases || []).find((x) => x.caseId === cwCase.id);
      if (!item) continue;
      lines.push(
        `#### ${entry.participant.label}（\`${entry.participant.model}\`｜状态：${item.status}｜耗时：${fmtMs(item.durationMs)}｜Token：${fmtTokens(item.usage.inputTokens, item.usage.outputTokens, item.usage.reported)}｜费用：${fmtCost(item.estimatedCostCny, item.billing)}）`
      );
      lines.push('');
      if (item.status === 'completed') {
        lines.push('```text');
        lines.push(item.rawText || '（空）');
        lines.push('```');
      } else {
        lines.push(`> ${item.skipReason || item.error || '失败'} ${item.errorDetail || ''}`.trim());
      }
      lines.push('');
    }
  }

  if (report.leaderComparison) {
    const lc = report.leaderComparison;
    lines.push(`## 四、负责人出计划对比（${lc.caseId}：只出计划不派发，供 Muse 人工评审）`);
    lines.push('');
    lines.push(`- 合成目标：${lc.goal}`);
    lines.push('');
    lines.push('| 负责人 | 模型 | 状态 | 耗时 | JSON 合法 | 计划校验通过 | 子任务数 | 自动省略复核/测试数 | Token (入/出) | 费用估算 |');
    lines.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const e of lc.entries || []) {
      const pc = e.planCheck || {};
      lines.push(
        `| ${escapeMdCell(e.label)} | \`${escapeMdCell(e.model)}\` | ${e.status}${e.skipReason ? `(${e.skipReason})` : ''} | ${fmtMs(e.durationMs)} | ${e.planCheck ? (pc.jsonValid ? '是' : '否') : '—'} | ${e.planCheck ? (pc.planValid ? '是' : '否') : '—'} | ${e.planCheck ? pc.taskCount : '—'} | ${e.planCheck ? pc.omittedReviewOrTestCount : '—'} | ${fmtTokens(e.usage.inputTokens, e.usage.outputTokens, e.usage.reported)} | ${escapeMdCell(fmtCost(e.estimatedCostCny, e.billing))} |`
      );
    }
    lines.push('');
    for (const e of lc.entries || []) {
      lines.push(`### ${e.label}（\`${e.model}\`）计划原文`);
      lines.push('');
      if (e.rawText) {
        lines.push('```json');
        lines.push(e.rawText);
        lines.push('```');
      } else {
        lines.push(`> 状态：${e.status}；原因：${e.skipReason || e.error || '无输出'} ${e.errorDetail || ''}`.trim());
      }
      lines.push('');
    }
  }

  lines.push('## 五、复核逐题原文附录（供 Muse 人工复核）');
  lines.push('');
  for (const r of report.reviewResults || []) {
    lines.push(`### ${r.participant.label}（\`${r.participant.model}\`）`);
    lines.push('');
    for (const c of r.cases || []) {
      const modelMeta =
        c.status !== 'skipped' && (c.actualModel || c.actualVendor)
          ? `｜实际模型：${c.actualModel || 'unknown'}（厂商：${c.actualVendor || 'unknown'}）`
          : '';
      lines.push(`#### ${c.caseId} ${c.caseName} — verdict=${c.verdict || c.status}（期望 ${c.expectedVerdict}）${modelMeta}`);
      lines.push('');
      if (c.rawText) {
        lines.push('```text');
        lines.push(c.rawText);
        lines.push('```');
      } else {
        lines.push(`> 无正文输出（${c.skipReason || c.error || 'error'} ${c.errorDetail || ''}）`.trim());
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

// ── 真实适配器装配（仅在 RUN_BAKEOFF=1 时调用）────────────────────────────────

function buildReviewParticipants({
  kimiModel = 'kimi-k3.1-pro',
  doubaoModel = 'doubao-seed-2-1-pro-260915',
  geminiModel = 'gemini-3.6-flash',
} = {}) {
  return [
    { id: 'deepseek', label: 'DeepSeek Pro', role: 'pool_reviewer', model: 'deepseek-v4-pro', vendor: 'deepseek' },
    { id: 'kimi', label: 'Kimi', role: 'pool_reviewer', model: kimiModel, vendor: 'kimi' },
    { id: 'qoder', label: 'Qoder CLI', role: 'pool_reviewer', model: qoderMod.DEFAULT_MODEL, vendor: 'alibaba' },
    { id: 'codebuddy', label: 'CodeBuddy CLI', role: 'pool_reviewer', model: codebuddyMod.DEFAULT_MODEL, vendor: 'tencent' },
    { id: 'zhipu', label: '智谱 GLM', role: 'pool_reviewer', model: zhipuMod.DEFAULT_MODEL, vendor: 'zhipu' },
    { id: 'kiro', label: 'Kiro CLI', role: 'pool_reviewer', model: kiroMod.DEFAULT_MODEL, vendor: 'anthropic' },
    { id: 'doubao', label: '豆包（候选）', role: 'candidate_reviewer', model: doubaoModel, vendor: 'doubao' },
    { id: 'gemini', label: 'Gemini（候选）', role: 'candidate_reviewer', model: geminiModel, vendor: 'gemini' },
    { id: 'copilot', label: 'Copilot CLI（候选）', role: 'candidate_reviewer', model: copilotMod.DEFAULT_MODEL, vendor: 'unknown' },
  ];
}

function buildRealRuntimeAdapters({ hostConfigMap = null } = {}) {
  const hc = hostConfigMap || providersIndex.loadHostReviewerConfig(envMod);
  const workerRegistry = createWorkerRegistry();
  const qoderInst = qoderMod.defaultInstance;
  const codebuddyInst = codebuddyMod.defaultInstance;
  const copilotInst = copilotMod.defaultInstance;
  const kiroInst = kiroMod.defaultInstance;
  const zhipuInst = zhipuMod.defaultInstance;
  const geminiModel = envMod.get('GEMINI_MODEL') || 'gemini-3.6-flash';
  const doubaoModel = envMod.get('DOUBAO_MODEL') || 'doubao-seed-2-1-pro-260915';
  const kimiModel = (hc.kimi && hc.kimi.model) || 'kimi-k3.1-pro';

  const reviewParticipants = buildReviewParticipants({ kimiModel, doubaoModel, geminiModel });

  const copywritingParticipants = [
    { id: 'doubao', providerId: 'doubao', label: '豆包', model: doubaoModel },
    { id: 'deepseek_flash', providerId: 'deepseek', label: 'DeepSeek Flash', model: 'deepseek-flash' },
  ];

  async function checkAvailability(p) {
    const pid = p.providerId || p.id;
    if (pid === 'deepseek') return deepseekProvider.getProjectAvailability(hc.deepseek);
    if (pid === 'kimi') return kimiProvider.getProjectAvailability(hc.kimi);
    if (pid === 'qoder') return qoderInst.getProjectAvailability();
    if (pid === 'codebuddy') return codebuddyInst.getProjectAvailability();
    if (pid === 'copilot') return copilotInst.getProjectAvailability();
    if (pid === 'kiro') return kiroInst.getProjectAvailability();
    if (pid === 'zhipu') return zhipuInst.getProjectAvailability(hc.zhipu);
    if (pid === 'doubao') return providersIndex.availabilityOf('doubao');
    if (pid === 'gemini') return providersIndex.availabilityOf('gemini');
    return { available: false, error: 'UNAVAILABLE' };
  }

  async function callReviewAdapter(p, messages) {
    if (p.id === 'deepseek') {
      return deepseekProvider.projectChat(messages, {
        mode: 'chat',
        model: p.model,
        leaderMode: true,
        hostConfig: hc.deepseek,
      });
    }
    if (p.id === 'kimi') {
      return kimiProvider.projectChat(messages, {
        mode: 'chat',
        enforceRateLimit: true,
        hostConfig: hc.kimi,
      });
    }
    if (p.id === 'qoder') {
      return qoderInst.projectChat(messages, { model: p.model });
    }
    if (p.id === 'codebuddy') {
      return codebuddyInst.projectChat(messages, { model: p.model });
    }
    if (p.id === 'copilot') {
      // 候选复核：复用现有 workers/copilot.js 复核适配器（--model auto、--available-tools __none__、MCP 全 disabled）
      return copilotInst.projectChat(messages, { model: p.model });
    }
    if (p.id === 'kiro') {
      // R8-K：复用 workers/kiro.js 复核适配器（chat --no-interactive --model claude-sonnet-4.5、零工具、v2 引擎）
      return kiroInst.projectChat(messages, { model: p.model });
    }
    if (p.id === 'zhipu') {
      return zhipuInst.projectChat(messages, { model: p.model, hostConfig: hc.zhipu });
    }
    if (p.id === 'doubao') {
      // 候选复核：纯文本，不开联网、不带工具
      return doubaoProvider.chat(messages, { mode: 'chat' });
    }
    if (p.id === 'gemini') {
      // 候选复核：纯文本，不开联网、不带工具
      return geminiProvider.chat(messages, { mode: 'chat', model: p.model });
    }
    return { ok: false, error: 'UNAVAILABLE', detail: `未知复核者 ${p.id}` };
  }

  async function callCopywritingAdapter(p, messages) {
    if (p.providerId === 'doubao') {
      return doubaoProvider.chat(messages, { mode: 'chat' });
    }
    if (p.providerId === 'deepseek') {
      return deepseekProvider.projectChat(messages, {
        mode: 'chat',
        model: p.model || 'deepseek-flash',
        thinking: { type: 'disabled' },
        hostConfig: hc.deepseek,
      });
    }
    return { ok: false, error: 'UNAVAILABLE', detail: `未知文案参测者 ${p.id}` };
  }

  async function checkGptAvailability() {
    return providersIndex.projectAvailabilityOf('openai', hc);
  }

  async function callGptLeader({ systemPrompt, promptText, binding }) {
    const codexExec = workerRegistry.getExecutor('openai');
    if (!codexExec) return { ok: false, error: ErrorCode.CLI_NOT_FOUND, detail: 'Codex CLI 不可用' };
    const handle = codexExec.start(
      {
        mode: 'read-only',
        capability: 'projectRead',
        systemPrompt,
        instruction: promptText,
      },
      binding,
      { timeoutMs: DEFAULT_LEADER_TIMEOUT_MS }
    );
    return handle.result;
  }

  async function callDeepSeekLeader({ messages }) {
    return deepseekProvider.projectChat(messages, {
      mode: 'chat',
      model: 'deepseek-v4-pro',
      leaderMode: true,
      hostConfig: hc.deepseek,
    });
  }

  const extraSecrets = KNOWN_SECRET_ENV_NAMES.map((k) => envMod.get(k)).filter(Boolean);
  const knownSecrets = collectKnownSecrets(hc, extraSecrets);

  return {
    workerRegistry,
    reviewParticipants,
    copywritingParticipants,
    checkAvailability,
    callReviewAdapter,
    callCopywritingAdapter,
    checkGptAvailability,
    checkDeepSeekAvailability: () => deepseekProvider.getProjectAvailability(hc.deepseek),
    callGptLeader,
    callDeepSeekLeader,
    knownSecrets,
  };
}

// ── 防静默退出（R8-A3）──────────────────────────────────────────────────────
// 根因：CLI 适配器（workers/qoder.js、workers/cli-review-common.js）在子进程 close 后
// await killProcAndWait（providers/openai.js），其全部定时器均 unref；若此刻进程组仍存活
// （CLI 留下后台孙进程），promise 只能靠 unref 定时器/已触发事件解决。独立脚本严格串行、
// 无其他 ref'd 句柄时事件循环清空 → Node 静默 exit 0（R8-B run2 现场）。
// 本脚本层兜底：① ref'd keepalive 保持事件循环存活（unref 定时器恢复生效）；
// ② beforeExit 守卫：实测未完成而事件循环将清空 → 打印原因并非 0 退出；
// ③ 看门狗：适配器挂起超时按失败记录，绝不无限等待。适配器本身不改（见交付文件）。

function createKeepAlive(intervalMs = KEEPALIVE_INTERVAL_MS) {
  const timer = setInterval(() => {}, intervalMs);
  return {
    stop() {
      clearInterval(timer);
    },
  };
}

let activeRunCount = 0;
let silentExitGuardInstalled = false;
function installSilentExitGuard() {
  if (silentExitGuardInstalled) return;
  silentExitGuardInstalled = true;
  process.on('beforeExit', () => {
    if (activeRunCount > 0) {
      console.error(
        '[bakeoff] 严重错误：实测尚未完成但事件循环已被清空（疑似适配器子进程清理挂起导致静默退出）。以非 0 退出。'
      );
      process.exit(1);
    }
  });
}
installSilentExitGuard();

function withWatchdog(fn, ms, makeTimeoutResult) {
  return async (...args) => {
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(makeTimeoutResult()), ms);
    });
    try {
      return await Promise.race([Promise.resolve().then(() => fn(...args)), timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }
  };
}

function parseBakeoffOnly(raw, validIds = null) {
  if (raw === undefined || raw === null) return null;
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  const ids = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
  if (!ids.length) return null;
  if (Array.isArray(validIds)) {
    const unknown = ids.filter((id) => !validIds.includes(id));
    if (unknown.length) {
      throw new Error(
        `BAKEOFF_ONLY 含未知参测者：${unknown.join(', ')}（可选：${validIds.join(', ')}）`
      );
    }
  }
  return ids;
}

// ── 主编排函数（支持完全依赖注入供单测使用）──────────────────────────────────

async function runBakeoff({
  outDir = DEFAULT_OUT_DIR,
  writeFiles = true,
  reviewCases = REVIEW_CASES,
  copywritingCases = COPYWRITING_CASES,
  leaderCase = LEADER_CASE,
  only = null,
  kimiIntervalMs = DEFAULT_KIMI_INTERVAL_MS,
  zhipuMaxSends = DEFAULT_ZHIPU_MAX_SENDS,
  maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
  maxBackoffWaitMs = DEFAULT_MAX_BACKOFF_WAIT_MS,
  availabilityWatchdogMs = DEFAULT_AVAILABILITY_WATCHDOG_MS,
  callWatchdogMs = DEFAULT_CALL_WATCHDOG_MS,
  leaderWatchdogMs = DEFAULT_LEADER_WATCHDOG_MS,
  createKeepAliveFn = createKeepAlive,
  clock = () => Date.now(),
  sleepFn = defaultSleep,
  runtime = null,
  onProgress = null,
} = {}) {
  const rt = runtime || buildRealRuntimeAdapters();
  const knownSecrets = rt.knownSecrets || [];

  const validOnlyIds = [
    ...new Set([
      ...(rt.reviewParticipants || []).map((p) => p.id),
      ...(rt.copywritingParticipants || []).map((p) => p.id),
      'openai',
      'deepseek',
    ]),
  ];
  const onlyIds = parseBakeoffOnly(only, validOnlyIds);
  const reviewParticipants = onlyIds
    ? (rt.reviewParticipants || []).filter((p) => onlyIds.includes(p.id))
    : rt.reviewParticipants || [];
  const copywritingParticipants = onlyIds
    ? (rt.copywritingParticipants || []).filter((p) => onlyIds.includes(p.id))
    : rt.copywritingParticipants || [];

  // 看门狗：适配器挂起（如子进程清理 promise 永不解决）时按失败记录，绝不无限等待
  const checkAvailability = withWatchdog(rt.checkAvailability, availabilityWatchdogMs, () => ({
    available: null,
    error: 'WATCHDOG_TIMEOUT',
    statusText: `可用性探测看门狗超时（${Math.round(availabilityWatchdogMs / 1000)}s）`,
  }));
  const callTimeoutResult = (label) => () => ({
    ok: false,
    error: ErrorCode.TIMEOUT,
    detail: `${label}适配器调用看门狗超时（${Math.round(callWatchdogMs / 1000)}s），已放弃等待`,
  });
  const callReviewAdapter = withWatchdog(rt.callReviewAdapter, callWatchdogMs, callTimeoutResult('复核'));
  const callCopywritingAdapter = withWatchdog(rt.callCopywritingAdapter, callWatchdogMs, callTimeoutResult('文案'));
  const checkGptAvailability = withWatchdog(rt.checkGptAvailability, availabilityWatchdogMs, () => ({
    available: null,
    error: 'WATCHDOG_TIMEOUT',
    statusText: `可用性探测看门狗超时（${Math.round(availabilityWatchdogMs / 1000)}s）`,
  }));
  const checkDeepSeekAvailability = withWatchdog(rt.checkDeepSeekAvailability, availabilityWatchdogMs, () => ({
    available: null,
    error: 'WATCHDOG_TIMEOUT',
    statusText: `可用性探测看门狗超时（${Math.round(availabilityWatchdogMs / 1000)}s）`,
  }));
  const callGptLeader = withWatchdog(rt.callGptLeader, leaderWatchdogMs, () => ({
    ok: false,
    error: ErrorCode.TIMEOUT,
    detail: `GPT 负责人调用看门狗超时（${Math.round(leaderWatchdogMs / 1000)}s）`,
  }));
  const callDeepSeekLeader = withWatchdog(rt.callDeepSeekLeader, callWatchdogMs, callTimeoutResult('负责人'));

  const quotaService = createQuotaService({ storePath: null, clock });
  const prevObserver = getQuotaObserver();
  setQuotaObserver(quotaService);

  const pacingState = { lastKimiFinishedAt: null };
  const keepAlive = createKeepAliveFn();
  activeRunCount++;

  const startedAtMs = clock();
  const dateStr = formatLocalDate(startedAtMs);
  const onlySuffix = onlyIds
    ? '-' + onlyIds.map((id) => id.replace(/[^a-z0-9_-]/gi, '')).join('-')
    : '';
  const jsonPath = writeFiles ? path.join(outDir, `results-${dateStr}${onlySuffix}.json`) : null;
  const mdPath = writeFiles ? path.join(outDir, `results-${dateStr}${onlySuffix}.md`) : null;

  const reviewResults = [];
  let copywritingResults = [];
  let leaderComparison = null;

  // 增量落盘：每家跑完立即写快照，中途断掉也不白花已测结果
  const writeSnapshot = (partial) => {
    const rawReport = {
      schemaVersion: 1,
      date: dateStr,
      generatedAt: new Date(clock()).toISOString(),
      startedAt: new Date(startedAtMs).toISOString(),
      partial,
      only: onlyIds,
      reviewCaseCount: reviewCases.length,
      copywritingCaseCount: copywritingCases.length,
      excludedReviewers: EXCLUDED_REVIEWERS,
      reviewSummary: reviewResults.map(summarizeReviewParticipant),
      reviewResults,
      copywritingResults,
      leaderComparison,
    };
    const report = redactObjectSecrets(rawReport, knownSecrets);
    const markdown = redactSecretsText(renderMarkdownReport(report), knownSecrets);
    if (writeFiles) {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
      fs.writeFileSync(mdPath, markdown + '\n', 'utf8');
    }
    return { report, markdown };
  };

  try {
    writeSnapshot(true);

    // 1. 复核 6 题（正式池 5 家 + 候选 2 家），严格串行
    for (const participant of reviewParticipants) {
      const res = await runReviewSuiteForParticipant({
        participant,
        cases: reviewCases,
        checkAvailability,
        callAdapter: callReviewAdapter,
        quotaService,
        pacingState,
        kimiIntervalMs,
        zhipuMaxSends,
        maxConsecutiveFailures,
        maxBackoffWaitMs,
        clock,
        sleepFn,
        knownSecrets,
        onProgress,
      });
      reviewResults.push(res);
      writeSnapshot(true);
    }

    // 2. 中文文案小测 2 题（豆包 vs DeepSeek Flash），严格串行
    copywritingResults = await runCopywritingSuite({
      participants: copywritingParticipants,
      cases: copywritingCases,
      checkAvailability,
      callAdapter: callCopywritingAdapter,
      maxConsecutiveFailures,
      clock,
      knownSecrets,
      onProgress,
    });
    writeSnapshot(true);

    // 3. 负责人出计划对比（GPT Codex 只读 vs DeepSeek Pro），只出计划不派发
    leaderComparison = await runLeaderComparison({
      leaderCase,
      workerRegistry: rt.workerRegistry || createWorkerRegistry(),
      callGptLeader,
      callDeepSeekLeader,
      checkGptAvailability,
      checkDeepSeekAvailability,
      onlyIds,
      clock,
      knownSecrets,
      onProgress,
    });

    const { report, markdown } = writeSnapshot(false);
    return { ok: true, report, markdown, jsonPath, mdPath };
  } finally {
    activeRunCount--;
    keepAlive.stop();
    setQuotaObserver(prevObserver);
  }
}

// ── CLI 入口（严守 RUN_BAKEOFF=1 门禁）───────────────────────────────────────

function isBakeoffEnabled(envObj = process.env) {
  return Boolean(envObj && envObj.RUN_BAKEOFF === '1');
}

async function main({ env = process.env, runBakeoffImpl = runBakeoff } = {}) {
  if (!isBakeoffEnabled(env)) {
    console.log(
      '[bakeoff] 未设置 RUN_BAKEOFF=1，跳过真实调用（零外部请求，未读取 .env）。\n' +
        '如需运行真实员工实测，请执行：RUN_BAKEOFF=1 node scripts/bakeoff.js\n' +
        '只跑指定参测者（可跳过已测成员）：RUN_BAKEOFF=1 BAKEOFF_ONLY=qoder,codebuddy node scripts/bakeoff.js'
    );
    return { skipped: true };
  }

  try {
    const onlyIds = parseBakeoffOnly(env.BAKEOFF_ONLY);
    console.log(
      '[bakeoff] RUN_BAKEOFF=1 已开启，开始串行实测（只使用现有适配器，结果增量写入 docs/bakeoff/）...' +
        (onlyIds ? `\n[bakeoff] BAKEOFF_ONLY=${onlyIds.join(',')}` : '')
    );
    const res = await runBakeoffImpl({
      only: onlyIds,
      onProgress: (msg) => console.log(msg),
    });
    console.log(`[bakeoff] 完成！\n  JSON: ${res.jsonPath}\n  MD:   ${res.mdPath}`);
    return res;
  } catch (err) {
    console.error('[bakeoff] 执行失败：', redactSecretsText(String((err && err.message) || err)));
    process.exitCode = 1;
    return { ok: false };
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[bakeoff] 执行失败：', redactSecretsText(String((err && err.message) || err)));
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_OUT_DIR,
  DEFAULT_KIMI_INTERVAL_MS,
  DEFAULT_ZHIPU_MAX_SENDS,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_MAX_BACKOFF_WAIT_MS,
  DEFAULT_AVAILABILITY_WATCHDOG_MS,
  DEFAULT_CALL_WATCHDOG_MS,
  DEFAULT_LEADER_WATCHDOG_MS,
  EXCLUDED_REVIEWERS,
  REVIEW_SYSTEM_PROMPT,
  PRICING_PER_M_CNY,
  isBakeoffEnabled,
  formatLocalDate,
  parseStrictJsonObject,
  collectKnownSecrets,
  redactSecretsText,
  redactObjectSecrets,
  estimateTokensFromText,
  resolveUsage,
  estimateCostCny,
  buildReviewMessages,
  scoreReviewCase,
  invokeSingleChunkWithPacing,
  runReviewSuiteForParticipant,
  runCopywritingSuite,
  buildLeaderPrompts,
  buildDeepSeekLeaderContextBlock,
  runLeaderComparison,
  LEADER_AUTONOMY_CASES,
  scoreLeaderAutonomyOutput,
  runOfflineLeaderAutonomySuite,
  runLeaderAutonomySuite,
  summarizeReviewParticipant,
  renderMarkdownReport,
  buildReviewParticipants,
  createKeepAlive,
  withWatchdog,
  parseBakeoffOnly,
  runBakeoff,
  main,
};
