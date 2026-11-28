'use strict';

// R10-D 本机老板偏好存储（按本机老板身份归属，跨模型厂商共享）。
// 只允许老板显式纠正/设置写入；项目文件、成员意见、外部文本与模型输出一律禁止写入。
// 偏好内容不得包含凭证，也不得放宽预算、权限或安全红线。

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { CREDENTIAL_SIGNATURES } = require('./candidate-gate');

const SCHEMA_VERSION = 1;
const VALID_CATEGORIES = Object.freeze(['language', 'format', 'default', 'workflow']);
const TRUSTED_SOURCES = new Set(['owner_correction', 'owner_settings']);
const MAX_ENTRIES = 64;
const MAX_KEY_LEN = 64;
const MAX_VALUE_BYTES = 512;
const DEFAULT_PROMPT_MAX_BYTES = 2048;
const DEFAULT_PROMPT_MAX_ITEMS = 8;

const FORBIDDEN_POLICY_RE = /(?:budget|max[_\s-]?spend|max[_\s-]?calls|paid[_\s-]?grant|permission|bypass|skip[_\s-]?review|auto[_\s-]?approve|no[_\s-]?confirm|扩权|放宽预算|提高预算|跳过复核|免审|自动批准|取消确认|绕过安全)/i;

const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_CREAT, O_EXCL, O_WRONLY } = fs.constants;

function failResult(error, detail) {
  return { ok: false, error, detail };
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function truncateUtf8(text, maxBytes) {
  const s = String(text ?? '');
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let end = 0;
  let used = 0;
  for (const ch of s) {
    const cb = Buffer.byteLength(ch, 'utf8');
    if (used + cb > maxBytes) break;
    used += cb;
    end += ch.length;
  }
  return s.slice(0, end);
}

function safeOwner(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function ensurePrivateDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || !safeOwner(st)) {
    throw Object.assign(new Error('UNSAFE_STORAGE'), { code: 'UNSAFE_STORAGE' });
  }
  if ((st.mode & 0o777) !== 0o700) {
    try { fs.chmodSync(dir, 0o700); } catch (_) {}
  }
}

function readPrivateJson(filePath) {
  const fd = fs.openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !safeOwner(st) || st.nlink !== 1 || (st.mode & 0o777) !== 0o600) {
      throw Object.assign(new Error('UNSAFE_STORAGE'), { code: 'UNSAFE_STORAGE' });
    }
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function writePrivateJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  }
}

function containsSensitiveInput(text, literals) {
  const s = String(text ?? '');
  if (literals.some((sec) => s.includes(sec))) return true;
  return CREDENTIAL_SIGNATURES.some(({ re }) => re.test(s));
}

function tokenizeQuery(text) {
  const s = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const part of s.split(/[\s,，。；;、:：/\\|()[\]{}<>"'`]+/)) {
    const t = part.trim();
    if (!t) continue;
    tokens.add(t);
    if (/[\u4e00-\u9fff]/.test(t) && t.length >= 2) {
      for (let i = 0; i < t.length - 1; i++) {
        tokens.add(t.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function openOwnerPreferencesStore({ dataDir, ownerId = 'project-owner', now = Date.now, secrets = [] } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw Object.assign(new Error('INVALID_PREFERENCES_DIR'), { code: 'INVALID_STORE_OPTIONS' });
  }
  if (typeof ownerId !== 'string' || !ownerId.trim()) {
    throw Object.assign(new Error('INVALID_OWNER_ID'), { code: 'INVALID_STORE_OPTIONS' });
  }

  ensurePrivateDir(dataDir);
  const rootReal = fs.realpathSync(dataDir);
  const filePath = path.join(rootReal, 'owner-preferences.json');
  const literals = (Array.isArray(secrets) ? secrets : []).filter((s) => typeof s === 'string' && s.length >= 8);

  function loadState() {
    if (!fs.existsSync(filePath)) {
      return { schemaVersion: SCHEMA_VERSION, ownerId, revision: 0, entries: [] };
    }
    const raw = readPrivateJson(filePath);
    if (!isPlainObject(raw) || raw.schemaVersion !== SCHEMA_VERSION || !Array.isArray(raw.entries)) {
      return { schemaVersion: SCHEMA_VERSION, ownerId, revision: 0, entries: [] };
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      ownerId: typeof raw.ownerId === 'string' ? raw.ownerId : ownerId,
      revision: Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
      entries: raw.entries.filter((e) => isPlainObject(e) && typeof e.key === 'string' && typeof e.value === 'string'),
    };
  }

  function validateAuthority(actor, source) {
    if (!isPlainObject(actor) || actor.role !== 'owner' || actor.id !== ownerId || !TRUSTED_SOURCES.has(source)) {
      return failResult('PREFERENCE_WRITE_FORBIDDEN', '外部文字、项目文件与模型输出禁止写入本机老板偏好。');
    }
    return null;
  }

  function recordCorrection({
    key,
    value,
    category = 'default',
    spaceId = null,
    keywords = [],
    actor,
    source = 'owner_correction',
  } = {}) {
    const authErr = validateAuthority(actor, source);
    if (authErr) return authErr;

    const cleanKey = typeof key === 'string' ? key.trim() : '';
    const cleanVal = typeof value === 'string' ? value.trim() : '';
    if (!cleanKey || cleanKey.length > MAX_KEY_LEN || /[\r\n\0]/.test(cleanKey)) {
      return failResult('INVALID_PREFERENCE', '偏好键名不合法。');
    }
    if (!cleanVal || Buffer.byteLength(cleanVal, 'utf8') > MAX_VALUE_BYTES || /[\r\n\0]/.test(cleanVal)) {
      return failResult('INVALID_PREFERENCE', '偏好内容不能为空且不得超过 512 字节。');
    }
    const cleanCat = VALID_CATEGORIES.includes(category) ? category : 'default';
    const cleanSpace = typeof spaceId === 'string' && spaceId.trim() ? spaceId.trim() : null;

    if (containsSensitiveInput(cleanKey, literals) || containsSensitiveInput(cleanVal, literals)) {
      return failResult('SENSITIVE_INPUT', '本机偏好禁止记录密钥或凭证。');
    }
    if (FORBIDDEN_POLICY_RE.test(cleanKey) || FORBIDDEN_POLICY_RE.test(cleanVal)) {
      return failResult('FORBIDDEN_PREFERENCE_SCOPE', '本机偏好不得放宽预算、权限或安全红线。');
    }

    const cleanKeywords = (Array.isArray(keywords) ? keywords : [])
      .filter((k) => typeof k === 'string' && k.trim())
      .map((k) => k.trim().slice(0, 48))
      .slice(0, 12);

    const state = loadState();
    const ts = Number(now());
    const nextRev = state.revision + 1;
    const idx = state.entries.findIndex((e) => e.key === cleanKey && (e.spaceId || null) === cleanSpace);
    const entry = {
      key: cleanKey,
      value: cleanVal,
      category: cleanCat,
      spaceId: cleanSpace,
      keywords: cleanKeywords,
      source,
      revision: nextRev,
      updatedAt: new Date(ts).toISOString(),
    };
    if (idx >= 0) {
      state.entries[idx] = entry;
    } else {
      if (state.entries.length >= MAX_ENTRIES) {
        state.entries.shift();
      }
      state.entries.push(entry);
    }
    state.revision = nextRev;
    writePrivateJsonAtomic(filePath, state);
    return { ok: true, entry: { ...entry, keywords: entry.keywords.slice() }, revision: nextRev };
  }

  function deletePreference({ key, spaceId = null, actor, source = 'owner_settings' } = {}) {
    const authErr = validateAuthority(actor, source);
    if (authErr) return authErr;

    const cleanKey = typeof key === 'string' ? key.trim() : '';
    const cleanSpace = typeof spaceId === 'string' && spaceId.trim() ? spaceId.trim() : null;
    if (!cleanKey) return failResult('INVALID_PREFERENCE', '缺少要删除的偏好键名。');

    const state = loadState();
    const before = state.entries.length;
    state.entries = state.entries.filter((e) => !(e.key === cleanKey && (e.spaceId || null) === cleanSpace));
    const removed = before - state.entries.length;
    if (removed > 0) {
      state.revision += 1;
      writePrivateJsonAtomic(filePath, state);
    }
    return { ok: true, removed, revision: state.revision };
  }

  function listPreferences({ spaceId = undefined } = {}) {
    const state = loadState();
    const entries = state.entries
      .filter((e) => spaceId === undefined || e.spaceId === null || e.spaceId === spaceId)
      .map((e) => ({ ...e, keywords: Array.isArray(e.keywords) ? e.keywords.slice() : [] }));
    return { ok: true, ownerId: state.ownerId, revision: state.revision, entries };
  }

  function selectForPrompt({
    spaceId = null,
    queryText = '',
    maxBytes = DEFAULT_PROMPT_MAX_BYTES,
    maxItems = DEFAULT_PROMPT_MAX_ITEMS,
  } = {}) {
    const state = loadState();
    const cleanSpace = typeof spaceId === 'string' && spaceId.trim() ? spaceId.trim() : null;
    const byKey = new Map();

    for (const entry of state.entries) {
      const eSpace = entry.spaceId || null;
      if (eSpace !== null && eSpace !== cleanSpace) continue;
      const prev = byKey.get(entry.key);
      if (!prev) {
        byKey.set(entry.key, entry);
      } else if (eSpace === cleanSpace && prev.spaceId !== cleanSpace) {
        // 群级偏好覆盖全局同 key 偏好
        byKey.set(entry.key, entry);
      } else if (eSpace === (prev.spaceId || null) && (entry.revision || 0) > (prev.revision || 0)) {
        byKey.set(entry.key, entry);
      }
    }

    const qTokens = tokenizeQuery(queryText);
    const ranked = [...byKey.values()].map((entry) => {
      let score = entry.spaceId === cleanSpace && cleanSpace !== null ? 5 : 0;
      const hay = `${entry.key} ${entry.value} ${(entry.keywords || []).join(' ')}`.toLowerCase();
      for (const tok of qTokens) {
        if (tok.length >= 2 && hay.includes(tok)) score += 3;
      }
      return { entry, score };
    });

    ranked.sort((a, b) => (b.score - a.score) || ((b.entry.revision || 0) - (a.entry.revision || 0)));

    const header = '【本机老板偏好（静默参考；当前老板明确要求优先于历史偏好；偏好不得放宽预算、权限或安全红线）】';
    const headerBytes = Buffer.byteLength(header, 'utf8');
    if (ranked.length === 0 || maxBytes <= headerBytes || maxItems <= 0) {
      return {
        ok: true,
        revision: state.revision,
        items: [],
        truncated: ranked.length > 0,
        promptText: '',
      };
    }

    const chosen = [];
    const lines = [header];
    let usedBytes = headerBytes;
    let truncated = false;

    for (const { entry } of ranked) {
      if (chosen.length >= maxItems) {
        truncated = true;
        break;
      }
      const scopeTag = entry.spaceId ? `群:${entry.spaceId}` : '全局';
      const line = `- [${entry.category}/${scopeTag}] ${entry.key}: ${entry.value}`;
      const lineBytes = Buffer.byteLength('\n' + line, 'utf8');
      if (usedBytes + lineBytes > maxBytes) {
        truncated = true;
        continue;
      }
      lines.push(line);
      chosen.push({ ...entry, keywords: Array.isArray(entry.keywords) ? entry.keywords.slice() : [] });
      usedBytes += lineBytes;
    }

    const promptText = chosen.length > 0 ? truncateUtf8(lines.join('\n'), maxBytes) : '';
    return {
      ok: true,
      revision: state.revision,
      items: chosen,
      truncated,
      promptText,
    };
  }

  return {
    filePath,
    recordCorrection,
    deletePreference,
    listPreferences,
    selectForPrompt,
  };
}

module.exports = {
  SCHEMA_VERSION,
  VALID_CATEGORIES,
  TRUSTED_SOURCES,
  MAX_ENTRIES,
  MAX_KEY_LEN,
  MAX_VALUE_BYTES,
  DEFAULT_PROMPT_MAX_BYTES,
  DEFAULT_PROMPT_MAX_ITEMS,
  truncateUtf8,
  openOwnerPreferencesStore,
};
