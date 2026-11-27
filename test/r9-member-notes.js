const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openMemberEventStore } = require('../project/member-events');
const { createSnapshot, computeDiff } = require('../project/snapshot');

const writer = 'qoder-cli';
const other = 'qoder-app';
const notesPath = '.my-agent/members/alibaba.md';
const summary = (fields = {}) => ({
  goal: '修复计算', acceptance: ['测试通过'], facts: ['覆盖了边界'], evidenceIds: [], openIssues: [], ...fields,
});

function fixture(run) {
  const { createMemberNotes } = require('../project/member-notes');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r9-p5-')));
  const root = path.join(base, 'project');
  const receiptDir = path.join(base, 'receipts');
  fs.mkdirSync(root);
  fs.mkdirSync(receiptDir, { mode: 0o700 });
  const { dev, ino } = fs.statSync(root);
  const binding = { realPath: root, dev, ino, projectId: 'p5', isGitRepo: false };
  const file = path.join(root, notesPath);
  const openEvents = () => openMemberEventStore({ dataDir: base, spaceId: 'spc-r9p5', authorize: () => false });
  let events = openEvents();
  const logs = [];
  let publication;
  let failAppend = false;
  const eventStore = {
    read: () => events.read(),
    appendInternal(input) {
      if (failAppend) throw new Error('simulated event write failure');
      return events.appendInternal(input);
    },
  };
  const open = () => createMemberNotes({
    binding, spaceId: 'spc-r9p5', bindingEpoch: 1, receiptDir, eventStore,
    families: new Map([[writer, 'alibaba'], [other, 'alibaba'], ['dsh', 'deepseek']]),
    readPublication: () => publication,
    logTask: entry => logs.push(entry),
    secrets: ['synthetic-credential-123'],
  });
  function publish(index, memberId = writer, outcome = 'published') {
    const id = String(index);
    const scope = { spaceId: 'spc-r9p5', bindingEpoch: 1, runId: 'r' + id, round: 1, taskId: 't' + id, attempt: 1 };
    return publication = {
      scope, memberId, checkpointId: 'cp' + id, outcome, evidenceIds: [],
      treeRef: { kind: 'tree', sha256: 'a'.repeat(64) },
      checkpointRef: { kind: 'checkpoint', sha256: index.toString(16).padStart(64, '0') },
    };
  }
  function request(input = summary(), changes = {}) {
    return {
      scope: publication.scope, memberId: publication.memberId,
      checkpointId: publication.checkpointId, expectedFileHash: open().load(publication.memberId).fileHash,
      summary: input, ...changes,
    };
  }
  const noteEvents = () => events.read().events.filter(e => e.action === 'note.committed');
  function restartEvents() {
    events.close();
    events = openEvents();
  }
  try {
    run({
      root, file, binding, publish, request, open, noteEvents, logs, events, restartEvents,
      failEvents: value => { failAppend = value; },
      snapshot: () => createSnapshot(binding, { backupBaseDir: path.join(base, 'backups') }).snapshot,
    });
  } finally {
    events.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function checkpoint({ scope, memberId, checkpointId }) {
  return { scope, memberId, checkpointId };
}

async function runMemberNoteTests(test) {
  const check = (name, run) => test('R9-P5 ' + name, () => fixture(run));

  await check('含元数据和换行的 UTF-8 条目恰满及多一字节', ({ open, publish, request, file, logs, noteEvents }) => {
    const notes = open();
    publish(1);
    assert.equal(notes.commit(request()).note.status, 'committed');
    const lineBytes = Buffer.byteLength(fs.readFileSync(file, 'utf8').split('\n')[2] + '\n');
    const extra = 2048 - lineBytes;
    const facts = ['覆盖了边界' + '测'.repeat(Math.floor(extra / 3)) + 'x'.repeat(extra % 3)];
    publish(2);
    assert.equal(notes.commit(request(summary({ facts }))).note.status, 'committed');
    assert.equal(Buffer.byteLength(fs.readFileSync(file, 'utf8').split('\n').at(-2) + '\n'), 2048);
    const before = fs.readFileSync(file);
    publish(3);
    const result = notes.commit(request(summary({ facts: [facts[0] + 'x'] })));
    assert.equal(result.publication.outcome, 'published');
    assert.equal(result.note.code, 'NOTE_ENTRY_TOO_LARGE');
    assert.equal(logs.at(-1).code, 'NOTE_ENTRY_TOO_LARGE');
    assert.equal(noteEvents().length, 2);
    assert.deepEqual(fs.readFileSync(file), before);
  });

  await check('同厂共用文件但各自只加载自己的最近条目，拒绝跨厂及自选路径', ({ open, publish, request, noteEvents }) => {
    const notes = open();
    publish(1);
    assert.equal(notes.commit(request(summary({ goal: 'CLI' }))).note.status, 'committed');
    publish(2, other);
    assert.equal(notes.commit(request(summary({ goal: '桌面端' }))).note.status, 'committed');
    assert.equal(notes.load(writer).note.goal, 'CLI');
    assert.equal(notes.load(other).note.goal, '桌面端');
    assert.equal(notes.load(other).note.untrusted, true);
    assert.equal(notes.load('dsh').note, null);
    assert.equal(notes.commit(request(summary(), { memberId: 'dsh' })).note.code, 'NOTE_WRITER_MISMATCH');
    assert.equal(notes.commit(request(summary(), { path: '../escape.md' })).note.code, 'NOTE_INVALID_REQUEST');
    assert.equal(noteEvents().length, 2);
  });

  await check('未发布保留结构化任务日志，当前检查点不符不写文件', ({ open, publish, request, file, noteEvents, logs }) => {
    const notes = open();
    for (const state of ['waiting', 'failed', 'cancelled']) {
      publish(1, writer, state);
      assert.equal(notes.commit(request()).note.status, 'deferred');
      assert.deepEqual(logs.at(-1).summary, summary());
    }
    publish(1);
    assert.equal(notes.commit(request(summary(), { checkpointId: 'stale' })).note.code, 'NOTE_CHECKPOINT_MISMATCH');
    assert.equal(fs.existsSync(file), false);
    assert.equal(noteEvents().length, 0);
  });

  await check('重开持久事件库后只补记缺失事件，同一检查点只写一次', ({ open, publish, request, file, noteEvents, failEvents, restartEvents }) => {
    publish(1);
    const input = request();
    failEvents(true);
    const partial = open().commit(input);
    assert.equal(partial.publication.outcome, 'published');
    assert.equal(partial.note.code, 'NOTE_EVENT_PENDING');
    const before = fs.statSync(file);
    failEvents(false);
    restartEvents();
    const retry = open().recover(checkpoint(input));
    assert.equal(retry.note.status, 'recovered');
    assert.equal(open().recover(checkpoint(input)).note.status, 'already-committed');
    assert.equal(open().commit({ ...input, summary: summary({ goal: '别覆盖' }) }).note.status, 'already-committed');
    assert.equal(fs.statSync(file).ino, before.ino);
    assert.equal(noteEvents().length, 1);
  });

  await check('恢复核对文件散列，人工改动保留', ({ open, publish, request, file, noteEvents, failEvents, logs }) => {
    publish(1);
    const input = request();
    failEvents(true);
    assert.equal(open().commit(input).note.code, 'NOTE_EVENT_PENDING');
    failEvents(false);
    fs.appendFileSync(file, '\n手改\n');
    assert.equal(open().recover(checkpoint(input)).note.code, 'NOTE_CONFLICT');
    assert.equal(noteEvents().length, 0);
    assert.equal(logs.at(-1).code, 'NOTE_CONFLICT');
    assert.match(fs.readFileSync(file, 'utf8'), /手改/);
  });

  await check('文件替换失败不改变发布结果，重试同一意图后仅记录一次', ({ open, publish, request, file, logs, noteEvents }) => {
    publish(1);
    const input = request();
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === file) throw new Error('simulated note rename failure');
      return rename(from, to);
    };
    try {
      const result = open().commit(input);
      assert.equal(result.publication.outcome, 'published');
      assert.equal(result.note.code, 'NOTE_IO_ERROR');
    } finally {
      fs.renameSync = rename;
    }
    assert.equal(fs.existsSync(file), false);
    assert.equal(logs.at(-1).code, 'NOTE_IO_ERROR');
    assert.equal(open().recover(checkpoint(input)).note.status, 'pending');
    assert.equal(open().commit(input).note.status, 'committed');
    assert.equal(noteEvents().length, 1);
  });

  await check('载入后出现人工更改时拒绝覆盖', ({ open, publish, request, file, logs }) => {
    publish(1);
    assert.equal(open().commit(request()).note.status, 'committed');
    publish(2);
    const input = request();
    fs.appendFileSync(file, '手工补充');
    assert.equal(open().commit(input).note.code, 'NOTE_CONFLICT');
    assert.match(fs.readFileSync(file, 'utf8'), /手工补充$/);
    assert.equal(logs.at(-1).code, 'NOTE_CONFLICT');
  });

  await check('拒绝链接、原始材料字段和凭证', ({ open, publish, request, root, file, logs }) => {
    publish(1);
    for (const key of ['prompt', 'toolOutput']) {
      assert.equal(open().commit(request(summary({ [key]: 'raw' }))).note.code, 'NOTE_INVALID_SUMMARY');
    }
    assert.equal(open().commit(request(summary({ facts: ['synthetic-credential-123'] }))).note.code, 'NOTE_SENSITIVE_INPUT');
    assert.equal(open().commit(request(summary({ facts: ['sk-' + 'a'.repeat(20)] }))).note.code, 'NOTE_SENSITIVE_INPUT');
    const target = path.join(root, 'ordinary.txt');
    fs.writeFileSync(target, 'fixture');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(target, file);
    assert.equal(open().commit(request(summary(), { expectedFileHash: null })).note.code, 'NOTE_UNSAFE_PATH');
    fs.unlinkSync(file);
    fs.linkSync(target, file);
    assert.equal(open().commit(request(summary(), { expectedFileHash: null })).note.code, 'NOTE_UNSAFE_PATH');
    assert.equal(fs.readFileSync(target, 'utf8'), 'fixture');
    assert.doesNotMatch(JSON.stringify(logs), /synthetic-credential/);
  });

  await check('只保存宿主核实且同范围同候选的测试和复核引用', ({ open, publish, request, events }) => {
    const publication = publish(1);
    const evidence = events.appendInternal({
      scope: publication.scope, to: null, causationId: null, action: 'test.finished',
      who: { id: 'tester', role: 'tester' },
      host: { treeRef: publication.treeRef, exitCode: 0, termination: 'normal' },
    }).eventId;
    assert.equal(open().commit(request(summary({ evidenceIds: [evidence] }))).note.code, 'NOTE_UNVERIFIED_EVIDENCE');
    publication.evidenceIds.push(evidence);
    assert.equal(open().commit(request(summary({ evidenceIds: [evidence] }))).note.status, 'committed');
    assert.deepEqual(open().load(writer).note.evidenceIds, [evidence]);
    const next = publish(2);
    next.evidenceIds.push(evidence);
    assert.equal(open().commit(request(summary({ evidenceIds: [evidence] }))).note.code, 'NOTE_UNVERIFIED_EVIDENCE');
  });

  await check('整条淘汰最旧已关闭事项，保留未决问题和最新验收；装不下则保留旧文件', ({ open, publish, request, file }) => {
    const commit = (index, openIssues) => {
      publish(index);
      return open().commit(request(summary({ facts: ['测'.repeat(550)], openIssues }))).note;
    };
    for (let i = 1; i <= 12; i++) assert.equal(commit(i, i === 1 ? ['未决'] : []).status, 'committed');
    const raw = () => fs.readFileSync(file, 'utf8');
    assert.ok(Buffer.byteLength(raw()) <= 16384);
    assert.match(raw(), /"checkpointId":"cp1"/);
    assert.doesNotMatch(raw(), /"checkpointId":"cp2"/);
    assert.equal(open().load(writer).note.checkpointId, 'cp12');
    for (let i = 13; i <= 19; i++) assert.equal(commit(i, ['待办']).status, 'committed');
    const before = raw();
    assert.equal(commit(20, ['待办']).code, 'NOTE_FILE_TOO_LARGE');
    assert.equal(raw(), before);
  });

  await check('撤销以快照恢复旧笔记并一起处理代码，人工编辑则停止', ({ open, publish, request, file, binding, root, snapshot }) => {
    const notes = open();
    publish(1);
    assert.equal(notes.commit(request(summary({ goal: '第一版' }))).note.status, 'committed');
    const source = path.join(root, 'a.js');
    fs.writeFileSync(source, 'old');
    const snap = snapshot();
    assert.ok(snap.entries[notesPath]);
    fs.writeFileSync(source, 'new');
    const codeDiff = computeDiff(binding, snap);
    publish(2);
    const result = notes.commit(request(summary({ goal: '第二版' })));
    assert.equal(result.note.status, 'committed');
    const after = fs.readFileSync(file);
    assert.equal(notes.load(writer).note.goal, '第二版');
    fs.appendFileSync(file, '手改');
    assert.equal(notes.undo(snap, codeDiff, [result.note.change]).error, 'UNDO_CONFLICT');
    assert.equal(fs.readFileSync(source, 'utf8'), 'new');
    fs.writeFileSync(file, after);
    assert.equal(notes.undo(snap, codeDiff, [result.note.change]).ok, true);
    assert.equal(fs.readFileSync(source, 'utf8'), 'old');
    assert.equal(notes.load(writer).note.goal, '第一版');
  });

  await check('撤销首次提交移除新增笔记', ({ open, publish, request, file, snapshot }) => {
    const notes = open();
    const snap = snapshot();
    publish(1);
    const result = notes.commit(request());
    assert.equal(result.note.status, 'committed');
    assert.equal(notes.undo(snap, { files: [] }, [result.note.change]).ok, true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(notes.load(writer).note, null);
  });
}

module.exports = { runMemberNoteTests };

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runMemberNoteTests(async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log('ok ' + name);
    } catch (err) {
      failed++;
      console.error('FAIL ' + name + '\n' + err.stack);
    }
  }).then(() => {
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  }).catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
