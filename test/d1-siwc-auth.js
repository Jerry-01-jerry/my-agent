'use strict';
// D1 用 ChatGPT 登录（SIWC）全流程专项测试：
// 假 OIDC/OAuth + Responses API 服务器（含真 RSA-2048 RS256 签名与 JWKS 验签 + 真实 evaluateCallbackUrl 回环校验），
// 无需外网与端口监听即可在沙箱与宿主稳定自证全流程。
require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const auth = require('../auth');
const {
  createChatGptAuthManager,
  createChatGptAuthIpcHandlers,
  CHATGPT_AUTH_UI_COPY,
  siwc,
} = auth;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-d1-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    });
}

function signRs256Jwt(payload, privateKey, kid = 'test-key-1') {
  const headerB64 = siwc.base64UrlEncode(Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })));
  const payloadB64 = siwc.base64UrlEncode(Buffer.from(JSON.stringify(payload)));
  const input = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign('sha256', Buffer.from(input, 'ascii'), privateKey);
  return `${input}.${siwc.base64UrlEncode(sig)}`;
}

function makeTextResponse(status, body, headers = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(Object.entries(headers)),
    text: async () => raw,
  };
}

function makeSseResponse(lines) {
  const encoder = new TextEncoder();
  async function* gen() {
    for (const line of lines) yield encoder.encode(line);
  }
  return {
    ok: true,
    status: 200,
    headers: new Map([['content-type', 'text/event-stream; charset=utf-8']]),
    body: gen(),
  };
}

// 假 OpenAI SIWC OIDC/OAuth + Responses API 服务器（进程内路由器 + 真实 127.0.0.1 回环回调校验器）
function createMockOpenAiHarness() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', use: 'sig', alg: 'RS256' };
  const baseUrl = 'https://auth.mock.openai.local';
  const apiBase = 'https://api.mock.openai.local/v1';

  const issuedCodes = new Map();
  const activeRefreshTokens = new Map();
  const loopbackListeners = new Map();
  const stats = {
    authorizeCalls: [],
    tokenExchanges: 0,
    tokenRefreshes: 0,
    revocations: 0,
    responsesRequests: [],
  };
  let seq = 0;
  let portSeq = 45100;

  async function startInMemoryLoopback({
    callbackPath = '/auth/callback',
    expectedState,
    expectedClientId = null,
    isNewRegistration = true,
  } = {}) {
    const port = ++portSeq;
    const redirectUri = `http://127.0.0.1:${port}${callbackPath}`;
    let resolveCb;
    const promise = new Promise((r) => { resolveCb = r; });

    loopbackListeners.set(redirectUri, (fullCallbackUrl) => {
      const evaluated = siwc.evaluateCallbackUrl(fullCallbackUrl, {
        callbackPath,
        expectedState,
        expectedClientId,
        isNewRegistration,
      });
      resolveCb(evaluated);
      return makeTextResponse(evaluated.statusCode || 200, evaluated.htmlTitle || 'OK');
    });

    return {
      port,
      redirectUri,
      waitForCallback: () => promise,
      close: async () => { loopbackListeners.delete(redirectUri); },
    };
  }

  async function fetchFn(url, init = {}) {
    const u = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();

    if (u.hostname === '127.0.0.1') {
      const originPath = `${u.origin}${u.pathname}`;
      const handler = loopbackListeners.get(originPath);
      if (!handler) return makeTextResponse(404, 'No loopback listener');
      return handler(u.toString());
    }

    if (method === 'GET' && u.href === `${baseUrl}/.well-known/openid-configuration`) {
      return makeTextResponse(200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/api/accounts/authorize`,
        token_endpoint: `${baseUrl}/api/accounts/oauth/token`,
        revocation_endpoint: `${baseUrl}/api/accounts/oauth/revoke`,
        jwks_uri: `${baseUrl}/.well-known/jwks.json`,
      });
    }

    if (method === 'GET' && u.href === `${baseUrl}/.well-known/jwks.json`) {
      return makeTextResponse(200, { keys: [publicJwk] });
    }

    if (method === 'GET' && u.origin === baseUrl && u.pathname === '/api/accounts/authorize') {
      const params = Object.fromEntries(u.searchParams.entries());
      stats.authorizeCalls.push(params);
      const isDynamic = params.client_id === siwc.DYNAMIC_CLIENT_ID;
      const issuedClientId = isDynamic ? `oaiapp_mock_${++seq}` : params.client_id;
      const code = `code_${crypto.randomBytes(8).toString('hex')}`;
      issuedCodes.set(code, {
        issuedClientId,
        codeChallenge: params.code_challenge,
        redirectUri: params.redirect_uri,
        nonce: params.nonce,
        scope: params.scope,
      });

      const cb = new URL(params.redirect_uri);
      cb.searchParams.set('code', code);
      cb.searchParams.set('state', params.state);
      cb.searchParams.set('scope', params.scope);
      if (isDynamic) cb.searchParams.set('client_id', issuedClientId);
      return makeTextResponse(200, { callbackUrl: cb.toString(), issuedClientId });
    }

    if (method === 'POST' && u.href === `${baseUrl}/api/accounts/oauth/token`) {
      const form = new URLSearchParams(String(init.body || ''));
      const grantType = form.get('grant_type');

      if (grantType === 'authorization_code') {
        stats.tokenExchanges += 1;
        const code = form.get('code');
        const clientId = form.get('client_id');
        const verifier = form.get('code_verifier');
        const redirectUri = form.get('redirect_uri');
        const rec = issuedCodes.get(code);
        if (!rec || rec.issuedClientId !== clientId || rec.redirectUri !== redirectUri) {
          return makeTextResponse(400, { error: 'invalid_grant', error_description: 'code or client_id mismatch' });
        }
        const challenge = siwc.base64UrlEncode(crypto.createHash('sha256').update(verifier, 'ascii').digest());
        if (challenge !== rec.codeChallenge) {
          return makeTextResponse(400, { error: 'invalid_grant', error_description: 'PKCE verifier mismatch' });
        }
        issuedCodes.delete(code);

        const accessToken = `at_${++seq}_${crypto.randomBytes(6).toString('hex')}`;
        const refreshToken = `rt_${++seq}_${crypto.randomBytes(6).toString('hex')}`;
        activeRefreshTokens.set(refreshToken, { clientId, scope: rec.scope });
        const idToken = signRs256Jwt({
          iss: baseUrl,
          aud: clientId,
          sub: 'user_hnust_001',
          email: 'student@hnust.edu.cn',
          name: 'HNUST Student',
          nonce: rec.nonce,
          exp: Math.floor(Date.now() / 1000) + 3600,
        }, privateKey);

        return makeTextResponse(200, {
          token_type: 'Bearer',
          access_token: accessToken,
          refresh_token: refreshToken,
          id_token: idToken,
          expires_in: 3600,
          refresh_token_expires_in: 30 * 24 * 3600,
          scope: rec.scope,
        });
      }

      if (grantType === 'refresh_token') {
        stats.tokenRefreshes += 1;
        const clientId = form.get('client_id');
        const rt = form.get('refresh_token');
        assert.equal(form.has('scope'), false, 'refresh_token 请求必须省略 scope');
        const rec = activeRefreshTokens.get(rt);
        if (!rec || rec.clientId !== clientId) {
          return makeTextResponse(400, { error: 'invalid_grant', error_description: 'refresh token invalid' });
        }
        activeRefreshTokens.delete(rt);
        const nextRt = `rt_${++seq}_${crypto.randomBytes(6).toString('hex')}`;
        activeRefreshTokens.set(nextRt, rec);

        return makeTextResponse(200, {
          token_type: 'Bearer',
          access_token: `at_${++seq}_${crypto.randomBytes(6).toString('hex')}`,
          refresh_token: nextRt,
          expires_in: 3600,
          refresh_token_expires_in: 30 * 24 * 3600,
        });
      }
      return makeTextResponse(400, { error: 'unsupported_grant_type' });
    }

    if (method === 'POST' && u.href === `${baseUrl}/api/accounts/oauth/revoke`) {
      stats.revocations += 1;
      const form = new URLSearchParams(String(init.body || ''));
      activeRefreshTokens.delete(form.get('token'));
      return makeTextResponse(200, '');
    }

    if (method === 'GET' && u.href === `${apiBase}/models`) {
      return makeTextResponse(200, {
        models: [
          { slug: 'gpt-5-mini', display_name: 'GPT-5 mini', visibility: 'list' },
          { slug: 'gpt-5', display_name: 'GPT-5', visibility: 'list' },
        ],
      });
    }

    if (method === 'POST' && u.href === `${apiBase}/responses`) {
      const parsed = JSON.parse(String(init.body || '{}'));
      stats.responsesRequests.push({ auth: init.headers && init.headers.Authorization, body: parsed });
      return makeSseResponse([
        `data: ${JSON.stringify({ type: 'response.created', response: { model: 'gpt-5-mini-2026-08-01' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'OK' })}\n\n`,
        'data: [DONE]\n\n',
      ]);
    }

    return makeTextResponse(404, 'Not Found');
  }

  return {
    baseUrl,
    apiBase,
    stats,
    fetchFn,
    startInMemoryLoopback,
  };
}

const tests = [
  {
    name: '1. 本机 ext_agent_host_id 生成持久化、0600 权限落盘与 Electron safeStorage 加密切换口',
    fn: async () => {
      await withTempDir(async (dir) => {
        const authFile = path.join(dir, 'chatgpt-siwc.json');
        const m1 = createChatGptAuthManager({ filePath: authFile });
        const hostId1 = m1.getHostId();
        assert.ok(hostId1.startsWith('urn:uuid:'));
        const mode = fs.statSync(authFile).mode & 0o777;
        assert.equal(mode, 0o600, `令牌文件权限应为 0600，实际 ${mode.toString(8)}`);

        const m2 = createChatGptAuthManager({ filePath: authFile });
        assert.equal(m2.getHostId(), hostId1);

        const mockSafeStorage = {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(`ENC:${s}`, 'utf8'),
          decryptString: (buf) => Buffer.from(buf).toString('utf8').replace(/^ENC:/, ''),
        };
        const info = m2.enableSafeStorage(mockSafeStorage, path.join(dir, 'chatgpt-enc.json'));
        assert.equal(info.backend, 'electron-safeStorage');
        assert.equal(info.encrypted, true);
      });
    },
  },
  {
    name: '2. 假服务器全流程：dynamic_agent_client + PKCE + 127.0.0.1 回调 + RS256 验签 + 自动续期防竞态 + Responses 探测 + 吊销重登',
    fn: async () => {
      await withTempDir(async (dir) => {
        const mock = createMockOpenAiHarness();
        let nowMs = Date.now();
        const authFile = path.join(dir, 'chatgpt-siwc.json');
        const manager = createChatGptAuthManager({
          filePath: authFile,
          discoveryUrl: `${mock.baseUrl}/.well-known/openid-configuration`,
          endpointOverrides: { apiBaseUrl: mock.apiBase },
          fetchFn: mock.fetchFn,
          startCallbackServer: mock.startInMemoryLoopback,
          clock: () => nowMs,
          openBrowser: async (authUrl) => {
            const r = await mock.fetchFn(authUrl);
            const data = JSON.parse(await r.text());
            const cbRes = await mock.fetchFn(data.callbackUrl);
            assert.equal(cbRes.status, 200);
          },
        });

        const sign1 = await manager.signIn();
        assert.equal(sign1.ok, true, sign1.detail);
        assert.equal(sign1.isNewRegistration, true);
        assert.equal(sign1.planUsageEnabled, true);
        assert.ok(sign1.account.issuedClientId.startsWith('oaiapp_mock_'));
        assert.notEqual(sign1.account.issuedClientId, siwc.DYNAMIC_CLIENT_ID);
        assert.equal(sign1.account.email, 'student@hnust.edu.cn');

        const firstAuth = mock.stats.authorizeCalls[0];
        assert.equal(firstAuth.client_id, siwc.DYNAMIC_CLIENT_ID);
        assert.equal(firstAuth.agent_name_hint, 'my-agent');
        assert.equal(firstAuth.ext_agent_host_id, manager.getHostId());
        assert.equal(firstAuth.code_challenge_method, 'S256');
        assert.ok(firstAuth.redirect_uri.startsWith('http://127.0.0.1:'));
        assert.ok(firstAuth.scope.includes('chatgpt.tokens.use.direct'));
        assert.ok(firstAuth.scope.includes('offline_access'));

        const tok1 = await manager.getChatGptPlanToken();
        assert.equal(tok1.ok, true, tok1.detail);
        assert.equal(tok1.refreshed, false);
        assert.equal(mock.stats.tokenRefreshes, 0);

        const models = await manager.fetchModels();
        assert.equal(models.ok, true);
        assert.equal(models.models[0].slug, 'gpt-5-mini');
        const probe = await manager.probeResponses({ model: 'gpt-5-mini' });
        assert.equal(probe.ok, true, probe.detail);
        assert.equal(probe.observedModel, 'gpt-5-mini-2026-08-01');
        assert.equal(probe.text, 'OK');
        assert.equal(mock.stats.responsesRequests[0].body.store, false);
        assert.equal(mock.stats.responsesRequests[0].body.stream, true);

        // 推进时钟 56 分钟（距 1 小时过期不足 5 分钟），并发 3 次调用只发 1 次刷新请求
        nowMs += 56 * 60 * 1000;
        const [rA, rB, rC] = await Promise.all([
          manager.getChatGptPlanToken(),
          manager.getChatGptPlanToken(),
          manager.getChatGptPlanToken(),
        ]);
        assert.equal(rA.ok, true);
        assert.equal(rB.ok, true);
        assert.equal(rC.ok, true);
        assert.equal(rA.accessToken, rB.accessToken);
        assert.equal(rB.accessToken, rC.accessToken);
        assert.notEqual(rA.accessToken, tok1.accessToken);
        assert.equal(mock.stats.tokenRefreshes, 1, '并发刷新必须串行合并为 1 次');

        // 登出：调用吊销端点，清除令牌但保留 issuedClientId 与 ext_agent_host_id
        const outRes = await manager.signOut();
        assert.equal(outRes.ok, true);
        assert.equal(outRes.revoked, true);
        assert.equal(mock.stats.revocations, 1);
        assert.equal(manager.getStatus().signedIn, false);
        assert.equal(manager.getStatus().activeAccount.issuedClientId, sign1.account.issuedClientId);

        // 同一账号重登：自动复用 issuedClientId，且省略 agent_name_hint
        const sign2 = await manager.signIn({ accountId: sign1.account.accountId });
        assert.equal(sign2.ok, true, sign2.detail);
        assert.equal(sign2.isNewRegistration, false);
        const secondAuth = mock.stats.authorizeCalls[1];
        assert.equal(secondAuth.client_id, sign1.account.issuedClientId);
        assert.equal(secondAuth.agent_name_hint, undefined, '重新授权必须省略 agent_name_hint');
        assert.equal(secondAuth.ext_agent_host_id, manager.getHostId());
      });
    },
  },
  {
    name: '3. 安全边界：state 不匹配、access_denied、缺少签发 client_id 与 30 天 refresh 过期均被拦截',
    fn: async () => {
      await withTempDir(async (dir) => {
        const mock = createMockOpenAiHarness();
        let nowMs = Date.now();

        const mBadState = createChatGptAuthManager({
          filePath: path.join(dir, 's1.json'),
          discoveryUrl: `${mock.baseUrl}/.well-known/openid-configuration`,
          fetchFn: mock.fetchFn,
          startCallbackServer: mock.startInMemoryLoopback,
          openBrowser: async (authUrl) => {
            const u = new URL(authUrl);
            const cb = new URL(u.searchParams.get('redirect_uri'));
            cb.searchParams.set('code', 'fake');
            cb.searchParams.set('state', 'wrong-state');
            cb.searchParams.set('client_id', 'oaiapp_1');
            await mock.fetchFn(cb.toString());
          },
        });
        const res1 = await mBadState.signIn();
        assert.equal(res1.ok, false);
        assert.equal(res1.error, 'STATE_MISMATCH');

        const mDenied = createChatGptAuthManager({
          filePath: path.join(dir, 's2.json'),
          discoveryUrl: `${mock.baseUrl}/.well-known/openid-configuration`,
          fetchFn: mock.fetchFn,
          startCallbackServer: mock.startInMemoryLoopback,
          openBrowser: async (authUrl) => {
            const u = new URL(authUrl);
            const cb = new URL(u.searchParams.get('redirect_uri'));
            cb.searchParams.set('state', u.searchParams.get('state'));
            cb.searchParams.set('error', 'access_denied');
            await mock.fetchFn(cb.toString());
          },
        });
        const beforeExchanges = mock.stats.tokenExchanges;
        const res2 = await mDenied.signIn();
        assert.equal(res2.ok, false);
        assert.equal(res2.error, 'ACCESS_DENIED');
        assert.equal(mock.stats.tokenExchanges, beforeExchanges);

        const mNoCid = createChatGptAuthManager({
          filePath: path.join(dir, 's3.json'),
          discoveryUrl: `${mock.baseUrl}/.well-known/openid-configuration`,
          fetchFn: mock.fetchFn,
          startCallbackServer: mock.startInMemoryLoopback,
          openBrowser: async (authUrl) => {
            const u = new URL(authUrl);
            const cb = new URL(u.searchParams.get('redirect_uri'));
            cb.searchParams.set('state', u.searchParams.get('state'));
            cb.searchParams.set('code', 'abc');
            cb.searchParams.set('client_id', siwc.DYNAMIC_CLIENT_ID);
            await mock.fetchFn(cb.toString());
          },
        });
        const res3 = await mNoCid.signIn();
        assert.equal(res3.ok, false);
        assert.equal(res3.error, 'MISSING_ISSUED_CLIENT_ID');

        const mExp = createChatGptAuthManager({
          filePath: path.join(dir, 's4.json'),
          discoveryUrl: `${mock.baseUrl}/.well-known/openid-configuration`,
          fetchFn: mock.fetchFn,
          startCallbackServer: mock.startInMemoryLoopback,
          clock: () => nowMs,
          openBrowser: async (authUrl) => {
            const r = await mock.fetchFn(authUrl);
            const data = JSON.parse(await r.text());
            await mock.fetchFn(data.callbackUrl);
          },
        });
        const okSign = await mExp.signIn();
        assert.equal(okSign.ok, true);
        nowMs += 31 * 24 * 3600 * 1000;
        const expiredRes = await mExp.getChatGptPlanToken();
        assert.equal(expiredRes.ok, false);
        assert.equal(expiredRes.error, 'REFRESH_EXPIRED');
      });
    },
  },
  {
    name: '4. IPC 处理器映射与界面文案规范（Plus/Pro + Codex 额度）',
    fn: async () => {
      await withTempDir(async (dir) => {
        const manager = createChatGptAuthManager({ filePath: path.join(dir, 'ipc.json') });
        const handlers = createChatGptAuthIpcHandlers(manager);
        for (const ch of [
          'auth:chatgpt:status',
          'auth:chatgpt:sign-in',
          'auth:chatgpt:sign-out',
          'auth:chatgpt:switch-account',
          'auth:chatgpt:models',
        ]) {
          assert.equal(typeof handlers[ch], 'function', `缺少 IPC handler: ${ch}`);
        }
        const status = await handlers['auth:chatgpt:status']();
        assert.equal(status.signedIn, false);
        assert.ok(CHATGPT_AUTH_UI_COPY.eligibilityNotice.includes('Plus'));
        assert.ok(CHATGPT_AUTH_UI_COPY.eligibilityNotice.includes('Pro'));
        assert.ok(CHATGPT_AUTH_UI_COPY.eligibilityNotice.includes('Codex'));
      });
    },
  },
  {
    name: '5. 复用 B2（providers/secret-store.js）safeStorage 加密落盘，磁盘零明文令牌',
    fn: async () => {
      await withTempDir(async (dir) => {
        const { createSecretStore } = require('../providers/secret-store');
        const mock = createMockOpenAiHarness();
        const storePath = path.join(dir, 'secrets.enc.json');
        const mockSafeStorage = {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(`B2ENC:${Buffer.from(s, 'utf8').toString('base64')}`, 'utf8'),
          decryptString: (buf) => {
            const raw = Buffer.from(buf).toString('utf8');
            assert.ok(raw.startsWith('B2ENC:'));
            return Buffer.from(raw.slice('B2ENC:'.length), 'base64').toString('utf8');
          },
        };
        const secretStore = createSecretStore({ storePath, safeStorageImpl: mockSafeStorage });
        const manager = createChatGptAuthManager({
          secretStore,
          discoveryUrl: `${mock.baseUrl}/.well-known/openid-configuration`,
          endpointOverrides: { apiBaseUrl: mock.apiBase },
          fetchFn: mock.fetchFn,
          startCallbackServer: mock.startInMemoryLoopback,
          openBrowser: async (authUrl) => {
            const r = await mock.fetchFn(authUrl);
            const data = JSON.parse(await r.text());
            await mock.fetchFn(data.callbackUrl);
          },
        });

        const signRes = await manager.signIn();
        assert.equal(signRes.ok, true, signRes.detail);
        const status = manager.getStatus();
        assert.equal(status.storage.backend, 'b2-secret-store:safeStorage');
        assert.equal(status.storage.encrypted, true);

        const rawDisk = fs.readFileSync(storePath, 'utf8');
        assert.equal(rawDisk.includes('student@hnust.edu.cn'), false, 'safeStorage 落盘文件不应出现明文账号信息');
        assert.equal(rawDisk.includes('at_'), false, 'safeStorage 落盘文件不应出现明文 access_token');

        const tok = await manager.getChatGptPlanToken();
        assert.equal(tok.ok, true, tok.detail);
        assert.ok(tok.accessToken.startsWith('at_'));
      });
    },
  },
];

async function runAll() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL: ${t.name}`);
      console.error(err && err.stack ? err.stack : err);
    }
  }
  console.log(`${passed} passed, ${failed} failed`);
  return { passed, failed };
}

if (require.main === module) {
  runAll().then(({ failed }) => {
    process.exitCode = failed > 0 ? 1 : 0;
  });
}

module.exports = { runAll };
