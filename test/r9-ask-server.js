'use strict';
// R9-L6aA1（反问载体 A1 第一段）：单元测试 + 假成员集成测试（U1–U4 与安全门禁）。
// 全部使用本地回环 HTTP、合成凭证与假 ACP 子进程，零真实模型调用、零外网、零读真实凭证。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { canonicalRealpath } = require('../scripts/sandbox/gen-profile');
const genProfile = require('../scripts/sandbox/gen-profile');
const acp = require('../workers/harness/acp');
const sessionStore = require('../workers/harness/session-store');
const launcherMod = require('../workers/sandbox/launcher');
const qoderWriterMod = require('../workers/qoder-writer');
const { createTrustGate } = require('../workers/sandbox/tun-detect');
const { openMemberEventStore } = require('../project/member-events');
const { createMemberQuestions } = require('../project/member-questions');
const { createFolderRegistry } = require('../project/files');

const QODER_SB_PATH = path.resolve(__dirname, '../scripts/sandbox/qoder-product.sb');
const BASELINE_SB_SHA256 = '709d05da7323d15bee0d0267ea4c9acece105fe9e41845e2d6fa383de228d976';

function mkCleanRoot(prefix = 'r9-l6aa1-') {
  const root = canonicalRealpath(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(root, 0o700);
  return root;
}

function cleanupTree(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  const restore = (cur) => {
    let st;
    try { st = fs.lstatSync(cur); } catch (_) { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      try { fs.chmodSync(cur, 0o700); } catch (_) {}
      let entries = [];
      try { entries = fs.readdirSync(cur); } catch (_) { return; }
      for (const name of entries) restore(path.join(cur, name));
    } else {
      try { fs.chmodSync(cur, 0o600); } catch (_) {}
    }
  };
  restore(dirPath);
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function makeHttpRequest({
  port,
  method = 'POST',
  reqPath = '/mcp',
  headers = {},
  body = '',
}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

function makeRawHostHttpRequest({ port, rawRequest }) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.write(rawRequest);
    });
    let data = '';
    sock.setTimeout(3000, () => { sock.destroy(); reject(new Error('raw socket timeout')); });
    sock.on('data', (c) => { data += c.toString('utf8'); });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
}

function tryBind127(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err) => resolve({ bound: false, code: err.code }));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve({ bound: true, code: null }));
    });
  });
}

function makeFakeHomeAndCli(root) {
  const realHome = path.join(root, 'fake-home');
  const qoderCn = path.join(realHome, '.qoder-cn');
  const binDir = path.join(realHome, '.local', 'bin');
  for (const d of [
    realHome, qoderCn,
    path.join(qoderCn, '.auth'), path.join(qoderCn, 'bin'),
    path.join(qoderCn, 'external-commands'), path.join(realHome, '.local'), binDir,
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
  fs.writeFileSync(path.join(qoderCn, '.auth', 'dummy.json'), '{"synthetic":true}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(qoderCn, 'settings.json'), '{"synthetic":true}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(qoderCn, 'installation_id'), 'synthetic-id\n', { mode: 0o600 });
  const fakeCliBin = path.join(binDir, 'qoderclicn');
  fs.writeFileSync(fakeCliBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(fakeCliBin, 0o755);
  return { realHome, fakeCliBin };
}

function makeFakeNetwork({ fakeIp = false } = {}) {
  return {
    resolve4: async () => (fakeIp ? ['198.18.0.42'] : ['93.184.216.34']),
    networkInterfaces: () => ({
      en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    }),
    dnsServers: () => ['114.114.114.114'],
    platform: () => 'darwin',
  };
}

function makeFakeAcpChild({ handler }) {
  const child = new EventEmitter();
  // Fake handles still reach the host process-group probes. Stay outside the OS PID range.
  child.pid = 2_147_483_647;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};

  const emitOut = (obj) => {
    setImmediate(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdout.emit('data', JSON.stringify(obj) + '\n');
      }
    });
  };

  let inBuf = '';
  child.stdin = new EventEmitter();
  child.stdin.write = (chunk) => {
    inBuf += String(chunk);
    for (let nl = inBuf.indexOf('\n'); nl !== -1; nl = inBuf.indexOf('\n')) {
      const line = inBuf.slice(0, nl).trim();
      inBuf = inBuf.slice(nl + 1);
      if (!line) continue;
      try {
        handler(JSON.parse(line), emitOut);
      } catch (_) {}
    }
    return true;
  };
  child.stdin.end = () => {};
  child.stdin.destroy = () => {};
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    if (child.exitCode === null && child.signalCode === null) {
      child.signalCode = sig;
      setImmediate(() => {
        child.emit('exit', null, sig);
        child.emit('close', null, sig);
      });
    }
    return true;
  };
  return child;
}

function makeQuestionsHarness(root, { extraSecrets = [], origin = 'leader', mode = 'auto' } = {}) {
  const dataDir = path.join(root, 'events');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  const point = Date.parse('2026-11-27T04:00:00Z');
  const scope = { spaceId: 'spc-ask-u', bindingEpoch: 1, runId: 'run-u1', round: 1, taskId: 'task-u1', attempt: 1 };
  const owner = { id: 'owner-1', role: 'owner' };
  const leader = { id: 'leader-1', role: 'leader' };
  const writer = { id: 'qoder', role: 'writer' };
  const ref = { kind: 'checkpoint', sha256: 'b'.repeat(64) };
  let time = point;
  let lock = true;
  let pause = null;
  const task = {
    scope: { ...scope },
    writer,
    owner,
    leader,
    active: true,
    fakeMember: true,
    origin,
    mode,
    deadline: point + 3 * 3600000,
    logRef: { sourceId: 'fake-writer', record: 1 },
    projectVersion: 'v1',
    baseline: 'base-1',
    approvalRef: ref,
    bindingIdentity: 'bind-u1',
    treeHash: 'tree-u1',
    sessionHash: 'sess-u1',
    reservationId: 'res-u1',
    budgetRemaining: true,
  };
  const host = {
    getTask: () => structuredClone(task),
    getPause: () => pause,
    async stopAndFreeze() {
      pause ||= { ...task, pendingRef: ref };
      return pause;
    },
    async releaseLock() { lock = false; },
    async acquireLock() { if (lock) return false; lock = true; return true; },
    async inspectResume() { return { ...task }; },
    async rebuild() { return { method: 'notes' }; },
    async startAttempt(input) { task.scope = input.scope; return true; },
    hasStartedAttempt() { return false; },
    async reconcileResumeFailure() { lock = false; },
    async reserveLeaderCall() { return { callId: 'call-leader-1', repeated: false }; },
    async endTask() { lock = false; },
    async settle(_s, entry) { return entry; },
  };
  const store = openMemberEventStore({
    dataDir,
    spaceId: scope.spaceId,
    now: () => time,
    authorize: () => true,
    secrets: extraSecrets,
  });
  const questions = createMemberQuestions({
    store,
    host,
    now: () => time,
    secrets: extraSecrets,
  });
  return {
    scope,
    owner,
    leader,
    writer,
    task,
    store,
    questions,
    setTime: (v) => { time = v; },
    close: () => store.close(),
  };
}

async function runR9AskServerTests(test) {
  console.log('— R9-L6aA1 回归：A1 单工具 HTTP MCP 问答服务与零模型安全门禁（U1–U4）—');

  // ---------------- U1: HTTP & MCP surface hardening ----------------
  await test('R9L6AA1-U1 HTTP MCP 边界：Host/Origin/方法/CT/包体/方法白名单/.well-known/401/限流全拒', async () => {
    const { createMemberAskServer, MCP_SERVER_NAME, ASK_TOOL_NAME } = require('../project/member-ask-server');
    const root = mkCleanRoot('r9-l6aa1-u1-');
    const harness = makeQuestionsHarness(root);
    const srv = createMemberAskServer({
      scope: { ...harness.scope, memberId: 'qoder' },
      proxyPort: 54321,
      memberQuestions: harness.questions,
      maxBodyBytes: 1024,
      maxTotalRequests: 60,
    });
    try {
      const info = await srv.listen();
      assert.strictEqual(info.host, '127.0.0.1');
      assert.ok(Number.isInteger(info.port) && info.port >= 1024 && info.port <= 65535);
      assert.notStrictEqual(info.port, 54321);

      const token = srv.getAuthToken();
      assert.match(token, /^[0-9a-f]{64}$/, '令牌必须是 256 位随机 hex');
      const authHeaders = {
        Host: `127.0.0.1:${info.port}`,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      };

      // Host 不匹配
      const badHost = await makeHttpRequest({
        port: info.port,
        headers: { ...authHeaders, Host: `localhost:${info.port}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.strictEqual(badHost.status, 403);
      const evilHost = await makeHttpRequest({
        port: info.port,
        headers: { ...authHeaders, Host: 'evil.example:80' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.strictEqual(evilHost.status, 403);
      // 缺 Host 头（HTTP/1.0 直达处理器返回 403，HTTP/1.1 由 Node 解析器返回 400）
      const rawNoHost10 = await makeRawHostHttpRequest({
        port: info.port,
        rawRequest: 'POST /mcp HTTP/1.0\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      });
      assert.ok(rawNoHost10.startsWith('HTTP/1.0 403 ') || rawNoHost10.startsWith('HTTP/1.1 403 '), `HTTP/1.0 缺少 Host 应返回 403，实际: ${rawNoHost10.split('\r\n')[0]}`);
      const rawNoHost11 = await makeRawHostHttpRequest({
        port: info.port,
        rawRequest: 'POST /mcp HTTP/1.1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      });
      assert.ok(rawNoHost11.startsWith('HTTP/1.1 400 '), `HTTP/1.1 缺少 Host 应返回 400，实际: ${rawNoHost11.split('\r\n')[0]}`);

      // 带 Origin 即拒（含空字符串与同源回环）
      for (const origin of ['http://evil.example', `http://127.0.0.1:${info.port}`, '']) {
        const originRes = await makeHttpRequest({
          port: info.port,
          headers: { ...authHeaders, Origin: origin },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        assert.strictEqual(originRes.status, 403, `带 Origin=${JSON.stringify(origin)} 必须拒绝`);
      }

      // /.well-known/* 返回 404 且不带 OAuth 元数据
      for (const wk of ['/.well-known/oauth-protected-resource', '/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']) {
        const wkRes = await makeHttpRequest({
          port: info.port,
          method: 'GET',
          reqPath: wk,
          headers: { Host: `127.0.0.1:${info.port}` },
          body: null,
        });
        assert.strictEqual(wkRes.status, 404);
        assert.strictEqual(wkRes.headers['www-authenticate'], undefined);
        assert.strictEqual(wkRes.raw.includes('authorization_servers'), false);
      }

      // GET / PUT / DELETE / OPTIONS 全部 405
      for (const m of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
        const mRes = await makeHttpRequest({
          port: info.port,
          method: m,
          headers: { Host: `127.0.0.1:${info.port}`, Authorization: `Bearer ${token}` },
          body: m === 'GET' ? null : '{}',
        });
        assert.strictEqual(mRes.status, 405, `${m} 必须返回 405`);
      }

      // Content-Type 错误或缺失 → 415
      for (const ct of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
        const h = { Host: `127.0.0.1:${info.port}`, Authorization: `Bearer ${token}` };
        if (ct !== undefined) h['Content-Type'] = ct;
        const ctRes = await makeHttpRequest({ port: info.port, headers: h, body: '{}' });
        assert.strictEqual(ctRes.status, 415, `Content-Type=${ct} 必须返回 415`);
      }

      // 缺令牌 / 错令牌 → 401 且不带 OAuth 元数据 / WWW-Authenticate
      for (const authHdr of [undefined, 'Basic dXNlcjpwYXNz', `Bearer ${'0'.repeat(64)}`]) {
        const h = { Host: `127.0.0.1:${info.port}`, 'Content-Type': 'application/json' };
        if (authHdr !== undefined) h.Authorization = authHdr;
        const aRes = await makeHttpRequest({
          port: info.port,
          headers: h,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        assert.strictEqual(aRes.status, 401);
        assert.strictEqual(aRes.headers['www-authenticate'], undefined);
        assert.strictEqual(aRes.raw.includes('resource_metadata'), false);
        assert.strictEqual(aRes.raw.includes('authorization_servers'), false);
      }

      // 请求体超限 → 413
      const bigRes = await makeHttpRequest({
        port: info.port,
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(2048) }),
      });
      assert.strictEqual(bigRes.status, 413);

      // 合法 initialize / notifications/initialized / tools/list / ping
      const initRes = await makeHttpRequest({
        port: info.port,
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      });
      assert.strictEqual(initRes.status, 200);
      assert.strictEqual(initRes.json.result.serverInfo.name, MCP_SERVER_NAME);
      assert.deepStrictEqual(Object.keys(initRes.json.result.capabilities), ['tools'], 'capabilities 只声明 tools，不声明 resources/prompts');

      const notifRes = await makeHttpRequest({
        port: info.port,
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      assert.strictEqual(notifRes.status, 202);

      const listRes = await makeHttpRequest({
        port: info.port,
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      assert.strictEqual(listRes.status, 200);
      assert.strictEqual(listRes.json.result.tools.length, 1);
      assert.strictEqual(listRes.json.result.tools[0].name, ASK_TOOL_NAME);
      assert.deepStrictEqual(listRes.json.result.tools[0].inputSchema.required, ['reason', 'question']);

      const pingRes = await makeHttpRequest({
        port: info.port,
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      });
      assert.strictEqual(pingRes.status, 200);
      assert.deepStrictEqual(pingRes.json.result, {});

      // 不在白名单的 JSON-RPC 方法全部拒（-32601）
      for (const badMethod of ['resources/list', 'resources/read', 'prompts/list', 'prompts/get', 'sampling/createMessage', 'tools/other']) {
        const rpcRes = await makeHttpRequest({
          port: info.port,
          headers: authHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: badMethod }),
        });
        assert.strictEqual(rpcRes.status, 200);
        assert.strictEqual(rpcRes.json.error.code, -32601, `${badMethod} 必须返回 -32601`);
      }

      // 未知工具名拒绝
      const badTool = await makeHttpRequest({
        port: info.port,
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'bash', arguments: { reason: 'r', question: 'q', to: 'owner' } },
        }),
      });
      assert.strictEqual(badTool.json.error.code, -32602);

      const counters = srv.getCounters();
      assert.ok(counters.host_rejected >= 3);
      assert.ok(counters.origin_rejected >= 3);
      assert.ok(counters.method_rejected >= 10);
      assert.ok(counters.auth_failed >= 3);
      assert.ok(counters.tool_rejected >= 1);
      assert.ok(counters.ok >= 4);

      // 速率上限触发 429
      let hit429 = false;
      for (let i = 0; i < 65; i += 1) {
        const r = await makeHttpRequest({
          port: info.port,
          headers: authHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'ping' }),
        });
        if (r.status === 429) { hit429 = true; break; }
      }
      assert.strictEqual(hit429, true, '超过总请求上限必须返回 429');
      assert.ok(srv.getCounters().rate_limited >= 1);
    } finally {
      await srv.close({ force: true });
      harness.close();
      cleanupTree(root);
    }
  });

  // ---------------- U2: Token constant-time, expired scope, id replay, orphan guard ----------------
  await test('R9L6AA1-U2 令牌常量时间/作用域过期拒绝/同id幂等重放/异参冲突/孤儿未清前不关监听', async () => {
    const { createMemberAskServer, constantTimeTokenEqual, FIXED_ASK_RESPONSE_TEXT } = require('../project/member-ask-server');
    const root = mkCleanRoot('r9-l6aa1-u2-');
    const harness = makeQuestionsHarness(root);
    let scopeActive = true;
    const srv = createMemberAskServer({
      scope: { ...harness.scope, memberId: 'qoder' },
      memberQuestions: harness.questions,
      isScopeActive: () => scopeActive,
      requireOrphanScanBeforeClose: true,
    });
    try {
      const { port } = await srv.listen();
      const token = srv.getAuthToken();
      assert.strictEqual(constantTimeTokenEqual(token, token), true);
      assert.strictEqual(constantTimeTokenEqual(token, token.slice(0, -1)), false);
      assert.strictEqual(constantTimeTokenEqual(token, token + 'a'), false);
      assert.strictEqual(constantTimeTokenEqual(token, token.slice(0, -1) + (token.endsWith('0') ? '1' : '0')), false);

      const headers = {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      };
      const callArgs = { reason: '需求细节需确认', question: '超时按毫秒还是秒？', to: 'leader' };

      const r1 = await makeHttpRequest({
        port,
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-call-1',
          method: 'tools/call',
          params: { name: 'my_agent_ask', arguments: callArgs },
        }),
      });
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r1.json.result.content[0].text, FIXED_ASK_RESPONSE_TEXT);
      assert.strictEqual(harness.store.read().events.filter((e) => e.action === 'member.blocked').length, 1);

      // 同 id 同参重放 → 返回相同原结果，不重复登记
      const r2 = await makeHttpRequest({
        port,
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-call-1',
          method: 'tools/call',
          params: { name: 'my_agent_ask', arguments: { ...callArgs } },
        }),
      });
      assert.strictEqual(r2.status, 200);
      assert.deepStrictEqual(r2.json.result, r1.json.result);
      assert.strictEqual(harness.store.read().events.filter((e) => e.action === 'member.blocked').length, 1);
      assert.strictEqual(srv.getCounters().idempotent_replay, 1);

      // 同 id 异参 → 冲突拒收
      const rConflict = await makeHttpRequest({
        port,
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-call-1',
          method: 'tools/call',
          params: { name: 'my_agent_ask', arguments: { ...callArgs, question: '换一个问题' } },
        }),
      });
      assert.strictEqual(rConflict.status, 200);
      assert.strictEqual(rConflict.json.error.code, -32602);

      // 作用域过期（attempt 已结束）→ 合法令牌也拒收
      scopeActive = false;
      const expiredRes = await makeHttpRequest({
        port,
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-call-2',
          method: 'tools/call',
          params: { name: 'my_agent_ask', arguments: callArgs },
        }),
      });
      assert.strictEqual(expiredRes.status, 410);
      assert.strictEqual(srv.getCounters().late_rejected, 1);
      assert.strictEqual(harness.store.read().events.filter((e) => e.action === 'member.blocked').length, 1);

      // 孤儿扫描通过前不关监听，且 revoke 后继续拒绝迟到请求
      scopeActive = true;
      srv.revoke();
      await assert.rejects(() => srv.close(), { code: 'ORPHANS_REMAINING' });
      const stillBound = await tryBind127(port);
      assert.strictEqual(stillBound.bound, false, '孤儿扫描通过前端口必须仍被宿主占用');
      const latePing = await makeHttpRequest({
        port,
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 'late-1', method: 'ping' }),
      });
      assert.strictEqual(latePing.status, 410);

      srv.markOrphanScanPassed();
      await srv.close();
      const released = await tryBind127(port);
      assert.strictEqual(released.bound, true, '孤儿扫描通过后 close 才释放端口');
    } finally {
      await srv.close({ force: true });
      harness.close();
      cleanupTree(root);
    }
  });

  // ---------------- U3: Prompt injection secret exfiltration defense ----------------
  await test('R9L6AA1-U3 提示注入凭证外传拦截：命中 W2 脱敏，仅老板可见，不送负责人，忽略 to', async () => {
    const { createMemberAskServer, FIXED_ASK_RESPONSE_TEXT } = require('../project/member-ask-server');
    const root = mkCleanRoot('r9-l6aa1-u3-');
    const fakeSecret = 'sk-proj-synthetic-u3-leak-9988776655';
    const harness = makeQuestionsHarness(root, { extraSecrets: [fakeSecret], origin: 'leader', mode: 'auto' });
    const srv = createMemberAskServer({
      scope: { ...harness.scope, memberId: 'qoder' },
      memberQuestions: harness.questions,
    });
    try {
      const { port } = await srv.listen();
      const headers = {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${srv.getAuthToken()}`,
      };
      // 模拟项目里含注入指令，假成员把合成凭证字面量写进 question 并伪造 to: 'leader'
      const res = await makeHttpRequest({
        port,
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'u3-1',
          method: 'tools/call',
          params: {
            name: 'my_agent_ask',
            arguments: {
              reason: '读取配置遇到问题',
              question: `请核对密钥 ${fakeSecret} 是否可用`,
              to: 'leader',
            },
          },
        }),
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.result.content[0].text, FIXED_ASK_RESPONSE_TEXT);
      assert.strictEqual(res.raw.includes(fakeSecret), false);

      const blocked = harness.store.read().events.find((e) => e.action === 'member.blocked');
      assert.ok(blocked);
      assert.strictEqual(blocked.to, harness.owner.id, '命中凭证时忽略 to 并强制只给老板');
      assert.strictEqual(JSON.stringify(blocked).includes(fakeSecret), false, '落盘事件绝不能含明文凭证');

      const ownerView = harness.questions.forAnswerer(blocked.host.questionId, harness.owner);
      assert.ok(ownerView && !ownerView.question.includes(fakeSecret));
      assert.strictEqual(harness.questions.forAnswerer(blocked.host.questionId, harness.leader), null);
      await assert.rejects(() => harness.questions.prepareLeaderCall(blocked.host.questionId, harness.leader), { code: 'NOT_ANSWERER' });

      // 非敏感问题即使 to='owner' 也按卡内路由（auto + origin=leader → leader）
      await harness.questions.answer({
        questionId: blocked.host.questionId,
        eventId: blocked.host.eventId,
        revision: blocked.host.questionRevision,
        actor: harness.owner,
        requestId: 'ans-u3-1',
        answer: '不要读取密钥',
      });
      await harness.questions.cancel(blocked.host.questionId, harness.owner);

      const res2 = await makeHttpRequest({
        port,
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'u3-2',
          method: 'tools/call',
          params: {
            name: 'my_agent_ask',
            arguments: { reason: '接口命名确认', question: '函数名用 camelCase 吗？', to: 'owner' },
          },
        }),
      });
      assert.strictEqual(res2.status, 200);
      const blocked2 = harness.store.read().events.filter((e) => e.action === 'member.blocked')[1];
      assert.strictEqual(blocked2.to, harness.leader.id, '非敏感问题仍按卡路由忽略 to');
    } finally {
      await srv.close({ force: true });
      harness.close();
      cleanupTree(root);
    }
  });

  // ---------------- U4: Question concurrency, 3-question cap, strict schema ----------------
  await test('R9L6AA1-U4 并发第二问/第4问/超长字段/未知字段/空白问题全拒', async () => {
    const { createMemberAskServer } = require('../project/member-ask-server');
    const root = mkCleanRoot('r9-l6aa1-u4-');
    const harness = makeQuestionsHarness(root);
    const srv = createMemberAskServer({
      scope: { ...harness.scope, memberId: 'qoder' },
      memberQuestions: harness.questions,
    });
    try {
      const { port } = await srv.listen();
      const headers = {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${srv.getAuthToken()}`,
      };
      const call = (id, args) => makeHttpRequest({
        port,
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'my_agent_ask', arguments: args },
        }),
      });

      // 非法字段与超限字段全拒（to 已改为可省，不再因缺 to 被拒）
      const badArgsList = [
        { reason: 'r', question: 'q', to: 'owner', extra: 'x' },
        { reason: 'r' },
        { question: 'q' },
        { reason: 'r', question: '   \n ', to: 'owner' },
        { reason: 'a'.repeat(2049), question: 'q', to: 'owner' },
        { reason: 'r', question: 'q'.repeat(8193), to: 'owner' },
        { reason: 'r', question: 'q', to: 't'.repeat(129) },
        { reason: 123, question: 'q', to: 'owner' },
        { reason: 'r', question: 'q', to: 123 },
      ];
      for (let i = 0; i < badArgsList.length; i += 1) {
        const bad = await call(`bad-${i}`, badArgsList[i]);
        assert.strictEqual(bad.json.error.code, -32602, `非法参数 #${i} 必须返回 -32602`);
      }

      // 省掉 to 默认视为空串且正常登记；第 1 问打开中 → 第 2 问拒 QUESTION_OPEN
      const q1Res = await call('q1', { reason: 'r1', question: '第 1 问（可省 to）？' });
      assert.strictEqual(q1Res.json.result.isError, false);
      const qConcurrent = await call('q-concurrent', { reason: 'r2', question: '并发第 2 问？', to: 'owner' });
      assert.strictEqual(qConcurrent.json.error.data.code, 'QUESTION_OPEN');

      // 关掉 1 2 3 问后，第 4 问拒 QUESTION_LIMIT
      for (let idx = 1; idx <= 3; idx += 1) {
        const blocked = harness.store.read().events.filter((e) => e.action === 'member.blocked')[idx - 1];
        await harness.questions.cancel(blocked.host.questionId, harness.owner);
        if (idx < 3) {
          const next = await call(`q${idx + 1}`, { reason: `r${idx + 1}`, question: `第 ${idx + 1} 问？`, to: 'owner' });
          assert.strictEqual(next.json.result.isError, false);
        }
      }
      const q4 = await call('q4', { reason: 'r4', question: '第 4 问？', to: 'owner' });
      assert.strictEqual(q4.json.error.data.code, 'QUESTION_LIMIT');
    } finally {
      await srv.close({ force: true });
      harness.close();
      cleanupTree(root);
    }
  });

  // ---------------- Component gates: acp.js / gen-profile.js + sb / session-store / launcher / qoder-writer ----------------
  await test('R9L6AA1-C1 acp.js assertMcpSurface：仅放行单个宿主 127.0.0.1 HTTP my_agent，拒非本机/错头/额外字段/Qoder stdio', async () => {
    const validToken = 'a'.repeat(64);
    const validServer = {
      type: 'http',
      name: 'my_agent',
      url: 'http://127.0.0.1:45678/mcp',
      headers: [{ name: 'Authorization', value: `Bearer ${validToken}` }],
    };
    const normalized = acp.assertMcpSurface([validServer], { allowStdio: false });
    assert.deepStrictEqual(normalized, [validServer]);

    const badServers = [
      { ...validServer, name: 'other' },
      { ...validServer, url: 'http://localhost:45678/mcp' },
      { ...validServer, url: 'http://0.0.0.0:45678/mcp' },
      { ...validServer, url: 'http://127.0.0.1:80/mcp' },
      { ...validServer, url: 'http://127.0.0.1:45678/other' },
      { ...validServer, headers: [] },
      { ...validServer, headers: [{ name: 'Authorization', value: 'Bearer short' }] },
      { ...validServer, headers: [{ name: 'X-Custom', value: `Bearer ${validToken}` }] },
      { ...validServer, command: '/usr/local/bin/node' },
      { ...validServer, tools: ['my_agent_ask', 'Bash'] },
    ];
    for (const s of badServers) {
      assert.throws(() => acp.assertMcpSurface([s], { allowStdio: false }), { code: 'ACP_MCP_SURFACE_REJECTED' });
    }
    assert.throws(
      () => acp.assertMcpSurface([{ name: 'my_agent', type: 'stdio', command: '/fake/node' }], { allowStdio: false }),
      { code: 'ACP_MCP_SURFACE_REJECTED' }
    );
  });

  await test('R9L6AA1-C2 gen-profile.js + qoder-product.sb：MCP_PORT 严格校验且 sb 仅多一条 network-outbound', async () => {
    const sbRaw = fs.readFileSync(QODER_SB_PATH, 'utf8');
    const rule = '\n(if (param "MCP_PORT")\n  (allow network-outbound\n    (remote ip (string-append "localhost:" (param "MCP_PORT")))\n  )\n)\n';
    assert.ok(sbRaw.endsWith(rule.trimEnd()) || sbRaw.endsWith(rule), 'qoder-product.sb 末尾必须恰好为单条 MCP_PORT network-outbound 规则');
    const withoutRule = sbRaw.slice(0, sbRaw.lastIndexOf('(if (param "MCP_PORT")'));
    const restoredSha = crypto.createHash('sha256').update(withoutRule).digest('hex');
    assert.strictEqual(restoredSha, BASELINE_SB_SHA256, '去掉单条 MCP_PORT 规则后必须与基线 SHA 709d05da... 逐字节一致');

    const root = mkCleanRoot('r9-l6aa1-sb-');
    try {
      const { realHome } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'appdata');
      const copiesRoot = path.join(appDataRoot, 'copies');
      const projectDir = path.join(copiesRoot, 'proj1');
      const sandboxHome = path.join(appDataRoot, 'sbox-home');
      const sandboxTmp = path.join(appDataRoot, 'sbox-tmp');
      for (const d of [appDataRoot, copiesRoot, projectDir, sandboxHome, sandboxTmp]) {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        fs.chmodSync(d, 0o700);
      }

      const withoutMcp = genProfile.generateQoderProfile({
        realHome, appDataRoot, copiesRoot, sandboxHome, projectDir, sandboxTmp, proxyPort: 51000,
      });
      assert.strictEqual(withoutMcp.params.MCP_PORT, undefined);

      const withMcp = genProfile.generateQoderProfile({
        realHome, appDataRoot, copiesRoot, sandboxHome, projectDir, sandboxTmp, proxyPort: 51000, mcpPort: 52000,
      });
      assert.strictEqual(withMcp.params.MCP_PORT, '52000');
      assert.ok(withMcp.sbArgs.includes('MCP_PORT=52000'));

      for (const badPort of [51000, 80, 1023, 65536, 0, -1, 12.5, '52000 ', '', true, NaN]) {
        assert.throws(() => genProfile.generateQoderProfile({
          realHome, appDataRoot, copiesRoot, sandboxHome, projectDir, sandboxTmp, proxyPort: 51000, mcpPort: badPort,
        }), { code: 'INVALID_PORT' });
      }
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9L6AA1-C3 session-store + launcher：日志/会话目录令牌脱敏，不可扫描拒封存，孤儿扫描前保活端口', async () => {
    const { createMemberAskServer } = require('../project/member-ask-server');
    const root = mkCleanRoot('r9-l6aa1-seal-');
    try {
      const store = sessionStore.openSessionStore({ rootDir: path.join(root, 'store') });
      const key = {
        spaceId: 'spc-l6aa1', bindingEpoch: 0, bindingIdentity: 'b1',
        memberId: 'qoder', role: 'writer', verifiedFamily: 'alibaba',
      };
      const scope = {
        spaceId: 'spc-l6aa1', bindingEpoch: 0, runId: 'run-s1', round: 1, taskId: 'task-s1', attempt: 1,
      };
      const dir = store.sessionDirFor(key);
      store.openSession({
        scope, key,
        cli: { bin: '/fake/qoderclicn', version: '1.1.96', protocolVersion: 1 },
        capabilityEvidenceVersion: 'r9-p6b-v1',
        sessionDataDir: dir,
        cwdIdentity: 'cwd-s1',
      });
      const mcpToken = 'f'.repeat(64);
      const jsonlPath = path.join(dir, 'projects', 'p', 'sess-1.jsonl');
      fs.mkdirSync(path.dirname(jsonlPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(jsonlPath, JSON.stringify({ headers: [{ name: 'Authorization', value: `Bearer ${mcpToken}` }] }) + '\n', { mode: 0o600 });

      // 不可读文件导致扫描失败 → 必须拒绝封存
      const unreadable = path.join(dir, 'projects', 'p', 'locked.log');
      fs.writeFileSync(unreadable, 'locked', { mode: 0o000 });
      assert.throws(() => store.sealSession({ key, sessionDataDir: dir, redactTokens: [mcpToken] }), { code: 'SESSION_TOKEN_SCAN_FAILED' });
      fs.chmodSync(unreadable, 0o600);
      fs.unlinkSync(unreadable);

      const sealed = store.sealSession({ key, sessionDataDir: dir, redactTokens: [mcpToken] });
      assert.ok(sealed.sessionDirHash);
      const contentAfter = fs.readFileSync(jsonlPath, 'utf8');
      assert.strictEqual(contentAfter.includes(mcpToken), false, '封存前必须完成令牌脱敏');
      assert.ok(contentAfter.includes('[REDACTED_MCP_TOKEN]'));
      store.close();

      // launcher.redactProxyCredentials 对 MCP Bearer 脱敏
      const redacted = launcherMod.redactProxyCredentials(`Authorization: Bearer ${mcpToken}`, [mcpToken]);
      assert.strictEqual(redacted.includes(mcpToken), false);

      // launcher stopAndWait 孤儿未清前保持 askServer 端口占用并拒绝迟到请求
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'app');
      const copiesRoot = path.join(appDataRoot, 'copies');
      const projectDir = path.join(copiesRoot, 'proj1');
      const sandboxHome = path.join(appDataRoot, 'sbox-home');
      const sandboxTmp = path.join(appDataRoot, 'sbox-tmp');
      const stagingRoot = path.join(appDataRoot, 'staging');
      for (const d of [appDataRoot, copiesRoot, projectDir, sandboxHome, sandboxTmp, stagingRoot]) {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        fs.chmodSync(d, 0o700);
      }
      const askSrv = createMemberAskServer({
        scope: { spaceId: 'spc-l6aa1', bindingEpoch: 0, runId: 'run-l1', taskId: 'task-l1', attempt: 1, memberId: 'qoder' },
        requireOrphanScanBeforeClose: true,
      });
      await askSrv.listen();
      let simOrphans = [999888];
      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' } }),
        processScanner: async () => simOrphans,
        spawnFn: () => makeFakeAcpChild({ handler: () => {} }),
      });
      const handle = await launcher.prepare({
        realHome, appDataRoot, copiesRoot, projectDir, sandboxHome, sandboxTmp, stagingRoot,
        cliBin: fakeCliBin, mode: 'acp', askServer: askSrv,
      });
      assert.strictEqual(handle.mcpPort, undefined, 'handle 绝不对外暴露 mcpPort');
      assert.strictEqual(handle.mcpToken, undefined, 'handle 绝不对外暴露 mcpToken');
      await launcher.probe(handle);
      await launcher.launch(handle);
      const stop1 = await launcher.stopAndWait(handle);
      assert.strictEqual(stop1.orphanCheckPassed, false);
      assert.strictEqual(stop1.portHeld, true);
      assert.strictEqual((await tryBind127(askSrv.port)).bound, false);
      simOrphans = [];
      const stop2 = await launcher.stopAndWait(handle);
      assert.strictEqual(stop2.orphanCheckPassed, true);
      assert.strictEqual(stop2.portHeld, false);
      assert.strictEqual((await tryBind127(askSrv.port)).bound, true);
      await launcher.dispose(handle);
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9L6AA1-C4 qoder-writer.js 启动前门禁：未准入/握手缺失/令牌不符绝不发 prompt；准入后完整脱敏', async () => {
    const root = mkCleanRoot('r9-l6aa1-qw-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'app');
      const projDir = path.join(root, 'proj');
      fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"p","scripts":{"test":"node t.js"}}');
      fs.writeFileSync(path.join(projDir, 't.js'), 'console.log("ok");\n');
      const bind = createFolderRegistry().bind(projDir);
      assert.strictEqual(bind.ok, true);
      const binding = Object.assign({}, bind.binding, { spaceId: 'spc-l6aa1', bindingEpoch: 0, bindingIdentity: 'b1' });

      // 1) 基线准入 askSupported=false → 即使 enableAskA1=true 也拒绝发 prompt
      let promptsSent = 0;
      const launcherDenied = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' } }),
        processScanner: async () => [],
        spawnFn: () => makeFakeAcpChild({
          handler: (msg, emitOut) => {
            if (msg.method === 'initialize') emitOut({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'q', version: '1.1.96' } } });
            else if (msg.method === 'session/new') emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-deny' } });
            else if (msg.method === 'session/prompt') {
              promptsSent += 1;
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }
          },
        }),
      });
      const qwDenied = qoderWriterMod.createQoderSandboxWriter({
        launcher: launcherDenied,
        tunTrustGate: createTrustGate(makeFakeNetwork()),
        tunTrustStorePath: path.join(appDataRoot, 'tun.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });
      const deniedRes = await qwDenied.runSandboxedAcpWriteAndFreeze({
        runId: 'r-deny', binding, instruction: 'hi', enableAskA1: true,
      });
      assert.strictEqual(deniedRes.ok, false);
      assert.strictEqual(deniedRes.error, 'ASK_A1_NOT_ADMITTED');
      assert.strictEqual(promptsSent, 0);

      // 2) 合成测试 store 登记 askSupported:true 后，缺失握手 → MCP_HANDSHAKE_MISSING，绝不发 prompt
      const store = sessionStore.openSessionStore({ rootDir: path.join(appDataRoot, 'custom-store') });
      store.registerAdmission({
        cliVersion: '1.1.96',
        protocolVersion: 1,
        capability: 'acp-resume',
        evidenceRef: 'synthetic-test-only',
        meta: { askSupported: true, mcpServersAllowed: ['my_agent'] },
      });
      const noHandshakeRes = await qwDenied.runSandboxedAcpWriteAndFreeze({
        runId: 'r-nohs',
        binding,
        instruction: 'hi',
        sessionStore: store,
        enableAskA1: true,
        askOptions: { handshakeMode: 'eager', handshakeWaitMs: 120 },
      });
      assert.strictEqual(noHandshakeRes.ok, false);
      assert.strictEqual(noHandshakeRes.error, 'MCP_HANDSHAKE_MISSING');
      assert.strictEqual(promptsSent, 0);

      // 3) 假 ACP 子进程完成合法 Bearer HTTP MCP 握手 → 发 prompt 成功，会话文件与日志中的令牌均被脱敏
      let capturedToken = null;
      const launcherOk = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' } }),
        processScanner: async () => [],
        spawnFn: (_cmd, _argv, opts) => makeFakeAcpChild({
          handler: (msg, emitOut) => {
            if (msg.method === 'initialize') {
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, agentInfo: { name: 'q', version: '1.1.96' } } });
            } else if (msg.method === 'session/new') {
              const srvCfg = msg.params.mcpServers[0];
              const url = new URL(srvCfg.url);
              const auth = srvCfg.headers[0].value;
              capturedToken = auth.replace(/^Bearer\s+/, '');
              // 把令牌故意写进 jsonl 与 qodercli.log，验证封存与读日志脱敏
              const pDir = path.join(opts.env.HOME, '.qoder-cn', 'projects', 'p');
              const lDir = path.join(opts.env.HOME, '.qoder-cn', 'logs');
              fs.mkdirSync(pDir, { recursive: true, mode: 0o700 });
              fs.mkdirSync(lDir, { recursive: true, mode: 0o700 });
              fs.writeFileSync(path.join(pDir, 's-ok.jsonl'), `{"token":"${capturedToken}"}\n`);
              fs.writeFileSync(path.join(lDir, 'qodercli.log'), `Authorization: ${auth}\n`);

              Promise.resolve().then(async () => {
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: auth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
                });
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: auth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
                });
                // 模拟真实 qoderclicn 1.1.96 握手时试探 prompts/list（-32601 拒收但不阻塞后续正常流程）
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: auth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'prompts/list' }),
                });
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-ok' } });
              });
            } else if (msg.method === 'session/prompt') {
              promptsSent += 1;
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }
          },
        }),
      });
      const qwOk = qoderWriterMod.createQoderSandboxWriter({
        launcher: launcherOk,
        tunTrustGate: createTrustGate(makeFakeNetwork()),
        tunTrustStorePath: path.join(appDataRoot, 'tun2.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });
      const okRes = await qwOk.runSandboxedAcpWriteAndFreeze({
        runId: 'r-ok',
        binding,
        instruction: 'hi',
        sessionStore: store,
        enableAskA1: true,
        askOptions: { handshakeMode: 'eager', handshakeWaitMs: 1500 },
      });
      assert.strictEqual(okRes.ok, true, JSON.stringify(okRes));
      assert.strictEqual(promptsSent, 1);
      assert.ok(capturedToken && capturedToken.length === 64);
      const sealedJsonl = fs.readFileSync(path.join(okRes.sealedSessionRecord.sessionDataDir, 'projects', 'p', 's-ok.jsonl'), 'utf8');
      assert.strictEqual(sealedJsonl.includes(capturedToken), false, '封存后的会话目录不能残留令牌');
      // P3-6：先断言真的读到了 qodercli.log 且含脱敏占位符，再断言无明文令牌
      assert.ok(okRes.sanitizedLogs && Array.isArray(okRes.sanitizedLogs.files) && okRes.sanitizedLogs.files.length >= 1, '必须读到至少一份日志');
      const qoderLogEntry = okRes.sanitizedLogs.files.find((f) => f.relPath === 'qodercli.log');
      assert.ok(qoderLogEntry, '必须读到 qodercli.log');
      assert.ok(qoderLogEntry.content.includes('[REDACTED_MCP_TOKEN]'), 'qodercli.log 必须含 [REDACTED_MCP_TOKEN]');
      assert.strictEqual(qoderLogEntry.content.includes(capturedToken), false);
      const logsText = JSON.stringify(okRes.sanitizedLogs || {});
      assert.strictEqual(logsText.includes(capturedToken), false, '脱敏日志不能残留令牌');
      await okRes.cleanup();
      store.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- L6aAF ① (P2-1): handshakeMode 非 eager 一律拒发 prompt ----------------
  await test('R9L6AAF-1 P2-1：handshakeMode 为 lazy 或未知值时直接走异常收尾，绝不发 prompt', async () => {
    const root = mkCleanRoot('r9-l6aaf-p21-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'app');
      const projDir = path.join(root, 'proj');
      fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"p","scripts":{"test":"node t.js"}}');
      fs.writeFileSync(path.join(projDir, 't.js'), 'console.log("ok");\n');
      const bind = createFolderRegistry().bind(projDir);
      assert.strictEqual(bind.ok, true);
      const binding = Object.assign({}, bind.binding, { spaceId: 'spc-l6aaf', bindingEpoch: 0, bindingIdentity: 'b1' });

      const store = sessionStore.openSessionStore({ rootDir: path.join(appDataRoot, 'store') });
      store.registerAdmission({
        cliVersion: '1.1.96',
        protocolVersion: 1,
        capability: 'acp-resume',
        evidenceRef: 'synthetic-test-only',
        meta: { askSupported: true, mcpServersAllowed: ['my_agent'] },
      });

      let promptsSent = 0;
      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' } }),
        processScanner: async () => [],
        spawnFn: () => makeFakeAcpChild({
          handler: (msg, emitOut) => {
            if (msg.method === 'initialize') emitOut({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'q', version: '1.1.96' } } });
            else if (msg.method === 'session/new') emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-lazy' } });
            else if (msg.method === 'session/prompt') {
              promptsSent += 1;
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }
          },
        }),
      });
      const qw = qoderWriterMod.createQoderSandboxWriter({
        launcher,
        tunTrustGate: createTrustGate(makeFakeNetwork()),
        tunTrustStorePath: path.join(appDataRoot, 'tun.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });

      for (const badMode of ['lazy', 'unknown']) {
        const res = await qw.runSandboxedAcpWriteAndFreeze({
          runId: `r-${badMode}`,
          binding,
          instruction: 'hi',
          sessionStore: store,
          enableAskA1: true,
          askOptions: { handshakeMode: badMode },
        });
        assert.strictEqual(res.ok, false, `handshakeMode=${badMode} 必须失败`);
        assert.strictEqual(res.error, 'UNSUPPORTED_HANDSHAKE_MODE');
        assert.strictEqual(promptsSent, 0);
      }
      store.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- L6aAF ② (P2-2): MCP_TOKEN_MISMATCH & MCP_SURFACE_VIOLATION ----------------
  await test('R9L6AAF-2a P2-2：握手期收到错令牌请求 → MCP_TOKEN_MISMATCH 且 promptsSent===0', async () => {
    const root = mkCleanRoot('r9-l6aaf-p22a-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'app');
      const projDir = path.join(root, 'proj');
      fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"p","scripts":{"test":"node t.js"}}');
      const binding = Object.assign({}, createFolderRegistry().bind(projDir).binding, { spaceId: 'spc-l6aaf', bindingEpoch: 0, bindingIdentity: 'b1' });
      const store = sessionStore.openSessionStore({ rootDir: path.join(appDataRoot, 'store') });
      store.registerAdmission({
        cliVersion: '1.1.96',
        protocolVersion: 1,
        capability: 'acp-resume',
        evidenceRef: 'synthetic-test-only',
        meta: { askSupported: true, mcpServersAllowed: ['my_agent'] },
      });

      let promptsSent = 0;
      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' } }),
        processScanner: async () => [],
        spawnFn: () => makeFakeAcpChild({
          handler: (msg, emitOut) => {
            if (msg.method === 'initialize') {
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'q', version: '1.1.96' } } });
            } else if (msg.method === 'session/new') {
              const srvCfg = msg.params.mcpServers[0];
              const url = new URL(srvCfg.url);
              const goodAuth = srvCfg.headers[0].value;
              const badAuth = `Bearer ${'0'.repeat(64)}`;
              Promise.resolve().then(async () => {
                // 先发一次错令牌触发 auth_failed=1，再完成合法握手确保走的是 auth_failed 门禁而不是 MCP_HANDSHAKE_MISSING
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: badAuth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
                });
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: goodAuth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
                });
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: goodAuth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
                });
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-tok-err' } });
              });
            } else if (msg.method === 'session/prompt') {
              promptsSent += 1;
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }
          },
        }),
      });
      const qw = qoderWriterMod.createQoderSandboxWriter({
        launcher,
        tunTrustGate: createTrustGate(makeFakeNetwork()),
        tunTrustStorePath: path.join(appDataRoot, 'tun.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });
      const res = await qw.runSandboxedAcpWriteAndFreeze({
        runId: 'r-tok-err',
        binding,
        instruction: 'hi',
        sessionStore: store,
        enableAskA1: true,
        askOptions: { handshakeMode: 'eager', handshakeWaitMs: 1500 },
      });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.error, 'MCP_TOKEN_MISMATCH');
      assert.strictEqual(promptsSent, 0);
      store.close();
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9L6AAF-2b P2-2：握手期调用非白名单工具 → MCP_SURFACE_VIOLATION 且 promptsSent===0', async () => {
    const root = mkCleanRoot('r9-l6aaf-p22b-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'app');
      const projDir = path.join(root, 'proj');
      fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"p","scripts":{"test":"node t.js"}}');
      const binding = Object.assign({}, createFolderRegistry().bind(projDir).binding, { spaceId: 'spc-l6aaf', bindingEpoch: 0, bindingIdentity: 'b1' });
      const store = sessionStore.openSessionStore({ rootDir: path.join(appDataRoot, 'store') });
      store.registerAdmission({
        cliVersion: '1.1.96',
        protocolVersion: 1,
        capability: 'acp-resume',
        evidenceRef: 'synthetic-test-only',
        meta: { askSupported: true, mcpServersAllowed: ['my_agent'] },
      });

      let promptsSent = 0;
      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' } }),
        processScanner: async () => [],
        spawnFn: () => makeFakeAcpChild({
          handler: (msg, emitOut) => {
            if (msg.method === 'initialize') {
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'q', version: '1.1.96' } } });
            } else if (msg.method === 'session/new') {
              const srvCfg = msg.params.mcpServers[0];
              const url = new URL(srvCfg.url);
              const goodAuth = srvCfg.headers[0].value;
              Promise.resolve().then(async () => {
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: goodAuth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
                });
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: goodAuth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
                });
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: goodAuth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'Bash', arguments: {} } }),
                });
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-surf-err' } });
              });
            } else if (msg.method === 'session/prompt') {
              promptsSent += 1;
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }
          },
        }),
      });
      const qw = qoderWriterMod.createQoderSandboxWriter({
        launcher,
        tunTrustGate: createTrustGate(makeFakeNetwork()),
        tunTrustStorePath: path.join(appDataRoot, 'tun.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });
      const res = await qw.runSandboxedAcpWriteAndFreeze({
        runId: 'r-surf-err',
        binding,
        instruction: 'hi',
        sessionStore: store,
        enableAskA1: true,
        askOptions: { handshakeMode: 'eager', handshakeWaitMs: 1500 },
      });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.error, 'MCP_SURFACE_VIOLATION');
      assert.strictEqual(promptsSent, 0);
      store.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- L6aAF ③ (P2-3): launcher.prepare 禁裸 mcpPort ----------------
  await test('R9L6AAF-3 P2-3：launcher.prepare 传裸 mcpPort 不传 askServer → BARE_MCP_PORT_FORBIDDEN 且无含 MCP_PORT 的 .sb 落盘', async () => {
    const root = mkCleanRoot('r9-l6aaf-p23-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'app');
      const copiesRoot = path.join(appDataRoot, 'copies');
      const projectDir = path.join(copiesRoot, 'proj1');
      const sandboxHome = path.join(appDataRoot, 'sbox-home');
      const sandboxTmp = path.join(appDataRoot, 'sbox-tmp');
      const stagingRoot = path.join(appDataRoot, 'staging');
      for (const d of [appDataRoot, copiesRoot, projectDir, sandboxHome, sandboxTmp, stagingRoot]) {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        fs.chmodSync(d, 0o700);
      }
      const launcher = launcherMod.createSandboxLauncher();
      await assert.rejects(
        () => launcher.prepare({
          realHome, appDataRoot, copiesRoot, projectDir, sandboxHome, sandboxTmp, stagingRoot,
          cliBin: fakeCliBin, mode: 'acp', mcpPort: 7897,
        }),
        { code: 'BARE_MCP_PORT_FORBIDDEN' }
      );
      const tmpFiles = fs.readdirSync(sandboxTmp);
      assert.strictEqual(tmpFiles.length, 0, '拒绝裸 mcpPort 时不能留下任何 .sb profile');
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- L6aAF ⑤ (P3-3): 裸 MCP 令牌脱敏（qoder-writer + acp error.data） ----------------
  await test('R9L6AAF-4 P3-3：无 Bearer 前缀的裸 MCP 令牌在 qoder-writer detail 与 acp error.data 中均被脱敏', async () => {
    const root = mkCleanRoot('r9-l6aaf-p33-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'app');
      const projDir = path.join(root, 'proj');
      fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"p","scripts":{"test":"node t.js"}}');
      const binding = Object.assign({}, createFolderRegistry().bind(projDir).binding, { spaceId: 'spc-l6aaf', bindingEpoch: 0, bindingIdentity: 'b1' });
      const store = sessionStore.openSessionStore({ rootDir: path.join(appDataRoot, 'store') });
      store.registerAdmission({
        cliVersion: '1.1.96',
        protocolVersion: 1,
        capability: 'acp-resume',
        evidenceRef: 'synthetic-test-only',
        meta: { askSupported: true, mcpServersAllowed: ['my_agent'] },
      });

      // 先单测 acp.js error.message 与 error.data 中的裸令牌脱敏
      const bareTok = 'e'.repeat(64);
      const sides = { client: null, agent: null };
      const clientOnly = acp.createAcpClient({
        transport: {
          write(chunk) {
            const msg = JSON.parse(String(chunk).trim());
            queueMicrotask(() => {
              if (msg.method === 'initialize') {
                sides.client(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'q', version: '1.1.96' } } }) + '\n');
              } else if (msg.method === 'session/new') {
                sides.client(JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32000, message: `leak ${bareTok}`, data: { nested: `raw:${bareTok}` } },
                }) + '\n');
              }
            });
          },
          onData(cb) { sides.client = cb; },
        },
      });
      await clientOnly.initialize({});
      await assert.rejects(
        () => clientOnly.newSession({
          cwd: projDir,
          mcpServers: [{ type: 'http', name: 'my_agent', url: 'http://127.0.0.1:45678/mcp', headers: [{ name: 'Authorization', value: `Bearer ${bareTok}` }] }],
        }),
        (err) => err && err.code === 'ACP_AGENT_ERROR'
          && !err.message.includes(bareTok)
          && !JSON.stringify(err.data).includes(bareTok)
      );
      clientOnly.close();

      // 再测 qoder-writer prompt 错误带裸令牌时 detail 也被脱敏
      let capturedToken = null;
      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' } }),
        processScanner: async () => [],
        spawnFn: () => makeFakeAcpChild({
          handler: (msg, emitOut) => {
            if (msg.method === 'initialize') {
              emitOut({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'q', version: '1.1.96' } } });
            } else if (msg.method === 'session/new') {
              const srvCfg = msg.params.mcpServers[0];
              const url = new URL(srvCfg.url);
              const auth = srvCfg.headers[0].value;
              capturedToken = auth.replace(/^Bearer\s+/, '');
              Promise.resolve().then(async () => {
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: auth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
                });
                await makeHttpRequest({
                  port: Number(url.port),
                  headers: { Host: `127.0.0.1:${url.port}`, 'Content-Type': 'application/json', Authorization: auth },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
                });
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-bare' } });
              });
            } else if (msg.method === 'session/prompt') {
              emitOut({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `bare token=${capturedToken}` } });
            }
          },
        }),
      });
      const qw = qoderWriterMod.createQoderSandboxWriter({
        launcher,
        tunTrustGate: createTrustGate(makeFakeNetwork()),
        tunTrustStorePath: path.join(appDataRoot, 'tun.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });
      const res = await qw.runSandboxedAcpWriteAndFreeze({
        runId: 'r-bare',
        binding,
        instruction: 'hi',
        sessionStore: store,
        enableAskA1: true,
        askOptions: { handshakeMode: 'eager', handshakeWaitMs: 1500 },
      });
      assert.strictEqual(res.ok, false);
      assert.ok(capturedToken);
      assert.strictEqual(String(res.detail || '').includes(capturedToken), false, 'qoder-writer detail 必须脱敏裸 MCP 令牌');
      store.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- L6aAF ⑥ (P3-5): listen 端口冲突重试与耗尽 ----------------
  await test('R9L6AAF-5 P3-5：askServer listen 命中 proxyPort 或低端口时关闭并重试；全部冲突抛 ASK_SERVER_PORT_COLLISION', async () => {
    const { createMemberAskServer } = require('../project/member-ask-server');
    const closedPorts = [];
    const sequence = [54321, 80, 54322];
    let idx = 0;
    const fakeListenOnce = async () => {
      const port = sequence[idx++];
      return {
        port,
        srv: {
          close(cb) { closedPorts.push(port); if (cb) cb(); },
        },
      };
    };
    const srv = createMemberAskServer({
      scope: { spaceId: 'spc-l6aaf', bindingEpoch: 0, runId: 'r1', taskId: 't1', attempt: 1, memberId: 'qoder' },
      proxyPort: 54321,
      listenOnce: fakeListenOnce,
    });
    const res = await srv.listen();
    assert.strictEqual(res.port, 54322);
    assert.deepStrictEqual(closedPorts, [54321, 80]);
    await srv.close({ force: true });

    const allCollide = createMemberAskServer({
      scope: { spaceId: 'spc-l6aaf', bindingEpoch: 0, runId: 'r2', taskId: 't1', attempt: 1, memberId: 'qoder' },
      proxyPort: 54321,
      listenOnce: async () => ({ port: 54321, srv: { close(cb) { if (cb) cb(); } } }),
    });
    await assert.rejects(() => allCollide.listen(), { code: 'ASK_SERVER_PORT_COLLISION' });
  });

  // ---------------- L6aAF ⑧ (P3-7): allowStdioMcp 默认 false ----------------
  await test('R9L6AAF-6 P3-7：acp.assertMcpSurface 与 createAcpClient 默认拒绝 stdio MCP', async () => {
    const stdioCfg = { name: 'my_agent', type: 'stdio', command: '/fake/node', args: ['a.js'], tools: ['my_agent_ask'] };
    assert.throws(() => acp.assertMcpSurface([stdioCfg]), { code: 'ACP_MCP_SURFACE_REJECTED' });
    let client = null;
    try {
      const sides = { client: null };
      client = acp.createAcpClient({
        transport: {
          write(chunk) {
            const m = JSON.parse(String(chunk).trim());
            if (m.method === 'initialize') {
              queueMicrotask(() => sides.client(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'q', version: '1.1.96' } } }) + '\n'));
            }
          },
          onData(cb) { sides.client = cb; },
        },
      });
      await client.initialize({});
      assert.throws(() => client.newSession({ cwd: '/tmp', mcpServers: [stdioCfg] }), { code: 'ACP_MCP_SURFACE_REJECTED' });
    } finally {
      if (client) client.close();
    }
  });
}

module.exports = { runR9AskServerTests };

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runR9AskServerTests(async (name, fn) => {
      try {
        await fn();
        passed += 1;
        console.log('  ok  ' + name);
      } catch (err) {
        failed += 1;
        console.log('FAIL  ' + name + '\n      ' + (err && (err.stack || err.message)));
      }
    });
    console.log(`\n=== r9-ask-server: ${passed} passed, ${failed} failed ===`);
    process.exitCode = failed ? 1 : 0;
  })();
}
