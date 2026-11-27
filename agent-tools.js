// 可复用的固定 provider 本地工具回灌循环（阶段②抽出，供单聊与负责人本地任务共用）。
// 沿用 tools.js 的 TOOL_DEFS、白名单、审计、每任务最多 6 轮及 provider.replayAssistant。
const { TOOL_DEFS, runTool, summarize } = require('./tools');
const { ErrorCode } = require('./providers/chat-completions');

// 一轮/单任务最多调几次工具。没有上限的话，模型偶尔会自己转圈转到天亮。
const MAX_ROUNDS = 6;

// 工具结果序列化：预算内原样；超了先裁 text 字段再重新序列化，保证仍是合法 JSON。
function toolResultJson(result, budget = 20000) {
  let s = JSON.stringify(result);
  if (s.length <= budget) return s;
  const copy = { ...result, clipped: true };
  if (typeof copy.text === 'string') {
    const overhead = JSON.stringify({ ...copy, text: '' }).length;
    copy.text = copy.text.slice(0, Math.max(0, budget - overhead - 16)) + '…（已截断）';
    s = JSON.stringify(copy);
    if (s.length <= budget) return s;
  }
  return JSON.stringify({ ok: Boolean(result.ok), reason: result.reason || 'TOO_LARGE', clipped: true });
}

// 参数规范化：键排序后再 stringify，避免 {a,b} 和 {b,a} 被当成两次调用。
function stableArgs(args) {
  if (!args || typeof args !== 'object') return '{}';
  const sorted = {};
  for (const k of Object.keys(args).sort()) sorted[k] = args[k];
  return JSON.stringify(sorted);
}

// 工具结果缓存：同一工具 + 参数直接复用，不再重复读文件或记审计。
async function runToolCached(cache, name, args, runToolFn = runTool) {
  const k = name + ':' + stableArgs(args);
  if (cache && cache.has(k)) return cache.get(k);
  let result;
  try {
    result = await runToolFn(name, args);
  } catch (err) {
    // 工具内部抛错（权限、竞态等）不能让整条流程崩掉，回灌结构化错误让模型自己处理
    result = { ok: false, reason: 'TOOL_ERROR', detail: String((err && err.message) || err).slice(0, 200) };
  }
  if (cache) cache.set(k, result);
  return result;
}

// 执行单轮模型返回的 tool_calls：每次工具执行前检查 signal，解析参数，调用并产出 role:'tool' 消息。
async function executeToolCalls({
  calls,
  toolCache = new Map(),
  runToolFn = runTool,
  summarizeFn = summarize,
  signal = null,
  onToolStep = null,
}) {
  const toolMessages = [];
  const toolResults = [];
  const steps = [];

  for (const call of calls || []) {
    if (signal && signal.aborted) {
      return { cancelled: true, toolMessages, toolResults, steps };
    }

    const fnName = call && call.function ? call.function.name : '';
    const rawArgs = call && call.function ? call.function.arguments : '';
    let args = null;
    try {
      const parsed = JSON.parse(rawArgs || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
    } catch (_) {}

    // 参数不合法不执行工具，回灌结构化错误让模型自己纠正（§4.3）。
    const result = args
      ? await runToolCached(toolCache, fnName, args, runToolFn)
      : { ok: false, reason: 'INVALID_ARGS', detail: '工具参数不是合法 JSON 对象' };

    if (signal && signal.aborted) {
      return { cancelled: true, toolMessages, toolResults, steps };
    }

    const rawToolJson = JSON.stringify(result);
    const boundedJson = toolResultJson(result);
    const wasClipped = boundedJson.length < rawToolJson.length || Boolean(result && result.clipped);

    toolResults.push({ name: fnName, args: args || {}, result, clipped: wasClipped });
    const line = summarizeFn(fnName, args || {}, result) + (wasClipped ? '（返回结果已截断）' : '');
    const step = { name: fnName, args: args || {}, ok: Boolean(result.ok), summary: line, clipped: wasClipped };
    steps.push(step);

    if (typeof onToolStep === 'function') {
      try {
        onToolStep(step);
      } catch (_) {}
    }

    toolMessages.push({
      role: 'tool',
      tool_call_id: call.id,
      content: boundedJson,
    });
  }

  return { cancelled: false, toolMessages, toolResults, steps };
}

// 固定 provider 的受控只读工具回灌循环（不做路由、不切换 provider、不回退）：
// 每次模型请求和每次工具执行前检查 signal；内部保留 replayAssistant 与工具输出，
// 对外只返回最终公开文本、sources 和工具步骤摘要。
async function runFixedProviderToolLoop({
  provider,
  providerId = '',
  messages,
  signal = null,
  onDelta = null,
  onToolStep = null,
  onRoundStart = null,
  tools = TOOL_DEFS,
  maxRounds = MAX_ROUNDS,
  chatOptions = {},
  runToolFn = runTool,
  summarizeFn = summarize,
  toolCache = new Map(),
  failOnMaxRounds = false,
}) {
  if (!provider || typeof provider.chat !== 'function') {
    return { ok: false, error: 'UNAVAILABLE', detail: '模型适配器不可用', steps: [], toolResults: [] };
  }
  if (provider.supportsToolCalls === false) {
    return { ok: false, error: ErrorCode.TOOLS_UNSUPPORTED, detail: '该模型不支持本地文件工具', steps: [], toolResults: [] };
  }

  const workMessages = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
  const steps = [];
  const toolResults = [];

  for (let round = 0; round < maxRounds; round++) {
    if (signal && signal.aborted) {
      return { ok: false, error: ErrorCode.CANCELLED, steps, toolResults };
    }

    if (typeof onRoundStart === 'function') {
      try {
        onRoundStart(round);
      } catch (_) {}
    }

    const reqOptions = {
      ...chatOptions,
      mode: 'chat',
      tools,
      signal,
      onDelta: typeof onDelta === 'function'
        ? (text) => {
            if (signal && signal.aborted) return;
            onDelta(text);
          }
        : undefined,
    };

    let res;
    try {
      res = await provider.chat(workMessages, reqOptions);
    } catch (err) {
      res = { ok: false, error: ErrorCode.HTTP, detail: String((err && err.message) || err) };
    }

    if (signal && signal.aborted) {
      return { ok: false, error: ErrorCode.CANCELLED, steps, toolResults };
    }
    if (!res || !res.ok) {
      return {
        ok: false,
        error: (res && res.error) || ErrorCode.HTTP,
        detail: res && res.detail,
        steps,
        toolResults,
      };
    }

    const calls = res.message && Array.isArray(res.message.tool_calls) ? res.message.tool_calls : [];
    if (calls.length === 0) {
      const text =
        res.message && typeof res.message.content === 'string' && res.message.content
          ? res.message.content
          : '（模型没说话）';
      return {
        ok: true,
        text,
        message: res.message,
        meta: res.meta || null,
        steps,
        toolResults,
        roundsUsed: round + 1,
        providerId,
      };
    }

    // 工具回灌：使用 provider 自己的 replayAssistant（Kimi 回填 reasoning_content，仅留在内部循环）
    const assistantMsg = typeof provider.replayAssistant === 'function'
      ? provider.replayAssistant(res.message, res.meta)
      : res.message;
    workMessages.push(assistantMsg);

    const exec = await executeToolCalls({
      calls,
      toolCache,
      runToolFn,
      summarizeFn,
      signal,
      onToolStep,
    });
    steps.push(...exec.steps);
    toolResults.push(...exec.toolResults);

    if (exec.cancelled || (signal && signal.aborted)) {
      return { ok: false, error: ErrorCode.CANCELLED, steps, toolResults };
    }

    workMessages.push(...exec.toolMessages);
  }

  if (failOnMaxRounds) {
    return {
      ok: false,
      error: 'MAX_ROUNDS',
      detail: `本地工具调用超过 ${maxRounds} 轮上限，未能得出最终结果。`,
      steps,
      toolResults,
      roundsUsed: maxRounds,
    };
  }

  return {
    ok: true,
    maxRoundsReached: true,
    text: `跑满 ${maxRounds} 轮了，还没得出结论，先停一下。（可能是这个任务太大，拆开问）`,
    steps,
    toolResults,
    roundsUsed: maxRounds,
    providerId,
  };
}

module.exports = {
  MAX_ROUNDS,
  TOOL_DEFS,
  toolResultJson,
  stableArgs,
  runToolCached,
  executeToolCalls,
  runFixedProviderToolLoop,
};
