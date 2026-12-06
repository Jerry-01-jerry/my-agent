'use strict';
// OpenAI 官方「Sign in with ChatGPT」(SIWC) 开源直连协议实现。
// 参考文档（2026 现行规范）：
// - https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt
// - https://developers.openai.com/siwc/token-sharing-open-source/sign-in
// - https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions
// - https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference

const http = require('node:http');
const crypto = require('node:crypto');
const { redactAuthSecrets } = require('./storage');

const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
const DEFAULT_AGENT_NAME_HINT = 'my-agent';
const DEFAULT_RESOURCE = 'https://api.openai.com/v1';
const DEFAULT_ISSUER = 'https://auth.openai.com';
const DEFAULT_DISCOVERY_URL = 'https://auth.openai.com/.well-known/openid-configuration';
const DEFAULT_AUTHORIZATION_ENDPOINT = 'https://auth.openai.com/api/accounts/authorize';
const DEFAULT_TOKEN_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/token';
const DEFAULT_REVOCATION_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/revoke';
const DEFAULT_JWKS_URI = 'https://auth.openai.com/.well-known/jwks.json';

// 身份权限 + ChatGPT 套餐直连权限（离线续期 + 调用资源 + 直接使用套餐额度）
const IDENTITY_SCOPES = Object.freeze(['openid', 'profile', 'email']);
const PLAN_USAGE_SCOPES = Object.freeze(['offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']);
const FULL_SCOPES = Object.freeze([...IDENTITY_SCOPES, ...PLAN_USAGE_SCOPES]);

const DEFAULT_ACCESS_TTL_SEC = 3600;             // Access token 默认 1 小时
const DEFAULT_REFRESH_TTL_SEC = 30 * 24 * 3600;  // Refresh token 默认 30 天
const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 30 * 1000;

function base64UrlEncode(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, 'base64');
}

function generateRandomToken(byteLen = 32) {
  return base64UrlEncode(crypto.randomBytes(byteLen));
}

function generatePkcePair() {
  const codeVerifier = generateRandomToken(48);
  const digest = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest();
  const codeChallenge = base64UrlEncode(digest);
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

function hasPlanUsageScope(scopeStr) {
  const set = new Set(String(scopeStr || '').split(/\s+/).filter(Boolean));
  return set.has('chatgpt.tokens.use.direct') && set.has('resource.invoke');
}

function defaultEndpoints(overrides = {}) {
  return {
    issuer: overrides.issuer || DEFAULT_ISSUER,
    authorizationEndpoint: overrides.authorizationEndpoint || DEFAULT_AUTHORIZATION_ENDPOINT,
    tokenEndpoint: overrides.tokenEndpoint || DEFAULT_TOKEN_ENDPOINT,
    revocationEndpoint: overrides.revocationEndpoint || DEFAULT_REVOCATION_ENDPOINT,
    jwksUri: overrides.jwksUri || DEFAULT_JWKS_URI,
    apiBaseUrl: overrides.apiBaseUrl || DEFAULT_RESOURCE,
  };
}

async function fetchJsonWithTimeout(url, init = {}, { fetchFn = fetch, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, secrets = [] } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    const res = await fetchFn(url, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
    });
    const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    let json = null;
    try { json = rawText ? JSON.parse(rawText) : null; } catch (_) { json = null; }
    return { ok: Boolean(res.ok), status: res.status || 0, json, rawText: redactAuthSecrets(rawText, secrets) };
  } catch (err) {
    const msg = redactAuthSecrets((err && err.message) || String(err), secrets);
    return { ok: false, status: 0, json: null, rawText: '', error: controller.signal.aborted ? 'TIMEOUT' : 'NETWORK', detail: msg };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 读取 OpenID Connect Discovery 文档，失败时回退到官方默认端点。
 */
async function discoverEndpoints({ discoveryUrl = DEFAULT_DISCOVERY_URL, overrides = {}, fetchFn = fetch } = {}) {
  const base = defaultEndpoints(overrides);
  if (!discoveryUrl) return base;
  const res = await fetchJsonWithTimeout(discoveryUrl, { method: 'GET', headers: { Accept: 'application/json' } }, { fetchFn, timeoutMs: 10000 });
  if (!res.ok || !res.json || typeof res.json !== 'object') {
    return base;
  }
  const d = res.json;
  return {
    issuer: overrides.issuer || d.issuer || base.issuer,
    authorizationEndpoint: overrides.authorizationEndpoint || d.authorization_endpoint || base.authorizationEndpoint,
    tokenEndpoint: overrides.tokenEndpoint || d.token_endpoint || base.tokenEndpoint,
    revocationEndpoint: overrides.revocationEndpoint || d.revocation_endpoint || base.revocationEndpoint,
    jwksUri: overrides.jwksUri || d.jwks_uri || base.jwksUri,
    apiBaseUrl: overrides.apiBaseUrl || base.apiBaseUrl,
  };
}

/**
 * 构造 OpenAI Sign in with ChatGPT 授权链接。
 * - 首次注册：client_id=dynamic_agent_client + agent_name_hint + ext_agent_host_id
 * - 重新授权：client_id=<已签发 client_id> + ext_agent_host_id（省略 agent_name_hint，可附带 id_token_hint/login_hint）
 */
function buildAuthorizationUrl({
  authorizationEndpoint = DEFAULT_AUTHORIZATION_ENDPOINT,
  clientId = DYNAMIC_CLIENT_ID,
  redirectUri,
  state,
  nonce,
  codeChallenge,
  codeChallengeMethod = 'S256',
  extAgentHostId,
  agentNameHint = DEFAULT_AGENT_NAME_HINT,
  scopes = FULL_SCOPES,
  resource = DEFAULT_RESOURCE,
  idTokenHint = '',
  loginHint = '',
} = {}) {
  const url = new URL(authorizationEndpoint);
  const isDynamic = clientId === DYNAMIC_CLIENT_ID;
  url.searchParams.set('client_id', clientId);
  if (isDynamic && agentNameHint) {
    url.searchParams.set('agent_name_hint', agentNameHint);
  }
  if (extAgentHostId) {
    url.searchParams.set('ext_agent_host_id', extAgentHostId);
  }
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', Array.isArray(scopes) ? scopes.join(' ') : String(scopes));
  url.searchParams.set('resource', resource);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge_method', codeChallengeMethod);
  url.searchParams.set('code_challenge', codeChallenge);
  if (!isDynamic && idTokenHint) {
    url.searchParams.set('id_token_hint', idTokenHint);
  }
  if (!isDynamic && loginHint) {
    url.searchParams.set('login_hint', loginHint);
  }
  return url.toString();
}

function renderCallbackHtml({ ok, title, detail }) {
  const accent = ok ? '#34c77b' : '#ff6961';
  const safeTitle = String(title || '').replace(/[<>&"]/g, '');
  const safeDetail = String(detail || '').replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${safeTitle}</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#000;color:#fff;font-family:-apple-system,"PingFang SC",sans-serif}
  .card{max-width:440px;padding:28px 30px;border-radius:20px;background:#1c1c1e;border:1px solid rgba(255,255,255,.1);text-align:center}
  .dot{width:12px;height:12px;border-radius:50%;background:${accent};margin:0 auto 14px}
  h1{font-size:18px;margin:0 0 8px}
  p{font-size:13.5px;color:#a1a1a6;line-height:1.65;margin:0}
</style></head>
<body><div class="card"><div class="dot"></div><h1>${safeTitle}</h1><p>${safeDetail}</p></div></body></html>`;
}

/**
 * 校验并解析 127.0.0.1 回调 URL 参数（供真回环服务器与无端口沙箱测试共用）。
 */
function evaluateCallbackUrl(rawUrl, {
  callbackPath = '/auth/callback',
  expectedState,
  expectedClientId = null,
  isNewRegistration = true,
} = {}) {
  const reqUrl = new URL(rawUrl || '/', 'http://127.0.0.1');
  if (reqUrl.pathname !== callbackPath) {
    return { ok: false, ignored: true, statusCode: 404, error: 'NOT_FOUND', detail: 'Not Found' };
  }

  const returnedState = reqUrl.searchParams.get('state') || '';
  const oauthError = reqUrl.searchParams.get('error') || '';
  const oauthErrorDesc = reqUrl.searchParams.get('error_description') || '';
  const code = reqUrl.searchParams.get('code') || '';
  const returnedClientId = reqUrl.searchParams.get('client_id') || '';
  const returnedScope = reqUrl.searchParams.get('scope') || '';

  if (!returnedState || returnedState !== expectedState) {
    return {
      ok: false,
      statusCode: 400,
      error: 'STATE_MISMATCH',
      detail: '回调 state 校验失败，已中止登录。',
      htmlTitle: '登录校验失败',
      htmlDetail: '安全参数 state 不匹配，请返回 my-agent 重新发起登录。',
    };
  }

  if (oauthError) {
    return {
      ok: false,
      statusCode: 400,
      error: oauthError === 'access_denied' ? 'ACCESS_DENIED' : 'OAUTH_ERROR',
      oauthError,
      detail: oauthErrorDesc || `授权未完成（${oauthError}）。`,
      htmlTitle: '未完成 ChatGPT 登录',
      htmlDetail: oauthError === 'access_denied'
        ? '你取消了授权或未开启套餐使用权限，可返回应用重试。'
        : `授权失败：${oauthError}`,
    };
  }

  if (!code) {
    return {
      ok: false,
      statusCode: 400,
      error: 'MISSING_CODE',
      detail: '回调缺少授权码 code。',
      htmlTitle: '登录未完成',
      htmlDetail: '回调中缺少授权码，请返回应用重试。',
    };
  }

  let resolvedClientId = returnedClientId;
  if (isNewRegistration) {
    if (!resolvedClientId || resolvedClientId === DYNAMIC_CLIENT_ID) {
      return {
        ok: false,
        statusCode: 400,
        error: 'MISSING_ISSUED_CLIENT_ID',
        detail: '首次注册回调未返回签发的 client_id。',
        htmlTitle: '注册未完成',
        htmlDetail: '未收到签发的客户端 ID，请返回应用重试。',
      };
    }
  } else {
    if (returnedClientId && expectedClientId && returnedClientId !== expectedClientId) {
      return {
        ok: false,
        statusCode: 400,
        error: 'CLIENT_ID_MISMATCH',
        detail: '重登回调返回的 client_id 与已保存账号不一致。',
        htmlTitle: '账号校验失败',
        htmlDetail: '回调客户端 ID 与所选账号不匹配，已拒绝覆盖原凭据。',
      };
    }
    resolvedClientId = returnedClientId || expectedClientId || '';
  }

  return {
    ok: true,
    statusCode: 200,
    code,
    state: returnedState,
    issuedClientId: resolvedClientId,
    scope: returnedScope,
    htmlTitle: 'ChatGPT 登录成功',
    htmlDetail: '授权已完成，你可以关闭此标签页并返回 my-agent。',
  };
}

/**
 * 启动 127.0.0.1 回环回调 HTTP 服务器（严禁使用 localhost）。
 */
function startLoopbackCallbackServer({
  port = 0,
  callbackPath = '/auth/callback',
  expectedState,
  expectedClientId = null,
  isNewRegistration = true,
  timeoutMs = DEFAULT_CALLBACK_TIMEOUT_MS,
} = {}) {
  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let resolveCb;
    let timer = null;

    const callbackPromise = new Promise((resolve) => {
      resolveCb = resolve;
    });

    const server = http.createServer((req, res) => {
      const evaluated = evaluateCallbackUrl(req.url || '/', {
        callbackPath,
        expectedState,
        expectedClientId,
        isNewRegistration,
      });
      if (evaluated.ignored) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      res.writeHead(evaluated.statusCode || (evaluated.ok ? 200 : 400), { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml({ ok: evaluated.ok, title: evaluated.htmlTitle, detail: evaluated.htmlDetail }));
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveCb(evaluated);
      }
    });

    server.on('error', (err) => {
      if (!settled) rejectStart(err);
    });

    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      const redirectUri = `http://127.0.0.1:${boundPort}${callbackPath}`;

      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolveCb({ ok: false, error: 'CALLBACK_TIMEOUT', detail: '等待浏览器登录回调超时，请重试。' });
        }
      }, Math.max(1000, timeoutMs));
      timer.unref?.();

      const close = () => new Promise((r) => {
        clearTimeout(timer);
        try { server.close(() => r()); } catch (_) { r(); }
      });

      resolveStart({
        port: boundPort,
        redirectUri,
        waitForCallback: () => callbackPromise,
        close,
      });
    });
  });
}

function decodeJwtParts(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(base64UrlDecode(parts[0]).toString('utf8'));
    const payload = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
    const signature = base64UrlDecode(parts[2]);
    return {
      header,
      payload,
      signature,
      signingInput: `${parts[0]}.${parts[1]}`,
    };
  } catch (_) {
    return null;
  }
}

/**
 * 校验 OIDC ID Token（iss / aud / exp / nonce，并在提供 JWKS 时使用 Node crypto 进行 RS256/ES256 验签）。
 */
function verifyIdToken(idToken, {
  expectedIssuer = DEFAULT_ISSUER,
  expectedAudience = null,
  expectedNonce = null,
  jwks = null,
  nowSec = Math.floor(Date.now() / 1000),
  clockSkewSec = 60,
} = {}) {
  if (typeof idToken !== 'string' || !idToken.trim()) {
    return { ok: false, error: 'MISSING_ID_TOKEN', detail: '缺少 id_token。' };
  }
  const decoded = decodeJwtParts(idToken);
  if (!decoded || !decoded.header || !decoded.payload) {
    return { ok: false, error: 'INVALID_ID_TOKEN', detail: 'id_token 不是合法 JWT。' };
  }

  const { header, payload, signature, signingInput } = decoded;
  if (expectedIssuer && payload.iss && String(payload.iss).replace(/\/+$/, '') !== String(expectedIssuer).replace(/\/+$/, '')) {
    return { ok: false, error: 'ID_TOKEN_ISS_MISMATCH', detail: 'id_token 签发方不匹配。' };
  }
  if (expectedAudience) {
    const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audList.includes(expectedAudience)) {
      return { ok: false, error: 'ID_TOKEN_AUD_MISMATCH', detail: 'id_token 受众（aud）与签发 client_id 不匹配。' };
    }
  }
  if (typeof payload.exp === 'number' && payload.exp + clockSkewSec < nowSec) {
    return { ok: false, error: 'ID_TOKEN_EXPIRED', detail: 'id_token 已过期。' };
  }
  if (expectedNonce && payload.nonce !== expectedNonce) {
    return { ok: false, error: 'ID_TOKEN_NONCE_MISMATCH', detail: 'id_token nonce 校验失败。' };
  }

  // 若提供 JWKS（或已从 jwksUri 拉取），执行真实签名验签
  if (jwks && Array.isArray(jwks.keys) && jwks.keys.length > 0) {
    const jwk = (header.kid ? jwks.keys.find((k) => k.kid === header.kid) : null) || jwks.keys[0];
    if (!jwk) {
      return { ok: false, error: 'JWKS_KEY_NOT_FOUND', detail: 'JWKS 中未找到匹配的公钥。' };
    }
    try {
      const pubKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      const alg = String(header.alg || 'RS256').toUpperCase();
      let verified = false;
      if (alg === 'RS256') {
        verified = crypto.verify('sha256', Buffer.from(signingInput, 'ascii'), pubKey, signature);
      } else if (alg === 'ES256') {
        verified = crypto.verify('sha256', Buffer.from(signingInput, 'ascii'), { key: pubKey, dsaEncoding: 'ieee-p1363' }, signature);
      } else {
        return { ok: false, error: 'UNSUPPORTED_JWT_ALG', detail: `不支持的 JWT 算法：${alg}` };
      }
      if (!verified) {
        return { ok: false, error: 'ID_TOKEN_SIGNATURE_INVALID', detail: 'id_token 签名校验失败。' };
      }
    } catch (err) {
      return { ok: false, error: 'ID_TOKEN_VERIFY_ERROR', detail: `id_token 验签异常：${(err && err.message) || String(err)}` };
    }
  }

  return {
    ok: true,
    claims: {
      sub: typeof payload.sub === 'string' ? payload.sub : null,
      email: typeof payload.email === 'string' ? payload.email : null,
      name: typeof payload.name === 'string' ? payload.name : null,
      iss: payload.iss || null,
      aud: payload.aud || null,
      exp: payload.exp || 0,
    },
  };
}

/**
 * 用授权码换取令牌（无 client_secret，严格使用签发的 issuedClientId）。
 */
async function exchangeAuthorizationCode({
  tokenEndpoint = DEFAULT_TOKEN_ENDPOINT,
  issuedClientId,
  code,
  codeVerifier,
  redirectUri,
  resource = DEFAULT_RESOURCE,
  fetchFn = fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
} = {}) {
  if (!issuedClientId || issuedClientId === DYNAMIC_CLIENT_ID) {
    return { ok: false, error: 'INVALID_CLIENT_ID', detail: '换取令牌必须使用签发的 client_id，不能使用 dynamic_agent_client。' };
  }
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: issuedClientId,
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    resource,
  });

  const res = await fetchJsonWithTimeout(
    tokenEndpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    },
    { fetchFn, timeoutMs, secrets: [code, codeVerifier] }
  );

  if (!res.ok || !res.json || typeof res.json.access_token !== 'string') {
    const errMsg = (res.json && (res.json.error_description || res.json.error)) || res.detail || res.rawText || `令牌交换失败（HTTP ${res.status}）`;
    return { ok: false, error: 'TOKEN_EXCHANGE_FAILED', status: res.status, detail: redactAuthSecrets(errMsg, [code, codeVerifier]) };
  }

  return {
    ok: true,
    accessToken: res.json.access_token,
    refreshToken: typeof res.json.refresh_token === 'string' ? res.json.refresh_token : '',
    idToken: typeof res.json.id_token === 'string' ? res.json.id_token : '',
    tokenType: res.json.token_type || 'Bearer',
    expiresIn: Number(res.json.expires_in) > 0 ? Number(res.json.expires_in) : DEFAULT_ACCESS_TTL_SEC,
    refreshExpiresIn: Number(res.json.refresh_token_expires_in) > 0 ? Number(res.json.refresh_token_expires_in) : DEFAULT_REFRESH_TTL_SEC,
    scope: typeof res.json.scope === 'string' ? res.json.scope : '',
  };
}

/**
 * 使用 refresh_token 自动续期（官方要求：省略 scope 以保留原授权、严禁用 dynamic_agent_client）。
 */
async function refreshAccessToken({
  tokenEndpoint = DEFAULT_TOKEN_ENDPOINT,
  issuedClientId,
  refreshToken,
  resource = DEFAULT_RESOURCE,
  fetchFn = fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
} = {}) {
  if (!issuedClientId || issuedClientId === DYNAMIC_CLIENT_ID) {
    return { ok: false, error: 'INVALID_CLIENT_ID', detail: '续期必须使用签发的 client_id。' };
  }
  if (!refreshToken) {
    return { ok: false, error: 'NO_REFRESH_TOKEN', detail: '缺少 refresh_token，请重新登录 ChatGPT。' };
  }

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: issuedClientId,
    refresh_token: refreshToken,
    resource,
  });

  const res = await fetchJsonWithTimeout(
    tokenEndpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    },
    { fetchFn, timeoutMs, secrets: [refreshToken] }
  );

  if (!res.ok || !res.json || typeof res.json.access_token !== 'string') {
    const oauthErr = res.json && res.json.error;
    const isExpired = oauthErr === 'invalid_grant' || res.status === 400 || res.status === 401;
    const errMsg = (res.json && (res.json.error_description || res.json.error)) || res.detail || res.rawText || `刷新令牌失败（HTTP ${res.status}）`;
    return {
      ok: false,
      error: isExpired ? 'REFRESH_EXPIRED' : 'TOKEN_REFRESH_FAILED',
      status: res.status,
      detail: redactAuthSecrets(errMsg, [refreshToken]),
    };
  }

  return {
    ok: true,
    accessToken: res.json.access_token,
    refreshToken: typeof res.json.refresh_token === 'string' && res.json.refresh_token ? res.json.refresh_token : refreshToken,
    idToken: typeof res.json.id_token === 'string' ? res.json.id_token : '',
    expiresIn: Number(res.json.expires_in) > 0 ? Number(res.json.expires_in) : DEFAULT_ACCESS_TTL_SEC,
    refreshExpiresIn: Number(res.json.refresh_token_expires_in) > 0 ? Number(res.json.refresh_token_expires_in) : DEFAULT_REFRESH_TTL_SEC,
    scope: typeof res.json.scope === 'string' ? res.json.scope : '',
  };
}

/**
 * 登出时吊销 refresh_token 会话（官方规范：空 HTTP 200 即成功）。
 */
async function revokeRefreshToken({
  revocationEndpoint = DEFAULT_REVOCATION_ENDPOINT,
  issuedClientId,
  refreshToken,
  fetchFn = fetch,
  timeoutMs = 15000,
} = {}) {
  if (!refreshToken || !issuedClientId) return { ok: true, revoked: false };
  const form = new URLSearchParams({
    token: refreshToken,
    token_type_hint: 'refresh_token',
    client_id: issuedClientId,
  });
  const res = await fetchJsonWithTimeout(
    revocationEndpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    },
    { fetchFn, timeoutMs, secrets: [refreshToken] }
  );
  return {
    ok: res.status === 200 || res.ok,
    revoked: res.status === 200 || res.ok,
    status: res.status,
    detail: res.detail || '',
  };
}

/**
 * 拉取当前 ChatGPT 账号可用的模型清单（GET /v1/models）。
 */
async function fetchChatGptPlanModels(accessToken, { apiBaseUrl = DEFAULT_RESOURCE, fetchFn = fetch, timeoutMs = 20000 } = {}) {
  const url = `${String(apiBaseUrl).replace(/\/+$/, '')}/models`;
  const res = await fetchJsonWithTimeout(
    url,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    },
    { fetchFn, timeoutMs, secrets: [accessToken] }
  );
  if (!res.ok || !res.json) {
    return { ok: false, status: res.status, error: 'MODELS_FETCH_FAILED', detail: res.detail || res.rawText || '获取模型列表失败。' };
  }
  const rawList = Array.isArray(res.json.models)
    ? res.json.models
    : (Array.isArray(res.json.data) ? res.json.data : []);
  const models = rawList
    .filter((m) => m && (m.visibility === undefined || m.visibility === 'list'))
    .map((m) => ({
      slug: m.slug || m.id || '',
      displayName: m.display_name || m.slug || m.id || '',
    }))
    .filter((m) => m.slug);
  return { ok: true, models };
}

/**
 * 使用 ChatGPT 套餐令牌调用公开 Responses API（POST /v1/responses，强制 store: false, stream: true）
 * 消费 SSE 事件流并提取真实服务端回显模型名（observedModel）与输出正文。
 */
async function probeChatGptPlanResponses({
  accessToken,
  model = 'gpt-5-mini',
  prompt = 'Reply with OK in one word.',
  apiBaseUrl = DEFAULT_RESOURCE,
  fetchFn = fetch,
  timeoutMs = 45000,
} = {}) {
  const url = `${String(apiBaseUrl).replace(/\/+$/, '')}/responses`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model,
        input: prompt,
        store: false,
        stream: true,
      }),
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) {
      const raw = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      return {
        ok: false,
        status: res.status,
        error: res.status === 401 || res.status === 403 ? 'AUTH' : 'RESPONSES_FAILED',
        detail: redactAuthSecrets(raw || `Responses API HTTP ${res.status}`, [accessToken]),
      };
    }

    let observedModel = null;
    let outputText = '';
    let buffer = '';
    const decoder = new TextDecoder();

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') return;
      let ev = null;
      try { ev = JSON.parse(dataStr); } catch (_) { return; }
      if (ev && ev.response && typeof ev.response.model === 'string' && ev.response.model.trim()) {
        observedModel = ev.response.model.trim();
      } else if (ev && typeof ev.model === 'string' && ev.model.trim()) {
        observedModel = ev.model.trim();
      }
      if (ev && ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
        outputText += ev.delta;
      } else if (ev && ev.type === 'response.output_text.done' && typeof ev.text === 'string' && !outputText) {
        outputText = ev.text;
      }
    };

    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) processLine(line);
      }
      if (buffer.trim()) processLine(buffer);
    } else if (typeof res.text === 'function') {
      const full = await res.text();
      for (const line of full.split(/\r?\n/)) processLine(line);
    }

    return {
      ok: true,
      observedModel,
      text: outputText.trim(),
    };
  } catch (err) {
    return {
      ok: false,
      error: controller.signal.aborted ? 'TIMEOUT' : 'NETWORK',
      detail: redactAuthSecrets((err && err.message) || String(err), [accessToken]),
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DYNAMIC_CLIENT_ID,
  DEFAULT_AGENT_NAME_HINT,
  DEFAULT_RESOURCE,
  DEFAULT_ISSUER,
  DEFAULT_DISCOVERY_URL,
  DEFAULT_AUTHORIZATION_ENDPOINT,
  DEFAULT_TOKEN_ENDPOINT,
  DEFAULT_REVOCATION_ENDPOINT,
  DEFAULT_JWKS_URI,
  IDENTITY_SCOPES,
  PLAN_USAGE_SCOPES,
  FULL_SCOPES,
  DEFAULT_ACCESS_TTL_SEC,
  DEFAULT_REFRESH_TTL_SEC,
  base64UrlEncode,
  base64UrlDecode,
  generateRandomToken,
  generatePkcePair,
  hasPlanUsageScope,
  defaultEndpoints,
  discoverEndpoints,
  buildAuthorizationUrl,
  evaluateCallbackUrl,
  startLoopbackCallbackServer,
  decodeJwtParts,
  verifyIdToken,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeRefreshToken,
  fetchChatGptPlanModels,
  probeChatGptPlanResponses,
};
