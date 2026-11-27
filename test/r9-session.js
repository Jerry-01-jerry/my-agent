'use strict';
// R9-P3：会话与能力索引（二期 L3）单元测试。
// 覆盖：两项目/角色/家族隔离、假新 PID 跨进程续接、重绑、未知用量、CLI 版本变化、
// 加载失败、取消后迟到帧、只读冻结暂存重建、孤儿扫描失败拒绝重启、会话目录散列变化、
// 撤销目录删除失败禁止派工、加载历史零副作用、ACP 帧与权限边界。
// 全部用本地假 ACP（进程内回环管道），不启动真实 CLI、不联网。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { canonicalRealpath } = require('../scripts/sandbox/gen-profile');
const launcher = require('../workers/sandbox/launcher');
const { openMemberEventStore } = require('../project/member-events');
const sessionStore = require('../workers/harness/session-store');
const acp = require('../workers/harness/acp');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function expectCodeSync(fn, code) {
  try {
    fn();
  } catch (err) {
    assert.strictEqual(err.code, code, `期望 ${code}，实际 ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`期望抛 ${code}，但顺利返回`);
}

async function expectCode(fn, code) {
  try {
    await fn();
  } catch (err) {
    assert.strictEqual(err.code, code, `期望 ${code}，实际 ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`期望抛 ${code}，但顺利返回`);
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
};

// ---------------------------------------------------------------- 夹具

function makeBase() {
  const base = canonicalRealpath(fs.mkdtempSync(path.join(os.tmpdir(), 'r9p3-')));
  fs.chmodSync(base, 0o700);
  return base;
}

function rmTree(p) {
  if (!fs.existsSync(p)) return;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        fs.chmodSync(child, 0o700);
        walk(child);
      } else if (entry.isFile()) {
        fs.chmodSync(child, 0o600);
      }
    }
  };
  fs.chmodSync(p, 0o700);
  walk(p);
  fs.rmSync(p, { recursive: true, force: true });
}

// 冻结暂存夹具：结构照 test/r9-launcher.js 的 makeFixtureTree。
function makeStagingFixture() {
  const base = makeBase();
  const realHome = path.join(base, 'real-home');
  const appDataRoot = path.join(base, 'app-data');
  const copiesRoot = path.join(appDataRoot, 'copies');
  const projectDir = path.join(copiesRoot, 'copy-run1');
  const stagingRoot = path.join(appDataRoot, 'staging');
  for (const dir of [realHome, path.join(realHome, '.qoder-cn'), appDataRoot, copiesRoot, projectDir, stagingRoot]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  fs.writeFileSync(path.join(projectDir, 'index.js'), 'module.exports = 1;\n');
  fs.mkdirSync(path.join(projectDir, 'sub'), { mode: 0o700 });
  fs.chmodSync(path.join(projectDir, 'sub'), 0o700);
  fs.writeFileSync(path.join(projectDir, 'sub', 'b.txt'), 'b\n');
  return {
    base, realHome, appDataRoot, copiesRoot, projectDir, stagingRoot,
    cleanup() { rmTree(base); },
  };
}

function openEvents(dataDir, spaceId) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  return openMemberEventStore({
    dataDir,
    spaceId,
    now: () => 1_700_000_000_000,
    authorize: () => true,
    secrets: [],
  });
}

const KEY_A = Object.freeze({
  spaceId: 'spc-r9p3a', bindingEpoch: 0, bindingIdentity: 'bind-1',
  memberId: 'muse-w', role: 'writer', verifiedFamily: 'qoder',
});
const SCOPE_A = Object.freeze({
  spaceId: 'spc-r9p3a', bindingEpoch: 0, runId: 'run-1', round: 1, taskId: 'task-1', attempt: 1,
});
const CLI = Object.freeze({ bin: '/fake/qodercli', version: '1.0.0', protocolVersion: 1 });
const EXPECT_A = Object.freeze({
  bindingEpoch: 0, bindingIdentity: 'bind-1', verifiedFamily: 'qoder',
  cliVersion: '1.0.0', protocolVersion: 1, capabilityEvidenceVersion: 'ev-0',
  cwdIdentity: 'cwd-1', lastCheckpointId: null,
});

function baseOpenArgs(overrides = {}) {
  return Object.assign({
    scope: SCOPE_A,
    key: KEY_A,
    cli: CLI,
    capabilityEvidenceVersion: 'ev-0',
    sessionDataDir: null, // 由夹具填
    cwdIdentity: 'cwd-1',
    lastCheckpointId: null,
    method: 'new-from-notes',
  }, overrides);
}

// ---------------------------------------------------------------- 假 ACP

function makePipePair({ chunkSize = 0 } = {}) {
  const sides = { client: { onData: null }, agent: { onData: null } };
  const deliver = (side, text) => {
    const parts = [];
    if (chunkSize > 0) {
      for (let i = 0; i < text.length; i += chunkSize) parts.push(text.slice(i, i + chunkSize));
    } else {
      parts.push(text);
    }
    for (const part of parts) queueMicrotask(() => { if (sides[side].onData) sides[side].onData(part); });
  };
  return {
    sides,
    clientTransport: {
      write(chunk) { deliver('agent', String(chunk)); },
      onData(cb) { sides.client.onData = cb; },
    },
    agentTransport: {
      write(chunk) { deliver('client', String(chunk)); },
      onData(cb) { sides.agent.onData = cb; },
    },
  };
}

// 假 agent 自己的行读取器（不复用被测 acp 的帧读取器，避免自证）。
function makeLineReader(onMessage) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    for (let lf = buffer.indexOf('\n'); lf !== -1; lf = buffer.indexOf('\n')) {
      const line = buffer.slice(0, lf);
      buffer = buffer.slice(lf + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { continue; }
      onMessage(msg);
    }
  };
}

function newAgentState() {
  return { sessions: new Map(), sessionById: new Map(), requests: [], responses: [], cancelled: 0, nextId: 1, pid: 1000 };
}

const sessKey = (cwd, id) => cwd + '\u0000' + id;

function createFakeAgent({ state, transport, opts = {} }) {
  const {
    supportsLoad = true,
    cliVersion = '1.0.0',
    replayPermission = false,
    replayToolCall = false,
    promptUpdates = [],
    promptUsage = null,
    holdPrompt = false,
    lateAfterCancel = [],
    promptResult = { stopReason: 'end_turn' },
  } = opts;
  const pendingPrompts = new Map();
  let seq = state.nextId;
  const send = (obj) => transport.write(JSON.stringify(obj) + '\n');
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
  const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
  const err = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  const handle = (msg) => {
    state.requests.push({ method: msg.method || null, id: msg.id ?? null, params: msg.params || null });
    if (!msg.method) { state.responses.push(msg); return; }

    if (msg.method === 'initialize') {
      ok(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: supportsLoad, promptCapabilities: { image: false, audio: false } },
        agentInfo: { name: 'fake-qoder', version: cliVersion },
      });
      return;
    }
    if (msg.method === 'session/new') {
      const id = 'sess-' + (seq++);
      const session = { id, cwd: msg.params.cwd, log: [] };
      state.sessions.set(sessKey(msg.params.cwd, id), session);
      state.sessionById.set(id, session);
      ok(msg.id, { sessionId: id });
      return;
    }
    if (msg.method === 'session/load') {
      if (!supportsLoad) { err(msg.id, -32601, 'method not found'); return; }
      const found = state.sessionById.get(msg.params.sessionId);
      const s = found && found.cwd === msg.params.cwd ? found : null;
      if (!s) { err(msg.id, -32002, 'session not found'); return; }
      for (const text of s.log) {
        notify('session/update', {
          sessionId: s.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      }
      if (replayPermission) {
        send({
          jsonrpc: '2.0', id: 900 + (seq++), method: 'session/request_permission',
          params: {
            sessionId: s.id,
            toolCall: { toolCallId: 'tc-read', title: 'read', kind: 'read', status: 'pending' },
            options: [
              { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
              { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
            ],
          },
        });
      }
      if (replayToolCall) {
        notify('session/update', {
          sessionId: s.id,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc-w', title: 'write', kind: 'edit', status: 'in_progress' },
        });
      }
      ok(msg.id, {});
      return;
    }
    if (msg.method === 'session/prompt') {
      const s = state.sessionById.get(msg.params.sessionId);
      if (!s) { err(msg.id, -32002, 'session not found'); return; }
      const text = (msg.params.prompt || []).map((p) => p.text).join('');
      s.log.push(text);
      for (const update of promptUpdates) notify('session/update', { sessionId: s.id, update });
      if (holdPrompt) { pendingPrompts.set(msg.id, { sessionId: s.id, cwd: s.cwd }); return; }
      ok(msg.id, Object.assign({}, promptResult, promptUsage ? { usage: promptUsage } : {}));
      return;
    }
    if (msg.method === 'session/cancel') {
      state.cancelled += 1;
      const sessionId = msg.params.sessionId;
      for (const text of lateAfterCancel) {
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      }
      for (const [id, info] of pendingPrompts) {
        if (info.sessionId !== sessionId) continue;
        pendingPrompts.delete(id);
        ok(id, { stopReason: 'cancelled' });
      }
      return;
    }
  };

  transport.onData(makeLineReader(handle));
  return { state, send, ok, err, notify };
}

function openClientClient(agentPair, opts = {}) {
  return acp.createAcpClient(Object.assign({ transport: agentPair.clientTransport, cancelTimeoutMs: 200 }, opts));
}

// ---------------------------------------------------------------- 套件

async function runR9SessionTests(test) {
  // ---------------- 1. 会话键
  await test('R9P3-1 会话键：六字段规范化 + 非法字段拒收 + 项目/角色/家族不同键', async () => {
    const k1 = sessionStore.makeSessionKey(KEY_A);
    assert.match(k1.keyId, /^s-[0-9a-f]{32}$/);
    assert.strictEqual(sessionStore.makeSessionKey(Object.assign({}, KEY_A)).keyId, k1.keyId, '同键必须稳定');
    assert.notStrictEqual(
      sessionStore.makeSessionKey(Object.assign({}, KEY_A, { spaceId: 'spc-r9p3b' })).keyId, k1.keyId, '两项目必须不同键');
    assert.notStrictEqual(
      sessionStore.makeSessionKey(Object.assign({}, KEY_A, { role: 'reviewer' })).keyId, k1.keyId, '角色必须参与键');
    assert.notStrictEqual(
      sessionStore.makeSessionKey(Object.assign({}, KEY_A, { verifiedFamily: 'kimi' })).keyId, k1.keyId, '家族必须参与键');
    assert.notStrictEqual(
      sessionStore.makeSessionKey(Object.assign({}, KEY_A, { bindingEpoch: 1 })).keyId, k1.keyId, '重绑必须换键');

    expectCodeSync(() => sessionStore.makeSessionKey(Object.assign({}, KEY_A, { memberId: '' })), 'INVALID_KEY');
    expectCodeSync(() => sessionStore.makeSessionKey(Object.assign({}, KEY_A, { role: 'admin' })), 'INVALID_KEY');
    expectCodeSync(() => sessionStore.makeSessionKey(Object.assign({}, KEY_A, { spaceId: 'bad space' })), 'INVALID_KEY');
    expectCodeSync(() => sessionStore.makeSessionKey(Object.assign({}, KEY_A, { bindingEpoch: -1 })), 'INVALID_KEY');
    expectCodeSync(() => sessionStore.makeSessionKey(Object.assign({}, KEY_A, { verifiedFamily: 'has\u0000nul' })), 'INVALID_KEY');
    expectCodeSync(() => sessionStore.makeSessionKey(Object.assign({}, KEY_A, { extra: 'x' })), 'INVALID_KEY');
  });

  // ---------------- 2. 打开与封存
  await test('R9P3-2 打开+封存：目录散列入索引、索引 0600/目录 0700、落 session.opened（attempt 作用域）', async () => {
    const base = makeBase();
    const events = openEvents(path.join(base, 'events'), 'spc-r9p3a');
    const store = sessionStore.openSessionStore({
      rootDir: path.join(base, 'store'),
      now: () => 1_700_000_000_000,
      appendEvent: (input) => events.appendInternal(input),
    });
    try {
      const dir = path.join(base, 'sessions', 's1');
      const opened = store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      assert.strictEqual(opened.state, 'open');
      assert.ok(fs.statSync(dir).isDirectory());
      assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700, '会话目录必须 0700');
      fs.writeFileSync(path.join(dir, 'state.json'), '{"turns":1}\n');
      const sealed = store.sealSession({ key: KEY_A, sessionDataDir: dir });
      assert.strictEqual(sealed.state, 'sealed');
      assert.match(sealed.sessionDirHash, /^[0-9a-f]{64}$/);

      const record = store.readRecord({ key: KEY_A });
      assert.strictEqual(record.sessionDirHash, sealed.sessionDirHash);
      assert.strictEqual(record.nativeSessionId, opened.nativeSessionId);
      const indexPath = path.join(base, 'store', 'index', record.keyId + '.json');
      assert.strictEqual(fs.statSync(indexPath).mode & 0o777, 0o600, '索引文件必须 0600');
      assert.strictEqual(fs.statSync(path.join(base, 'store', 'index')).mode & 0o777, 0o700);

      const { events: log } = events.read();
      const openedEvent = log.find((e) => e.action === 'session.opened');
      assert.ok(openedEvent, '必须落 session.opened');
      assert.strictEqual(openedEvent.who.role, 'host');
      assert.deepStrictEqual(openedEvent.scope, {
        spaceId: 'spc-r9p3a', bindingEpoch: 0, runId: 'run-1', round: 1, taskId: 'task-1', attempt: 1,
      });
      assert.strictEqual(openedEvent.host.memberId, 'muse-w');
      assert.strictEqual(openedEvent.host.method, 'new-from-notes');
    } finally {
      store.close();
      events.close();
      rmTree(base);
    }
  });

  // ---------------- 3. 两项目隔离
  await test('R9P3-3 两项目隔离：A 的会话不会出现在 B 的决策里；B 无索引默认笔记新开', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dirA = path.join(base, 'sessions', 'a');
      store.openSession(baseOpenArgs({ sessionDataDir: dirA }));
      store.sealSession({ key: KEY_A, sessionDataDir: dirA });
      const recA = store.readRecord({ key: KEY_A });

      const keyB = Object.assign({}, KEY_A, { spaceId: 'spc-r9p3b' });
      const decB = store.loadDecision({ key: keyB, expect: EXPECT_A });
      assert.strictEqual(decB.mode, 'new-from-notes');
      assert.strictEqual(decB.reason, 'NO_INDEX');
      assert.strictEqual(decB.record, null, 'B 项目不能看到 A 的索引');
      assert.strictEqual(store.readRecord({ key: keyB }), null);

      const decA = store.loadDecision({ key: KEY_A, expect: EXPECT_A });
      assert.strictEqual(decA.mode, 'new-from-notes', '未登记准入记录前不跨进程续接');
      assert.strictEqual(decA.reason, 'NO_ADMISSION_RECORD');
      assert.strictEqual(decA.record.nativeSessionId, recA.nativeSessionId);

      // 假 ACP 层面：拿 A 的 sessionId 到 B 的 cwd 加载 → 会话不存在
      const state = newAgentState();
      const pairA = makePipePair();
      const pairB = makePipePair();
      createFakeAgent({ state, transport: pairA.agentTransport });
      createFakeAgent({ state, transport: pairB.agentTransport });
      const clientA = openClientClient(pairA);
      const clientB = openClientClient(pairB);
      await clientA.initialize({});
      const sA = await clientA.newSession({ cwd: '/proj/a', mcpServers: [] });
      await clientB.initialize({});
      await expectCode(() => clientB.loadSession({ sessionId: sA.sessionId, cwd: '/proj/b', mcpServers: [] }), 'ACP_AGENT_ERROR');
      clientA.close();
      clientB.close();
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 4. 角色隔离
  await test('R9P3-4 角色隔离：复核员每次干净上下文，永不加载写手会话', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dir = path.join(base, 'sessions', 'w');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });

      const reviewerKey = Object.assign({}, KEY_A, { role: 'reviewer' });
      const dec = store.loadDecision({
        key: reviewerKey,
        expect: Object.assign({}, EXPECT_A, { role: 'reviewer' }),
      });
      assert.strictEqual(dec.mode, 'new-from-notes');
      assert.strictEqual(dec.reason, 'CLEAN_CONTEXT');
      assert.strictEqual(dec.cleanContext, true);
      assert.strictEqual(dec.record, null);
      assert.strictEqual(store.readRecord({ key: reviewerKey }), null);

      // 复核员即使硬塞写手的 sessionDataDir 也不会拿到写手记录
      const leaked = store.loadDecision({
        key: reviewerKey,
        expect: Object.assign({}, EXPECT_A, { nativeSessionId: store.readRecord({ key: KEY_A }).nativeSessionId }),
      });
      assert.strictEqual(leaked.mode, 'new-from-notes');
      assert.strictEqual(leaked.sessionDataDirHint, undefined);
    } finally {
      store.close();
      rmTree(base);
    }
  });

  await test('R9-L9F 聊天角色返回 CLEAN_CONTEXT，已有写手会话也不续接', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dir = path.join(base, 'sessions', 'writer');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      const decision = store.loadDecision({ key: { ...KEY_A, role: 'chat' }, expect: EXPECT_A });
      assert.strictEqual(decision.mode, 'new-from-notes');
      assert.strictEqual(decision.reason, 'CLEAN_CONTEXT');
      assert.strictEqual(decision.cleanContext, true);
      assert.strictEqual(decision.record, null);
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 5. 家族隔离
  await test('R9P3-5 家族隔离：verifiedFamily 变化 → 失效 + 封存目录 + 默认笔记新开', async () => {
    const base = makeBase();
    const events = openEvents(path.join(base, 'events'), 'spc-r9p3a');
    const store = sessionStore.openSessionStore({
      rootDir: path.join(base, 'store'),
      appendEvent: (input) => events.appendInternal(input),
    });
    try {
      const dir = path.join(base, 'sessions', 'fam');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      const before = store.readRecord({ key: KEY_A });

      const dec = store.loadDecision({
        key: KEY_A,
        expect: Object.assign({}, EXPECT_A, { verifiedFamily: 'kimi' }),
      });
      assert.strictEqual(dec.mode, 'new-from-notes');
      assert.strictEqual(dec.reason, 'FAMILY_CHANGED');
      const rec = store.readRecord({ key: KEY_A });
      assert.strictEqual(rec.state, 'quarantined');
      assert.strictEqual(rec.lastCheckpointId, null, '失效后不得保留检查点引用');
      assert.strictEqual(fs.existsSync(dir), false, '旧会话目录必须封存走');
      assert.ok(rec.quarantinedDir && fs.existsSync(rec.quarantinedDir), '封存目录应存在');
      assert.notStrictEqual(rec.sessionDirHash, before.sessionDirHash);

      const { events: log } = events.read();
      const inv = log.find((e) => e.action === 'session.invalidated');
      assert.ok(inv, '必须落 session.invalidated');
      assert.strictEqual(inv.host.reason, 'FAMILY_CHANGED');
      assert.strictEqual(inv.host.memberId, 'muse-w');
    } finally {
      store.close();
      events.close();
      rmTree(base);
    }
  });

  // ---------------- 6. 假新 PID 跨进程续接
  await test('R9P3-6 假新 PID：无准入记录拒绝加载；登记 acp-resume 准入后假 ACP 答出标记', async () => {
    const base = makeBase();
    const state = newAgentState();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    const cwd = path.join(base, 'cwd');
    fs.mkdirSync(cwd, { mode: 0o700 });
    try {
      // 进程 1：开会话、说一句话
      const pair1 = makePipePair();
      createFakeAgent({ state, transport: pair1.agentTransport });
      const client1 = openClientClient(pair1);
      await client1.initialize({});
      const s1 = await client1.newSession({ cwd, mcpServers: [] });
      state.pid += 1;
      await client1.prompt({ sessionId: s1.sessionId, text: 'MARKER-7731 记住这行' });
      client1.close();

      const dir = path.join(base, 'sessions', 'p1');
      store.openSession(baseOpenArgs({
        sessionDataDir: dir, method: 'acp-resume', nativeSessionId: s1.sessionId,
      }));
      const rec = store.readRecord({ key: KEY_A });
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      assert.strictEqual(rec.nativeSessionId, s1.sessionId);

      // 未登记准入记录 → 不加载
      const decNoAdmission = store.loadDecision({ key: KEY_A, expect: EXPECT_A });
      assert.strictEqual(decNoAdmission.mode, 'new-from-notes');
      assert.strictEqual(decNoAdmission.reason, 'NO_ADMISSION_RECORD');

      // 登记该 CLI 版本的准入证据
      store.registerAdmission({
        cliVersion: '1.0.0', protocolVersion: 1, capability: 'acp-resume', evidenceRef: 'evidence-1',
      });
      const dec = store.loadDecision({ key: KEY_A, expect: EXPECT_A });
      assert.strictEqual(dec.mode, 'acp-resume');
      assert.strictEqual(dec.reason, 'OK');

      // 进程 2（新 pid）：加载同一原生会话，标记必须被回放出来
      const pair2 = makePipePair();
      createFakeAgent({ state, transport: pair2.agentTransport });
      const client2 = openClientClient(pair2);
      await client2.initialize({});
      state.pid += 1;
      const loaded = await client2.loadSession({ sessionId: dec.record.nativeSessionId, cwd, mcpServers: [] });
      assert.strictEqual(loaded.sessionId, s1.sessionId);
      assert.match(loaded.replayedUpdates.join(''), /MARKER-7731/, '新 pid 必须答出上一进程的标记');
      assert.strictEqual(client2.stats().prompts, 0, '加载不产生提示');
      assert.strictEqual(state.requests.filter((r) => r.method === 'session/prompt').length, 1, '只应有进程 1 那一次提示');
      client2.close();

      // 会话键不含 pid：换 pid 不会换键
      assert.strictEqual(sessionStore.makeSessionKey(KEY_A).keyId, store.readRecord({ key: KEY_A }).keyId);
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 7. 重绑
  await test('R9P3-7 重绑：bindingEpoch / bindingIdentity 变化 → 旧索引失效', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dir = path.join(base, 'sessions', 'rebind');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });

      const epochKey = Object.assign({}, KEY_A, { bindingEpoch: 1 });
      const d1 = store.loadDecision({ key: epochKey, expect: Object.assign({}, EXPECT_A, { bindingEpoch: 1 }) });
      assert.strictEqual(d1.mode, 'new-from-notes');

      const dir2 = path.join(base, 'sessions', 'rebind2');
      store.openSession(baseOpenArgs({
        key: epochKey, scope: Object.assign({}, SCOPE_A, { bindingEpoch: 1 }), sessionDataDir: dir2,
      }));
      store.sealSession({ key: epochKey, sessionDataDir: dir2 });
      const d2 = store.loadDecision({
        key: epochKey,
        expect: Object.assign({}, EXPECT_A, { bindingEpoch: 1, bindingIdentity: 'bind-2' }),
      });
      assert.strictEqual(d2.mode, 'new-from-notes');
      assert.strictEqual(d2.reason, 'BINDING_IDENTITY_CHANGED');
      assert.strictEqual(store.readRecord({ key: epochKey }).state, 'quarantined');
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 8. CLI 版本变化
  await test('R9P3-8 版本变化：CLI 版本变 → 失效 + 封存 + 笔记新开', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dir = path.join(base, 'sessions', 'ver');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      store.registerAdmission({ cliVersion: '1.0.0', protocolVersion: 1, capability: 'acp-resume', evidenceRef: 'e1' });
      assert.strictEqual(store.loadDecision({ key: KEY_A, expect: EXPECT_A }).mode, 'acp-resume');

      const dec = store.loadDecision({ key: KEY_A, expect: Object.assign({}, EXPECT_A, { cliVersion: '2.0.0' }) });
      assert.strictEqual(dec.mode, 'new-from-notes');
      assert.strictEqual(dec.reason, 'CLI_VERSION_CHANGED');
      assert.strictEqual(store.readRecord({ key: KEY_A }).state, 'quarantined');
      assert.strictEqual(fs.existsSync(dir), false);
      // 新版本没有准入记录 → 即便有索引也不跨进程加载
      store.registerAdmission({ cliVersion: '2.0.0', protocolVersion: 1, capability: 'acp-resume', evidenceRef: 'e2' });
      const dir2 = path.join(base, 'sessions', 'ver2');
      store.openSession(baseOpenArgs({ sessionDataDir: dir2, cli: Object.assign({}, CLI, { version: '2.0.0' }) }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir2 });
      const dec2 = store.loadDecision({
        key: KEY_A,
        expect: Object.assign({}, EXPECT_A, { cliVersion: '2.0.0' }),
      });
      assert.strictEqual(dec2.mode, 'acp-resume');
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 9. 能力证据版本
  await test('R9P3-9 能力证据版本变化 → 不再续接，按笔记新开', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dir = path.join(base, 'sessions', 'cap');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      store.registerAdmission({ cliVersion: '1.0.0', protocolVersion: 1, capability: 'acp-resume', evidenceRef: 'e1' });
      assert.strictEqual(store.loadDecision({ key: KEY_A, expect: EXPECT_A }).mode, 'acp-resume');
      const dec = store.loadDecision({
        key: KEY_A,
        expect: Object.assign({}, EXPECT_A, { capabilityEvidenceVersion: 'ev-1' }),
      });
      assert.strictEqual(dec.mode, 'new-from-notes');
      assert.strictEqual(dec.reason, 'CAPABILITY_EVIDENCE_CHANGED');
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 10. 加载失败
  await test('R9P3-10 加载失败：session/load 报错 → 落 session.invalidated(LOAD_FAILED) + 换新会话再开工', async () => {
    const base = makeBase();
    const events = openEvents(path.join(base, 'events'), 'spc-r9p3a');
    const store = sessionStore.openSessionStore({
      rootDir: path.join(base, 'store'),
      appendEvent: (input) => events.appendInternal(input),
    });
    const state = newAgentState();
    try {
      store.registerAdmission({ cliVersion: '1.0.0', protocolVersion: 1, capability: 'acp-resume', evidenceRef: 'e1' });
      const dir = path.join(base, 'sessions', 'lf');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      const oldId = store.readRecord({ key: KEY_A }).nativeSessionId;
      fs.writeFileSync(path.join(dir, 'state.json'), '{}\n');
      store.sealSession({ key: KEY_A, sessionDataDir: dir });

      const pair = makePipePair();
      createFakeAgent({ state, transport: pair.agentTransport });
      const client = openClientClient(pair);
      await client.initialize({});
      // 假 agent 里没有这个会话 → load 报 -32002
      const result = await acp.openWriterSession({
        store, client, key: KEY_A, scope: SCOPE_A, expect: EXPECT_A, cli: CLI, cwd: '/proj/lf', mcpServers: [],
      });
      assert.strictEqual(result.mode, 'new-from-notes');
      assert.strictEqual(result.fallbackReason, 'LOAD_FAILED');
      assert.strictEqual(result.loadFailure.code, 'ACP_AGENT_ERROR');
      assert.notStrictEqual(result.sessionId, oldId);

      const rec = store.readRecord({ key: KEY_A });
      assert.strictEqual(rec.nativeSessionId, result.sessionId);
      assert.strictEqual(rec.lastCheckpointId, null);
      const { events: log } = events.read();
      const inv = log.find((e) => e.action === 'session.invalidated');
      assert.ok(inv, '加载失败必须落 session.invalidated');
      assert.strictEqual(inv.host.reason, 'LOAD_FAILED');

      await client.prompt({ sessionId: result.sessionId, text: '重开后的第一句' });
      assert.strictEqual(client.stats().prompts, 1);
      client.close();
    } finally {
      store.close();
      events.close();
      rmTree(base);
    }
  });

  // ---------------- 11. 取消后迟到帧
  await test('R9P3-11 取消后迟到帧：丢帧计数、不投递、用量未知', async () => {
    const base = makeBase();
    const state = newAgentState();
    try {
      const pair = makePipePair();
      createFakeAgent({
        state,
        transport: pair.agentTransport,
        opts: { holdPrompt: true, lateAfterCancel: ['迟到1', '迟到2'] },
      });
      const updates = [];
      const client = openClientClient(pair, { onUpdate: (u) => updates.push(u) });
      await client.initialize({});
      const s = await client.newSession({ cwd: base, mcpServers: [] });
      const turn = client.prompt({ sessionId: s.sessionId, text: '慢活' });
      await flush();
      client.cancel({ sessionId: s.sessionId });
      const res = await turn;
      await flush();
      assert.strictEqual(res.stopReason, 'cancelled');
      assert.strictEqual(res.usageQuality, 'unknown');
      assert.strictEqual(res.usage, null);
      assert.strictEqual(client.stats().lateFramesDropped, 2, '迟到帧必须被丢弃并计数');
      assert.strictEqual(updates.length, 0, '取消后迟到帧不得投递给调用方');
      assert.strictEqual(state.cancelled, 1);
      client.close();
    } finally {
      rmTree(base);
    }
  });

  // ---------------- 12. 未知用量禁止重发
  await test('R9P3-12 未知用量：提示禁止重发，决策里带 resendForbidden', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dir = path.join(base, 'sessions', 'u');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.notePendingCall({ key: KEY_A, callId: 'call-1', purpose: 'prompt' });
      expectCodeSync(() => store.checkResend({ key: KEY_A, callId: 'call-1' }), 'RESEND_FORBIDDEN');
      store.settlePendingCall({ key: KEY_A, callId: 'call-1', quality: 'unknown', amount: null, unit: null });
      const err = expectCodeSync(() => store.checkResend({ key: KEY_A, callId: 'call-1' }), 'RESEND_FORBIDDEN');
      assert.match(err.message, /call-1/);
      fs.writeFileSync(path.join(dir, 'state.json'), '{}\n');
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      const dec = store.loadDecision({ key: KEY_A, expect: EXPECT_A });
      assert.strictEqual(dec.resendForbidden, true);
      assert.deepStrictEqual(dec.pendingUnknownCalls, ['call-1']);
      expectCodeSync(() => store.notePendingCall({ key: KEY_A, callId: 'call-1', purpose: 'prompt' }), 'CALL_UNKNOWN');
      // 已确认上报的调用可以重发
      store.notePendingCall({ key: KEY_A, callId: 'call-2', purpose: 'prompt' });
      store.settlePendingCall({ key: KEY_A, callId: 'call-2', quality: 'reported', amount: 12, unit: 'credits' });
      assert.strictEqual(store.checkResend({ key: KEY_A, callId: 'call-2' }).forbidden, false);
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 13. 孤儿扫描失败拒绝重启
  await test('R9P3-13 扫描失败时拒绝重启：端口保持拒绝，直到复核扫描通过', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dir = path.join(base, 'sessions', 'orph');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      const stop = store.recordStop({ key: KEY_A, stop: {
        stopped: false, orphanCheckPassed: false, orphanPids: [4242], portHeld: true,
      } });
      assert.strictEqual(stop.restartBlocked, 'ORPHANS_REMAINING');
      expectCodeSync(() => store.openSession(baseOpenArgs({ sessionDataDir: dir })), 'RESTART_BLOCKED_ORPHANS');
      expectCodeSync(() => store.loadDecision({ key: KEY_A, expect: EXPECT_A }), 'RESTART_BLOCKED_ORPHANS');
      assert.strictEqual(store.isDispatchAllowed({ spaceId: 'spc-r9p3a', memberId: 'muse-w', role: 'writer' }).allowed, false);
      assert.strictEqual(
        store.isDispatchAllowed({ spaceId: 'spc-r9p3a', memberId: 'muse-w', role: 'writer' }).reason,
        'ORPHANS_REMAINING');
      // 复核通过后才允许重启
      store.clearRestartBlock({ key: KEY_A, scanPassed: true });
      const decided = store.loadDecision({ key: KEY_A, expect: EXPECT_A });
      assert.strictEqual(decided.mode, 'new-from-notes');
      assert.strictEqual(store.isDispatchAllowed({ spaceId: 'spc-r9p3a', memberId: 'muse-w', role: 'writer' }).allowed, true);
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 14. 会话目录散列变化
  await test('R9P3-14 会话目录散列变化 → 失效 + 封存 + 默认笔记新开', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'store') });
    try {
      const dir = path.join(base, 'sessions', 'hash');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'state.json'), '{"turns":2}\n');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      store.registerAdmission({ cliVersion: '1.0.0', protocolVersion: 1, capability: 'acp-resume', evidenceRef: 'e1' });
      assert.strictEqual(store.loadDecision({ key: KEY_A, expect: EXPECT_A }).mode, 'acp-resume');

      // CLI 之外有人动了会话目录
      fs.writeFileSync(path.join(dir, 'state.json'), '{"turns":99}\n');
      const dec = store.loadDecision({ key: KEY_A, expect: EXPECT_A });
      assert.strictEqual(dec.mode, 'new-from-notes');
      assert.strictEqual(dec.reason, 'SESSION_DIR_HASH_MISMATCH');
      const rec = store.readRecord({ key: KEY_A });
      assert.strictEqual(rec.state, 'quarantined');
      assert.strictEqual(fs.existsSync(dir), false);
      assert.ok(fs.existsSync(rec.quarantinedDir));
      assert.deepStrictEqual(store.computeSessionDirHash(dir), { present: false, hash: null, entries: 0 });
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 15. 撤销目录删除失败禁止派工
  await test('R9P3-15 撤销目录删除失败 → 禁止派工，复核清理后才恢复', async () => {
    const base = makeBase();
    let failRemove = true;
    const store = sessionStore.openSessionStore({
      rootDir: path.join(base, 'store'),
      removeDir: (dir) => {
        if (failRemove) {
          const err = new Error('EACCES: 撤销时删不掉');
          err.code = 'EACCES';
          throw err;
        }
        fs.rmSync(dir, { recursive: true, force: true });
      },
    });
    try {
      const dir = path.join(base, 'sessions', 'del');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      fs.writeFileSync(path.join(dir, 'state.json'), '{}\n');
      store.sealSession({ key: KEY_A, sessionDataDir: dir });

      const bad = store.deleteSessionData({ key: KEY_A });
      assert.strictEqual(bad.deleted, false);
      assert.strictEqual(bad.blocked, true);
      const gate = store.isDispatchAllowed({ spaceId: 'spc-r9p3a', memberId: 'muse-w', role: 'writer' });
      assert.strictEqual(gate.allowed, false);
      assert.strictEqual(gate.reason, 'SESSION_DIR_DELETE_FAILED');
      expectCodeSync(() => store.openSession(baseOpenArgs({ sessionDataDir: dir })), 'DISPATCH_BLOCKED');
      assert.strictEqual(store.readRecord({ key: KEY_A }).state, 'invalidated-pending');

      failRemove = false;
      const good = store.deleteSessionData({ key: KEY_A });
      assert.strictEqual(good.deleted, true);
      assert.strictEqual(fs.existsSync(dir), false);
      assert.strictEqual(store.isDispatchAllowed({ spaceId: 'spc-r9p3a', memberId: 'muse-w', role: 'writer' }).allowed, true);
      assert.strictEqual(store.readRecord({ key: KEY_A }), null, '删除后索引必须消失');
    } finally {
      store.close();
      rmTree(base);
    }
  });

  await test('R9-L9F 撤销只删除当前会话的固定副本', async () => {
    const base = makeBase();
    const storeRoot = path.join(base, 'harness-sessions');
    const store = sessionStore.openSessionStore({ rootDir: storeRoot });
    try {
      const dir = store.sessionDirFor(KEY_A);
      const copiesRoot = path.join(base, 'copies');
      const copy = path.join(copiesRoot, store.keyOf(KEY_A).keyId);
      const other = path.join(copiesRoot, store.keyOf({ ...KEY_A, memberId: 'other' }).keyId);
      fs.mkdirSync(copy, { recursive: true });
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(copy, 'residue.txt'), 'abandoned copy');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      const invalidated = store.invalidate({ key: KEY_A, reason: 'OWNER_REVOKE' });
      const reopened = sessionStore.openSessionStore({ rootDir: storeRoot });
      try {
        assert.deepStrictEqual(reopened.deleteSessionData({ key: KEY_A }), { deleted: true, blocked: false });
        assert.strictEqual(fs.existsSync(copy), false);
        assert.strictEqual(fs.existsSync(invalidated.record.quarantinedDir), false);
        assert.strictEqual(fs.existsSync(other), true);
        assert.strictEqual(reopened.loadDecision({ key: KEY_A, expect: EXPECT_A }).reason, 'NO_INDEX');
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
      rmTree(base);
    }
  });

  await test('R9-L9F 撤销拒绝指向 copiesRoot 外的符号链接，修复后可重试', async () => {
    const base = makeBase();
    const store = sessionStore.openSessionStore({ rootDir: path.join(base, 'harness-sessions') });
    try {
      const dir = store.sessionDirFor(KEY_A);
      const copiesRoot = path.join(base, 'copies');
      const copy = path.join(copiesRoot, store.keyOf(KEY_A).keyId);
      const outside = path.join(base, 'outside');
      fs.mkdirSync(copiesRoot);
      fs.mkdirSync(outside);
      const marker = path.join(outside, 'keep.txt');
      fs.writeFileSync(marker, 'outside');
      fs.symlinkSync(outside, copy, 'dir');
      store.openSession(baseOpenArgs({ sessionDataDir: dir }));
      store.sealSession({ key: KEY_A, sessionDataDir: dir });
      const invalidated = store.invalidate({ key: KEY_A, reason: 'OWNER_REVOKE' });
      const refused = store.deleteSessionData({ key: KEY_A });
      assert.strictEqual(refused.deleted, false);
      assert.strictEqual(refused.blocked, true);
      assert.strictEqual(fs.lstatSync(copy).isSymbolicLink(), true);
      assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'outside');
      assert.strictEqual(fs.existsSync(invalidated.record.quarantinedDir), true);
      assert.strictEqual(store.isDispatchAllowed(KEY_A).reason, 'SESSION_DIR_DELETE_FAILED');
      fs.unlinkSync(copy);
      assert.strictEqual(store.deleteSessionData({ key: KEY_A }).deleted, true);
    } finally {
      store.close();
      rmTree(base);
    }
  });

  await test('R9-L9RF P2-2 两次失效后撤销清理同键全部隔离目录', async () => {
    const base = makeBase();
    const rootDir = path.join(base, 'harness-sessions');
    const store = sessionStore.openSessionStore({ rootDir });
    try {
      const sessionDataDir = store.sessionDirFor(KEY_A);
      function invalidate(reason) {
        store.openSession(baseOpenArgs({ sessionDataDir }));
        fs.writeFileSync(path.join(sessionDataDir, 'state.json'), '{}\n');
        store.sealSession({ key: KEY_A });
        return store.invalidate({ key: KEY_A, reason }).record.quarantinedDir;
      }
      const first = invalidate('LOAD_FAILED');
      const second = invalidate('OWNER_UNDO');
      assert.notEqual(first, second);
      const other = path.join(store.quarantineDir, store.keyOf({ ...KEY_A, memberId: 'other' }).keyId + '-1');
      fs.mkdirSync(other);
      const reopened = sessionStore.openSessionStore({ rootDir });
      try {
        assert.equal(reopened.deleteSessionData({ key: KEY_A }).deleted, true);
        assert.equal(fs.existsSync(first), false, '第一份隔离目录也必须删除');
        assert.equal(fs.existsSync(second), false);
        assert.equal(fs.existsSync(other), true);
      } finally { reopened.close(); }
    } finally {
      store.close();
      rmTree(base);
    }
  });

  // ---------------- 16. 只读冻结暂存重建
  await test('R9P3-16 重建只读冻结暂存的候选：散列一致、源不可变、拒覆盖已有目录', async () => {
    const fx = makeStagingFixture();
    try {
      const frozen = launcher.freezeCandidateToStaging({
        runId: 'r9p3',
        sourceDir: fx.projectDir,
        stagingRoot: fx.stagingRoot,
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
      });
      assert.strictEqual(launcher.verifyFrozenStaging(frozen).ok, true);
      const target = path.join(fx.base, 'work-copy');
      const rebuilt = sessionStore.rebuildFromFrozenStaging({ frozenStaging: frozen, targetDir: target });
      assert.strictEqual(rebuilt.ok, true);
      assert.strictEqual(rebuilt.treeHash, frozen.treeHash);
      assert.strictEqual(rebuilt.files, frozen.files.length);
      assert.strictEqual(fs.readFileSync(path.join(target, 'index.js'), 'utf8'), 'module.exports = 1;\n');
      assert.strictEqual(fs.readFileSync(path.join(target, 'sub', 'b.txt'), 'utf8'), 'b\n');
      assert.strictEqual(fs.statSync(target).mode & 0o777, 0o700);
      assert.strictEqual(fs.statSync(path.join(target, 'index.js')).mode & 0o777, 0o600);
      // 源冻结暂存一个字节都没变
      assert.strictEqual(launcher.verifyFrozenStaging(frozen).ok, true);
      assert.strictEqual(launcher.verifyFrozenStaging(frozen).treeHash, frozen.treeHash);
      // 目标已存在 → 拒绝覆盖
      expectCodeSync(
        () => sessionStore.rebuildFromFrozenStaging({ frozenStaging: frozen, targetDir: target }),
        'TARGET_EXISTS');
      // 篡改记录 → 拒绝重建
      const bad = Object.assign({}, frozen, { files: frozen.files.slice().reverse() });
      expectCodeSync(
        () => sessionStore.rebuildFromFrozenStaging({ frozenStaging: bad, targetDir: path.join(fx.base, 'w2') }),
        'STAGING_INVALID');
    } finally {
      fx.cleanup();
    }
  });

  // ---------------- 17. 加载历史零副作用
  await test('R9P3-17 加载历史零副作用：不禁用提示、不回写、重放里的写工具调用即拒绝', async () => {
    const base = makeBase();
    const state = newAgentState();
    try {
      const pair1 = makePipePair();
      createFakeAgent({ state, transport: pair1.agentTransport });
      const client1 = openClientClient(pair1);
      await client1.initialize({});
      const s = await client1.newSession({ cwd: base, mcpServers: [] });
      await client1.prompt({ sessionId: s.sessionId, text: '第一句' });
      client1.close();

      // 重放里带 tool_call（写类）→ 视为历史被污染，拒绝加载
      const pair2 = makePipePair();
      createFakeAgent({ state, transport: pair2.agentTransport, opts: { replayToolCall: true } });
      const client2 = openClientClient(pair2);
      await client2.initialize({});
      const err = await expectCode(
        () => client2.loadSession({ sessionId: s.sessionId, cwd: base, mcpServers: [] }),
        'ACP_LOAD_REPLAY_SIDE_EFFECT');
      assert.strictEqual(err.detail.update, 'tool_call');
      assert.strictEqual(client2.stats().prompts, 0, '加载期间不得发提示');
      assert.strictEqual(state.requests.filter((r) => r.method === 'session/prompt').length, 1);
      client2.close();

      // 纯文本重放 → 允许，且仍然零副作用
      const pair3 = makePipePair();
      createFakeAgent({ state, transport: pair3.agentTransport });
      const client3 = openClientClient(pair3);
      await client3.initialize({});
      const loaded = await client3.loadSession({ sessionId: s.sessionId, cwd: base, mcpServers: [] });
      assert.deepStrictEqual(loaded.replayedUpdates, ['第一句']);
      assert.strictEqual(client3.stats().prompts, 0);
      assert.strictEqual(client3.stats().writes, 0);
      client3.close();
    } finally {
      rmTree(base);
    }
  });

  // ---------------- 18. 权限默认拒绝
  await test('R9P3-18 权限请求默认拒绝：加载期也不放大授权，未初始化不发提示', async () => {
    const base = makeBase();
    const state = newAgentState();
    try {
      const pair = makePipePair();
      createFakeAgent({ state, transport: pair.agentTransport, opts: { replayPermission: true } });
      const client = openClientClient(pair);
      await expectCode(() => client.prompt({ sessionId: 'x', text: '抢跑' }), 'ACP_NOT_INITIALIZED');
      await client.initialize({});
      const s = await client.newSession({ cwd: base, mcpServers: [] });
      await client.loadSession({ sessionId: s.sessionId, cwd: base, mcpServers: [] });
      await flush();
      const responses = state.responses.filter((r) => r.result && r.result.outcome);
      assert.strictEqual(responses.length, 1, '每条 request_permission 都必须回答');
      assert.strictEqual(responses[0].result.outcome.outcome, 'selected');
      assert.strictEqual(responses[0].result.outcome.optionId, 'reject-once', '默认选拒绝项');
      assert.strictEqual(client.stats().permissionRequests, 1);
      assert.strictEqual(client.stats().permissionDenied, 1);
      assert.strictEqual(client.stats().permissionGranted, 0);
      client.close();
    } finally {
      rmTree(base);
    }
  });

  // ---------------- 19. 帧读取
  await test('R9P3-19 帧解析：跨 chunk 分片、多帧同 chunk、超长帧与坏 JSON 不崩', async () => {
    const frames = [];
    const errors = [];
    const reader = acp.createFrameReader({
      maxFrameBytes: 128,
      onFrame: (f) => frames.push(f),
      onError: (err) => errors.push(err.code),
    });
    reader.push('{"id":1,"res');
    reader.push('ult":{}}\n{"id":2,"result":{}}\n');
    assert.strictEqual(frames.length, 2);
    assert.strictEqual(frames[1].id, 2);

    reader.push('x'.repeat(200) + '\n');
    assert.deepStrictEqual(errors, ['ACP_FRAME_TOO_LARGE']);
    reader.push('not json\n{"id":3}\n');
    assert.deepStrictEqual(errors, ['ACP_FRAME_TOO_LARGE', 'ACP_INVALID_FRAME']);
    assert.strictEqual(frames.length, 3, '坏帧之后仍能继续读');
    assert.strictEqual(reader.stats().frames, 3);
    assert.strictEqual(reader.stats().errors, 2);
  });

  // ---------------- 20. MCP 面
  await test('R9P3-20 ACP 沙盒面：只允许一个 my_agent 服务且工具只有 my_agent_ask', async () => {
    const base = makeBase();
    const state = newAgentState();
    try {
      const pair = makePipePair();
      createFakeAgent({ state, transport: pair.agentTransport });
      const client = openClientClient(pair, { allowStdioMcp: true });
      await client.initialize({});
      const good = { name: 'my_agent', type: 'stdio', command: '/fake/node', args: ['ask.js'], tools: ['my_agent_ask'] };
      expectCodeSync(
        () => client.newSession({ cwd: base, mcpServers: [good, Object.assign({}, good, { name: 'other' })] }),
        'ACP_MCP_SURFACE_REJECTED');
      expectCodeSync(
        () => client.newSession({ cwd: base, mcpServers: [Object.assign({}, good, { tools: ['my_agent_ask', 'write_file'] })] }),
        'ACP_MCP_SURFACE_REJECTED');
      expectCodeSync(
        () => client.newSession({ cwd: base, mcpServers: [Object.assign({}, good, { type: 'http' })] }),
        'ACP_MCP_SURFACE_REJECTED');
      const s = await client.newSession({ cwd: base, mcpServers: [good] });
      assert.match(s.sessionId, /^sess-/);
      const sent = state.requests.find((r) => r.method === 'session/new' && r.params.mcpServers.length === 1);
      assert.deepStrictEqual(sent.params.mcpServers[0].tools, ['my_agent_ask']);
      client.close();
    } finally {
      rmTree(base);
    }
  });
}

module.exports = { runR9SessionTests };

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runR9SessionTests(async (name, fn) => {
      try {
        await fn();
        passed += 1;
        console.log('  ok  ' + name);
      } catch (err) {
        failed += 1;
        console.log('FAIL  ' + name + '\n      ' + (err && err.stack));
      }
    });
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
  })();
}
