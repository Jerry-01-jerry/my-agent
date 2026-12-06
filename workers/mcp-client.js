'use strict';
// B1：用户级 MCP 客户端与配置管理（支持 stdio 与 http 两种传输，配置存项目外用户目录）
//
// 安全不变量：
// ① 配置文件存放在项目目录外（userData/mcp-servers.json 或 ~/.my-agent/mcp-servers.json），权限 0700/0600；
// ② stdio 子进程采用最小白名单环境（PATH/HOME/TMPDIR/LANG/NODE_ENV）+ 显式 server.env，绝不继承宿主 API key；
// ③ http 传输拒绝重定向（redirect: 'error'），公网只认 http/https，凭据请求头在 UI 列表与报错里自动脱敏；
// ④ MCP 工具返回值统一标 untrustedExternalTool: true 并限长，单个 MCP 服务器故障不影响内置写手主流程。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { sanitizeErrorDetail } = require('../providers/chat-completions');
const { killCliProcGroup } = require('./cli-review-common');

const MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_CONNECT_TIMEOUT_MS = 12000;
const DEFAULT_CALL_TIMEOUT_MS = 30000;
const MAX_MCP_RESULT_CHARS = 12000;
const MAX_MCP_SERVERS = 32;
const MAX_TOOLS_PER_SERVER = 128;

const SAFE_CHILD_ENV_KEYS = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'NODE_ENV',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

const SENSITIVE_KEY_RE = /(?:key|token|secret|password|passwd|auth|cookie|bearer|credential)/i;

function maskSecretValue(val) {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!s) return '';
  if (s.length <= 4) return '****';
  return `••••${s.slice(-4)}`;
}

function resolveDefaultMcpConfigPath() {
  if (typeof process.env.MY_AGENT_MCP_CONFIG === 'string' && process.env.MY_AGENT_MCP_CONFIG.trim()) {
    return path.resolve(process.env.MY_AGENT_MCP_CONFIG.trim());
  }
  try {
    // 仅在 Electron 主进程里尝试 app.getPath('userData')
    if (process.versions && process.versions.electron) {
      const electron = require('electron');
      if (electron && electron.app && typeof electron.app.getPath === 'function') {
        const ud = electron.app.getPath('userData');
        if (typeof ud === 'string' && ud.trim()) {
          return path.join(ud, 'mcp-servers.json');
        }
      }
    }
  } catch (_) {}
  return path.join(os.homedir(), '.my-agent', 'mcp-servers.json');
}

function slugifyServerId(raw, fallback = 'mcp') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return cleaned || fallback;
}

function normalizeStringRecord(obj, label) {
  if (obj === undefined || obj === null) return { ok: true, value: {} };
  if (typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'INVALID_MCP_CONFIG', detail: `${label} 必须是键值对象。` };
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || '').trim();
    if (!key) continue;
    if (typeof v !== 'string') {
      return { ok: false, error: 'INVALID_MCP_CONFIG', detail: `${label}.${key} 必须是字符串。` };
    }
    out[key] = v;
  }
  return { ok: true, value: out };
}

function validateServerSpec(spec, { existingIds = new Set() } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { ok: false, error: 'INVALID_MCP_CONFIG', detail: 'MCP 服务器配置必须是对象。' };
  }
  const transport = String(spec.transport || spec.type || '').trim().toLowerCase();
  if (transport !== 'stdio' && transport !== 'http') {
    return { ok: false, error: 'INVALID_MCP_CONFIG', detail: 'transport 必须是 stdio 或 http。' };
  }
  const name = typeof spec.name === 'string' && spec.name.trim()
    ? spec.name.trim().slice(0, 80)
    : (typeof spec.id === 'string' && spec.id.trim() ? spec.id.trim().slice(0, 80) : '');
  if (!name) {
    return { ok: false, error: 'INVALID_MCP_CONFIG', detail: '缺少服务器名称（name）。' };
  }
  let id = slugifyServerId(spec.id || name, `mcp-${crypto.randomBytes(3).toString('hex')}`);
  if (existingIds.has(id) && !spec.allowOverwrite) {
    let suffix = 2;
    while (existingIds.has(`${id}-${suffix}`) && suffix < 100) suffix += 1;
    id = `${id}-${suffix}`;
  }

  const enabled = spec.enabled !== false;
  const createdAt = Number.isFinite(spec.createdAt) ? spec.createdAt : Date.now();

  if (transport === 'stdio') {
    const command = typeof spec.command === 'string' ? spec.command.trim() : '';
    if (!command) {
      return { ok: false, error: 'INVALID_MCP_CONFIG', detail: 'stdio MCP 缺少 command。' };
    }
    if (/[\r\n\0]/.test(command)) {
      return { ok: false, error: 'INVALID_MCP_CONFIG', detail: 'stdio command 包含非法控制字符。' };
    }
    const rawArgs = spec.args === undefined ? [] : spec.args;
    if (!Array.isArray(rawArgs) || rawArgs.some((a) => typeof a !== 'string')) {
      return { ok: false, error: 'INVALID_MCP_CONFIG', detail: 'stdio args 必须是字符串数组。' };
    }
    const envRes = normalizeStringRecord(spec.env, 'env');
    if (!envRes.ok) return envRes;
    return {
      ok: true,
      server: {
        id,
        name,
        transport: 'stdio',
        command,
        args: rawArgs.slice(0, 64),
        env: envRes.value,
        enabled,
        createdAt,
      },
    };
  }

  // http transport
  const rawUrl = typeof spec.url === 'string' ? spec.url.trim() : '';
  if (!rawUrl) {
    return { ok: false, error: 'INVALID_MCP_CONFIG', detail: 'http MCP 缺少 url。' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return { ok: false, error: 'INVALID_MCP_CONFIG', detail: `http MCP url 格式非法：${rawUrl}` };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'INVALID_MCP_CONFIG', detail: 'http MCP url 必须使用 http:// 或 https://。' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'INVALID_MCP_CONFIG', detail: 'http MCP url 禁止内嵌用户名或密码，请改用 headers。' };
  }
  const headersRes = normalizeStringRecord(spec.headers, 'headers');
  if (!headersRes.ok) return headersRes;
  return {
    ok: true,
    server: {
      id,
      name,
      transport: 'http',
      url: parsed.href,
      headers: headersRes.value,
      enabled,
      createdAt,
    },
  };
}

function sanitizeServerForUi(server) {
  if (!server || typeof server !== 'object') return null;
  const base = {
    id: server.id,
    name: server.name,
    transport: server.transport,
    enabled: server.enabled !== false,
    createdAt: server.createdAt || null,
  };
  if (server.transport === 'stdio') {
    const maskedEnv = {};
    for (const [k, v] of Object.entries(server.env || {})) {
      maskedEnv[k] = SENSITIVE_KEY_RE.test(k) ? maskSecretValue(v) : v;
    }
    return {
      ...base,
      command: server.command,
      args: Array.isArray(server.args) ? server.args.slice() : [],
      env: maskedEnv,
    };
  }
  const maskedHeaders = {};
  for (const [k, v] of Object.entries(server.headers || {})) {
    maskedHeaders[k] = SENSITIVE_KEY_RE.test(k) ? maskSecretValue(v) : v;
  }
  return {
    ...base,
    url: server.url,
    headers: maskedHeaders,
  };
}

function collectServerSecrets(server) {
  const out = [];
  if (!server || typeof server !== 'object') return out;
  for (const map of [server.env, server.headers]) {
    if (!map || typeof map !== 'object') continue;
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === 'string' && v.trim().length >= 6 && SENSITIVE_KEY_RE.test(k)) {
        out.push(v.trim());
        const bearer = v.trim().replace(/^Bearer\s+/i, '');
        if (bearer.length >= 6) out.push(bearer);
      }
    }
  }
  return [...new Set(out)];
}

function redactWithSecrets(text, secrets = []) {
  let out = sanitizeErrorDetail(String(text || ''));
  for (const s of secrets) {
    if (s && s.length >= 6) out = out.split(s).join('[REDACTED]');
  }
  return out;
}

function loadMcpConfig(configPath = resolveDefaultMcpConfigPath()) {
  try {
    if (!fs.existsSync(configPath)) {
      return { ok: true, configPath, version: 1, servers: [] };
    }
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed && parsed.servers) ? parsed.servers : [];
    const seen = new Set();
    const servers = [];
    for (const item of list.slice(0, MAX_MCP_SERVERS)) {
      const res = validateServerSpec({ ...item, allowOverwrite: false }, { existingIds: seen });
      if (res.ok) {
        seen.add(res.server.id);
        servers.push(res.server);
      }
    }
    return { ok: true, configPath, version: 1, servers };
  } catch (err) {
    return {
      ok: false,
      configPath,
      version: 1,
      servers: [],
      error: 'MCP_CONFIG_READ_FAILED',
      detail: (err && err.message) || String(err),
    };
  }
}

function saveMcpConfig(config, configPath = resolveDefaultMcpConfigPath()) {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({
    version: 1,
    servers: Array.isArray(config && config.servers) ? config.servers : [],
  }, null, 2) + '\n';
  const tmpPath = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
  try { fs.chmodSync(configPath, 0o600); } catch (_) {}
  return { ok: true, configPath };
}

function listMcpServers({ configPath = resolveDefaultMcpConfigPath(), includeSecrets = false } = {}) {
  const loaded = loadMcpConfig(configPath);
  if (!loaded.ok) return loaded;
  return {
    ok: true,
    configPath: loaded.configPath,
    servers: includeSecrets ? loaded.servers : loaded.servers.map(sanitizeServerForUi),
  };
}

function addMcpServer(serverSpec, { configPath = resolveDefaultMcpConfigPath() } = {}) {
  const loaded = loadMcpConfig(configPath);
  if (!loaded.ok) return loaded;
  if (loaded.servers.length >= MAX_MCP_SERVERS) {
    return { ok: false, error: 'MCP_LIMIT_EXCEEDED', detail: `最多配置 ${MAX_MCP_SERVERS} 个 MCP 服务器。` };
  }
  const existingIds = new Set(loaded.servers.map((s) => s.id));
  const validated = validateServerSpec(serverSpec, { existingIds });
  if (!validated.ok) return validated;

  const nextServers = loaded.servers.filter((s) => s.id !== validated.server.id);
  nextServers.push(validated.server);
  saveMcpConfig({ version: 1, servers: nextServers }, configPath);
  return {
    ok: true,
    configPath,
    server: sanitizeServerForUi(validated.server),
    servers: nextServers.map(sanitizeServerForUi),
  };
}

function removeMcpServer(id, { configPath = resolveDefaultMcpConfigPath() } = {}) {
  const targetId = typeof id === 'string' ? id.trim() : '';
  if (!targetId) return { ok: false, error: 'INVALID_ARGS', detail: '缺少要删除的 MCP 服务器 id。' };
  const loaded = loadMcpConfig(configPath);
  if (!loaded.ok) return loaded;
  const nextServers = loaded.servers.filter((s) => s.id !== targetId);
  if (nextServers.length === loaded.servers.length) {
    return { ok: false, error: 'NOT_FOUND', detail: `未找到 MCP 服务器：${targetId}` };
  }
  saveMcpConfig({ version: 1, servers: nextServers }, configPath);
  return {
    ok: true,
    configPath,
    removedId: targetId,
    servers: nextServers.map(sanitizeServerForUi),
  };
}

function toggleMcpServer(id, enabled, { configPath = resolveDefaultMcpConfigPath() } = {}) {
  const targetId = typeof id === 'string' ? id.trim() : '';
  if (!targetId) return { ok: false, error: 'INVALID_ARGS', detail: '缺少 MCP 服务器 id。' };
  const loaded = loadMcpConfig(configPath);
  if (!loaded.ok) return loaded;
  let updated = null;
  const nextServers = loaded.servers.map((s) => {
    if (s.id !== targetId) return s;
    updated = { ...s, enabled: Boolean(enabled) };
    return updated;
  });
  if (!updated) return { ok: false, error: 'NOT_FOUND', detail: `未找到 MCP 服务器：${targetId}` };
  saveMcpConfig({ version: 1, servers: nextServers }, configPath);
  return {
    ok: true,
    configPath,
    server: sanitizeServerForUi(updated),
    servers: nextServers.map(sanitizeServerForUi),
  };
}

function buildCleanStdioEnv(extraEnv = {}) {
  const clean = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (typeof process.env[key] === 'string' && process.env[key]) {
      clean[key] = process.env[key];
    }
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (typeof k === 'string' && k.trim() && typeof v === 'string') {
      clean[k.trim()] = v;
    }
  }
  return clean;
}

// ── Stdio MCP 连接（JSON-RPC 2.0，兼容换行分隔与 Content-Length 帧）──────────────
async function createStdioMcpConnection(server, {
  spawnFn = spawn,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  signal = null,
} = {}) {
  const secrets = collectServerSecrets(server);
  let child;
  try {
    child = spawnFn(server.command, Array.isArray(server.args) ? server.args : [], {
      shell: false,
      detached: process.platform !== 'win32',
      env: buildCleanStdioEnv(server.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    return {
      ok: false,
      error: 'MCP_SPAWN_FAILED',
      detail: redactWithSecrets((err && err.message) || String(err), secrets),
    };
  }

  let closed = false;
  let nextRpcId = 1;
  const pending = new Map();
  let stderrBuf = '';
  let stdoutBuf = Buffer.alloc(0);

  function failAllPending(code, detail) {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: code, detail });
      pending.delete(id);
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.resolve({
          ok: false,
          error: 'MCP_RPC_ERROR',
          rpcCode: msg.error.code,
          detail: redactWithSecrets(msg.error.message || JSON.stringify(msg.error), secrets),
        });
      } else {
        entry.resolve({ ok: true, result: msg.result });
      }
    }
  }

  function drainStdoutBuffer() {
    while (stdoutBuf.length > 0) {
      // 跳过前导空白/空行
      let lead = 0;
      while (lead < stdoutBuf.length && (stdoutBuf[lead] === 0x0a || stdoutBuf[lead] === 0x0d || stdoutBuf[lead] === 0x20 || stdoutBuf[lead] === 0x09)) {
        lead += 1;
      }
      if (lead > 0) stdoutBuf = stdoutBuf.subarray(lead);
      if (stdoutBuf.length === 0) break;

      // 兼容 Content-Length 帧
      const headPreview = stdoutBuf.subarray(0, Math.min(32, stdoutBuf.length)).toString('ascii');
      if (/^Content-Length:/i.test(headPreview)) {
        const sepIdx = stdoutBuf.indexOf('\r\n\r\n');
        if (sepIdx < 0) break;
        const headerStr = stdoutBuf.subarray(0, sepIdx).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!m) {
          stdoutBuf = stdoutBuf.subarray(sepIdx + 4);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = sepIdx + 4;
        if (stdoutBuf.length < bodyStart + len) break;
        const bodyStr = stdoutBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
        stdoutBuf = stdoutBuf.subarray(bodyStart + len);
        try { handleMessage(JSON.parse(bodyStr)); } catch (_) {}
        continue;
      }

      // 标准 MCP stdio：按换行分隔 JSON-RPC
      const nlIdx = stdoutBuf.indexOf(0x0a);
      if (nlIdx < 0) break;
      const lineStr = stdoutBuf.subarray(0, nlIdx).toString('utf8').trim();
      stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
      if (!lineStr || !lineStr.startsWith('{')) continue;
      try { handleMessage(JSON.parse(lineStr)); } catch (_) {}
    }
  }

  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      stdoutBuf = Buffer.concat([stdoutBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      drainStdoutBuffer();
    });
  }
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 2048) {
        stderrBuf += chunk.toString('utf8');
      }
    });
  }
  child.on('error', (err) => {
    closed = true;
    failAllPending('MCP_SPAWN_FAILED', redactWithSecrets((err && err.message) || String(err), secrets));
  });
  child.on('exit', (code, sig) => {
    closed = true;
    const hint = stderrBuf.trim() ? ` (${redactWithSecrets(stderrBuf.trim().slice(0, 300), secrets)})` : '';
    failAllPending('MCP_DISCONNECTED', `stdio MCP 进程已退出（code=${code}, signal=${sig || 'none'}）${hint}`);
  });

  function sendNotification(method, params) {
    if (closed || !child.stdin || child.stdin.destroyed) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n';
    try { child.stdin.write(payload); } catch (_) {}
  }

  function rpcRequest(method, params, timeoutMs = callTimeoutMs, reqSignal = signal) {
    if (closed) {
      return Promise.resolve({ ok: false, error: 'MCP_DISCONNECTED', detail: 'stdio MCP 连接已关闭。' });
    }
    if (reqSignal && reqSignal.aborted) {
      return Promise.resolve({ ok: false, error: 'CANCELLED', detail: 'MCP 调用已取消。' });
    }
    const id = nextRpcId;
    nextRpcId += 1;
    return new Promise((resolve) => {
      const onAbort = () => {
        if (pending.has(id)) {
          clearTimeout(pending.get(id).timer);
          pending.delete(id);
          resolve({ ok: false, error: 'CANCELLED', detail: 'MCP 调用已取消。' });
        }
      };
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          if (reqSignal) try { reqSignal.removeEventListener('abort', onAbort); } catch (_) {}
          resolve({ ok: false, error: 'MCP_TIMEOUT', detail: `MCP 请求 ${method} 超时（>${Math.round(timeoutMs / 1000)}s）。` });
        }
      }, timeoutMs);
      if (reqSignal) reqSignal.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        timer,
        resolve: (val) => {
          if (reqSignal) try { reqSignal.removeEventListener('abort', onAbort); } catch (_) {}
          resolve(val);
        },
      });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n';
      try {
        child.stdin.write(payload);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: 'MCP_WRITE_FAILED', detail: redactWithSecrets((err && err.message) || String(err), secrets) });
      }
    });
  }

  async function close() {
    if (closed) return;
    closed = true;
    failAllPending('MCP_CLOSED', '连接已关闭。');
    try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch (_) {}
    try { killCliProcGroup(child, 'SIGTERM'); } catch (_) {
      try { child.kill('SIGTERM'); } catch (_) {}
    }
  }

  const initRes = await rpcRequest('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'my-agent', version: '1.0.0' },
  }, connectTimeoutMs, signal);
  if (!initRes.ok) {
    await close();
    return initRes;
  }
  sendNotification('notifications/initialized', {});

  return {
    ok: true,
    server,
    protocolVersion: (initRes.result && initRes.result.protocolVersion) || MCP_PROTOCOL_VERSION,
    serverInfo: (initRes.result && initRes.result.serverInfo) || { name: server.name },
    listTools: async (reqSignal) => {
      const res = await rpcRequest('tools/list', {}, connectTimeoutMs, reqSignal || signal);
      if (!res.ok) return res;
      const tools = Array.isArray(res.result && res.result.tools) ? res.result.tools.slice(0, MAX_TOOLS_PER_SERVER) : [];
      return { ok: true, tools };
    },
    callTool: async (name, args = {}, reqSignal) => {
      const res = await rpcRequest('tools/call', { name, arguments: args && typeof args === 'object' ? args : {} }, callTimeoutMs, reqSignal || signal);
      if (!res.ok) return res;
      return { ok: true, result: res.result };
    },
    close,
  };
}

// ── HTTP MCP 连接（Streamable HTTP JSON-RPC 2.0，兼容 JSON 与 text/event-stream）──
function parseSseJsonRpcResponse(sseText, targetId) {
  let fallback = null;
  const blocks = String(sseText || '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join('\n').trim();
    if (!raw || raw === '[DONE]') continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (targetId !== undefined && parsed.id === targetId) return parsed;
        if (parsed.result !== undefined || parsed.error !== undefined) fallback = parsed;
      }
    } catch (_) {}
  }
  return fallback;
}

async function createHttpMcpConnection(server, {
  fetchFn = globalThis.fetch,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  signal = null,
} = {}) {
  const secrets = collectServerSecrets(server);
  if (typeof fetchFn !== 'function') {
    return { ok: false, error: 'FETCH_UNAVAILABLE', detail: '当前环境不支持 HTTP fetch。' };
  }
  let sessionId = null;
  let nextRpcId = 1;
  let closed = false;

  async function postJsonRpc(body, timeoutMs, reqSignal, expectResponse = true) {
    if (closed) return { ok: false, error: 'MCP_CLOSED', detail: 'HTTP MCP 连接已关闭。' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onOuterAbort = () => controller.abort();
    if (reqSignal) {
      if (reqSignal.aborted) controller.abort();
      else reqSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(server.headers || {}),
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    try {
      const resp = await fetchFn(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });
      const respSid = resp.headers && typeof resp.headers.get === 'function'
        ? (resp.headers.get('mcp-session-id') || resp.headers.get('Mcp-Session-Id'))
        : null;
      if (respSid) sessionId = respSid;

      if (!expectResponse && (resp.status === 202 || resp.status === 204 || resp.status === 200)) {
        return { ok: true, result: null };
      }
      if (!resp.ok) {
        let errBody = '';
        try { errBody = await resp.text(); } catch (_) {}
        return {
          ok: false,
          error: 'MCP_HTTP_ERROR',
          status: resp.status,
          detail: redactWithSecrets(`HTTP ${resp.status}: ${errBody.slice(0, 240)}`, secrets),
        };
      }
      const ct = (resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-type') : '') || '';
      const rawText = await resp.text();
      if (!rawText.trim() && !expectResponse) return { ok: true, result: null };
      let msg;
      if (ct.toLowerCase().includes('text/event-stream')) {
        msg = parseSseJsonRpcResponse(rawText, body.id);
      } else {
        try {
          msg = JSON.parse(rawText);
        } catch (_) {
          // 有些服务器不标 content-type 但返回 SSE
          msg = parseSseJsonRpcResponse(rawText, body.id);
        }
      }
      if (!msg || typeof msg !== 'object') {
        return { ok: false, error: 'MCP_BAD_RESPONSE', detail: 'HTTP MCP 返回内容不是合法 JSON-RPC 响应。' };
      }
      if (msg.error) {
        return {
          ok: false,
          error: 'MCP_RPC_ERROR',
          rpcCode: msg.error.code,
          detail: redactWithSecrets(msg.error.message || JSON.stringify(msg.error), secrets),
        };
      }
      return { ok: true, result: msg.result };
    } catch (err) {
      if (controller.signal.aborted) {
        const isUserCancel = Boolean(reqSignal && reqSignal.aborted);
        return {
          ok: false,
          error: isUserCancel ? 'CANCELLED' : 'MCP_TIMEOUT',
          detail: isUserCancel ? 'MCP 调用已取消。' : `HTTP MCP 请求超时（>${Math.round(timeoutMs / 1000)}s）。`,
        };
      }
      return {
        ok: false,
        error: 'MCP_NETWORK_ERROR',
        detail: redactWithSecrets((err && err.message) || String(err), secrets),
      };
    } finally {
      clearTimeout(timer);
      if (reqSignal) try { reqSignal.removeEventListener('abort', onOuterAbort); } catch (_) {}
    }
  }

  const initId = nextRpcId;
  nextRpcId += 1;
  const initRes = await postJsonRpc({
    jsonrpc: '2.0',
    id: initId,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'my-agent', version: '1.0.0' },
    },
  }, connectTimeoutMs, signal, true);
  if (!initRes.ok) return initRes;

  await postJsonRpc({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
    params: {},
  }, Math.min(connectTimeoutMs, 5000), signal, false).catch(() => {});

  return {
    ok: true,
    server,
    protocolVersion: (initRes.result && initRes.result.protocolVersion) || MCP_PROTOCOL_VERSION,
    serverInfo: (initRes.result && initRes.result.serverInfo) || { name: server.name },
    listTools: async (reqSignal) => {
      const id = nextRpcId;
      nextRpcId += 1;
      const res = await postJsonRpc({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }, connectTimeoutMs, reqSignal || signal, true);
      if (!res.ok) return res;
      const tools = Array.isArray(res.result && res.result.tools) ? res.result.tools.slice(0, MAX_TOOLS_PER_SERVER) : [];
      return { ok: true, tools };
    },
    callTool: async (name, args = {}, reqSignal) => {
      const id = nextRpcId;
      nextRpcId += 1;
      const res = await postJsonRpc({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args && typeof args === 'object' ? args : {} },
      }, callTimeoutMs, reqSignal || signal, true);
      if (!res.ok) return res;
      return { ok: true, result: res.result };
    },
    close: async () => {
      closed = true;
    },
  };
}

async function connectMcpServer(server, opts = {}) {
  if (server.transport === 'stdio') return createStdioMcpConnection(server, opts);
  if (server.transport === 'http') return createHttpMcpConnection(server, opts);
  return { ok: false, error: 'INVALID_MCP_CONFIG', detail: `不支持的传输类型：${server.transport}` };
}

function buildOpenAiToolName(serverId, originalName, usedNames) {
  const sPart = String(serverId || 'mcp').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 20);
  const tPart = String(originalName || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 34);
  let candidate = `mcp__${sPart}__${tPart}`.slice(0, 64);
  let n = 2;
  while (usedNames.has(candidate)) {
    candidate = `mcp__${sPart}__${tPart.slice(0, 28)}_${n}`.slice(0, 64);
    n += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function normalizeMcpInputSchema(schema) {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    return {
      type: 'object',
      ...schema,
      properties: schema.properties && typeof schema.properties === 'object' ? schema.properties : {},
    };
  }
  return { type: 'object', properties: {} };
}

function formatMcpCallResult(serverId, originalName, rawResult, secrets = []) {
  const isError = Boolean(rawResult && rawResult.isError);
  const blocks = Array.isArray(rawResult && rawResult.content) ? rawResult.content : [];
  const textParts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text);
    } else if (b.type === 'resource' && b.resource && typeof b.resource.text === 'string') {
      textParts.push(b.resource.text);
    } else if (b.type === 'image') {
      textParts.push(`[image:${b.mimeType || 'binary'}]`);
    } else {
      textParts.push(JSON.stringify(b));
    }
  }
  const combined = textParts.length > 0
    ? textParts.join('\n')
    : (rawResult && rawResult.structuredContent !== undefined
      ? JSON.stringify(rawResult.structuredContent)
      : JSON.stringify(rawResult || {}));
  const redacted = redactWithSecrets(combined, secrets);
  const clipped = redacted.length > MAX_MCP_RESULT_CHARS
    ? redacted.slice(0, MAX_MCP_RESULT_CHARS) + '…[已截断]'
    : redacted;
  return {
    ok: !isError,
    ...(isError ? { error: 'MCP_TOOL_ERROR' } : {}),
    serverId,
    tool: originalName,
    content: clipped,
    untrustedExternalTool: true,
  };
}

// ── 会话桥接：连接全部启用的 MCP 服务器，将 MCP 工具转成普通 OpenAI 工具进循环 ──
async function createMcpToolSession({
  servers = null,
  configPath = resolveDefaultMcpConfigPath(),
  spawnFn = spawn,
  fetchFn = globalThis.fetch,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  signal = null,
  extraSecrets = [],
} = {}) {
  let targetServers = [];
  if (Array.isArray(servers)) {
    const seen = new Set();
    for (const s of servers) {
      const v = validateServerSpec(s, { existingIds: seen });
      if (v.ok && v.server.enabled !== false) {
        seen.add(v.server.id);
        targetServers.push(v.server);
      }
    }
  } else {
    const loaded = loadMcpConfig(configPath);
    if (loaded.ok) {
      targetServers = loaded.servers.filter((s) => s.enabled !== false);
    }
  }

  const connections = [];
  const connected = [];
  const failed = [];
  const toolDefs = [];
  const toolRouting = new Map();
  const usedNames = new Set();
  const callLog = [];

  for (const srv of targetServers) {
    const conn = await connectMcpServer(srv, { spawnFn, fetchFn, connectTimeoutMs, callTimeoutMs, signal });
    if (!conn.ok) {
      failed.push({ id: srv.id, name: srv.name, transport: srv.transport, error: conn.error, detail: conn.detail });
      continue;
    }
    const listRes = await conn.listTools(signal);
    if (!listRes.ok) {
      await conn.close();
      failed.push({ id: srv.id, name: srv.name, transport: srv.transport, error: listRes.error, detail: listRes.detail });
      continue;
    }
    connections.push(conn);
    const serverSecrets = [...collectServerSecrets(srv), ...extraSecrets];
    const exposedTools = [];
    for (const tool of listRes.tools) {
      if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) continue;
      const fnName = buildOpenAiToolName(srv.id, tool.name.trim(), usedNames);
      toolRouting.set(fnName, {
        conn,
        serverId: srv.id,
        serverName: srv.name,
        originalName: tool.name.trim(),
        secrets: serverSecrets,
      });
      toolDefs.push({
        type: 'function',
        function: {
          name: fnName,
          description: `[MCP:${srv.name}] ${(tool.description || tool.name).slice(0, 400)}`,
          parameters: normalizeMcpInputSchema(tool.inputSchema),
        },
      });
      exposedTools.push(fnName);
    }
    connected.push({
      id: srv.id,
      name: srv.name,
      transport: srv.transport,
      protocolVersion: conn.protocolVersion,
      toolCount: exposedTools.length,
      tools: exposedTools,
    });
  }

  return {
    getToolDefs: () => toolDefs.slice(),
    isMcpTool: (fnName) => toolRouting.has(fnName),
    callTool: async (fnName, args = {}, opts = {}) => {
      const route = toolRouting.get(fnName);
      if (!route) {
        return { ok: false, error: 'UNKNOWN_MCP_TOOL', detail: `未知 MCP 工具：${fnName}` };
      }
      const res = await route.conn.callTool(route.originalName, args, opts.signal || signal);
      if (!res.ok) {
        callLog.push({ serverId: route.serverId, tool: route.originalName, fnName, ok: false, error: res.error });
        return { ok: false, error: res.error, serverId: route.serverId, tool: route.originalName, detail: res.detail };
      }
      const formatted = formatMcpCallResult(route.serverId, route.originalName, res.result, route.secrets);
      callLog.push({ serverId: route.serverId, tool: route.originalName, fnName, ok: formatted.ok });
      return formatted;
    },
    getSummary: () => ({
      connected: connected.slice(),
      failed: failed.slice(),
      toolCount: toolDefs.length,
      callLog: callLog.slice(),
    }),
    close: async () => {
      await Promise.all(connections.map((c) => c.close().catch(() => {})));
    },
  };
}

// ── 连接测试（供 ipc/mcp.js 与 CLI 验证配置）────────────────────────────────────
async function testMcpServer(serverOrId, {
  configPath = resolveDefaultMcpConfigPath(),
  spawnFn = spawn,
  fetchFn = globalThis.fetch,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  signal = null,
} = {}) {
  let server = null;
  if (typeof serverOrId === 'string' || (serverOrId && typeof serverOrId === 'object' && serverOrId.id && !serverOrId.transport && !serverOrId.type)) {
    const id = typeof serverOrId === 'string' ? serverOrId.trim() : String(serverOrId.id || '').trim();
    const loaded = loadMcpConfig(configPath);
    if (!loaded.ok) return loaded;
    server = loaded.servers.find((s) => s.id === id) || null;
    if (!server) {
      return { ok: false, error: 'NOT_FOUND', detail: `未找到 MCP 服务器：${id}` };
    }
  } else {
    const v = validateServerSpec(serverOrId);
    if (!v.ok) return v;
    server = v.server;
  }

  const startedAt = Date.now();
  const conn = await connectMcpServer(server, { spawnFn, fetchFn, connectTimeoutMs, signal });
  if (!conn.ok) {
    return {
      ok: false,
      id: server.id,
      name: server.name,
      transport: server.transport,
      latencyMs: Date.now() - startedAt,
      error: conn.error,
      detail: conn.detail,
    };
  }
  try {
    const listRes = await conn.listTools(signal);
    if (!listRes.ok) {
      return {
        ok: false,
        id: server.id,
        name: server.name,
        transport: server.transport,
        latencyMs: Date.now() - startedAt,
        error: listRes.error,
        detail: listRes.detail,
      };
    }
    return {
      ok: true,
      id: server.id,
      name: server.name,
      transport: server.transport,
      protocolVersion: conn.protocolVersion,
      serverInfo: conn.serverInfo,
      latencyMs: Date.now() - startedAt,
      toolCount: listRes.tools.length,
      tools: listRes.tools.map((t) => ({
        name: t.name,
        description: typeof t.description === 'string' ? t.description.slice(0, 200) : '',
      })),
    };
  } finally {
    await conn.close().catch(() => {});
  }
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_CALL_TIMEOUT_MS,
  MAX_MCP_RESULT_CHARS,
  resolveDefaultMcpConfigPath,
  validateServerSpec,
  sanitizeServerForUi,
  loadMcpConfig,
  saveMcpConfig,
  listMcpServers,
  addMcpServer,
  removeMcpServer,
  toggleMcpServer,
  connectMcpServer,
  createStdioMcpConnection,
  createHttpMcpConnection,
  createMcpToolSession,
  testMcpServer,
};
