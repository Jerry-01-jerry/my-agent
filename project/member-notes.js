const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { canonicalize, parseIJson } = require('./member-events');
const { redactText } = require('./candidate-gate');
const { isSameOrSubpath, resolveSafePath, sha256Buffer } = require('./files');
const { undoRound } = require('./snapshot');

const MAX_ENTRY_BYTES = 2 * 1024;
const MAX_FILE_BYTES = 16 * 1024;
const HEADER = '# 成员笔记\n\n';
const MEMBERS = '.my-agent/members';
const FAMILY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const SCOPE_KEYS = ['spaceId', 'bindingEpoch', 'runId', 'round', 'taskId', 'attempt'];
const SUMMARY_KEYS = ['goal', 'acceptance', 'facts', 'evidenceIds', 'openIssues'];
const CHECKPOINT_KEYS = ['scope', 'memberId', 'checkpointId'];
const REQUEST_KEYS = [...CHECKPOINT_KEYS, 'expectedFileHash', 'summary'];
const activeProjects = new Set();
const uid = process.getuid();

function reject(code) {
  throw Object.assign(new Error(code), { noteCode: code });
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0 && !/[\p{Cc}\u2028\u2029]/u.test(value);
}

function isId(value) {
  return isText(value) && value === value.trim();
}

function isHash(value) {
  return typeof value === 'string' && HASH.test(value) && value.length === 64;
}

function isRef(value) {
  return exactKeys(value, ['kind', 'sha256']) && isId(value.kind) && isHash(value.sha256);
}

function sameRef(a, b) {
  return a?.kind === b.kind && a?.sha256 === b.sha256;
}

function sameScope(a, b) {
  return a && b && SCOPE_KEYS.every(key => a[key] === b[key]);
}

function entryLine(entry) {
  return '    ' + canonicalize(entry) + '\n';
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicWrite(file, bytes, beforeRename) {
  const dir = path.dirname(file);
  const temp = path.join(dir, '.my-agent-tmp-' + randomUUID());
  const fd = fs.openSync(temp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    beforeRename();
    fs.renameSync(temp, file);
    renamed = true;
    try {
      syncDirectory(dir);
    } catch (err) {
      err.noteRenamed = true;
      throw err;
    }
  } finally {
    if (!renamed) {
      try { fs.unlinkSync(temp); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
}

function readOwnedFile(file, maxBytes, device) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.dev !== device || (stat.mode & 0o022)) {
      reject('NOTE_UNSAFE_PATH');
    }
    if (stat.size > maxBytes) reject('NOTE_CONFLICT');
    const buffer = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = fs.readSync(fd, buffer, count, buffer.length - count, count);
      if (read === 0) break;
      count += read;
    }
    const after = fs.fstatSync(fd);
    if (count !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs) reject('NOTE_CONFLICT');
    return buffer.subarray(0, count);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'ELOOP') reject('NOTE_UNSAFE_PATH');
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function parseSummary(summary, secrets) {
  if (!exactKeys(summary, SUMMARY_KEYS) || !isText(summary.goal) ||
      !['acceptance', 'facts', 'evidenceIds', 'openIssues'].every(key => Array.isArray(summary[key]))) {
    reject('NOTE_INVALID_SUMMARY');
  }
  const text = [summary.goal, ...summary.acceptance, ...summary.facts, ...summary.openIssues];
  if (!text.every(isText) || !summary.evidenceIds.every(isId) || new Set(summary.evidenceIds).size !== summary.evidenceIds.length) {
    reject('NOTE_INVALID_SUMMARY');
  }
  if ([...text, ...summary.evidenceIds].some(value =>
    secrets.some(secret => value.includes(secret)) || redactText(value) !== value)) {
    reject('NOTE_SENSITIVE_INPUT');
  }
  return summary;
}

function fitFile(oldEntries, entry) {
  const entries = [...oldEntries, entry];
  const latest = new Map(entries.map(item => [item.memberId, item]));
  const lines = entries.map(item => ({ item, line: entryLine(item) }));
  let total = Buffer.byteLength(HEADER) + lines.reduce((sum, { line }) => sum + Buffer.byteLength(line), 0);
  const kept = [];
  for (const { item, line } of lines) {
    if (total > MAX_FILE_BYTES && item.openIssues.length === 0 && item !== latest.get(item.memberId)) {
      total -= Buffer.byteLength(line);
    } else {
      kept.push(line);
    }
  }
  if (total > MAX_FILE_BYTES) reject('NOTE_FILE_TOO_LARGE');
  return HEADER + kept.join('');
}

// Host-only API. Call under the same project write lock used by publication and snapshot undo.
// readPublication(scope) reads the current authoritative publication and its host-verified evidence IDs.
function createMemberNotes({ binding, spaceId, bindingEpoch, receiptDir, families, eventStore, readPublication, logTask, secrets = [] }) {
  const directory = fs.realpathSync(receiptDir);
  const receiptStat = fs.lstatSync(receiptDir);
  if (!receiptStat.isDirectory() || receiptStat.uid !== uid || (receiptStat.mode & 0o777) !== 0o700 ||
      isSameOrSubpath(directory, binding.realPath) || typeof logTask !== 'function') {
    reject('NOTE_UNSAFE_RECEIPT_DIRECTORY');
  }
  const registry = new Map(families);
  const literals = secrets.filter(secret => typeof secret === 'string' && secret.length > 0);
  const projectKey = binding.dev + ':' + binding.ino;

  function serial(fn) {
    if (activeProjects.has(projectKey)) reject('NOTE_PROJECT_BUSY');
    activeProjects.add(projectKey);
    try { return fn(); } finally { activeProjects.delete(projectKey); }
  }

  function notePath(memberId) {
    const family = registry.get(memberId);
    if (typeof family !== 'string' || !FAMILY_ID.test(family) || family !== family.trim()) reject('NOTE_UNKNOWN_MEMBER');
    return MEMBERS + '/' + family + '.md';
  }

  function resolveNote(rel, create = false) {
    for (const parent of ['.my-agent', MEMBERS]) {
      const location = resolveSafePath(binding, parent, { allowMissingLeaf: true, allowDirectory: true });
      if (!location.ok) reject('NOTE_UNSAFE_PATH');
      if (!location.exists) {
        if (create) {
          fs.mkdirSync(location.absPath, { mode: 0o700 });
          syncDirectory(path.dirname(location.absPath));
        }
        continue;
      }
      if (!location.isDir || location.stat.uid !== uid || (location.stat.mode & 0o022)) reject('NOTE_UNSAFE_PATH');
    }
    const resolved = resolveSafePath(binding, rel, { allowMissingLeaf: true });
    if (!resolved.ok) reject('NOTE_UNSAFE_PATH');
    return resolved;
  }

  function readNote(rel) {
    const resolved = resolveNote(rel);
    const bytes = resolved.exists ? readOwnedFile(resolved.absPath, MAX_FILE_BYTES, binding.dev) : null;
    return { bytes, fileHash: bytes ? sha256Buffer(bytes) : null };
  }

  function readEvents() {
    const { events, issue } = eventStore.read();
    if (issue) reject('NOTE_EVENT_STORE_UNAVAILABLE');
    return events;
  }

  function noteEvent(events, entry, noteHash, scope) {
    return events.find(event => event.action === 'note.committed' && event.who.role === 'host' &&
      event.scope.spaceId === spaceId && event.scope.bindingEpoch === bindingEpoch &&
      (!scope || sameScope(event.scope, scope)) && event.host.memberId === entry.memberId &&
      sameRef(event.host.checkpointRef, entry.checkpointRef) && event.host.noteHash === noteHash);
  }

  function readEntries(bytes, rel, events) {
    if (!bytes) return [];
    const content = bytes.toString('utf8');
    if (!Buffer.from(content).equals(bytes) || !content.startsWith(HEADER) || !content.endsWith('\n')) reject('NOTE_CONFLICT');
    const rows = content.slice(HEADER.length).split('\n').slice(0, -1);
    const entries = rows.map(row => {
      let entry;
      try { entry = parseIJson(row.slice(4)); } catch { reject('NOTE_CONFLICT'); }
      const line = row + '\n';
      if (!entry || !isId(entry.checkpointId) || !isRef(entry.checkpointRef) ||
          notePath(entry.memberId) !== rel || !Array.isArray(entry.openIssues) ||
          Buffer.byteLength(line) > MAX_ENTRY_BYTES || entryLine(entry) !== line ||
          !noteEvent(events, entry, sha256Buffer(Buffer.from(line)))) reject('NOTE_CONFLICT');
      return entry;
    });
    const latest = entries.at(-1);
    const receipt = latest && readReceipt(latest.checkpointId);
    if (!receipt || receipt.path !== rel || receipt.fileHash !== sha256Buffer(bytes)) reject('NOTE_CONFLICT');
    return entries;
  }

  function receiptPath(checkpointId) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.dev !== receiptStat.dev || stat.ino !== receiptStat.ino ||
        stat.uid !== uid || (stat.mode & 0o777) !== 0o700) reject('NOTE_UNSAFE_RECEIPT_DIRECTORY');
    const key = sha256Buffer(Buffer.from(canonicalize([spaceId, bindingEpoch, checkpointId])));
    return path.join(directory, key + '.json');
  }

  function readReceipt(checkpointId) {
    const bytes = readOwnedFile(receiptPath(checkpointId), MAX_ENTRY_BYTES * 4, receiptStat.dev);
    return bytes ? parseIJson(bytes.toString('utf8')) : null;
  }

  function verifyPublication(publication, input) {
    if (!publication || publication.outcome !== 'published' || !sameScope(publication.scope, input.scope) ||
        publication.checkpointId !== input.checkpointId || !isRef(publication.checkpointRef) || !isRef(publication.treeRef)) {
      reject('NOTE_CHECKPOINT_MISMATCH');
    }
    if (publication.memberId !== input.memberId) reject('NOTE_WRITER_MISMATCH');
  }

  function makeEntry(input, publication, events) {
    const summary = parseSummary(input.summary, literals);
    const invalidated = new Set(events.filter(event => event.action === 'result.invalidated')
      .map(event => event.host.targetEventId));
    const validEvidence = new Set(events.filter(event =>
      ['test.finished', 'review.decided'].includes(event.action) &&
      sameScope(event.scope, input.scope) && sameRef(event.host.treeRef, publication.treeRef) &&
      !invalidated.has(event.host.eventId)).map(event => event.host.eventId));
    if (summary.evidenceIds.some(id => !publication.evidenceIds.includes(id) || !validEvidence.has(id))) {
      reject('NOTE_UNVERIFIED_EVIDENCE');
    }
    const entry = { ...summary, memberId: input.memberId, checkpointId: publication.checkpointId, checkpointRef: publication.checkpointRef };
    const size = Buffer.byteLength(entry.goal) +
      SUMMARY_KEYS.slice(1).reduce((sum, key) => sum + entry[key].reduce((bytes, item) => bytes + Buffer.byteLength(item), 0), 0);
    if (size > MAX_ENTRY_BYTES) reject('NOTE_ENTRY_TOO_LARGE');
    let line;
    try { line = entryLine(entry); } catch { reject('NOTE_INVALID_SUMMARY'); }
    if (Buffer.byteLength(line) > MAX_ENTRY_BYTES) reject('NOTE_ENTRY_TOO_LARGE');
    return { entry, noteHash: sha256Buffer(Buffer.from(line)) };
  }

  function verifyCurrentPublication(input, publication) {
    const latest = readPublication(input.scope);
    verifyPublication(latest, input);
    if (!sameRef(latest.checkpointRef, publication.checkpointRef) || !sameRef(latest.treeRef, publication.treeRef)) {
      reject('NOTE_CHECKPOINT_MISMATCH');
    }
  }

  function recordNote(receipt, publication, input, status) {
    const change = { path: receipt.path, afterHash: receipt.fileHash };
    try {
      const resolved = resolveNote(receipt.path);
      const after = readNote(receipt.path);
      if (!after.bytes || after.fileHash !== receipt.fileHash) reject('NOTE_CONFLICT');
      const lines = after.bytes.toString('utf8').split('\n');
      if (!lines.some(line => sha256Buffer(Buffer.from(line + '\n')) === receipt.noteHash)) reject('NOTE_CONFLICT');
      verifyCurrentPublication(input, publication);
      syncDirectory(path.dirname(resolved.absPath));
      eventStore.appendInternal({
        scope: publication.scope, action: 'note.committed', to: null, causationId: null,
        host: { memberId: publication.memberId, checkpointRef: publication.checkpointRef, noteHash: receipt.noteHash },
      });
      return { status, change };
    } catch (err) {
      if (err.noteCode) throw err;
      return { status: 'pending', code: 'NOTE_EVENT_PENDING', change };
    }
  }

  function update(input, recoverOnly, publication) {
    verifyPublication(publication, input);
    const rel = notePath(input.memberId);
    const receiptFile = receiptPath(input.checkpointId);
    const receipt = readReceipt(input.checkpointId);
    const events = readEvents();
    const current = readNote(rel);
    if (receipt) {
      if (!sameScope(receipt.scope, input.scope) || receipt.path !== rel || receipt.memberId !== input.memberId ||
          !sameRef(receipt.checkpointRef, publication.checkpointRef) || !isHash(receipt.fileHash) || !isHash(receipt.noteHash)) {
        reject('NOTE_CHECKPOINT_CONFLICT');
      }
      if (noteEvent(events, receipt, receipt.noteHash, input.scope)) {
        return { status: 'already-committed', change: { path: rel, afterHash: receipt.fileHash } };
      }
      if (current.fileHash === receipt.fileHash) return recordNote(receipt, publication, input, 'recovered');
      if (current.fileHash !== receipt.previousHash) reject('NOTE_CONFLICT');
    }
    if (recoverOnly) return { status: receipt ? 'pending' : 'absent' };
    if (input.expectedFileHash !== current.fileHash) reject('NOTE_CONFLICT');
    const { entry, noteHash } = makeEntry(input, publication, events);
    const content = fitFile(readEntries(current.bytes, rel, events), entry);
    const fileHash = sha256Buffer(Buffer.from(content));
    const next = {
      scope: publication.scope, memberId: publication.memberId, checkpointRef: publication.checkpointRef,
      path: rel, previousHash: current.fileHash, fileHash, noteHash,
    };
    if (receipt) {
      if (receipt.fileHash !== fileHash || receipt.noteHash !== noteHash) reject('NOTE_CHECKPOINT_CONFLICT');
    } else {
      atomicWrite(receiptFile, canonicalize(next), () => {
        receiptPath(input.checkpointId);
        if (fs.existsSync(receiptFile)) reject('NOTE_CHECKPOINT_CONFLICT');
      });
    }
    const target = resolveNote(rel, true);
    try {
      atomicWrite(target.absPath, content, () => {
        verifyCurrentPublication(input, publication);
        if (readNote(rel).fileHash !== current.fileHash) reject('NOTE_CONFLICT');
      });
    } catch (err) {
      if (!err.noteRenamed) throw err;
      return { status: 'pending', code: 'NOTE_EVENT_PENDING', change: { path: rel, afterHash: fileHash } };
    }
    return recordNote(next, publication, input, 'committed');
  }

  function finish(input, recoverOnly) {
    let publication = null;
    let deferredSummary;
    let note;
    try {
      note = serial(() => {
        if (!exactKeys(input, recoverOnly ? CHECKPOINT_KEYS : REQUEST_KEYS) || !exactKeys(input.scope, SCOPE_KEYS) ||
            input.scope.spaceId !== spaceId || input.scope.bindingEpoch !== bindingEpoch ||
            !isId(input.scope.runId) || !isId(input.scope.taskId) ||
            !Number.isSafeInteger(input.scope.round) || input.scope.round < 1 ||
            !Number.isSafeInteger(input.scope.attempt) || input.scope.attempt < 1 ||
            !isId(input.memberId) || !isId(input.checkpointId) ||
            (!recoverOnly && input.expectedFileHash !== null && !isHash(input.expectedFileHash))) reject('NOTE_INVALID_REQUEST');
        publication = structuredClone(readPublication(input.scope) ?? null);
        if (!publication || publication.outcome !== 'published') {
          if (!recoverOnly && sameScope(publication?.scope, input.scope) && publication.memberId === input.memberId) {
            const summary = parseSummary(input.summary, literals);
            let encoded;
            try { encoded = canonicalize(summary); } catch { reject('NOTE_INVALID_SUMMARY'); }
            if (Buffer.byteLength(encoded) > MAX_ENTRY_BYTES) reject('NOTE_ENTRY_TOO_LARGE');
            deferredSummary = structuredClone(summary);
          }
          return { status: 'deferred' };
        }
        return update(input, recoverOnly, publication);
      });
    } catch (err) {
      note = { status: 'failed', code: err.noteCode || 'NOTE_IO_ERROR' };
    }
    if (note.code || note.status === 'deferred') {
      try {
        logTask({
          kind: 'member-note', scope: publication?.scope ?? null, status: note.status, code: note.code ?? null,
          ...(deferredSummary && { summary: deferredSummary }),
        });
      } catch {
        note.logFailed = true;
      }
    }
    return { publication, note };
  }

  return {
    load(memberId) {
      const rel = notePath(memberId);
      try {
        const { bytes, fileHash } = readNote(rel);
        const entries = readEntries(bytes, rel, bytes ? readEvents() : []);
        const latest = entries.findLast(entry => entry.memberId === memberId);
        return { fileHash, note: latest ? { ...latest, untrusted: true } : null };
      } catch (err) {
        return { fileHash: null, note: null, code: err.noteCode || 'NOTE_IO_ERROR' };
      }
    },
    commit(input) { return finish(input, false); },
    recover(input) { return finish(input, true); },
    undo(snapshot, postDiff, noteChanges, options) {
      return serial(() => {
        const paths = new Set([...registry.keys()].map(notePath));
        const files = new Map(postDiff.files.map(change => [change.path, change]));
        for (const change of noteChanges) {
          if (!paths.has(change.path) || !isHash(change.afterHash)) reject('NOTE_INVALID_UNDO_CHANGE');
          const old = snapshot.entries[change.path];
          files.set(change.path, {
            path: change.path, status: old ? 'M' : 'A', afterHash: change.afterHash, oldMode: old?.mode,
          });
        }
        return undoRound(binding, snapshot, { ...postDiff, files: [...files.values()] }, options);
      });
    },
  };
}

module.exports = { createMemberNotes };
