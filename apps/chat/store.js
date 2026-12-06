'use strict';
// B5 聊天 App 本机历史与设置存储（纯 Node.js 零外部依赖）。
// 所有会话 JSON 原子落盘到 dataDir/conversations/<id>.json，绝不存储任何 API Key。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const DEFAULT_SETTINGS = Object.freeze({
  defaultProviderId: 'deepseek',
  systemPrompt: '',
});

function getDefaultDataDir() {
  return path.join(os.homedir(), '.my-agent-chat');
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function deriveTitleFromContent(content) {
  const clean = String(content || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '新对话';
  return clean.length > 24 ? `${clean.slice(0, 24)}…` : clean;
}

function createChatStore({ dataDir = getDefaultDataDir() } = {}) {
  const rootDir = path.resolve(dataDir);
  const convDir = path.join(rootDir, 'conversations');
  const settingsFile = path.join(rootDir, 'settings.json');

  function ensureDirs() {
    fs.mkdirSync(convDir, { recursive: true, mode: 0o700 });
  }

  function convFilePath(id) {
    if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) {
      throw new Error(`非法的对话 ID：${String(id || '')}`);
    }
    return path.join(convDir, `${id}.json`);
  }

  function summarize(conv) {
    const msgs = Array.isArray(conv.messages) ? conv.messages : [];
    const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
    const preview = last && typeof last.content === 'string'
      ? last.content.replace(/\s+/g, ' ').trim().slice(0, 60)
      : '';
    return {
      id: conv.id,
      title: conv.title || '新对话',
      providerId: conv.providerId || 'deepseek',
      model: conv.model || '',
      messageCount: msgs.length,
      preview,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
    };
  }

  function createConversation({ providerId = 'deepseek', model = '', title = '新对话' } = {}) {
    ensureDirs();
    const now = Date.now();
    const id = `c_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const conv = {
      id,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 80) : '新对话',
      providerId: typeof providerId === 'string' && providerId.trim() ? providerId.trim() : 'deepseek',
      model: typeof model === 'string' ? model.trim() : '',
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    writeJsonAtomic(convFilePath(id), conv);
    return conv;
  }

  function getConversation(id) {
    try {
      const fp = convFilePath(id);
      const data = readJsonSafe(fp);
      if (!data || typeof data !== 'object' || data.id !== id) return null;
      if (!Array.isArray(data.messages)) data.messages = [];
      return data;
    } catch (_) {
      return null;
    }
  }

  function listConversations() {
    ensureDirs();
    let names = [];
    try {
      names = fs.readdirSync(convDir);
    } catch (_) {
      return [];
    }
    const items = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const data = readJsonSafe(path.join(convDir, name));
      if (!data || typeof data !== 'object' || typeof data.id !== 'string') continue;
      items.push(summarize(data));
    }
    items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return items;
  }

  function writeMessage(id, msg = {}, replaceId = null) {
    const conv = getConversation(id);
    if (!conv) return null;
    const index = replaceId ? conv.messages.findIndex(entry => entry.id === replaceId && entry.role === 'assistant') : -1;
    if (replaceId && index < 0) return null;
    const previous = conv.messages[index];
    const role = ['user', 'assistant', 'system'].includes(msg.role) ? msg.role : 'user';
    const content = typeof msg.content === 'string' ? msg.content : '';
    const entry = {
      id: previous?.id || `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      role,
      content,
      timestamp: previous?.timestamp ?? (typeof msg.timestamp === 'number' ? msg.timestamp : Date.now()),
      ...(msg.providerId ? { providerId: String(msg.providerId) } : {}),
      ...(msg.model ? { model: String(msg.model) } : {}),
      ...(msg.observedModel ? { observedModel: String(msg.observedModel) } : {}),
      ...(msg.usage && typeof msg.usage === 'object' ? { usage: msg.usage } : {}),
      ...(msg.cancelled ? { cancelled: true } : {}),
      ...(msg.sources?.length ? { sources: msg.sources } : {}),
      ...(msg.reasoning ? { reasoning: msg.reasoning, thoughtMs: msg.thoughtMs } : {}),
    };
    if (previous) {
      conv.messages[index] = entry;
      conv.updatedAt = Date.now();
      writeJsonAtomic(convFilePath(id), conv);
      return { conversation: conv, message: entry };
    }
    conv.messages.push(entry);
    conv.updatedAt = entry.timestamp;
    if (role === 'user' && (conv.title === '新对话' || !conv.title) && content.trim()) {
      conv.title = deriveTitleFromContent(content);
    }
    if (msg.providerId) conv.providerId = String(msg.providerId);
    if (msg.model) conv.model = String(msg.model);
    writeJsonAtomic(convFilePath(id), conv);
    return { conversation: conv, message: entry };
  }

  function updateConversation(id, patch = {}) {
    const conv = getConversation(id);
    if (!conv) return null;
    const prevProviderId = conv.providerId;
    if (typeof patch.title === 'string' && patch.title.trim()) {
      conv.title = patch.title.trim().slice(0, 80);
    }
    if (typeof patch.providerId === 'string' && patch.providerId.trim()) {
      conv.providerId = patch.providerId.trim();
    }
    if (typeof patch.model === 'string') {
      conv.model = patch.model.trim();
    } else if (conv.providerId !== prevProviderId) {
      // P1-4：切换厂商但未显式传入新模型时，清空旧厂商模型名防止串用
      conv.model = '';
    }
    conv.updatedAt = Date.now();
    writeJsonAtomic(convFilePath(id), conv);
    return conv;
  }

  function deleteConversation(id) {
    try {
      const fp = convFilePath(id);
      if (!fs.existsSync(fp)) return { ok: false, removed: false };
      fs.unlinkSync(fp);
      return { ok: true, removed: true };
    } catch (err) {
      return { ok: false, removed: false, error: (err && err.message) || String(err) };
    }
  }

  function getSettings() {
    const saved = readJsonSafe(settingsFile);
    return {
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === 'object' ? {
        ...(typeof saved.defaultProviderId === 'string' && saved.defaultProviderId.trim()
          ? { defaultProviderId: saved.defaultProviderId.trim() }
          : {}),
        ...(typeof saved.systemPrompt === 'string' ? { systemPrompt: saved.systemPrompt.slice(0, 4000) } : {}),
      } : {}),
    };
  }

  function saveSettings(patch = {}) {
    const cur = getSettings();
    const next = {
      defaultProviderId: typeof patch.defaultProviderId === 'string' && patch.defaultProviderId.trim()
        ? patch.defaultProviderId.trim()
        : cur.defaultProviderId,
      systemPrompt: typeof patch.systemPrompt === 'string'
        ? patch.systemPrompt.slice(0, 4000)
        : cur.systemPrompt,
    };
    writeJsonAtomic(settingsFile, next);
    return next;
  }

  return {
    dataDir: rootDir,
    listConversations,
    getConversation,
    createConversation,
    appendMessage: writeMessage,
    updateConversation,
    deleteConversation,
    getSettings,
    saveSettings,
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  getDefaultDataDir,
  deriveTitleFromContent,
  createChatStore,
};
