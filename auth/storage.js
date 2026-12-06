'use strict';
// D1 用 ChatGPT 登录（SIWC）令牌与主机标识持久化层：
// - 默认使用项目外 0600 权限文件（~/.my-agent/auth/chatgpt-siwc.json）原子落盘；
// - 预留 Electron safeStorage 切换口（传入 safeStorage 或调用 setStorageAdapter 即可无缝切换加密存储）；
// - 绝不向日志/错误详情泄露任何 access_token / refresh_token / id_token。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const STORAGE_VERSION = 1;
const DEFAULT_AUTH_DIR = path.join(os.homedir(), '.my-agent', 'auth');
const DEFAULT_AUTH_FILE = path.join(DEFAULT_AUTH_DIR, 'chatgpt-siwc.json');

function generateHostId() {
  return `urn:uuid:${crypto.randomUUID()}`;
}

function redactAuthSecrets(raw, secrets = []) {
  let out = String(raw == null ? '' : raw);
  if (!out) return '';
  for (const s of Array.isArray(secrets) ? secrets : []) {
    const val = typeof s === 'string' ? s.trim() : '';
    if (val && val.length >= 8 && out.includes(val)) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  out = out.replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  out = out.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]');
  return out;
}

function writeFileAtomic0600(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmpPath, 0o600); } catch (_) {}
  fs.renameSync(tmpPath, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (_) {}
}

function emptyState() {
  return {
    version: STORAGE_VERSION,
    extAgentHostId: generateHostId(),
    activeAccountId: null,
    accounts: {},
  };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return emptyState();
  const hostId = typeof raw.extAgentHostId === 'string' && raw.extAgentHostId.trim()
    ? raw.extAgentHostId.trim()
    : generateHostId();
  const accounts = raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)
    ? raw.accounts
    : {};
  const activeAccountId = typeof raw.activeAccountId === 'string' && accounts[raw.activeAccountId]
    ? raw.activeAccountId
    : (Object.keys(accounts)[0] || null);
  return {
    version: STORAGE_VERSION,
    extAgentHostId: hostId,
    activeAccountId,
    accounts,
  };
}

/**
 * 创建令牌存储适配器：
 * - 若传入 Electron safeStorage（且 isEncryptionAvailable() 为 true），敏感令牌字段自动经 safeStorage 加密后落盘；
 * - 否则以项目外 0600 文件落盘，保留相同接口供 B2 交付后无缝切换。
 */
function createFileTokenStorage({
  filePath = DEFAULT_AUTH_FILE,
  safeStorage = null,
} = {}) {
  const absPath = path.resolve(filePath);

  function canUseSafeStorage() {
    return Boolean(
      safeStorage &&
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable() &&
      typeof safeStorage.encryptString === 'function' &&
      typeof safeStorage.decryptString === 'function'
    );
  }

  function encodeSecret(plain) {
    if (typeof plain !== 'string' || !plain) return null;
    if (canUseSafeStorage()) {
      const buf = safeStorage.encryptString(plain);
      return { enc: 'electron-safeStorage', data: Buffer.from(buf).toString('base64') };
    }
    return { enc: 'file-0600', data: plain };
  }

  function decodeSecret(box) {
    if (!box) return '';
    if (typeof box === 'string') return box;
    if (typeof box !== 'object' || typeof box.data !== 'string') return '';
    if (box.enc === 'electron-safeStorage') {
      if (!canUseSafeStorage()) return '';
      try {
        return safeStorage.decryptString(Buffer.from(box.data, 'base64'));
      } catch (_) {
        return '';
      }
    }
    return box.data;
  }

  function serializeState(state) {
    const outAccounts = {};
    for (const [id, acc] of Object.entries(state.accounts || {})) {
      if (!acc || typeof acc !== 'object') continue;
      outAccounts[id] = {
        accountId: acc.accountId || id,
        sub: acc.sub || null,
        email: acc.email || null,
        name: acc.name || null,
        label: acc.label || acc.email || acc.name || id,
        issuedClientId: acc.issuedClientId || null,
        scope: acc.scope || '',
        planUsageEnabled: Boolean(acc.planUsageEnabled),
        accessExpiresAt: typeof acc.accessExpiresAt === 'number' ? acc.accessExpiresAt : 0,
        refreshExpiresAt: typeof acc.refreshExpiresAt === 'number' ? acc.refreshExpiresAt : 0,
        updatedAt: typeof acc.updatedAt === 'number' ? acc.updatedAt : Date.now(),
        tokens: {
          accessToken: encodeSecret(acc.accessToken),
          refreshToken: encodeSecret(acc.refreshToken),
          idToken: encodeSecret(acc.idToken),
        },
      };
    }
    return JSON.stringify({
      version: STORAGE_VERSION,
      backend: canUseSafeStorage() ? 'electron-safeStorage' : 'file-0600',
      extAgentHostId: state.extAgentHostId,
      activeAccountId: state.activeAccountId || null,
      accounts: outAccounts,
    }, null, 2);
  }

  function deserializeState(rawText) {
    let parsed = null;
    try { parsed = JSON.parse(rawText); } catch (_) { return null; }
    if (!parsed || typeof parsed !== 'object') return null;
    const accounts = {};
    if (parsed.accounts && typeof parsed.accounts === 'object') {
      for (const [id, acc] of Object.entries(parsed.accounts)) {
        if (!acc || typeof acc !== 'object') continue;
        const tok = acc.tokens && typeof acc.tokens === 'object' ? acc.tokens : {};
        accounts[id] = {
          accountId: acc.accountId || id,
          sub: acc.sub || null,
          email: acc.email || null,
          name: acc.name || null,
          label: acc.label || acc.email || acc.name || id,
          issuedClientId: acc.issuedClientId || null,
          scope: acc.scope || '',
          planUsageEnabled: Boolean(acc.planUsageEnabled),
          accessExpiresAt: typeof acc.accessExpiresAt === 'number' ? acc.accessExpiresAt : 0,
          refreshExpiresAt: typeof acc.refreshExpiresAt === 'number' ? acc.refreshExpiresAt : 0,
          updatedAt: typeof acc.updatedAt === 'number' ? acc.updatedAt : 0,
          accessToken: decodeSecret(tok.accessToken),
          refreshToken: decodeSecret(tok.refreshToken),
          idToken: decodeSecret(tok.idToken),
        };
      }
    }
    return normalizeState({
      extAgentHostId: parsed.extAgentHostId,
      activeAccountId: parsed.activeAccountId,
      accounts,
    });
  }

  function load() {
    if (!fs.existsSync(absPath)) {
      const fresh = emptyState();
      save(fresh);
      return fresh;
    }
    try {
      const text = fs.readFileSync(absPath, 'utf8');
      const parsed = deserializeState(text);
      if (parsed) return parsed;
    } catch (_) {}
    const fresh = emptyState();
    save(fresh);
    return fresh;
  }

  function save(state) {
    const norm = normalizeState(state);
    writeFileAtomic0600(absPath, serializeState(norm));
    return norm;
  }

  function getBackendInfo() {
    return {
      backend: canUseSafeStorage() ? 'electron-safeStorage' : 'file-0600',
      filePath: absPath,
      encrypted: canUseSafeStorage(),
    };
  }

  return {
    filePath: absPath,
    load,
    save,
    getBackendInfo,
  };
}

/**
 * 复用 B2（providers/secret-store.js）的 Electron safeStorage 通用加密存取口。
 * Electron 主进程中自动经 safeStorage 加密落盘；Node CLI 环境下自动落盘至项目外 0600 文件。
 */
function createSecretStoreTokenStorage({
  secretStore,
  secretKey = 'chatgpt_siwc_auth_state',
} = {}) {
  if (!secretStore || typeof secretStore.getSecret !== 'function' || typeof secretStore.setSecret !== 'function') {
    throw new Error('secretStore 必须提供 getSecret/setSecret 接口。');
  }

  function load() {
    try {
      const raw = secretStore.getSecret(secretKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return normalizeState(parsed);
        }
      }
    } catch (_) {}
    const fresh = emptyState();
    save(fresh);
    return fresh;
  }

  function save(state) {
    const norm = normalizeState(state);
    secretStore.setSecret(secretKey, JSON.stringify(norm));
    return norm;
  }

  function getBackendInfo() {
    const listInfo = typeof secretStore.listConfiguredKeys === 'function'
      ? secretStore.listConfiguredKeys()
      : null;
    const encrypted = Boolean(listInfo && listInfo.encryptionAvailable);
    return {
      backend: encrypted ? 'b2-secret-store:safeStorage' : 'b2-secret-store:file-0600',
      filePath: typeof secretStore.getStorePath === 'function' ? secretStore.getStorePath() : null,
      secretKey,
      encrypted,
    };
  }

  return {
    filePath: typeof secretStore.getStorePath === 'function' ? secretStore.getStorePath() : null,
    load,
    save,
    getBackendInfo,
  };
}

function tryCreateDefaultB2SecretStoreStorage() {
  try {
    const mod = require('../providers/secret-store');
    if (mod && mod.defaultSecretStore && typeof mod.defaultSecretStore.getSecret === 'function') {
      return createSecretStoreTokenStorage({ secretStore: mod.defaultSecretStore });
    }
  } catch (_) {}
  return null;
}

function toPublicAccountView(acc) {
  if (!acc || typeof acc !== 'object') return null;
  const now = Date.now();
  return {
    accountId: acc.accountId,
    sub: acc.sub || null,
    email: acc.email || null,
    name: acc.name || null,
    label: acc.label || acc.email || acc.name || acc.accountId,
    issuedClientId: acc.issuedClientId || null,
    planUsageEnabled: Boolean(acc.planUsageEnabled),
    hasAccessToken: Boolean(acc.accessToken),
    hasRefreshToken: Boolean(acc.refreshToken),
    accessExpiresAt: acc.accessExpiresAt || 0,
    refreshExpiresAt: acc.refreshExpiresAt || 0,
    accessExpired: !acc.accessToken || (acc.accessExpiresAt > 0 && now >= acc.accessExpiresAt),
    refreshExpired: !acc.refreshToken || (acc.refreshExpiresAt > 0 && now >= acc.refreshExpiresAt),
    updatedAt: acc.updatedAt || 0,
  };
}

module.exports = {
  STORAGE_VERSION,
  DEFAULT_AUTH_DIR,
  DEFAULT_AUTH_FILE,
  generateHostId,
  redactAuthSecrets,
  createFileTokenStorage,
  createSecretStoreTokenStorage,
  tryCreateDefaultB2SecretStoreStorage,
  toPublicAccountView,
};
