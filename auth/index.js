'use strict';
// D1 用 ChatGPT 登录统一入口（auth/）：
// - 导出 getChatGptPlanToken() 供线 B 在 providers/ 接成「ChatGPT 套餐」（Responses API，内置写手与负责人均可使用）；
// - 导出 signInWithChatGpt / signOutChatGpt / getChatGptAuthStatus / listChatGptAccounts / switchChatGptAccount；
// - 导出 createChatGptAuthIpcHandlers() 与 CHATGPT_AUTH_UI_COPY 供线 B/C 接「用 ChatGPT 登录」按钮；
// - 令牌默认存在项目外 0600 文件（~/.my-agent/auth/chatgpt-siwc.json），并保留 Electron safeStorage 切换口。

const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const {
  DEFAULT_AUTH_FILE,
  createFileTokenStorage,
  createSecretStoreTokenStorage,
  tryCreateDefaultB2SecretStoreStorage,
  toPublicAccountView,
  redactAuthSecrets,
} = require('./storage');
const siwc = require('./siwc');

const ACCESS_REFRESH_LEEWAY_MS = 5 * 60 * 1000; // access_token 过期前 5 分钟自动续期

// 界面标准文案（遵循任务板 D1 与 OpenAI SIWC 品牌规范）
const CHATGPT_AUTH_UI_COPY = Object.freeze({
  buttonLabel: '用 ChatGPT 登录',
  buttonLabelEn: 'Continue with ChatGPT',
  subtitle: '使用你的 ChatGPT 订阅套餐驱动 my-agent，无需单独配置 API Key。',
  eligibilityNotice: '仅支持 ChatGPT Plus / Pro 订阅账号；使用量计入你的 Codex 额度。',
  signOutLabel: '退出 ChatGPT 登录',
  reauthLabel: '重新授权',
  switchAccountLabel: '切换 ChatGPT 账号',
  planDisabledNotice: '当前账号已登录，但未开启「使用 ChatGPT 套餐」权限，请重新授权并勾选套餐使用权限。',
});

function defaultOpenBrowser(url) {
  return new Promise((resolve) => {
    const target = String(url || '').trim();
    if (!target) {
      resolve({ ok: false, error: 'EMPTY_URL' });
      return;
    }
    let bin = 'open';
    let args = [target];
    if (process.platform === 'linux') {
      bin = 'xdg-open';
      args = [target];
    } else if (process.platform === 'win32') {
      bin = 'cmd';
      args = ['/c', 'start', '', target];
    }
    execFile(bin, args, (err) => {
      if (err) resolve({ ok: false, error: err.message });
      else resolve({ ok: true });
    });
  });
}

function createChatGptAuthManager({
  filePath = null,
  safeStorage = null,
  secretStore = null,
  storage = null,
  agentNameHint = siwc.DEFAULT_AGENT_NAME_HINT,
  discoveryUrl = siwc.DEFAULT_DISCOVERY_URL,
  endpointOverrides = {},
  fetchFn = fetch,
  openBrowser = defaultOpenBrowser,
  clock = () => Date.now(),
  callbackPort = 0,
  callbackTimeoutMs = 5 * 60 * 1000,
  verifySignature = true,
  startCallbackServer = siwc.startLoopbackCallbackServer,
} = {}) {
  let tokenStorage = storage
    || (secretStore ? createSecretStoreTokenStorage({ secretStore }) : null)
    || ((filePath || safeStorage) ? createFileTokenStorage({ filePath: filePath || DEFAULT_AUTH_FILE, safeStorage }) : null)
    || tryCreateDefaultB2SecretStoreStorage()
    || createFileTokenStorage({ filePath: DEFAULT_AUTH_FILE, safeStorage: null });
  let cachedEndpoints = null;
  let cachedJwks = null;
  // 按账号 ID 串行化 refresh_token 刷新，防止并发调用把轮换 refresh_token 刷失效
  const inFlightRefreshes = new Map();

  function setStorageAdapter(nextStorage) {
    if (!nextStorage || typeof nextStorage.load !== 'function' || typeof nextStorage.save !== 'function') {
      throw new Error('storage adapter 必须实现 load() 与 save(state)。');
    }
    tokenStorage = nextStorage;
  }

  function enableSafeStorage(electronSafeStorage, overrideFilePath = null) {
    tokenStorage = createFileTokenStorage({
      filePath: overrideFilePath || tokenStorage.filePath || filePath,
      safeStorage: electronSafeStorage,
    });
    return tokenStorage.getBackendInfo();
  }

  async function resolveEndpoints(force = false) {
    if (cachedEndpoints && !force) return cachedEndpoints;
    cachedEndpoints = await siwc.discoverEndpoints({
      discoveryUrl,
      overrides: endpointOverrides,
      fetchFn,
    });
    return cachedEndpoints;
  }

  async function resolveJwks(endpoints) {
    if (!verifySignature || !endpoints.jwksUri) return null;
    if (cachedJwks) return cachedJwks;
    try {
      const res = await fetchFn(endpoints.jwksUri, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
      });
      if (res && res.ok) {
        const json = JSON.parse(await res.text());
        if (json && Array.isArray(json.keys)) {
          cachedJwks = json;
          return cachedJwks;
        }
      }
    } catch (_) {}
    return null;
  }

  function getHostId() {
    const st = tokenStorage.load();
    return st.extAgentHostId;
  }

  function listAccounts() {
    const st = tokenStorage.load();
    return Object.values(st.accounts).map((acc) => ({
      ...toPublicAccountView(acc),
      active: acc.accountId === st.activeAccountId,
    }));
  }

  function getStatus() {
    const st = tokenStorage.load();
    const active = st.activeAccountId ? st.accounts[st.activeAccountId] : null;
    const pub = toPublicAccountView(active);
    return {
      signedIn: Boolean(pub && (pub.hasAccessToken || pub.hasRefreshToken)),
      planUsageEnabled: Boolean(pub && pub.planUsageEnabled),
      extAgentHostId: st.extAgentHostId,
      activeAccount: pub,
      accounts: listAccounts(),
      storage: typeof tokenStorage.getBackendInfo === 'function' ? tokenStorage.getBackendInfo() : { backend: 'custom' },
      uiCopy: CHATGPT_AUTH_UI_COPY,
    };
  }

  function switchAccount(accountId) {
    const st = tokenStorage.load();
    if (!accountId || !st.accounts[accountId]) {
      return { ok: false, error: 'ACCOUNT_NOT_FOUND', detail: '未找到指定的 ChatGPT 账号。' };
    }
    st.activeAccountId = accountId;
    tokenStorage.save(st);
    return { ok: true, activeAccount: toPublicAccountView(st.accounts[accountId]) };
  }

  /**
   * 发起「用 ChatGPT 登录」完整 OAuth + PKCE + 动态客户端注册/重登流程。
   */
  async function signIn({
    accountId = null,
    onAuthorizationUrl = null,
    timeoutMs = callbackTimeoutMs,
  } = {}) {
    const stateObj = tokenStorage.load();
    const existing = accountId && stateObj.accounts[accountId] ? stateObj.accounts[accountId] : null;
    const isNewRegistration = !(existing && existing.issuedClientId);
    const requestClientId = isNewRegistration ? siwc.DYNAMIC_CLIENT_ID : existing.issuedClientId;

    const endpoints = await resolveEndpoints();
    const pkce = siwc.generatePkcePair();
    const oauthState = siwc.generateRandomToken(24);
    const nonce = siwc.generateRandomToken(24);

    let loopback;
    try {
      loopback = await startCallbackServer({
        port: callbackPort,
        expectedState: oauthState,
        expectedClientId: isNewRegistration ? null : existing.issuedClientId,
        isNewRegistration,
        timeoutMs,
      });
    } catch (err) {
      return {
        ok: false,
        error: 'LOOPBACK_START_FAILED',
        detail: `无法启动本地 127.0.0.1 回调服务：${(err && err.message) || String(err)}`,
      };
    }

    const authUrl = siwc.buildAuthorizationUrl({
      authorizationEndpoint: endpoints.authorizationEndpoint,
      clientId: requestClientId,
      redirectUri: loopback.redirectUri,
      state: oauthState,
      nonce,
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: pkce.codeChallengeMethod,
      extAgentHostId: stateObj.extAgentHostId,
      agentNameHint: isNewRegistration ? agentNameHint : '',
      idTokenHint: !isNewRegistration && existing ? (existing.idToken || '') : '',
      loginHint: !isNewRegistration && existing ? (existing.email || '') : '',
      resource: endpoints.apiBaseUrl,
    });

    try {
      if (typeof onAuthorizationUrl === 'function') {
        await onAuthorizationUrl(authUrl, { redirectUri: loopback.redirectUri, state: oauthState, nonce });
      } else if (typeof openBrowser === 'function') {
        await openBrowser(authUrl);
      }

      const cbRes = await loopback.waitForCallback();
      if (!cbRes || !cbRes.ok) {
        return {
          ok: false,
          error: (cbRes && cbRes.error) || 'CALLBACK_FAILED',
          detail: (cbRes && cbRes.detail) || '登录未完成。',
        };
      }

      const issuedClientId = cbRes.issuedClientId;
      const exchanged = await siwc.exchangeAuthorizationCode({
        tokenEndpoint: endpoints.tokenEndpoint,
        issuedClientId,
        code: cbRes.code,
        codeVerifier: pkce.codeVerifier,
        redirectUri: loopback.redirectUri,
        resource: endpoints.apiBaseUrl,
        fetchFn,
      });
      if (!exchanged.ok) return exchanged;

      let claims = { sub: null, email: null, name: null };
      if (exchanged.idToken) {
        const jwks = await resolveJwks(endpoints);
        const verified = siwc.verifyIdToken(exchanged.idToken, {
          expectedIssuer: endpoints.issuer,
          expectedAudience: issuedClientId,
          expectedNonce: nonce,
          jwks,
          nowSec: Math.floor(clock() / 1000),
        });
        if (!verified.ok) return verified;
        claims = verified.claims;
      }

      const grantedScope = exchanged.scope || cbRes.scope || '';
      const planUsageEnabled = siwc.hasPlanUsageScope(grantedScope);
      const now = clock();
      const targetAccountId = existing
        ? existing.accountId
        : (claims.sub
          ? `acct_${crypto.createHash('sha256').update(`${claims.sub}:${issuedClientId}`).digest('hex').slice(0, 12)}`
          : `acct_${crypto.randomBytes(6).toString('hex')}`);

      const latestState = tokenStorage.load();
      latestState.accounts[targetAccountId] = {
        accountId: targetAccountId,
        sub: claims.sub || (existing && existing.sub) || null,
        email: claims.email || (existing && existing.email) || null,
        name: claims.name || (existing && existing.name) || null,
        label: claims.email || claims.name || (existing && existing.label) || issuedClientId,
        issuedClientId,
        scope: grantedScope,
        planUsageEnabled,
        accessToken: exchanged.accessToken,
        refreshToken: exchanged.refreshToken || (existing && existing.refreshToken) || '',
        idToken: exchanged.idToken || (existing && existing.idToken) || '',
        accessExpiresAt: now + exchanged.expiresIn * 1000,
        refreshExpiresAt: now + exchanged.refreshExpiresIn * 1000,
        updatedAt: now,
      };
      latestState.activeAccountId = targetAccountId;
      tokenStorage.save(latestState);

      return {
        ok: true,
        isNewRegistration,
        planUsageEnabled,
        account: toPublicAccountView(latestState.accounts[targetAccountId]),
        extAgentHostId: latestState.extAgentHostId,
      };
    } finally {
      await loopback.close();
    }
  }

  async function refreshAccountTokenLocked(accountId) {
    if (inFlightRefreshes.has(accountId)) {
      return inFlightRefreshes.get(accountId);
    }

    const work = (async () => {
      const st = tokenStorage.load();
      const acc = st.accounts[accountId];
      if (!acc) {
        return { ok: false, error: 'NOT_SIGNED_IN', detail: '当前未登录 ChatGPT 账号。' };
      }
      if (!acc.issuedClientId || acc.issuedClientId === siwc.DYNAMIC_CLIENT_ID) {
        return { ok: false, error: 'INVALID_CLIENT_ID', detail: '缺少已签发的 client_id，请重新登录。' };
      }
      if (!acc.refreshToken) {
        return { ok: false, error: 'NO_REFRESH_TOKEN', detail: '缺少刷新令牌，请重新登录 ChatGPT。' };
      }
      const now = clock();
      if (acc.refreshExpiresAt > 0 && now >= acc.refreshExpiresAt) {
        return { ok: false, error: 'REFRESH_EXPIRED', detail: '30 天刷新令牌已过期，请重新登录 ChatGPT。' };
      }

      const endpoints = await resolveEndpoints();
      const refreshed = await siwc.refreshAccessToken({
        tokenEndpoint: endpoints.tokenEndpoint,
        issuedClientId: acc.issuedClientId,
        refreshToken: acc.refreshToken,
        resource: endpoints.apiBaseUrl,
        fetchFn,
      });
      if (!refreshed.ok) return refreshed;

      const updatedNow = clock();
      const latest = tokenStorage.load();
      const target = latest.accounts[accountId];
      if (!target) {
        return { ok: false, error: 'NOT_SIGNED_IN', detail: '刷新期间账号已被清除。' };
      }
      target.accessToken = refreshed.accessToken;
      target.refreshToken = refreshed.refreshToken || target.refreshToken;
      if (refreshed.idToken) target.idToken = refreshed.idToken;
      if (refreshed.scope) {
        target.scope = refreshed.scope;
        target.planUsageEnabled = siwc.hasPlanUsageScope(refreshed.scope);
      }
      target.accessExpiresAt = updatedNow + refreshed.expiresIn * 1000;
      target.refreshExpiresAt = updatedNow + refreshed.refreshExpiresIn * 1000;
      target.updatedAt = updatedNow;
      tokenStorage.save(latest);

      return {
        ok: true,
        accessToken: target.accessToken,
        expiresAt: target.accessExpiresAt,
        refreshExpiresAt: target.refreshExpiresAt,
        issuedClientId: target.issuedClientId,
        planUsageEnabled: Boolean(target.planUsageEnabled),
        account: toPublicAccountView(target),
        apiBaseUrl: endpoints.apiBaseUrl,
        refreshed: true,
      };
    })();

    inFlightRefreshes.set(accountId, work);
    try {
      return await work;
    } finally {
      inFlightRefreshes.delete(accountId);
    }
  }

  /**
   * 供线 B（providers/「ChatGPT 套餐」Responses API）直接调用的核心接口：
   * 返回当前有效 accessToken；若 accessToken 已过期或距过期不足 5 分钟，自动串行刷新并持久化新令牌。
   */
  async function getChatGptPlanToken({ accountId = null, forceRefresh = false } = {}) {
    const st = tokenStorage.load();
    const targetId = accountId || st.activeAccountId;
    const acc = targetId ? st.accounts[targetId] : null;
    if (!acc || (!acc.accessToken && !acc.refreshToken)) {
      return {
        ok: false,
        error: 'NOT_SIGNED_IN',
        detail: '尚未登录 ChatGPT，请先点击「用 ChatGPT 登录」。',
      };
    }
    if (!acc.planUsageEnabled) {
      return {
        ok: false,
        error: 'PLAN_USAGE_DISABLED',
        detail: CHATGPT_AUTH_UI_COPY.planDisabledNotice,
        account: toPublicAccountView(acc),
      };
    }

    const now = clock();
    const needsRefresh = forceRefresh ||
      !acc.accessToken ||
      (acc.accessExpiresAt > 0 && now + ACCESS_REFRESH_LEEWAY_MS >= acc.accessExpiresAt);

    if (needsRefresh) {
      return refreshAccountTokenLocked(targetId);
    }

    const endpoints = await resolveEndpoints();
    return {
      ok: true,
      accessToken: acc.accessToken,
      expiresAt: acc.accessExpiresAt,
      refreshExpiresAt: acc.refreshExpiresAt,
      issuedClientId: acc.issuedClientId,
      planUsageEnabled: true,
      account: toPublicAccountView(acc),
      apiBaseUrl: endpoints.apiBaseUrl,
      refreshed: false,
    };
  }

  /**
   * 退出登录：尝试调用官方吊销端点，清除本地 access/refresh/id 令牌，
   * 按官方规范保留账号的 issuedClientId 与本机 ext_agent_host_id 供下次重登复用。
   */
  async function signOut({ accountId = null } = {}) {
    const st = tokenStorage.load();
    const targetId = accountId || st.activeAccountId;
    const acc = targetId ? st.accounts[targetId] : null;
    if (!acc) return { ok: true, revoked: false, detail: '当前未登录。' };

    let revokeRes = { ok: true, revoked: false };
    if (acc.refreshToken && acc.issuedClientId) {
      const endpoints = await resolveEndpoints();
      revokeRes = await siwc.revokeRefreshToken({
        revocationEndpoint: endpoints.revocationEndpoint,
        issuedClientId: acc.issuedClientId,
        refreshToken: acc.refreshToken,
        fetchFn,
      });
    }

    acc.accessToken = '';
    acc.refreshToken = '';
    acc.idToken = '';
    acc.accessExpiresAt = 0;
    acc.refreshExpiresAt = 0;
    acc.updatedAt = clock();
    tokenStorage.save(st);

    return {
      ok: true,
      revoked: Boolean(revokeRes.revoked),
      remoteRevocationConfirmed: Boolean(revokeRes.ok),
      account: toPublicAccountView(acc),
      detail: revokeRes.ok
        ? '已退出登录并吊销远端会话。'
        : '已清除本机令牌，但远端吊销未能确认，你也可以在 ChatGPT 设置中手动断开。',
    };
  }

  return {
    getHostId,
    getStatus,
    listAccounts,
    switchAccount,
    signIn,
    signOut,
    getChatGptPlanToken,
    setStorageAdapter,
    enableSafeStorage,
    fetchModels: async (opts = {}) => {
      const tok = await getChatGptPlanToken(opts);
      if (!tok.ok) return tok;
      return siwc.fetchChatGptPlanModels(tok.accessToken, { apiBaseUrl: tok.apiBaseUrl, fetchFn });
    },
    probeResponses: async ({ model = 'gpt-5-mini', prompt = 'Reply with OK in one word.', accountId = null } = {}) => {
      const tok = await getChatGptPlanToken({ accountId });
      if (!tok.ok) return tok;
      return siwc.probeChatGptPlanResponses({
        accessToken: tok.accessToken,
        model,
        prompt,
        apiBaseUrl: tok.apiBaseUrl,
        fetchFn,
      });
    },
  };
}

/**
 * 供线 B（ipc/chatgpt-auth.js）与线 C（设置页/登录按钮）直接接入的 IPC 处理器映射。
 */
function createChatGptAuthIpcHandlers(manager = defaultManager) {
  return {
    'auth:chatgpt:status': async () => manager.getStatus(),
    'auth:chatgpt:sign-in': async (_ev, opts = {}) => manager.signIn(opts || {}),
    'auth:chatgpt:sign-out': async (_ev, opts = {}) => manager.signOut(opts || {}),
    'auth:chatgpt:switch-account': async (_ev, { accountId } = {}) => manager.switchAccount(accountId),
    'auth:chatgpt:models': async (_ev, opts = {}) => manager.fetchModels(opts || {}),
  };
}

const defaultManager = createChatGptAuthManager();

module.exports = {
  CHATGPT_AUTH_UI_COPY,
  ACCESS_REFRESH_LEEWAY_MS,
  createChatGptAuthManager,
  createChatGptAuthIpcHandlers,
  defaultManager,

  // 顶层便捷导出（供线 B 在 providers/ 直接 require('../auth').getChatGptPlanToken()）
  getChatGptPlanToken: (opts) => defaultManager.getChatGptPlanToken(opts),
  signInWithChatGpt: (opts) => defaultManager.signIn(opts),
  signOutChatGpt: (opts) => defaultManager.signOut(opts),
  getChatGptAuthStatus: () => defaultManager.getStatus(),
  listChatGptAccounts: () => defaultManager.listAccounts(),
  switchChatGptAccount: (accountId) => defaultManager.switchAccount(accountId),
  setChatGptTokenStorage: (adapter) => defaultManager.setStorageAdapter(adapter),
  enableChatGptSafeStorage: (safeStorage, filePath) => defaultManager.enableSafeStorage(safeStorage, filePath),

  // 底层协议与存储导出
  siwc,
  createFileTokenStorage,
  redactAuthSecrets,
};
