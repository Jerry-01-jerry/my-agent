'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createGroupChat } = require('../group-chat');
const { createProjectManager } = require('../project/run');
const { createProjectLockManager } = require('../project/files');
const { diffTrees } = require('../project/candidate-gate');
const { makeSessionKey, openSessionStore } = require('../workers/harness/session-store');
const { freezeCandidateToStaging, cleanupReadOnlyStagingDir } = require('../workers/sandbox/launcher');

const spaceId = 'spc-l9rf-test';
const owner = { id: 'project-owner', role: 'owner' };
const proposal = { memberId: 'qoder', goal: '更新示例', selectionReason: '固定写手',
  acceptance: [{ id: 'A1', text: '更新已验证' }], modeRevision: 0 };

function failPendingWrite(files, operation) {
  const open = fs.openSync;
  const failures = new Set();
  fs.openSync = function (target, ...rest) {
    const file = typeof target === 'string' && files.find(file => target.startsWith(file + '.tmp-'));
    if (file) {
      failures.add(file);
      throw Object.assign(new Error('synthetic pending marker write failure'), { code: 'EACCES' });
    }
    return open.call(this, target, ...rest);
  };
  try {
    return operation();
  } finally {
    fs.openSync = open;
    assert.deepEqual([...failures], files, '必须依次尝试写入所有指定的删除标记');
  }
}

async function fixture(runTest) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r9-l9rf-')));
  const dir = name => {
    const target = path.join(root, name);
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    return target;
  };
  const project = dir('project');
  const realHome = dir('home');
  const appDataRoot = dir('app');
  const stagingRoot = dir('app/staging');
  const copiesRoot = dir('app/copies');
  const rootDir = path.join(appDataRoot, 'harness-sessions');
  const memberDataDir = path.join(root, 'members');
  const index = path.join(project, 'index.js');
  fs.writeFileSync(index, 'module.exports = 1;\n');
  fs.writeFileSync(path.join(project, 'package.json'), '{"scripts":{"test":"node index.js"}}');
  let deletionFails = false;
  const attempts = [];
  const managers = [];
  const openWriterSessionStore = options => openSessionStore({
    rootDir, ...options,
    removeDir(target) {
      if (deletionFails) throw Object.assign(new Error('synthetic removal failure'), { code: 'EACCES' });
      fs.rmSync(target, { recursive: true, force: true });
    },
  });
  const inspectionStore = openWriterSessionStore();
  const getProvider = () => ({ projectChat: async () => ({ ok: true, actualVendor: 'deepseek',
    message: { content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], summary: '通过',
      evidence: [{ acceptanceId: 'A1', file: 'index.js', summary: '已更新' }] }) } }) });

  function makeManager() {
    const groupChat = createGroupChat({ spaceId, getProvider, availabilityOf: async () => true });
    const manager = createProjectManager({ spaceId, groupChat, getProvider, memberDataDir, experimentalQoderSandbox: true,
      getSpaceMembers: () => ['deepseek'], projectAvailabilityOf: async id => ({ available: id === 'deepseek' }),
      lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
      qoderSandboxWriter: {
        openWriterSessionStore,
        getSandboxConfirmStatus: async () => ({ cliAvailable: true }),
        async runSandboxedWriteAndFreeze({ binding, runId, round, sessionStore, sessionKey, sessionScope }) {
          const epoch = crypto.createHash('sha256').update(`${binding.projectId}:${binding.dev}:${binding.ino}`).digest().readUIntBE(0, 6);
          const key = { spaceId, bindingEpoch: epoch, bindingIdentity: binding.projectId,
            memberId: 'qoder', role: 'writer', verifiedFamily: 'alibaba' };
          if (sessionKey) assert.deepEqual(sessionKey, key);
          const store = sessionStore || inspectionStore;
          const scope = sessionScope || { spaceId, bindingEpoch: epoch, runId, round, taskId: 'task-1', attempt: 1 };
          const old = store.readRecord({ key });
          const decision = store.loadDecision({ key });
          const method = decision.mode;
          const seq = attempts.length + 1;
          const sessionDataDir = store.sessionDirFor(key);
          const { keyId } = makeSessionKey(key);
          const copy = dir('app/copies/' + keyId);
          const baselineDir = dir('baseline-' + seq);
          store.openSession({ key, scope, method, cwdIdentity: copy, sessionDataDir,
            cli: { version: '1.1.96', protocolVersion: 1 }, capabilityEvidenceVersion: 'fake-evidence' });
          fs.writeFileSync(path.join(sessionDataDir, 'state.json'), '{"synthetic":true}\n');
          store.sealSession({ key, sessionDataDir });
          attempts.push({ key, copy, sessionDataDir, method, old, decision, sessionScope, sessionStore });
          for (const name of ['index.js', 'package.json']) {
            fs.copyFileSync(path.join(project, name), path.join(baselineDir, name));
            fs.copyFileSync(path.join(project, name), path.join(copy, name));
          }
          fs.writeFileSync(path.join(copy, 'index.js'), `module.exports = ${seq + 1};\n`);
          const frozen = freezeCandidateToStaging({ runId: 'fixture-' + seq, sourceDir: copy,
            stagingRoot, realHome, appDataRoot, copiesRoot });
          const diff = diffTrees(baselineDir, frozen.stagingDir);
          return { ok: true, quiesced: true, baselineDir, frozen, writerOutput: { actualVendor: 'alibaba' },
            async evaluateGate() {
              return { status: 'pass', releaseAllowed: true, diff,
                test: { ran: true, passed: true, exitCode: 0, isolated: true } };
            },
            cleanup: () => cleanupReadOnlyStagingDir(frozen.stagingDir),
          };
        },
      },
    });
    managers.push(manager);
    assert.equal(manager.bindFolder(project).ok, true);
    return manager;
  }

  async function publish(pm) {
    const proposed = await pm.proposeMemberTask(proposal, owner);
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    const run = await pm.confirmMemberTask(proposed.card);
    assert.equal(run.ok, true, JSON.stringify(run));
    await run.done;
    assert.equal(pm.getState().lastRun.status, 'completed');
    return run;
  }
  const assertDeleted = ({ key, copy, sessionDataDir }) => {
    assert.equal(fs.existsSync(copy), false, '固定副本必须删除');
    assert.equal(fs.existsSync(sessionDataDir), false, '私有会话目录必须删除');
    assert.deepEqual(fs.readdirSync(inspectionStore.quarantineDir), []);
    assert.equal(inspectionStore.readRecord({ key }), null, '会话索引必须删除');
    assert.equal(fs.existsSync(pendingFile(key)), false, '主删除标记必须删除');
    assert.equal(fs.existsSync(fallbackFile(key)), false, '备用删除标记必须删除');
  };
  const facts = () => fs.readFileSync(path.join(memberDataDir, 'spaces', spaceId, 'events.jsonl'), 'utf8')
    .trim().split('\n').map(JSON.parse);
  const pendingFile = key => path.join(rootDir, 'deletions', makeSessionKey(key).keyId + '.json');
  const fallbackFile = key => path.join(rootDir, 'deletions-fallback', path.basename(pendingFile(key)));
  function simulateLegacyIndex(key) {
    const file = path.join(rootDir, 'index', path.basename(pendingFile(key)));
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete record.lastAttempt;
    fs.writeFileSync(file, JSON.stringify(record));
  }
  function acquireWriterLock(key) {
    const { keyId } = makeSessionKey(key);
    const { dev, ino } = fs.statSync(appDataRoot);
    const lockDir = path.join(appDataRoot, 'writer-locks', keyId);
    const lock = createProjectLockManager({ lockDir }).acquire(
      { realPath: appDataRoot, dev, ino, projectId: keyId }, { owner: 'fake-writer', kind: 'write' });
    assert.equal(lock.ok, true);
    return lock;
  }
  try {
    await runTest({ pm: makeManager(), makeManager, publish, attempts, assertDeleted, facts, pendingFile, fallbackFile,
      acquireWriterLock, simulateLegacyIndex,
      readProject: () => fs.readFileSync(index, 'utf8'),
      failDeletion: () => { deletionFails = true; }, inspectionStore });
  } finally {
    for (const manager of managers) {
      manager.stop();
      await manager.whenIdle();
      manager.closeMemberStores();
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runL9rfTests(test) {
  await test('R9-L9RF P1-1 发布后撤销删除三处会话数据，下次从笔记新开', () =>
    fixture(async ({ pm, publish, attempts, assertDeleted, readProject }) => {
      const run = await publish(pm);
      assert.equal(readProject(), 'module.exports = 2;\n');
      assert.equal(pm.undoRound({ runId: run.runId }).ok, true);
      assert.equal(readProject(), 'module.exports = 1;\n');
      assertDeleted(attempts[0]);
      await publish(pm);
      assert.equal(attempts[1].old, null);
      assert.equal(attempts[1].decision.reason, 'NO_INDEX');
      assert.equal(attempts[1].method, 'new-from-notes');
    }));

  await test('R9-L9RF P1-1 解绑清理已绑定项目的会话数据', () =>
    fixture(async ({ pm, publish, attempts, assertDeleted, readProject }) => {
      await publish(pm);
      assert.equal(pm.clearFolder().ok, true);
      assertDeleted(attempts[0]);
      assert.equal(readProject(), 'module.exports = 2;\n');
    }));

  await test('R9-L9RF P1-1 删除失败时一期撤销仍提交，重开宿主也禁止派工', () =>
    fixture(async ({ pm, makeManager, publish, attempts, failDeletion, inspectionStore, readProject }) => {
      const run = await publish(pm);
      failDeletion();
      assert.equal(pm.undoRound({ runId: run.runId }).ok, true);
      assert.equal(readProject(), 'module.exports = 1;\n');
      assert.equal(inspectionStore.isDispatchAllowed(attempts[0].key).reason, 'SESSION_DIR_DELETE_FAILED');
      pm.closeMemberStores();
      const restarted = makeManager();
      assert.deepEqual(await restarted.listDispatchableMembers(spaceId), []);
      assert.equal((await restarted.proposeMemberTask(proposal, owner)).error, 'DISPATCH_BLOCKED');
      assert.equal(attempts.length, 1);
    }));

  await test('R9-L9RG P2-N1 撤销主标记写失败后重启，列表、提案及旧卡确认均阻断', () =>
    fixture(async ({ pm, makeManager, publish, attempts, pendingFile, fallbackFile, readProject, inspectionStore }) => {
      const run = await publish(pm);
      const next = await pm.proposeMemberTask(proposal, owner);
      assert.equal(next.ok, true);
      const { key } = attempts[0];
      const marker = pendingFile(key);
      assert.equal(failPendingWrite([marker], () => pm.undoRound({ runId: run.runId })).ok, true);
      assert.equal(readProject(), 'module.exports = 1;\n');
      assert.equal(fs.existsSync(marker), false);
      assert.equal(fs.existsSync(fallbackFile(key)), true);
      assert.equal(inspectionStore.readRecord({ key }).state, 'sealed');
      assert.equal((await pm.confirmMemberTask(next.card)).error, 'DISPATCH_BLOCKED');

      pm.closeMemberStores();
      const restarted = failPendingWrite([marker], makeManager);
      assert.deepEqual(await restarted.listDispatchableMembers(spaceId), []);
      for (const result of [await restarted.proposeMemberTask(proposal, owner), await restarted.confirmMemberTask(next.card)]) {
        assert.equal(result.error, 'DISPATCH_BLOCKED');
        assert.equal(result.detail, 'SESSION_DELETE_PENDING');
      }
      assert.equal(attempts.length, 1);
    }));

  await test('R9-L9RH P3-1 解绑后绑定自动重试一次，锁冲突时保持阻断', () =>
    fixture(async ({ pm, makeManager, publish, attempts, pendingFile, acquireWriterLock, assertDeleted }) => {
      await publish(pm);
      const next = await pm.proposeMemberTask(proposal, owner);
      assert.equal(next.ok, true);
      const { key, copy, sessionDataDir } = attempts[0];
      const marker = pendingFile(key);
      const lock = acquireWriterLock(key);
      let restarted;
      try {
        assert.equal(failPendingWrite([marker], () => pm.clearFolder()).ok, true);
        assert.equal(fs.existsSync(marker), false);
        assert.equal(fs.existsSync(copy), true);
        assert.equal(fs.existsSync(sessionDataDir), true);
        pm.closeMemberStores();
        restarted = makeManager();
        assert.equal(fs.existsSync(marker), true, '绑定时应自动尝试清理');
        assert.deepEqual(await restarted.listDispatchableMembers(spaceId), []);
        assert.equal((await restarted.confirmMemberTask(next.card)).detail, 'SESSION_DELETE_PENDING');
      } finally {
        lock.release();
      }

      assert.deepEqual(await restarted.listDispatchableMembers(spaceId), []);
      assert.equal(attempts.length, 1);
      restarted.closeMemberStores();
      const recovered = makeManager();
      assertDeleted(attempts[0]);
      assert.deepEqual(await recovered.listDispatchableMembers(spaceId), ['qoder']);
      assert.equal((await recovered.confirmMemberTask(next.card)).error, 'MEMBER_DRAFT_LOST');
    }));

  await test('R9-L9RH P2-R1 双标记写失败，重启按撤销事实阻断并自动重试', () =>
    fixture(async ({ pm, makeManager, publish, attempts, pendingFile, fallbackFile, readProject, assertDeleted, facts,
      inspectionStore, simulateLegacyIndex }) => {
      const run = await publish(pm);
      const { key } = attempts[0];
      const markers = [pendingFile(key), fallbackFile(key)];
      const undo = failPendingWrite(markers, () => pm.undoRound({ runId: run.runId }));
      assert.equal(undo.ok, false);
      assert.equal(undo.error, 'SESSION_DELETE_INTENT_FAILED');
      assert.equal(undo.snapshotRestored, true);
      assert.equal(readProject(), 'module.exports = 1;\n');
      assert.ok(facts().some(event => event.action === 'undo.finished' && event.host.outcome === 'ok'));
      assert.deepEqual(await pm.listDispatchableMembers(spaceId), []);
      const unbind = failPendingWrite(markers, () => pm.clearFolder());
      assert.equal(unbind.ok, false);
      assert.equal(unbind.error, 'SESSION_DELETE_INTENT_FAILED');
      assert.ok(pm.getState().selectedFolder);
      assert.ok(markers.every(marker => !fs.existsSync(marker)));
      pm.closeMemberStores();
      const restarted = failPendingWrite(markers, makeManager);
      assert.deepEqual(await restarted.listDispatchableMembers(spaceId), []);
      const proposed = await restarted.proposeMemberTask(proposal, owner);
      assert.equal(proposed.error, 'DISPATCH_BLOCKED');
      assert.equal(proposed.detail, 'SESSION_DELETE_PENDING');
      assert.equal(attempts.length, 1);
      restarted.closeMemberStores();
      simulateLegacyIndex(key);
      const recovered = makeManager();
      assertDeleted(attempts[0]);
      const newRun = await publish(recovered);
      assert.equal(attempts[1].decision.reason, 'NO_INDEX');
      recovered.closeMemberStores();
      assert.deepEqual(await makeManager().listDispatchableMembers(spaceId), ['qoder']);
      assert.equal(inspectionStore.readRecord({ key }).lastAttempt.runId, newRun.runId);
    }));

  await test('R9-L9RF P2-1 会话打开与失效走单写者，审计失败后重开幂等补写', () =>
    fixture(async ({ pm, makeManager, publish, attempts, assertDeleted, facts }) => {
      const run = await publish(pm);
      const opened = facts().find(event => event.action === 'session.opened');
      assert.ok(opened, '假写手打开的会话必须进入宿主审计');
      assert.deepEqual(opened.scope, attempts[0].sessionScope);
      assert.equal(opened.scope.runId, run.runId);
      assert.equal(opened.scope.attempt, 1);
      assert.ok(opened.host.seq < facts().find(event => event.action === 'task.delivered').host.seq);

      const write = fs.writeFileSync;
      let failed = false;
      fs.writeFileSync = function (file, data, ...rest) {
        if (typeof file === 'number' && typeof data === 'string' && data.includes('"action":"session.invalidated"')) {
          failed = true;
          throw Error('synthetic session audit failure');
        }
        return write.call(this, file, data, ...rest);
      };
      try { assert.equal(pm.undoRound({ runId: run.runId }).ok, true); } finally { fs.writeFileSync = write; }
      assert.equal(failed, true);
      assertDeleted(attempts[0]);
      assert.equal(facts().some(event => event.action === 'session.invalidated'), false);
      pm.closeMemberStores();
      const restarted = makeManager();
      const task = restarted.readView(spaceId, 'task');
      const chat = restarted.readView(spaceId, 'chat');
      assert.equal(task.ok, true);
      assert.equal(chat.ok, true);
      assert.equal(task.version, chat.version);
      restarted.closeMemberStores();
      assert.deepEqual(restarted.readView(spaceId, 'task'), task);
      assert.deepEqual(restarted.readView(spaceId, 'chat'), chat);
      const invalidations = facts().filter(event => event.action === 'session.invalidated');
      assert.deepEqual(invalidations.map(event => event.host.reason), ['OWNER_UNDO', 'SESSION_DIR_DELETED']);
      assert.ok(invalidations.every(event => event.scope.runId === null && event.scope.bindingEpoch === opened.scope.bindingEpoch));
    }));

  await test('R9-L9RF P2-3 探针仅比较合成目录元数据，可发现 inode 替换', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r9-l9rf-metadata-'));
    try {
      const dir = path.join(home, '.qoder-cn', '.auth');
      fs.mkdirSync(dir, { recursive: true });
      const entry = path.join(dir, 'synthetic');
      fs.writeFileSync(entry, 'fake');
      const source = fs.readFileSync(path.join(__dirname, '../scripts/sandbox/probe-l9-real.js'), 'utf8');
      const { snapshotAuthDir, authUnchangedFrom } = vm.runInNewContext(
        source.slice(source.indexOf('function snapshotAuthDir('), source.indexOf('function queryQoderStatus('))
        + '\n({ snapshotAuthDir, authUnchangedFrom })',
        { fs: { statSync: fs.statSync, lstatSync: fs.lstatSync, readdirSync: fs.readdirSync,
          readFileSync() { assert.fail('探针不应读取条目内容'); } }, path, crypto, REAL_HOME: home },
      );
      const before = snapshotAuthDir();
      assert.equal(before.fileCount, 1);
      assert.equal(before.totalBytes, 4);
      assert.equal(authUnchangedFrom(before, snapshotAuthDir()), true);
      const replacement = path.join(home, 'replacement');
      fs.writeFileSync(replacement, 'fake');
      const beforeStat = fs.statSync(entry);
      fs.utimesSync(replacement, beforeStat.atime, beforeStat.mtime);
      const dirStat = fs.statSync(dir);
      fs.renameSync(replacement, entry);
      fs.utimesSync(dir, dirStat.atime, dirStat.mtime);
      assert.notEqual(snapshotAuthDir().metadataSha256, before.metadataSha256);
      assert.equal(authUnchangedFrom(before, snapshotAuthDir()), false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

module.exports = { runL9rfTests };

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runL9rfTests(async (name, fn) => {
      try {
        await fn();
        passed += 1;
        console.log('  ok  ' + name);
      } catch (error) {
        failed += 1;
        console.log('FAIL  ' + name + '\n      ' + error.stack);
      }
    });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  })().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
