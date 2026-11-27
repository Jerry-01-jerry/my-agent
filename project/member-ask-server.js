'use strict';
// R9-L6aA1：反问载体 A1 —— 宿主进程内 127.0.0.1 短端口 Streamable HTTP MCP 单工具服务。
//
// 安全基线（docs/review-r9-p6m.md §4.4、P6M-P0-2、P6M-P2-3）：
//   1. 只绑定 127.0.0.1 系统分配端口（1024–65535，且不等于 PROXY_PORT），永不绑 0.0.0.0 / ::
//   2. 每写手进程独立 256 位随机 Bearer 令牌，常量时间比较，绑定 (spaceId, bindingEpoch, runId, taskId, attempt, memberId)
//   3. Host 必须精确匹配 127.0.0.1:<port>；请求带 Origin 即拒；只接受 POST + application/json；请求体设上限
//   4. 只实现 initialize / notifications/initialized / tools/list / tools/call / ping；不声明 resources/prompts
//   5. 只列出并只接受 my_agent_ask({ reason, question, to })；同作用域同 JSON-RPC id 重放返回原结果
//   6. /.well-known/* 返回 404；401 不带 WWW-Authenticate 或任何 OAuth 元数据
//   7. 写手回收且孤儿扫描通过前不关闭监听，期间对迟到请求一律拒绝（防端口抢占）

const crypto = require('node:crypto');
const http = require('node:http');

const MCP_SERVER_NAME = 'my_agent';
const ASK_TOOL_NAME = 'my_agent_ask';
const ALLOWED_RPC_METHODS = Object.freeze([
  'initialize',
  'notifications/initialized',
  'tools/list',
  'tools/call',
  'ping',
]);
const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
]);
const FIXED_ASK_RESPONSE_TEXT =
  '问题已提交宿主并进入暂停等待答复；请立即停止修改并等待新尝试恢复，不要在当前进程继续猜答。';
const LIMITS = Object.freeze({ reason: 2048, question: 8192, to: 128 });
const DEFAULT_MAX_BODY_BYTES = 32 * 1024;
const DEFAULT_MAX_CONNECTIONS = 16;
const DEFAULT_MAX_TOTAL_REQUESTS = 128;

const MY_AGENT_ASK_TOOL_SCHEMA = Object.freeze({
  name: ASK_TOOL_NAME,
  description: 'Submit a structured clarification question to the host and pause this writer process until answered.',
  inputSchema: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['reason', 'question'],
    properties: {
      reason: { type: 'string', description: 'Why clarification is needed (<= 2048 UTF-8 bytes).', maxLength: LIMITS.reason },
      question: { type: 'string', description: 'The question to ask (<= 8192 UTF-8 bytes).', maxLength: LIMITS.question },
      to: { type: 'string', description: 'Optional recipient hint (advisory only; host decides routing).', maxLength: LIMITS.to },
    },
  }),
});

function makeError(code, message, extra = {}) {
  const err = new Error(message || code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function constantTimeTokenEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !actual || !expected) {
    return false;
  }
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualDigest = crypto.createHash('sha256').update(actualBuf).digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedBuf).digest();
  const digestEqual = crypto.timingSafeEqual(actualDigest, expectedDigest);
  return digestEqual && actualBuf.length === expectedBuf.length;
}

function validateScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    throw makeError('INVALID_SCOPE', 'askServer scope 必须是对象');
  }
  const { spaceId, bindingEpoch, runId, taskId, attempt, memberId, round = 1 } = scope;
  for (const [k, v] of [['spaceId', spaceId], ['runId', runId], ['taskId', taskId], ['memberId', memberId]]) {
    if (typeof v !== 'string' || !v.trim()) {
      throw makeError('INVALID_SCOPE', `askServer scope.${k} 必填`);
    }
  }
  if (!Number.isSafeInteger(bindingEpoch) || bindingEpoch < 0) {
    throw makeError('INVALID_SCOPE', 'askServer scope.bindingEpoch 必须是非负安全整数');
  }
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw makeError('INVALID_SCOPE', 'askServer scope.attempt 必须是正整数');
  }
  if (!Number.isSafeInteger(round) || round < 1) {
    throw makeError('INVALID_SCOPE', 'askServer scope.round 必须是正整数');
  }
  return Object.freeze({
    spaceId,
    bindingEpoch,
    runId,
    round,
    taskId,
    attempt,
    memberId,
  });
}

function isSafeText(value, limit) {
  return typeof value === 'string'
    && Buffer.byteLength(value, 'utf8') <= limit
    && !/[\uD800-\uDFFF]/u.test(value);
}

function validateQuestionArguments(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'INVALID_QUESTION_ARGS' };
  }
  const keys = Object.keys(args);
  if (keys.length < 2 || keys.length > 3) {
    return { ok: false, error: 'INVALID_QUESTION_ARGS' };
  }
  for (const k of keys) {
    if (!Object.hasOwn(LIMITS, k)) {
      return { ok: false, error: 'INVALID_QUESTION_ARGS' };
    }
  }
  if (!Object.hasOwn(args, 'reason') || !isSafeText(args.reason, LIMITS.reason)) {
    return { ok: false, error: 'INVALID_QUESTION_ARGS' };
  }
  if (!Object.hasOwn(args, 'question') || !isSafeText(args.question, LIMITS.question) || !args.question.trim()) {
    return { ok: false, error: 'INVALID_QUESTION_ARGS' };
  }
  const toVal = Object.hasOwn(args, 'to') ? args.to : '';
  if (!isSafeText(toVal, LIMITS.to)) {
    return { ok: false, error: 'INVALID_QUESTION_ARGS' };
  }
  return {
    ok: true,
    payload: {
      reason: args.reason,
      question: args.question,
      to: toVal,
    },
  };
}

function canonicalPayloadKey(payload) {
  return JSON.stringify({
    question: payload.question,
    reason: payload.reason,
    to: payload.to,
  });
}

function writeJsonResponse(res, statusCode, bodyObj, extraHeaders = {}) {
  const payload = bodyObj === null || bodyObj === undefined ? '' : JSON.stringify(bodyObj);
  const headers = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
    ...extraHeaders,
  };
  if (payload) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
  } else {
    headers['Content-Length'] = 0;
  }
  res.writeHead(statusCode, headers);
  res.end(payload);
}

function readJsonBodyWithLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        try { req.pause(); } catch (_) {}
        reject(makeError('BODY_TOO_LARGE', `请求体超过 ${maxBytes} 字节`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function createMemberAskServer(options = {}) {
  const {
    scope,
    proxyPort = null,
    memberQuestions = null,
    registerQuestion = null,
    onQuestionRegistered = null,
    isScopeActive = null,
    requireOrphanScanBeforeClose = false,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    maxConnections = DEFAULT_MAX_CONNECTIONS,
    maxTotalRequests = DEFAULT_MAX_TOTAL_REQUESTS,
    listenOnce: customListenOnce = null,
  } = options;

  const boundScope = validateScope(scope);
  if (proxyPort !== null && proxyPort !== undefined) {
    const p = Number(proxyPort);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw makeError('INVALID_PORT', `proxyPort 非法: ${proxyPort}`);
    }
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 256 || maxBodyBytes > 1024 * 1024) {
    throw makeError('INVALID_ARGUMENT', 'maxBodyBytes 非法');
  }
  if (!Number.isInteger(maxConnections) || maxConnections < 1) {
    throw makeError('INVALID_ARGUMENT', 'maxConnections 非法');
  }
  if (!Number.isInteger(maxTotalRequests) || maxTotalRequests < 1) {
    throw makeError('INVALID_ARGUMENT', 'maxTotalRequests 非法');
  }

  const questionScope = Object.freeze({
    spaceId: boundScope.spaceId,
    bindingEpoch: boundScope.bindingEpoch,
    runId: boundScope.runId,
    round: boundScope.round,
    taskId: boundScope.taskId,
    attempt: boundScope.attempt,
  });
  const writerActor = Object.freeze({ id: boundScope.memberId, role: 'writer' });

  const registerFn = typeof registerQuestion === 'function'
    ? registerQuestion
    : (memberQuestions && typeof memberQuestions.register === 'function'
        ? (arg) => memberQuestions.register(arg)
        : null);

  const authToken = crypto.randomBytes(32).toString('hex');
  const expectedBearer = `Bearer ${authToken}`;

  const counters = {
    ok: 0,
    auth_failed: 0,
    host_rejected: 0,
    origin_rejected: 0,
    method_rejected: 0,
    http_method_rejected: 0,
    rpc_method_rejected: 0,
    content_type_rejected: 0,
    body_too_large: 0,
    invalid_json: 0,
    tool_rejected: 0,
    late_rejected: 0,
    rate_limited: 0,
    idempotent_replay: 0,
    well_known_404: 0,
    not_found: 0,
  };

  const handshake = {
    initializeCount: 0,
    initializedCount: 0,
    toolsListCount: 0,
    initializeAt: null,
    initializedAt: null,
    toolsListAt: null,
    lastMethodAt: null,
    protocolVersion: null,
  };

  let server = null;
  let boundPort = null;
  let revoked = false;
  let closed = false;
  let orphanScanPassed = !requireOrphanScanBeforeClose;
  let activeConnections = 0;
  let totalRequests = 0;
  const openSockets = new Set();
  const idCache = new Map();
  let callSerial = Promise.resolve();

  const runSerial = (fn) => {
    const p = callSerial.then(fn);
    callSerial = p.catch(() => {});
    return p;
  };

  const isActive = () => {
    if (revoked || closed) return false;
    if (typeof isScopeActive === 'function') {
      try {
        return Boolean(isScopeActive(boundScope));
      } catch (_) {
        return false;
      }
    }
    return true;
  };

  async function handleToolsCall(msg) {
    const id = msg.id;
    if (id === undefined || id === null || (typeof id !== 'string' && !Number.isSafeInteger(id))) {
      return {
        status: 200,
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'INVALID_REQUEST_ID' } },
      };
    }
    const params = msg.params;
    if (!params || typeof params !== 'object' || Array.isArray(params) || params.name !== ASK_TOOL_NAME) {
      counters.tool_rejected += 1;
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'UNKNOWN_TOOL' } },
      };
    }

    const validated = validateQuestionArguments(params.arguments);
    if (!validated.ok) {
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'INVALID_QUESTION' } },
      };
    }
    if (!registerFn) {
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, error: { code: -32000, message: 'MEMBER_QUESTIONS_UNAVAILABLE', data: { code: 'MEMBER_QUESTIONS_UNAVAILABLE' } } },
      };
    }

    const idKey = `${typeof id}:${String(id)}`;
    const payloadKey = canonicalPayloadKey(validated.payload);

    return runSerial(async () => {
      if (!isActive()) {
        counters.late_rejected += 1;
        return {
          status: 410,
          body: { error: 'SCOPE_EXPIRED_OR_REVOKED' },
        };
      }
      if (idCache.has(idKey)) {
        const cached = idCache.get(idKey);
        if (cached.payloadKey !== payloadKey) {
          return {
            status: 200,
            body: {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'IDEMPOTENCY_CONFLICT', data: { code: 'IDEMPOTENCY_CONFLICT' } },
            },
          };
        }
        counters.idempotent_replay += 1;
        counters.ok += 1;
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: cached.result },
        };
      }

      const requestId = `mq:${sha256Hex(`${boundScope.runId}\0${boundScope.taskId}\0${boundScope.attempt}\0${idKey}`).slice(0, 32)}`;
      try {
        const summary = await registerFn({
          scope: questionScope,
          writer: writerActor,
          requestId,
          payload: validated.payload,
        });
        const result = {
          content: [{ type: 'text', text: FIXED_ASK_RESPONSE_TEXT }],
          isError: false,
        };
        idCache.set(idKey, { payloadKey, result, summary });
        counters.ok += 1;
        if (typeof onQuestionRegistered === 'function') {
          try {
            await onQuestionRegistered({ scope: boundScope, summary, requestId });
          } catch (_) {}
        }
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result },
        };
      } catch (err) {
        const errCode = (err && typeof err.code === 'string' && err.code) || 'REGISTER_FAILED';
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32000,
              message: errCode,
              data: { code: errCode },
            },
          },
        };
      }
    });
  }

  async function handleRequest(req, res) {
    totalRequests += 1;
    if (totalRequests > maxTotalRequests) {
      counters.rate_limited += 1;
      writeJsonResponse(res, 429, { error: 'RATE_LIMITED' });
      return;
    }

    const expectedHost = `127.0.0.1:${boundPort}`;
    if (typeof req.headers.host !== 'string' || req.headers.host !== expectedHost) {
      counters.host_rejected += 1;
      writeJsonResponse(res, 403, { error: 'HOST_REJECTED' });
      return;
    }

    if (req.headers.origin !== undefined) {
      counters.origin_rejected += 1;
      writeJsonResponse(res, 403, { error: 'ORIGIN_REJECTED' });
      return;
    }

    const rawUrl = String(req.url || '');
    const pathname = rawUrl.split('?')[0];
    if (pathname === '/.well-known' || pathname.startsWith('/.well-known/')) {
      counters.well_known_404 += 1;
      writeJsonResponse(res, 404, { error: 'NOT_FOUND' });
      return;
    }
    if (pathname !== '/mcp') {
      counters.not_found += 1;
      writeJsonResponse(res, 404, { error: 'NOT_FOUND' });
      return;
    }

    if (req.method !== 'POST') {
      counters.method_rejected += 1;
      counters.http_method_rejected += 1;
      writeJsonResponse(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'POST' });
      return;
    }

    const ctRaw = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
    const mediaType = ctRaw.split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      counters.content_type_rejected += 1;
      writeJsonResponse(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }

    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    if (!constantTimeTokenEqual(authHeader, expectedBearer)) {
      counters.auth_failed += 1;
      // P6M §4.3 U1：401 响应不得带 WWW-Authenticate 或 OAuth 元数据
      writeJsonResponse(res, 401, { error: 'UNAUTHORIZED' });
      return;
    }

    if (!isActive()) {
      counters.late_rejected += 1;
      writeJsonResponse(res, 410, { error: 'SCOPE_EXPIRED_OR_REVOKED' });
      return;
    }

    let rawBody;
    try {
      rawBody = await readJsonBodyWithLimit(req, maxBodyBytes);
    } catch (err) {
      if (err && err.code === 'BODY_TOO_LARGE') {
        counters.body_too_large += 1;
        res.once('finish', () => { try { req.destroy(); } catch (_) {} });
        writeJsonResponse(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      counters.invalid_json += 1;
      writeJsonResponse(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'INVALID_BODY' } });
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawBody);
    } catch (_) {
      counters.invalid_json += 1;
      writeJsonResponse(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'PARSE_ERROR' } });
      return;
    }

    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      counters.invalid_json += 1;
      writeJsonResponse(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'INVALID_REQUEST' } });
      return;
    }

    const method = msg.method;
    if (!ALLOWED_RPC_METHODS.includes(method)) {
      counters.method_rejected += 1;
      counters.rpc_method_rejected += 1;
      writeJsonResponse(res, 200, {
        jsonrpc: '2.0',
        id: msg.id === undefined ? null : msg.id,
        error: { code: -32601, message: 'Method not found' },
      });
      return;
    }

    if (method === 'initialize') {
      const nowMs = Date.now();
      handshake.initializeCount += 1;
      if (handshake.initializeAt === null) handshake.initializeAt = nowMs;
      handshake.lastMethodAt = nowMs;
      const reqVer = msg.params && typeof msg.params.protocolVersion === 'string' ? msg.params.protocolVersion : null;
      const protocolVersion = reqVer && SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(reqVer)
        ? reqVer
        : '2025-03-26';
      handshake.protocolVersion = protocolVersion;
      counters.ok += 1;
      writeJsonResponse(res, 200, {
        jsonrpc: '2.0',
        id: msg.id === undefined ? null : msg.id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: '1.0.0',
          },
        },
      });
      return;
    }

    if (method === 'notifications/initialized') {
      const nowMs = Date.now();
      handshake.initializedCount += 1;
      if (handshake.initializedAt === null) handshake.initializedAt = nowMs;
      handshake.lastMethodAt = nowMs;
      counters.ok += 1;
      writeJsonResponse(res, 202, null);
      return;
    }

    if (method === 'ping') {
      counters.ok += 1;
      writeJsonResponse(res, 200, {
        jsonrpc: '2.0',
        id: msg.id === undefined ? null : msg.id,
        result: {},
      });
      return;
    }

    if (method === 'tools/list') {
      const nowMs = Date.now();
      handshake.toolsListCount += 1;
      if (handshake.toolsListAt === null) handshake.toolsListAt = nowMs;
      handshake.lastMethodAt = nowMs;
      counters.ok += 1;
      writeJsonResponse(res, 200, {
        jsonrpc: '2.0',
        id: msg.id === undefined ? null : msg.id,
        result: {
          tools: [MY_AGENT_ASK_TOOL_SCHEMA],
        },
      });
      return;
    }

    // tools/call
    const out = await handleToolsCall(msg);
    writeJsonResponse(res, out.status, out.body);
  }

  function listenOnce() {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch(() => {
          try {
            if (!res.headersSent) writeJsonResponse(res, 500, { error: 'INTERNAL_ERROR' });
            else res.end();
          } catch (_) {}
        });
      });
      srv.keepAliveTimeout = 1000;
      srv.headersTimeout = 5000;
      srv.requestTimeout = 10000;
      srv.on('connection', (sock) => {
        activeConnections += 1;
        if (activeConnections > maxConnections) {
          counters.rate_limited += 1;
          activeConnections -= 1;
          try {
            sock.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          } catch (_) {
            try { sock.destroy(); } catch (_) {}
          }
          return;
        }
        openSockets.add(sock);
        sock.once('close', () => {
          openSockets.delete(sock);
          activeConnections = Math.max(0, activeConnections - 1);
        });
      });
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        resolve({ srv, port });
      });
    });
  }

  async function listen() {
    if (closed) throw makeError('SERVER_CLOSED', 'askServer 已关闭');
    if (server && boundPort) {
      return { host: '127.0.0.1', port: boundPort, url: `http://127.0.0.1:${boundPort}/mcp` };
    }
    const rejectPort = proxyPort !== null && proxyPort !== undefined ? Number(proxyPort) : null;
    const listenFn = typeof customListenOnce === 'function' ? customListenOnce : listenOnce;
    for (let i = 0; i < 6; i += 1) {
      const { srv, port } = await listenFn();
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || (rejectPort !== null && port === rejectPort)) {
        await new Promise((r) => srv.close(r));
        continue;
      }
      server = srv;
      boundPort = port;
      return { host: '127.0.0.1', port: boundPort, url: `http://127.0.0.1:${boundPort}/mcp` };
    }
    throw makeError('ASK_SERVER_PORT_COLLISION', '无法分配满足约束的 MCP 短端口');
  }

  function revoke() {
    revoked = true;
  }

  function markOrphanScanPassed() {
    orphanScanPassed = true;
  }

  async function close({ force = false } = {}) {
    if (closed) return { closed: true, port: boundPort };
    revoked = true;
    if (requireOrphanScanBeforeClose && !orphanScanPassed && !force) {
      throw makeError('ORPHANS_REMAINING', '孤儿扫描通过前禁止关闭 MCP 监听端口');
    }
    closed = true;
    for (const sock of openSockets) {
      try { sock.destroy(); } catch (_) {}
    }
    openSockets.clear();
    if (server) {
      const srv = server;
      server = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
    return { closed: true, port: boundPort };
  }

  function getAuthToken() {
    return authToken;
  }

  function buildAcpMcpServerConfig() {
    if (!boundPort) throw makeError('ASK_SERVER_NOT_LISTENING', '必须先 listen() 再构造 MCP 配置');
    return {
      type: 'http',
      name: MCP_SERVER_NAME,
      url: `http://127.0.0.1:${boundPort}/mcp`,
      headers: [{ name: 'Authorization', value: expectedBearer }],
    };
  }

  function getCounters() {
    return { ...counters };
  }

  function getHandshakeState() {
    return {
      ...handshake,
      handshakeCompleted: handshake.initializeCount > 0 && handshake.toolsListCount > 0,
    };
  }

  return {
    get port() { return boundPort; },
    get url() { return boundPort ? `http://127.0.0.1:${boundPort}/mcp` : null; },
    get revoked() { return revoked; },
    get closed() { return closed; },
    get boundScope() { return boundScope; },
    listen,
    revoke,
    markOrphanScanPassed,
    close,
    getAuthToken,
    buildAcpMcpServerConfig,
    getCounters,
    getHandshakeState,
  };
}

module.exports = {
  MCP_SERVER_NAME,
  ASK_TOOL_NAME,
  ALLOWED_RPC_METHODS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  FIXED_ASK_RESPONSE_TEXT,
  LIMITS,
  DEFAULT_MAX_BODY_BYTES,
  constantTimeTokenEqual,
  createMemberAskServer,
};
