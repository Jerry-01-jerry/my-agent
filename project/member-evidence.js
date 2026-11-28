'use strict';

// R9 二期 L2「证据」：内容寻址的宿主记录（架构 §4.1）与「查看依据」读取闸门（§4.3）。
//
// 记录落在宿主私有 spaces/<spaceId>/records/<sha256>.json（目录 0700、文件 0600），
// 文件名就是内容散列；读取时重算散列并核对种类、版本、作用域。日志类依据另外登记为
// sourceId → 私有证据文件里的 1 基行号，读取时只返回白名单字段并脱敏。
// 所有路径都由宿主自己拼，调用方永远只给事件 ID、依据种类与序号。

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { canonicalize, parseIJson } = require('./member-events');
const { CREDENTIAL_SIGNATURES, collectHostSecrets } = require('./candidate-gate');

const SCHEMA_VERSION = 1;
const SPACE_ID = /^(?:casual|spc-[a-z0-9_-]{4,48})$/;
const SHA256 = /^[a-f0-9]{64}$/;
const SOURCE_ID = /^[a-z0-9-]{1,64}$/;
const SCOPE_FIELDS = ['spaceId', 'bindingEpoch', 'runId', 'round', 'taskId', 'attempt'];
const LOCATORS = ['runId', 'round', 'taskId', 'attempt'];
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const RETENTIONS = ['live', 'redacted', 'expired'];

// 只有这几种依据可以经 §4.3 入口读取；字段白名单是封闭的。
const REF_TYPES = Object.freeze({
  tree: Object.freeze({ required: ['summary'], allowed: ['summary', 'fileCount', 'extensions'] }),
  diff: Object.freeze({ required: ['summary'], allowed: ['summary', 'patch', 'stats'] }),
  findings: Object.freeze({ required: ['verdict'], allowed: ['verdict', 'summary', 'items'] }),
  checkpoint: Object.freeze({ required: ['label'], allowed: ['label', 'treeSha256'] }),
  snapshot: Object.freeze({ required: ['label'], allowed: ['label', 'fileCount'] }),
});

const SOURCE_TYPES = Object.freeze({
  'runtime-log': Object.freeze(['message', 'level', 'at']),
  'test-output': Object.freeze(['command', 'exitCode', 'at', 'tail']),
  transcript: Object.freeze(['speaker', 'text', 'at']),
});

const UNAVAILABLE = Object.freeze({ ok: false, reason: 'unavailable' });
const INVALID = Object.freeze({ ok: false, reason: 'invalid' });
const TOMBSTONES = Object.freeze({
  missing: Object.freeze({ ok: false, tombstone: true, reason: 'missing' }),
  redacted: Object.freeze({ ok: false, tombstone: true, reason: 'redacted' }),
  expired: Object.freeze({ ok: false, tombstone: true, reason: 'expired' }),
});

const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_APPEND, O_CREAT, O_EXCL, O_WRONLY } = fs.constants;
const activeDirectories = new Set();

function fail(code, message = code) {
  throw Object.assign(new Error(message), { code });
}

function isObject(value) {
  return value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function exactFields(value, required, optional = []) {
  return isObject(value) && required.every(field => Object.hasOwn(value, field))
    && Object.keys(value).every(field => required.includes(field) || optional.includes(field));
}

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
    && !/[\p{Cc}\u2028\u2029]/u.test(value);
}

function isText(value) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_TEXT_BYTES;
}

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value) && !/[\r\n\u2028\u2029]/.test(value);
}

function isCounter(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isRef(value) {
  return exactFields(value, ['kind', 'sha256']) && isId(value.kind) && matches(value.sha256, SHA256);
}

function isLogRef(value) {
  return exactFields(value, ['sourceId', 'record']) && matches(value.sourceId, SOURCE_ID)
    && isCounter(value.record) && value.record >= 1;
}

function recordValue(value) {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (typeof value === 'string') return isText(value);
  if (Array.isArray(value)) return value.every(item => isText(item));
  return false;
}

function digestOf(value) {
  return createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}

// candidate-gate 的 redactText 只替换签名首次出现，这里需要整串替换。
function redactAll(text, literals) {
  let out = String(text);
  for (const literal of literals) out = out.split(literal).join('[REDACTED]');
  for (const { kind, re } of CREDENTIAL_SIGNATURES) {
    const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
    out = out.replace(new RegExp(re.source, flags), '[REDACTED:' + kind + ']');
  }
  return out;
}

function checkSensitive(value, literals) {
  if (typeof value === 'string') {
    if (literals.some(literal => value.includes(literal))
      || CREDENTIAL_SIGNATURES.some(({ re }) => re.test(value))) fail('SENSITIVE_INPUT', '依据内容包含凭证');
  } else if (Array.isArray(value)) {
    for (const item of value) checkSensitive(item, literals);
  } else if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      checkSensitive(key, literals);
      checkSensitive(entry, literals);
    }
  }
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function owned(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function checkPrivateDirectory(dir, { requirePrivateMode = true } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (!stat.isDirectory() || !owned(stat) || (requirePrivateMode && (stat.mode & 0o777) !== 0o700)) {
    fail('UNSAFE_STORAGE');
  }
  return true;
}

function createPrivateDirectory(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    syncDirectory(path.dirname(dir));
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  if (!checkPrivateDirectory(dir)) fail('UNSAFE_STORAGE');
}

function openPrivateFile(file, flags) {
  let fd;
  try {
    fd = fs.openSync(file, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  } catch (err) {
    if (err.code === 'ELOOP') fail('UNSAFE_STORAGE');
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !owned(stat) || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) fail('UNSAFE_STORAGE');
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function readPrivateFile(file) {
  const fd = openPrivateFile(file, O_RDONLY);
  try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
}

function persistNewFile(file, bytes) {
  const tmp = file + '.tmp-' + randomUUID();
  const fd = openPrivateFile(tmp, O_WRONLY | O_CREAT | O_EXCL);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function persistReplace(file, bytes) {
  const tmp = file + '.tmp-' + randomUUID();
  const fd = openPrivateFile(tmp, O_WRONLY | O_CREAT | O_EXCL);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function readRegistry(file) {
  let bytes;
  try {
    bytes = readPrivateFile(file);
  } catch (err) {
    if (err.code === 'ENOENT') return { schemaVersion: SCHEMA_VERSION, sources: {} };
    throw err;
  }
  const registry = parseIJson(bytes);
  if (!exactFields(registry, ['schemaVersion', 'sources']) || registry.schemaVersion !== SCHEMA_VERSION
    || !isObject(registry.sources)) fail('INVALID_SOURCE');
  const sources = {};
  for (const [sourceId, entry] of Object.entries(registry.sources)) {
    if (!matches(sourceId, SOURCE_ID)
      || !exactFields(entry, ['sourceType', 'bindingEpoch', 'runId', 'retention', 'lineCount'])
      || !Object.hasOwn(SOURCE_TYPES, entry.sourceType)
      || !isCounter(entry.bindingEpoch)
      || (entry.runId !== null && !isId(entry.runId))
      || !RETENTIONS.includes(entry.retention)
      || !isCounter(entry.lineCount)) fail('INVALID_SOURCE');
    sources[sourceId] = { ...entry };
  }
  return { schemaVersion: SCHEMA_VERSION, sources };
}

function validateScope(scope, spaceId) {
  if (!exactFields(scope, SCOPE_FIELDS) || scope.spaceId !== spaceId) fail('INVALID_SCOPE');
  if (!isCounter(scope.bindingEpoch)) fail('INVALID_SCOPE');
  if ([scope.runId, scope.taskId].some(id => id !== null && !isId(id))) fail('INVALID_SCOPE');
  if ([scope.round, scope.attempt].some(value => value !== null && !isCounter(value))) fail('INVALID_SCOPE');
  return { ...scope };
}

function validateSourceLine(sourceType, line) {
  const allowed = SOURCE_TYPES[sourceType];
  if (!isObject(line) || Object.keys(line).length === 0) fail('INVALID_SOURCE');
  const fields = Object.keys(line);
  if (!fields.every(field => allowed.includes(field))) fail('INVALID_SOURCE');
  for (const value of Object.values(line)) if (!recordValue(value)) fail('INVALID_SOURCE');
  checkSensitive(line, []);
  return { ...line };
}

function redactValue(value, literals) {
  if (typeof value === 'string') return redactAll(value, literals);
  if (Array.isArray(value)) return value.map(item => redactValue(item, literals));
  if (isObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[redactAll(key, literals)] = redactValue(entry, literals);
    return out;
  }
  return value;
}

function redactFields(fields, literals) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) out[key] = redactValue(value, literals);
  return out;
}

// 记录作用域必须落在事件作用域之内：同空间、同绑定世代，且记录自己的定位字段要么为空
// （项目级记录），要么与事件一致（跨 run 的记录读不到）。
function recordScopeFits(eventScope, recordScope) {
  if (!isObject(recordScope) || recordScope.spaceId !== eventScope.spaceId
    || recordScope.bindingEpoch !== eventScope.bindingEpoch) return false;
  return LOCATORS.every(field => recordScope[field] === null || recordScope[field] === eventScope[field]);
}

function openEvidenceStore({ dataDir, spaceId, now = Date.now, secrets = collectHostSecrets() } = {}) {
  if (typeof dataDir !== 'string' || !matches(spaceId, SPACE_ID)
    || typeof now !== 'function' || !Array.isArray(secrets)) fail('INVALID_STORE_OPTIONS');
  const literals = secrets.filter(secret => typeof secret === 'string' && secret.length >= 8);
  const spacesDir = path.join(fs.realpathSync(dataDir), 'spaces');
  const dir = path.join(spacesDir, spaceId);
  if (activeDirectories.has(dir)) fail('WRITER_ACTIVE');
  createPrivateDirectory(spacesDir);
  createPrivateDirectory(dir);
  const recordsDir = path.join(dir, 'records');
  const sourcesDir = path.join(dir, 'evidence');
  createPrivateDirectory(recordsDir);
  createPrivateDirectory(sourcesDir);
  const registryPath = path.join(dir, 'evidence-sources.json');
  const registry = readRegistry(registryPath);
  activeDirectories.add(dir);

  let closed = false;

  function saveRegistry() {
    persistReplace(registryPath, canonicalize(registry));
  }

  function writable(fn) {
    if (closed) fail('STORE_CLOSED');
    return fn();
  }

  function putRecord({ kind, version = 1, scope, payload } = {}) {
    return writable(() => {
      if (typeof kind !== 'string' || !Object.hasOwn(REF_TYPES, kind)) fail('INVALID_KIND');
      if (!isCounter(version) || version < 1) fail('INVALID_RECORD');
      const cleanScope = validateScope(scope, spaceId);
      const spec = REF_TYPES[kind];
      const required = spec.required.slice();
      const optional = spec.allowed.filter(field => !required.includes(field));
      if (!exactFields(payload, required, optional)) fail('INVALID_RECORD');
      for (const value of Object.values(payload)) if (!recordValue(value)) fail('INVALID_RECORD');
      checkSensitive(payload, literals);
      const record = {
        schemaVersion: SCHEMA_VERSION, kind, version, scope: cleanScope, payload: { ...payload },
      };
      const bytes = canonicalize(record);
      const sha256 = digestOf(record);
      const file = path.join(recordsDir, sha256 + '.json');
      if (fs.existsSync(file)) {
        // 同名文件的内容必须等于这次算出的字节；不一致说明被改动过，按内容自重写。
        if (readPrivateFile(file).toString('utf8') !== bytes) persistReplace(file, bytes);
      } else {
        persistNewFile(file, bytes);
      }
      return { ref: { kind, sha256 }, version };
    });
  }

  function loadRecord(sha256) {
    const file = path.join(recordsDir, sha256 + '.json');
    let bytes;
    try {
      bytes = readPrivateFile(file);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { missing: true };
      return { invalid: true };
    }
    let record;
    try {
      record = parseIJson(bytes);
    } catch {
      return { invalid: true };
    }
    if (!isObject(record) || record.schemaVersion !== SCHEMA_VERSION) return { invalid: true };
    try {
      if (digestOf(record) !== sha256) return { invalid: true };
    } catch {
      return { invalid: true };
    }
    return { record };
  }

  function inlineEvidence(event) {
    const { eventId, seq, recordedAt, logRef, verifiedFamily, ...specific } = event.host;
    return {
      ok: true, inline: true, action: event.action, recordedAt, fields: redactFields(specific, literals),
    };
  }

  function readLog(event) {
    const { logRef } = event.host;
    if (logRef === null) return inlineEvidence(event);
    if (!isLogRef(logRef)) return UNAVAILABLE;
    if (!Object.hasOwn(registry.sources, logRef.sourceId)) return UNAVAILABLE;
    const entry = registry.sources[logRef.sourceId];
    if (entry.bindingEpoch !== event.scope.bindingEpoch) return UNAVAILABLE;
    if (entry.runId !== null && entry.runId !== event.scope.runId) return UNAVAILABLE;
    if (entry.retention !== 'live') return TOMBSTONES[entry.retention];
    const file = path.join(sourcesDir, logRef.sourceId + '.jsonl');
    let bytes;
    try {
      bytes = readPrivateFile(file);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return TOMBSTONES.missing;
      return INVALID;
    }
    if (bytes.length > MAX_SOURCE_BYTES) return INVALID;
    const lines = bytes.toString('utf8').split('\n').filter(line => line.length > 0);
    if (logRef.record > lines.length) return TOMBSTONES.missing;
    let line;
    try {
      line = parseIJson(lines[logRef.record - 1]);
    } catch {
      return INVALID;
    }
    const allowed = SOURCE_TYPES[entry.sourceType];
    if (!isObject(line) || !Object.keys(line).every(field => allowed.includes(field))) return INVALID;
    return {
      ok: true, kind: 'log', sourceType: entry.sourceType, record: logRef.record,
      fields: redactFields(line, literals),
    };
  }

  function readEvidence({ eventId, kind, context, events } = {}) {
    return writable(() => {
      if (!isId(eventId) || typeof kind !== 'string' || !isObject(context) || !Array.isArray(events)) {
        fail('INVALID_OPTIONS');
      }
      if (typeof context.authorized !== 'boolean' || !matches(context.spaceId, SPACE_ID)) fail('INVALID_OPTIONS');
      if (!context.authorized || context.spaceId !== spaceId) return UNAVAILABLE;
      const event = events.find(item => isObject(item) && isObject(item.host) && item.host.eventId === eventId);
      if (!event || !isObject(event.scope)) return UNAVAILABLE;
      const { scope } = event;
      if (scope.spaceId !== spaceId || scope.bindingEpoch !== context.bindingEpoch) return UNAVAILABLE;
      if (scope.runId !== null && scope.runId !== context.runId) return UNAVAILABLE;
      if (kind === 'log') return readLog(event);
      if (!Object.hasOwn(REF_TYPES, kind)) return UNAVAILABLE;
      const ref = event.host[kind + 'Ref'];
      if (!isRef(ref) || ref.kind !== kind) return UNAVAILABLE;
      const loaded = loadRecord(ref.sha256);
      if (loaded.missing) return TOMBSTONES.missing;
      if (loaded.invalid) return INVALID;
      const record = loaded.record;
      if (record.kind !== kind || !isCounter(record.version) || record.version < 1) return INVALID;
      if (!isObject(record.payload)) return INVALID;
      if (!recordScopeFits(scope, record.scope)) return UNAVAILABLE;
      const allowed = REF_TYPES[kind].allowed;
      if (!Object.keys(record.payload).every(field => allowed.includes(field))) return INVALID;
      return {
        ok: true, kind, version: record.version, scope: { ...record.scope },
        fields: redactFields(record.payload, literals),
      };
    });
  }

  function registerSource({ sourceId, sourceType, bindingEpoch, runId = null, lines = [], retention = 'live' } = {}) {
    return writable(() => {
      if (!matches(sourceId, SOURCE_ID) || !Object.hasOwn(SOURCE_TYPES, sourceType)
        || !isCounter(bindingEpoch) || (runId !== null && !isId(runId))
        || !RETENTIONS.includes(retention) || !Array.isArray(lines)) fail('INVALID_SOURCE');
      if (Object.hasOwn(registry.sources, sourceId)) fail('SOURCE_EXISTS');
      const normalized = lines.map(line => validateSourceLine(sourceType, line));
      persistReplace(path.join(sourcesDir, sourceId + '.jsonl'),
        normalized.map(line => canonicalize(line) + '\n').join(''));
      registry.sources[sourceId] = {
        sourceType, bindingEpoch, runId, retention, lineCount: normalized.length,
      };
      saveRegistry();
      return { sourceId, lineCount: normalized.length };
    });
  }

  function appendSourceLines({ sourceId, lines } = {}) {
    return writable(() => {
      if (!matches(sourceId, SOURCE_ID) || !Array.isArray(lines)) fail('INVALID_SOURCE');
      const entry = registry.sources[sourceId];
      if (!entry) fail('INVALID_SOURCE');
      const normalized = lines.map(line => validateSourceLine(entry.sourceType, line));
      if (!normalized.length) return { sourceId, lineCount: entry.lineCount };
      const fd = openPrivateFile(path.join(sourcesDir, sourceId + '.jsonl'), O_WRONLY | O_APPEND);
      try {
        fs.writeFileSync(fd, normalized.map(line => canonicalize(line) + '\n').join(''), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      entry.lineCount += normalized.length;
      saveRegistry();
      return { sourceId, lineCount: entry.lineCount };
    });
  }

  function setRetention({ sourceId, retention } = {}) {
    return writable(() => {
      if (!matches(sourceId, SOURCE_ID) || !RETENTIONS.includes(retention)) fail('INVALID_SOURCE');
      const entry = registry.sources[sourceId];
      if (!entry) fail('INVALID_SOURCE');
      entry.retention = retention;
      saveRegistry();
      return { sourceId, retention };
    });
  }

  return {
    putRecord,
    readEvidence,
    registerSource,
    appendSourceLines,
    setRetention,
    readRegistry() {
      return structuredClone(registry);
    },
    close() {
      if (closed) return;
      closed = true;
      activeDirectories.delete(dir);
    },
  };
}

module.exports = {
  SCHEMA_VERSION, REF_TYPES, SOURCE_TYPES, openEvidenceStore, UNAVAILABLE, INVALID, TOMBSTONES,
  checkPrivateDirectory, createPrivateDirectory, openPrivateFile, readPrivateFile, persistReplace,
};
