'use strict';
// B5 聊天 App 核心服务层：只使用 providers/，提供多家模型切换、流式回答、取消控制、密钥管理与本机历史持久化。
// 严禁引用 workers/ 或 project/；绝不向渲染进程暴露 API Key。

const os = require('node:os');
const path = require('node:path');
const providersIndex = require('../../providers');
const zhipuProvider = require('../../providers/zhipu');
const {
  createSecretStore,
  PROVIDER_ONBOARDING_GUIDE,
} = require('../../providers/secret-store');
const {
  chatCompletions,
  ErrorCode,
  sanitizeErrorDetail,
} = require('../../providers/chat-completions');
const { createChatStore } = require('./store');
const { sourcesForReply, captureThought } = require('../../providers/chat-display');

// 厂商视觉元数据（严格对齐 docs/ui-mockups/design-system.html）
const VENDOR_META = Object.freeze({
  deepseek: { id: 'deepseek', label: 'DeepSeek', color: '#4d6bfe', short: 'DS', defaultModel: 'deepseek-flash' },
  openai: { id: 'openai', label: 'GPT', color: '#ececf1', short: 'GPT', defaultModel: 'gpt-5-mini' },
  kimi: { id: 'kimi', label: 'Kimi', color: '#b9c3d3', short: 'K', defaultModel: 'kimi-k3.1-pro' },
  gemini: { id: 'gemini', label: 'Gemini', color: '#8b9cff', short: 'G', defaultModel: 'gemini-3.8-flash' },
  doubao: { id: 'doubao', label: '豆包', color: '#4ea1ff', short: '豆', defaultModel: 'doubao-seed-2-1-pro-260915' },
  zhipu: { id: 'zhipu', label: '智谱 GLM', color: '#c38cff', short: '智', defaultModel: zhipuProvider.DEFAULT_MODEL },
});

// 各内置厂商的模型名匹配规则（P1-4：用于防止切厂商后误复用旧厂商模型）
const BUILTIN_MODEL_PATTERNS = Object.freeze({
  deepseek: /^deepseek[-_]/i,
  openai: /^(?:gpt|o1|o3|o4|chatgpt)[-_.]|^o[134]$/i,
  kimi: /^(?:kimi|moonshot)[-_]/i,
  gemini: /^gemini[-_]/i,
  doubao: /^(?:doubao|ep-|skylark)[-_]?/i,
  zhipu: /^(?:glm|chatglm|codegeex)[-_]/i,
});

const OPENAI_DEFAULT_API_URL = 'https://api.openai.com/v1/chat/completions';
const MAX_CONTEXT_MESSAGES = 40;

// P1-2 ③：与主应用共用 ~/.my-agent/secrets.enc.json（任一边贴 key 两边都能用）
function getSharedSecretsPath() {
  if (typeof process.env.MY_AGENT_SECRETS_PATH === 'string' && process.env.MY_AGENT_SECRETS_PATH.trim()) {
    return path.resolve(process.env.MY_AGENT_SECRETS_PATH.trim());
  }
  return path.join(os.homedir(), '.my-agent', 'secrets.enc.json');
}

function resolveChatProvider(providerId, providersMod = providersIndex) {
  const id = String(providerId || '').trim();
  if (!id) return null;
  if (id === 'zhipu') return zhipuProvider.defaultInstance;
  if (typeof providersMod.getProvider === 'function') {
    return providersMod.getProvider(id);
  }
  return null;
}

function getDefaultModelForProvider(providerId, providersMod = providersIndex, hostConfig = null) {
  if (hostConfig && typeof hostConfig.model === 'string' && hostConfig.model.trim()) {
    return hostConfig.model.trim();
  }
  const id = String(providerId || '').trim();
  const p = resolveChatProvider(id, providersMod);
  const meta = VENDOR_META[id];
  return (p && (p.DEFAULT_MODEL || p.defaultModel)) || (meta && meta.defaultModel) || '';
}

// P1-4：判断已有 model 名是否属于目标 providerId，避免切厂商后误把旧厂商模型发给新厂商
function isModelCompatibleWithProvider(providerId, modelName, providersMod = providersIndex, hostConfig = null) {
  const id = String(providerId || '').trim().toLowerCase();
  const m = typeof modelName === 'string' ? modelName.trim() : '';
  if (!id || !m) return false;

  // 若等于当前厂商配置/默认模型，直接兼容
  if (hostConfig && typeof hostConfig.model === 'string' && hostConfig.model.trim() === m) {
    return true;
  }
  const p = resolveChatProvider(id, providersMod);
  const providerDefault = (p && (p.DEFAULT_MODEL || p.defaultModel)) || (VENDOR_META[id] && VENDOR_META[id].defaultModel) || '';
  if (providerDefault && providerDefault === m) return true;

  // 自定义 OpenAI 兼容端点允许任意模型名
  if (!Object.prototype.hasOwnProperty.call(BUILTIN_MODEL_PATTERNS, id)) {
    return true;
  }

  if (id === 'zhipu' && typeof zhipuProvider.isAllowedZhipuModel === 'function') {
    return zhipuProvider.isAllowedZhipuModel(m);
  }

  // 若明确命中其他内置厂商的模式，则绝不复用
  for (const [otherId, re] of Object.entries(BUILTIN_MODEL_PATTERNS)) {
    if (otherId !== id && re.test(m)) {
      return false;
    }
  }

  const ownPattern = BUILTIN_MODEL_PATTERNS[id];
  return Boolean(ownPattern && ownPattern.test(m));
}

function createChatService({
  dataDir = undefined,
  store = null,
  providersMod = providersIndex,
  hostConfigMap = null,
  secretStore = null,
  secretsPath = null,
} = {}) {
  const chatStore = store || createChatStore({ dataDir });
  const activeSecretStore = secretStore
    || (secretsPath ? createSecretStore({ storePath: secretsPath }) : null)
    || (providersMod === providersIndex ? createSecretStore({ storePath: getSharedSecretsPath() }) : null);
  const activeStreams = new Map();

  // P1-2 ②：统一密钥读取口径：显式注入 hostConfig > safeStorage（secret-store）> 环境变量/.env 兜底
  function resolveEffectiveHostConfig(providerId, perCallHostConfig = null) {
    if (perCallHostConfig && typeof perCallHostConfig === 'object' && perCallHostConfig.apiKey) {
      return { ...perCallHostConfig, source: perCallHostConfig.source || 'hostConfig' };
    }
    const id = String(providerId || '').trim().toLowerCase();
    if (hostConfigMap && hostConfigMap[id] && hostConfigMap[id].apiKey) {
      return { ...hostConfigMap[id], source: hostConfigMap[id].source || 'hostConfig' };
    }
    if (activeSecretStore && typeof activeSecretStore.getProviderCredential === 'function') {
      try {
        const cred = activeSecretStore.getProviderCredential(id);
        if (cred && cred.apiKey) {
          return {
            apiKey: cred.apiKey,
            ...(cred.model ? { model: cred.model } : {}),
            ...(cred.baseUrl ? { baseUrl: cred.baseUrl } : {}),
            source: cred.source || 'safeStorage',
          };
        }
      } catch (_) {}
    }
    return null;
  }

  function listKeys() {
    if (!activeSecretStore || typeof activeSecretStore.listConfiguredKeys !== 'function') {
      return { ok: true, encryptionAvailable: false, providers: [], customProviders: [] };
    }
    return activeSecretStore.listConfiguredKeys();
  }

  function setKey(payload = {}) {
    if (!activeSecretStore || typeof activeSecretStore.setProviderKey !== 'function') {
      return { ok: false, error: 'SECRET_STORE_UNAVAILABLE', detail: '密钥存储不可用。' };
    }
    const res = activeSecretStore.setProviderKey(payload || {});
    if (!res.ok) return res;
    return { ...res, list: activeSecretStore.listConfiguredKeys() };
  }

  function deleteKey(providerId) {
    if (!activeSecretStore || typeof activeSecretStore.deleteProviderKey !== 'function') {
      return { ok: false, error: 'SECRET_STORE_UNAVAILABLE', detail: '密钥存储不可用。' };
    }
    const res = activeSecretStore.deleteProviderKey(providerId);
    if (!res.ok) return res;
    return { ...res, list: activeSecretStore.listConfiguredKeys() };
  }

  function getKeyGuide() {
    return { ok: true, guides: PROVIDER_ONBOARDING_GUIDE };
  }

  async function listModels() {
    const out = [];
    const baseIds = ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'];

    for (const id of baseIds) {
      const meta = VENDOR_META[id];
      const p = resolveChatProvider(id, providersMod);
      const effectiveCfg = resolveEffectiveHostConfig(id, null);
      let avail = { authKind: 'apiKey', available: false };

      if (effectiveCfg && effectiveCfg.apiKey) {
        avail = { authKind: 'apiKey', available: true, source: effectiveCfg.source };
      } else if (p) {
        try {
          if (hostConfigMap && typeof providersMod.projectAvailabilityOf === 'function') {
            avail = await providersMod.projectAvailabilityOf(id, hostConfigMap);
          } else if (typeof providersMod.availabilityOf === 'function') {
            avail = await providersMod.availabilityOf(id);
          }
        } catch (_) {
          avail = { authKind: 'apiKey', available: null };
        }
      }
      const availability = avail && avail.available === true
        ? 'ready'
        : avail && avail.available === false
          ? 'unavailable'
          : 'unknown';
      out.push({
        id,
        label: (p && p.label) || meta.label,
        color: meta.color,
        short: meta.short,
        defaultModel: getDefaultModelForProvider(id, providersMod, effectiveCfg),
        authKind: (avail && avail.authKind) || 'apiKey',
        availability,
        ready: availability === 'ready',
        ...(avail && avail.source ? { keySource: avail.source } : {}),
        ...(avail && avail.error ? { error: avail.error } : {}),
      });
    }

    // 智谱 GLM（免费纯文本通道）
    {
      const zpCfg = resolveEffectiveHostConfig('zhipu', null);
      const avail = zhipuProvider.getProjectAvailability(zpCfg);
      const availability = avail && avail.available === true ? 'ready' : 'unavailable';
      out.push({
        id: 'zhipu',
        label: VENDOR_META.zhipu.label,
        color: VENDOR_META.zhipu.color,
        short: VENDOR_META.zhipu.short,
        defaultModel: getDefaultModelForProvider('zhipu', providersMod, zpCfg),
        authKind: 'apiKey',
        availability,
        ready: availability === 'ready',
        ...(zpCfg && zpCfg.source ? { keySource: zpCfg.source } : {}),
        ...(avail && avail.error ? { error: avail.error } : {}),
      });
    }

    // 自定义 OpenAI 兼容模型（若已注册）
    if (typeof providersMod.listCustomProviders === 'function') {
      for (const cp of providersMod.listCustomProviders()) {
        if (!cp || !cp.id) continue;
        let ready = false;
        try {
          const a = typeof cp.getProjectAvailability === 'function' ? cp.getProjectAvailability() : { available: false };
          ready = Boolean(a && a.available);
        } catch (_) {}
        out.push({
          id: cp.id,
          label: cp.label || cp.id,
          color: '#a1a1a6',
          short: String(cp.label || cp.id).slice(0, 2).toUpperCase(),
          defaultModel: cp.DEFAULT_MODEL || '',
          authKind: 'apiKey',
          availability: ready ? 'ready' : 'unavailable',
          ready,
          custom: true,
        });
      }
    }

    return out;
  }

  function updateConversation(id, patch = {}) {
    const existing = chatStore.getConversation(id);
    if (!existing) return null;
    const nextPatch = { ...(patch && typeof patch === 'object' ? patch : {}) };
    const nextProviderId = typeof nextPatch.providerId === 'string' && nextPatch.providerId.trim()
      ? nextPatch.providerId.trim()
      : existing.providerId;
    const providerChanged = nextProviderId !== existing.providerId;

    if (providerChanged) {
      const nextHostCfg = resolveEffectiveHostConfig(nextProviderId, null);
      const requestedModel = typeof nextPatch.model === 'string' ? nextPatch.model.trim() : '';
      if (!requestedModel || !isModelCompatibleWithProvider(nextProviderId, requestedModel, providersMod, nextHostCfg)) {
        nextPatch.model = getDefaultModelForProvider(nextProviderId, providersMod, nextHostCfg);
      }
    }
    return chatStore.updateConversation(id, nextPatch);
  }

  function buildRequestMessages(conv, systemPrompt) {
    const msgs = [];
    const sys = typeof systemPrompt === 'string' && systemPrompt.trim() ? systemPrompt.trim() : '';
    if (sys) msgs.push({ role: 'system', content: sys });
    const history = Array.isArray(conv.messages) ? conv.messages : [];
    const recent = history.slice(-MAX_CONTEXT_MESSAGES);
    for (const m of recent) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      if (typeof m.content !== 'string' || !m.content.trim()) continue;
      msgs.push({ role: m.role, content: m.content });
    }
    return msgs;
  }

  function cancelStream(streamId) {
    const controller = activeStreams.get(streamId);
    if (!controller) return { ok: false, cancelled: false };
    controller.abort();
    activeStreams.delete(streamId);
    return { ok: true, cancelled: true };
  }

  async function sendMessage({
    conversationId = null,
    content,
    providerId = null,
    model = null,
    streamId = null,
    retryId = null,
    onDelta = null,
    signal = null,
    fetchFn = null,
    hostConfig = null,
  } = {}) {
    const settings = chatStore.getSettings();
    let conv = conversationId ? chatStore.getConversation(conversationId) : null;
    const retryIndex = retryId ? conv?.messages.findIndex(entry => entry.id === retryId && entry.role === 'assistant') : -1;
    const retry = conv?.messages[retryIndex];
    const earlier = retry ? conv.messages.slice(0, retryIndex) : [];
    const userIndex = earlier.findLastIndex(entry => entry.role === 'user');
    if (retryId && userIndex < 0) return { ok: false, error: 'CHAT_REPLY_NOT_FOUND', detail: '找不到这条回复对应的消息。' };
    const text = retry ? earlier[userIndex].content : (typeof content === 'string' ? content.trim() : '');
    if (!text) {
      return { ok: false, error: 'EMPTY_MESSAGE', detail: '消息内容不能为空。' };
    }

    const effectiveProviderId = String(
      retry?.providerId || providerId || (conv && conv.providerId) || settings.defaultProviderId || 'deepseek'
    ).trim();

    const provider = resolveChatProvider(effectiveProviderId, providersMod);
    if (!provider || (typeof provider.chat !== 'function' && typeof provider.projectChat !== 'function')) {
      return {
        ok: false,
        error: 'UNKNOWN_PROVIDER',
        detail: `未找到可用的模型提供方：${effectiveProviderId}`,
      };
    }

    const effectiveHostConfig = resolveEffectiveHostConfig(effectiveProviderId, hostConfig);
    const defaultModel = getDefaultModelForProvider(effectiveProviderId, providersMod, effectiveHostConfig);

    // P1-4：若调用方未显式传 model，只有当 conv.model 属于当前厂商时才复用，否则重置为当前厂商默认模型
    let effectiveModel = '';
    if (retry?.model) {
      effectiveModel = retry.model;
    } else if (typeof model === 'string' && model.trim()) {
      effectiveModel = model.trim();
    } else if (
      conv &&
      conv.providerId === effectiveProviderId &&
      conv.model &&
      isModelCompatibleWithProvider(effectiveProviderId, conv.model, providersMod, effectiveHostConfig)
    ) {
      effectiveModel = conv.model;
    } else {
      effectiveModel = defaultModel;
    }

    if (!conv) {
      conv = chatStore.createConversation({
        providerId: effectiveProviderId,
        model: effectiveModel,
      });
    } else if (!retry && (conv.providerId !== effectiveProviderId || conv.model !== effectiveModel)) {
      conv = chatStore.updateConversation(conv.id, {
        providerId: effectiveProviderId,
        model: effectiveModel,
      });
    }

    if (!retry) {
      conv = chatStore.appendMessage(conv.id, { role: 'user', content: text,
        providerId: effectiveProviderId, model: effectiveModel }).conversation;
    }

    const reqMessages = buildRequestMessages(retry ? { messages: earlier.slice(0, userIndex + 1) } : conv, settings.systemPrompt);
    const controller = new AbortController();
    const sid = streamId || `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    activeStreams.set(sid, controller);

    const onOuterAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    let accumulated = '';
    const thought = captureThought();
    const emitDelta = (delta, reasoning) => {
      if (typeof onDelta === 'function') {
        try { onDelta(delta, { streamId: sid, conversationId: conv.id, reasoning }); } catch (_) {}
      }
    };
    const handleDelta = (chunk) => {
      if (typeof chunk !== 'string' || !chunk) return;
      thought.answer();
      accumulated += chunk;
      emitDelta(chunk, false);
    };

    const useProjectChat = Boolean(effectiveHostConfig && typeof provider.projectChat === 'function');
    const useOpenAiDirectApi = Boolean(
      effectiveProviderId === 'openai' &&
      effectiveHostConfig &&
      effectiveHostConfig.apiKey &&
      !useProjectChat &&
      providersMod === providersIndex
    );

    const callOptions = {
      mode: 'chat',
      onDelta: handleDelta,
      onReasoning: delta => {
        if (!delta) return;
        thought.add(delta);
        emitDelta(delta, true);
      },
      signal: controller.signal,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveHostConfig ? { hostConfig: effectiveHostConfig } : {}),
      ...(typeof fetchFn === 'function' ? { fetchFn } : {}),
    };

    try {
      let res;
      if (useOpenAiDirectApi) {
        res = await chatCompletions(
          {
            providerId: 'openai',
            channel: 'openai_api',
            url: effectiveHostConfig.baseUrl || OPENAI_DEFAULT_API_URL,
            key: effectiveHostConfig.apiKey,
            model: effectiveModel || 'gpt-5-mini',
            buildBody: (body, opts) => {
              if (opts && opts.maxTokens) body.max_completion_tokens = opts.maxTokens;
            },
          },
          reqMessages,
          callOptions
        );
      } else {
        const chatFn = useProjectChat ? provider.projectChat : provider.chat;
        res = await chatFn(reqMessages, callOptions);
      }

      if (!res || res.ok !== true) {
        const errCode = (res && res.error) || ErrorCode.HTTP;
        if (!retry && errCode === ErrorCode.CANCELLED && accumulated.trim()) {
          const partial = chatStore.appendMessage(conv.id, {
            role: 'assistant',
            content: accumulated,
            providerId: effectiveProviderId,
            model: effectiveModel,
            cancelled: true,
            ...thought.finish(),
          });
          return {
            ok: false,
            cancelled: true,
            error: ErrorCode.CANCELLED,
            detail: '已停止生成。',
            conversationId: conv.id,
            conversation: partial.conversation,
            message: partial.message,
            streamId: sid,
          };
        }
        if (res?.detail) console.warn('[chat]', sanitizeErrorDetail(res.detail));
        return {
          ok: false,
          error: errCode,
          cancelled: errCode === ErrorCode.CANCELLED,
          detail: formatErrorFallback(errCode),
          conversationId: conv.id,
          conversation: conv,
          streamId: sid,
        };
      }

      const finalText = (res.message && typeof res.message.content === 'string' && res.message.content)
        ? res.message.content
        : accumulated;
      if (!accumulated && finalText) {
        handleDelta(finalText);
      }

      const observedModel = typeof res.observedModel === 'string' && res.observedModel.trim()
        ? res.observedModel.trim()
        : (typeof res.actualModel === 'string' && res.actualModel.trim() ? res.actualModel.trim() : '');

      const appendedAssistant = chatStore.appendMessage(conv.id, {
        role: 'assistant',
        content: finalText,
        providerId: effectiveProviderId,
        model: effectiveModel,
        observedModel: observedModel || undefined,
        usage: res.usage || undefined,
        sources: sourcesForReply(res.meta?.sources, text, finalText),
        ...thought.finish(),
      }, retryId);
      if (!appendedAssistant) return { ok: false, error: 'CHAT_REPLY_NOT_FOUND', detail: '这条对话已不存在。' };

      return {
        ok: true,
        streamId: sid,
        conversationId: conv.id,
        conversation: appendedAssistant.conversation,
        message: appendedAssistant.message,
        observedModel: observedModel || null,
        usage: res.usage || null,
      };
    } catch (err) {
      console.warn('[chat]', sanitizeErrorDetail(err?.message));
      return {
        ok: false,
        error: ErrorCode.NETWORK,
        detail: formatErrorFallback(ErrorCode.NETWORK),
        conversationId: conv.id,
        conversation: conv,
        streamId: sid,
      };
    } finally {
      activeStreams.delete(sid);
      if (signal) {
        try { signal.removeEventListener('abort', onOuterAbort); } catch (_) {}
      }
    }
  }

  return {
    store: chatStore,
    secretStore: activeSecretStore,
    listModels,
    listKeys,
    setKey,
    deleteKey,
    getKeyGuide,
    listConversations: () => chatStore.listConversations(),
    getConversation: (id) => chatStore.getConversation(id),
    createConversation: (opts) => chatStore.createConversation(opts),
    updateConversation,
    deleteConversation: (id) => chatStore.deleteConversation(id),
    getSettings: () => chatStore.getSettings(),
    saveSettings: (patch) => chatStore.saveSettings(patch),
    sendMessage,
    cancelStream,
  };
}

function formatErrorFallback(code) {
  if (code === ErrorCode.NO_KEY) return '还没加 Key，去 AI 账户添加。';
  if (code === ErrorCode.AUTH) return 'Key 无效或已过期，去 AI 账户换一个。';
  if (code === ErrorCode.QUOTA) return '额度用完了，换个模型试试。';
  if (code === ErrorCode.RATE_LIMIT) return '发得有点快，等一会儿再发。';
  if (code === ErrorCode.TIMEOUT) return '这家 AI 回得太慢，再发一次试试。';
  if (code === ErrorCode.NETWORK) return '连不上这家 AI，检查网络后再发。';
  if (code === ErrorCode.OVERLOADED) return '这家 AI 正忙，稍后再发。';
  if (code === ErrorCode.CANCELLED) return '已停止生成。';
  return '暂时没有收到回复，稍后再发。';
}

module.exports = {
  VENDOR_META,
  BUILTIN_MODEL_PATTERNS,
  MAX_CONTEXT_MESSAGES,
  getSharedSecretsPath,
  resolveChatProvider,
  getDefaultModelForProvider,
  isModelCompatibleWithProvider,
  createChatService,
};
