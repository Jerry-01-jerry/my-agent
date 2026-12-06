'use strict';

// S3F：开思考模型（DeepSeek 思考模式 / Kimi 常开思考 / MiniMax 思考）的 max_tokens
// 是「思考 token + 正文 token」的总预算，不是正文预算。
//
// 事故复现（docs/real-run-s3.log）：负责人 deepseek-v4-pro 开思考，max_tokens=4096，
// 两次调用 outputTokens 都恰好 4096、正文空 → 解析处报「模型输出为空。」。
// 也就是说 4096 全被思考吃光，正文一个 token 都没剩下。
//
// 官方口径（DeepSeek《Create Chat Completion》，2026-12 核对）：
//   - max_tokens 取值范围 1–384K（393216）；
//   - 不传时：非思考默认 8K，思考默认 64K（reasoning_effort=max 时 128K）；
//   - finish_reason='length' 表示「生成被 max_tokens 截断」，正文可能为空。
//   https://api-docs.deepseek.com/api/create-chat-completion
// Kimi 侧（docs/api-check.md）：思考常开，max_tokens 同时覆盖推理与正文，至少 16000
// （providers/kimi.js 的 MIN_OUTPUT_TOKENS 即此值）。
//
// 所以：开思考的调用一律给足上限；正文空且 finish_reason=length 时再用更大上限重试一次。

// 旧默认值：不开思考的短起草调用继续沿用，语义不变（正文 4K 足够写一份任务单）。
const DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS = 4096;
// 开思考调用的下限：思考 8K~32K + 正文若干 K，32768 能覆盖 deepseek 默认 64K 思考预算的日常量级，
// 又不会把确认卡的单次预留抬得离谱。
const THINKING_OUTPUT_TOKENS = 32768;
// 单次重试上限：思考把 32768 也吃光时翻倍，仍受模型硬上限约束。
const THINKING_RETRY_OUTPUT_TOKENS = 65536;
// 圆桌/讨论短回执的旧值（900）。开思考厂商用 900 等于必然空回执。
const DISCUSSION_OUTPUT_TOKENS = 900;
const DISCUSSION_THINKING_OUTPUT_TOKENS = 16384;
// 全库摘要：正文只要几段话，思考留 16K 足够（Kimi 官方下限 16000 也覆盖），
// 不再按负责人 32768 估，免得一张卡上摘要预留把负责人预留挤掉。
const SUMMARY_THINKING_OUTPUT_TOKENS = 16384;
// Kimi 官方下限（providers/kimi.js MIN_OUTPUT_TOKENS）
const KIMI_MIN_OUTPUT_TOKENS = 16000;
// DeepSeek max_tokens 硬上限
const MAX_OUTPUT_TOKENS_HARD_CAP = 393216;

// 常开思考、不按 leaderMode 开关判断的厂商。DeepSeek 是否思考由 options.thinking /
// options.leaderMode 决定（providers/deepseek.js buildBody 的语义），所以不放进来。
const ALWAYS_THINKING_PROVIDERS = new Set(['kimi', 'moonshot', 'minimax']);

const TRUNCATED_EMPTY_ERROR = 'LEADER_OUTPUT_EMPTY_TRUNCATED';

function normalizeProviderId(providerId) {
  return String(providerId || '').trim().toLowerCase();
}

// 与 providers/deepseek.js buildBody 完全一致的判定：options.thinking 显式时以它为准，
// 否则 leaderMode 决定；其他厂商只在显式 thinking 或常开思考名单里才算思考调用。
function isThinkingCall(providerId, options = {}) {
  const id = normalizeProviderId(providerId);
  const opts = options || {};
  if (Object.prototype.hasOwnProperty.call(opts, 'thinking') && opts.thinking !== undefined) {
    const t = opts.thinking;
    return Boolean(t && typeof t === 'object' && t.type === 'enabled');
  }
  if (ALWAYS_THINKING_PROVIDERS.has(id)) return true;
  if (id === 'deepseek') return opts.leaderMode === true;
  return false;
}

function clampOutputTokens(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS;
  return Math.min(n, MAX_OUTPUT_TOKENS_HARD_CAP);
}

// 负责人（起草/规划）调用的输出上限。
function leaderOutputTokens({ providerId, options = {} } = {}) {
  if (!isThinkingCall(providerId, { leaderMode: true, ...(options || {}) })) {
    return DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS;
  }
  if (normalizeProviderId(providerId) === 'kimi') return Math.max(KIMI_MIN_OUTPUT_TOKENS, THINKING_OUTPUT_TOKENS);
  return THINKING_OUTPUT_TOKENS;
}

// 圆桌/讨论回执上限：短回执就够，但思考厂商得留出思考预算，否则回执必空。
function discussionOutputTokens(providerId) {
  return isThinkingCall(providerId, {}) ? DISCUSSION_THINKING_OUTPUT_TOKENS : DISCUSSION_OUTPUT_TOKENS;
}

// 复核（reviewer）上限：kimi 复核永远在思考，4096 会被吃光；其余复核不开思考，沿用旧值。
function reviewOutputTokens(providerId) {
  return isThinkingCall(providerId, {}) ? leaderOutputTokens({ providerId }) : DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS;
}

// 全库摘要上限：kimi 摘要常开思考，至少 16000。
function summaryOutputTokens(providerId) {
  if (!isThinkingCall(providerId, {})) return DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS;
  if (normalizeProviderId(providerId) === 'kimi') {
    return Math.max(KIMI_MIN_OUTPUT_TOKENS, SUMMARY_THINKING_OUTPUT_TOKENS);
  }
  return SUMMARY_THINKING_OUTPUT_TOKENS;
}

// 重试上限：翻倍，不低于思考重试基线，且不破模型硬上限。
function retryOutputTokens(previousLimit) {
  const base = clampOutputTokens(previousLimit);
  const doubled = base * 2;
  const floor = base >= THINKING_OUTPUT_TOKENS ? THINKING_RETRY_OUTPUT_TOKENS : doubled;
  return clampOutputTokens(Math.min(Math.max(doubled, floor), MAX_OUTPUT_TOKENS_HARD_CAP));
}

// 「空正文 + 被截断」：思考吃光上限的典型指纹。
// 区分 stop：DeepSeek 在 json_object 模式下会把非 JSON 内容替换成空格，正文看着是空的，
// 但那是「写歪了」不是「被截断」，重试加长没用，得换路（交给上层报解析失败）。
function isEmptyTruncated(result) {
  if (!result || result.ok !== true) return false;
  const content = result.message && typeof result.message.content === 'string' ? result.message.content : '';
  if (content.trim()) return false;
  return String(result.finishReason || '').toLowerCase() === 'length';
}

function truncatedEmptyFailure({ providerId, model, limits = [] } = {}) {
  const tried = limits.filter((n) => Number.isSafeInteger(n) && n > 0);
  const chain = tried.length ? tried.join(' → ') : String(DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS);
  return {
    ok: false,
    error: TRUNCATED_EMPTY_ERROR,
    detail: '负责人想太久没写完（思考用完了输出上限）：正文是空的，输出上限已经放到 ' + chain
      + ' 还是只有思考没有正文。可以再点一次重试，或换一个不开思考的负责人'
      + (model ? '（当前 ' + providerId + ' / ' + model + '）' : '') + '。',
  };
}

module.exports = {
  DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS,
  THINKING_OUTPUT_TOKENS,
  THINKING_RETRY_OUTPUT_TOKENS,
  DISCUSSION_OUTPUT_TOKENS,
  DISCUSSION_THINKING_OUTPUT_TOKENS,
  SUMMARY_THINKING_OUTPUT_TOKENS,
  KIMI_MIN_OUTPUT_TOKENS,
  MAX_OUTPUT_TOKENS_HARD_CAP,
  TRUNCATED_EMPTY_ERROR,
  isThinkingCall,
  leaderOutputTokens,
  discussionOutputTokens,
  reviewOutputTokens,
  summaryOutputTokens,
  retryOutputTokens,
  isEmptyTruncated,
  truncatedEmptyFailure,
};
