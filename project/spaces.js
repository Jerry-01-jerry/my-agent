// 多群聊（一项目一群）主进程空间管理器、串行原子落盘、脱敏持久化与恢复机制。
// 遵循 docs/round7a-arch.md §2：
// - 存储于 userData/spaces/index.json 与 userData/spaces/<spaceId>/state.json（目录 0700、文件 0600）
// - 默认常驻「闲聊」群（spaceId='casual', binding=null），不可归档
// - 每个项目群独立拥有 single / groupChat / leader 实例，共享同一个 createProjectLockManager 与 quotaService
// - 落盘严格白名单字段并经主进程脱敏，绝不保存 key、hostConfig、headers、原始工具回包或隐藏推理
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  APP_ROOT,
  isSamePath,
  pathsOverlap,
  validateProjectFolder,
  revalidateBinding,
  readProjectMd,
  createProjectLockManager,
} = require('./files');
const { redactText } = require('../context');

const CASUAL_SPACE_ID = 'casual';
const SPACE_ID_RE = /^(casual|spc-[a-z0-9_-]{4,48})$/;
const DEFAULT_PROVIDER_ORDER = ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'];
const NON_CHAT_MEMBER_IDS = new Set(['qoder', 'codebuddy', 'kiro', 'autoclaw', 'copilot', 'dsh']);
const MAX_MESSAGES_PER_CHANNEL = 2000; // P2-1: 每群每通道保留最近 2000 条，更早只留摘要

function isValidSpaceId(id) {
  return typeof id === 'string' && SPACE_ID_RE.test(id);
}

function newUniqueId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function toDisplayPath(absPath) {
  if (typeof absPath !== 'string' || !absPath) return '';
  const home = os.homedir();
  if (home && absPath.startsWith(home + path.sep)) {
    return '~' + absPath.slice(home.length);
  }
  return absPath;
}

// P2-2: 原子落盘（fsync 临时文件 + rename + fsync 父目录）
function writeJsonAtomicSync(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) {}
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (_) {}
  try {
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch (_) {}
}

// 串行原子落盘队列：按文件路径排队，保证后写不乱序、不交错
function createSerializedWriter() {
  const tails = new Map();
  const pendingWrites = new Set();

  function enqueue(filePath, dataFn) {
    const prev = tails.get(filePath) || Promise.resolve();
    const task = prev
      .catch(() => {})
      .then(() => {
        const data = typeof dataFn === 'function' ? dataFn() : dataFn;
        writeJsonAtomicSync(filePath, data);
      });
    // 调用方多为 fire-and-forget：内部链与返回值都吞掉拒绝，避免写盘失败触发 unhandledRejection 崩主进程。
    const guarded = task.catch(() => {});
    tails.set(filePath, guarded);
    pendingWrites.add(guarded);
    guarded.finally(() => {
      pendingWrites.delete(guarded);
      if (tails.get(filePath) === guarded) tails.delete(filePath);
    });
    return guarded;
  }

  async function flush() {
    await Promise.all([...pendingWrites].map((p) => p.catch(() => {})));
  }

  return { enqueue, flush };
}

function preserveCorruptFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const backup = `${filePath}.corrupt-${Date.now().toString(36)}`;
    fs.copyFileSync(filePath, backup);
    try { fs.chmodSync(backup, 0o600); } catch (_) {}
    return backup;
  } catch (_) {
    return null;
  }
}

function sanitizeSummaryForDisk(sum, secrets) {
  if (!sum || typeof sum !== 'object' || typeof sum.text !== 'string') return null;
  return {
    text: redactText(sum.text, secrets).slice(0, 8000),
    throughSeq: typeof sum.throughSeq === 'number' && Number.isFinite(sum.throughSeq) ? sum.throughSeq : 0,
    compressedCount: typeof sum.compressedCount === 'number' && Number.isFinite(sum.compressedCount) ? sum.compressedCount : 0,
    origin: sum.origin === 'project_local' || sum.origin === 'mixed' ? 'project_local' : 'public',
    sessionId: typeof sum.sessionId === 'string' ? sum.sessionId : '',
    updatedAt: typeof sum.updatedAt === 'number' ? sum.updatedAt : Date.now(),
  };
}

function sanitizeSourcesForDisk(sources, secrets) {
  if (!Array.isArray(sources) || sources.length === 0) return undefined;
  const out = [];
  for (const s of sources.slice(0, 20)) {
    if (!s || typeof s.url !== 'string') continue;
    out.push({
      title: redactText(String(s.title || s.url), secrets).slice(0, 200),
      url: redactText(s.url, secrets),
    });
  }
  return out.length ? out : undefined;
}

function copyMessageAttachments(out, message, secrets) {
  if (typeof message.displayText === 'string') out.displayText = redactText(message.displayText, secrets);
  if (Array.isArray(message.images)) {
    out.images = message.images.filter(file => typeof file === 'string').slice(0, 4);
  }
  if (Array.isArray(message.attachments)) {
    out.attachments = message.attachments.filter(item => item && typeof item.path === 'string').slice(0, 4).map(item => ({
      path: item.path,
      name: redactText(String(item.name || ''), secrets),
    }));
  }
}

function copyChatDisplay(out, message, secrets) {
  const sources = sanitizeSourcesForDisk(message.sources, secrets);
  if (sources) out.sources = sources;
  if (typeof message.reasoning === 'string' && message.reasoning) out.reasoning = redactText(message.reasoning, secrets);
  if (Number.isFinite(message.thoughtMs) && message.thoughtMs >= 0) out.thoughtMs = message.thoughtMs;
}

function sanitizeSingleMsgForDisk(m, secrets) {
  if (!m || typeof m !== 'object') return null;
  const role = m.role === 'user' || m.role === 'assistant' || m.role === 'notice' ? m.role : null;
  if (!role) return null;
  const out = {
    id: typeof m.id === 'string' ? m.id : newUniqueId('smsg'),
    seq: typeof m.seq === 'number' ? m.seq : 0,
    role,
    content: redactText(typeof m.content === 'string' ? m.content : '', secrets),
    status: m.status === 'streaming' ? 'interrupted' : (m.status || 'complete'),
    origin: m.origin === 'project_local' || m.origin === 'mixed' ? 'project_local' : 'public',
  };
  copyMessageAttachments(out, m, secrets);
  if (typeof m.dmMemberId === 'string' && m.dmMemberId) out.dmMemberId = m.dmMemberId;
  if (typeof m.provider === 'string' && m.provider) out.provider = m.provider;
  if (typeof m.reason === 'string' && m.reason) out.reason = redactText(m.reason, secrets).slice(0, 200);
  if (typeof m.requestId === 'string' && m.requestId) out.requestId = m.requestId;
  if (m.fallback && typeof m.fallback === 'object') {
    out.fallback = {
      from: String(m.fallback.from || ''),
      to: String(m.fallback.to || ''),
      error: String(m.fallback.error || ''),
    };
  }
  copyChatDisplay(out, m, secrets);
  if (m.mode === 'web') out.mode = m.mode;
  if (typeof m.createdAt === 'number') out.createdAt = m.createdAt;
  return out;
}

function sanitizeGroupMsgForDisk(m, secrets) {
  if (!m || typeof m !== 'object') return null;
  const out = {
    id: typeof m.id === 'string' ? m.id : newUniqueId('gmsg'),
    seq: typeof m.seq === 'number' ? m.seq : 0,
    runId: typeof m.runId === 'string' ? m.runId : null,
    kind: typeof m.kind === 'string' ? m.kind : 'notice',
    authorId: typeof m.authorId === 'string' ? m.authorId : 'system',
    text: redactText(typeof m.text === 'string' ? m.text : '', secrets),
    status: m.status === 'streaming' ? 'interrupted' : (m.status || 'complete'),
    origin: m.origin === 'project_local' || m.origin === 'mixed' ? 'project_local' : 'public',
  };
  copyMessageAttachments(out, m, secrets);
  if (typeof m.errorCode === 'string' && m.errorCode) out.errorCode = m.errorCode;
  if (typeof m.errorStatus === 'number' && m.errorStatus > 0) out.errorStatus = m.errorStatus;
  if (typeof m.errorDetail === 'string' && m.errorDetail) out.errorDetail = redactText(m.errorDetail, secrets).slice(0, 200);
  copyChatDisplay(out, m, secrets);
  if (m.planId !== undefined) out.planId = String(m.planId);
  if (m.taskId !== undefined) out.taskId = String(m.taskId);
  if (m.attempt !== undefined) out.attempt = Number(m.attempt);
  return out;
}

function sanitizeLeaderLogForDisk(e, secrets) {
  if (!e || typeof e !== 'object') return null;
  const out = {
    id: typeof e.id === 'string' ? e.id : newUniqueId('lmsg'),
    seq: typeof e.seq === 'number' ? e.seq : 0,
    kind: typeof e.kind === 'string' ? e.kind : 'notice',
    text: redactText(typeof e.text === 'string' ? e.text : '', secrets),
  };
  copyMessageAttachments(out, e, secrets);
  copyChatDisplay(out, e, secrets);
  if (e.chatView === 'leader' || e.chatView === 'main') out.chatView = e.chatView;
  if (typeof e.displayText === 'string') out.displayText = redactText(e.displayText, secrets);
  if (e.kind === 'user' && e.planAction === true) out.planAction = true;
  if (typeof e.cardId === 'string') out.cardId = e.cardId;
  if (['manager', 'engineer', 'reviewer'].includes(e.workRole)) out.workRole = e.workRole;
  if (['answered', 'dispatched', 'approved', 'rejected'].includes(e.resolvedStatus)) out.resolvedStatus = e.resolvedStatus;
  if (Array.isArray(e.selectedLabels)) {
    out.selectedLabels = e.selectedLabels.filter(s => typeof s === 'string').map(s => redactText(s, secrets));
  }
  if (e.selectedOptionIds && typeof e.selectedOptionIds === 'object' && !Array.isArray(e.selectedOptionIds)) {
    const clean = {};
    for (const [k, v] of Object.entries(e.selectedOptionIds)) {
      if (typeof k === 'string' && typeof v === 'string') clean[k] = v;
    }
    if (Object.keys(clean).length) out.selectedOptionIds = clean;
  }
  if (e.kind === 'work_clarification' && Array.isArray(e.questions)) {
    out.questions = e.questions.map(q => ({ id: q.id, prompt: redactText(q.prompt, secrets),
      options: q.options.map(o => ({ id: o.id, label: redactText(o.label, secrets), recommended: o.recommended })) }));
  }
  if (e.kind === 'delivery') {
    out.technicalDetail = redactText(String(e.technicalDetail || ''), secrets);
    out.deliverables = (e.deliverables || []).filter(file => typeof file === 'string').map(file => redactText(file, secrets));
    if (Array.isArray(e.pendingReviewFiles)) {
      out.pendingReviewFiles = e.pendingReviewFiles.filter(file => typeof file === 'string').map(file => redactText(file, secrets));
    }
    out.canContinue = Boolean(e.canContinue);
    if (e.continueContext && out.canContinue) {
      const { text, ownerWords, files } = e.continueContext;
      out.continueContext = {
        text: redactText(String(text || ''), secrets),
        ownerWords: redactText(String(ownerWords || ''), secrets),
        files: (files || []).filter(file => typeof file === 'string').map(file => redactText(file, secrets)),
      };
    }
  }
  if (e.kind === 'work_progress' && Number.isSafeInteger(e.repeatCount)) out.repeatCount = e.repeatCount;
  if (e.kind === 'work_progress' && e.progressDone === true) out.progressDone = true;

  if (typeof e.providerId === 'string') out.providerId = e.providerId;
  if (typeof e.model === 'string') out.model = e.model;
  if (typeof e.runId === 'string') out.runId = e.runId;
  if (typeof e.planId === 'string') out.planId = e.planId;
  if (typeof e.revision === 'number') out.revision = e.revision;
  return out;
}

function createEmptySpaceState(spaceId) {
  return {
    schemaVersion: 1,
    spaceId,
    single: {
      sessionId: newUniqueId('ssess'),
      seq: 0,
      messages: [],
      summary: null,
    },
    group: {
      sessionId: newUniqueId('gsess'),
      seq: 0,
      messages: [],
      summary: null,
      lastTopic: null,
      completedRounds: 0,
    },
    leader: {
      sessionId: newUniqueId('lsess'),
      seq: 0,
      log: [],
      summary: null,
      selectedLeaderProvider: 'auto',
      draftConversation: [],
      lastRunSummary: null,
      recovery: null,
    },
    updatedAt: Date.now(),
  };
}

function normalizeLoadedState(spaceId, raw, secrets) {
  const base = createEmptySpaceState(spaceId);
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || raw.spaceId !== spaceId) {
    return { valid: false, state: base };
  }

  let hadInterrupted = false;

  if (raw.single && typeof raw.single === 'object') {
    base.single.sessionId = typeof raw.single.sessionId === 'string' && raw.single.sessionId ? raw.single.sessionId : base.single.sessionId;
    base.single.messages = (Array.isArray(raw.single.messages) ? raw.single.messages : [])
      .map((m) => {
        if (m && m.status === 'streaming') hadInterrupted = true;
        return sanitizeSingleMsgForDisk(m, secrets);
      })
      .filter(Boolean);
    let maxSeq = typeof raw.single.seq === 'number' && raw.single.seq >= 0 ? raw.single.seq : 0;
    for (const m of base.single.messages) if (m.seq > maxSeq) maxSeq = m.seq;
    base.single.seq = maxSeq;
    base.single.summary = sanitizeSummaryForDisk(raw.single.summary, secrets);
  }

  if (raw.group && typeof raw.group === 'object') {
    base.group.sessionId = typeof raw.group.sessionId === 'string' && raw.group.sessionId ? raw.group.sessionId : base.group.sessionId;
    base.group.messages = (Array.isArray(raw.group.messages) ? raw.group.messages : [])
      .map((m) => {
        if (m && m.status === 'streaming') hadInterrupted = true;
        return sanitizeGroupMsgForDisk(m, secrets);
      })
      .filter(Boolean);
    let maxSeq = typeof raw.group.seq === 'number' && raw.group.seq >= 0 ? raw.group.seq : 0;
    for (const m of base.group.messages) if (m.seq > maxSeq) maxSeq = m.seq;
    base.group.seq = maxSeq;
    base.group.summary = sanitizeSummaryForDisk(raw.group.summary, secrets);
    base.group.lastTopic = typeof raw.group.lastTopic === 'string' && raw.group.lastTopic ? redactText(raw.group.lastTopic, secrets) : null;
    base.group.completedRounds = typeof raw.group.completedRounds === 'number' && raw.group.completedRounds >= 0 ? Math.floor(raw.group.completedRounds) : 0;
  }

  if (raw.leader && typeof raw.leader === 'object') {
    base.leader.sessionId = typeof raw.leader.sessionId === 'string' && raw.leader.sessionId ? raw.leader.sessionId : base.leader.sessionId;
    base.leader.log = (Array.isArray(raw.leader.log) ? raw.leader.log : [])
      .map((e) => sanitizeLeaderLogForDisk(e, secrets))
      .filter(Boolean);
    let maxSeq = typeof raw.leader.seq === 'number' && raw.leader.seq >= 0 ? raw.leader.seq : 0;
    for (const e of base.leader.log) if (e.seq > maxSeq) maxSeq = e.seq;
    base.leader.seq = maxSeq;
    base.leader.summary = sanitizeSummaryForDisk(raw.leader.summary, secrets);
    base.leader.selectedLeaderProvider = typeof raw.leader.selectedLeaderProvider === 'string' ? raw.leader.selectedLeaderProvider : 'auto';
    base.leader.draftConversation = (Array.isArray(raw.leader.draftConversation) ? raw.leader.draftConversation : [])
      .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string')
      .map((t) => ({ role: t.role, content: redactText(t.content, secrets), seq: typeof t.seq === 'number' ? t.seq : 0 }));
    if (raw.leader.lastRunSummary && typeof raw.leader.lastRunSummary === 'object') {
      base.leader.lastRunSummary = {
        runId: String(raw.leader.lastRunSummary.runId || ''),
        status: raw.leader.lastRunSummary.status === 'running' ? 'interrupted' : String(raw.leader.lastRunSummary.status || 'complete'),
        summary: redactText(String(raw.leader.lastRunSummary.summary || ''), secrets),
      };
      if (raw.leader.lastRunSummary.status === 'running') hadInterrupted = true;
    }
    if (raw.leader.recovery && typeof raw.leader.recovery === 'object' && !raw.leader.recovery.resolved) {
      base.leader.recovery = {
        runId: String(raw.leader.recovery.runId || ''),
        round: Number(raw.leader.recovery.round || 0),
        snapshotId: String(raw.leader.recovery.snapshotId || ''),
        journalPath: typeof raw.leader.recovery.journalPath === 'string' ? raw.leader.recovery.journalPath : null,
        stage: String(raw.leader.recovery.stage || 'rolling_back'),
        reason: redactText(String(raw.leader.recovery.reason || '上次恢复未完成，请核查后再继续写入'), secrets),
        resolved: false,
      };
    }
  }

  return { valid: true, state: base, hadInterrupted };
}

function createSpacesManager(deps = {}) {
  const userDataDir = deps.userDataDir || path.join(os.tmpdir(), 'my-agent-userdata');
  const appRoot = deps.appRoot || APP_ROOT;
  const textProviderIds = (Array.isArray(deps.providerIds) ? deps.providerIds : []).filter(id => id !== 'qoder');
  const providerOrder = textProviderIds.length ? textProviderIds : DEFAULT_PROVIDER_ORDER;
  const getExtraSecrets = typeof deps.getExtraSecrets === 'function' ? deps.getExtraSecrets : () => [];
  const createGroupChatFn = deps.createGroupChat;
  const createLeaderFn = deps.createLeader;
  const onSpaceSelected = typeof deps.onSpaceSelected === 'function' ? deps.onSpaceSelected : () => {};
  const onGroupEvent = typeof deps.onGroupEvent === 'function' ? deps.onGroupEvent : () => {};
  const onLeaderEvent = typeof deps.onLeaderEvent === 'function' ? deps.onLeaderEvent : () => {};
  const runtimeFactoryDeps = deps.runtimeDeps || {};
  const isValidLeaderProvider = typeof deps.isValidLeaderProvider === 'function'
    ? (id) => Boolean(deps.isValidLeaderProvider(id))
    : (id) => typeof id === 'string' && (
        id === 'auto' ||
        providerOrder.includes(id) ||
        id === 'zhipu' ||
        id === 'qwen' ||
        /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(id)
      );
  const resolveDefaultLeaderProvider = typeof deps.resolveDefaultLeaderProvider === 'function'
    ? deps.resolveDefaultLeaderProvider
    : () => 'deepseek';
  const isSpaceAutonomyV2Enabled = typeof deps.isSpaceAutonomyV2Enabled === 'function'
    ? (sid) => Boolean(deps.isSpaceAutonomyV2Enabled(sid))
    : (sid) => Boolean(
        deps.autonomyV2Spaces &&
        (Array.isArray(deps.autonomyV2Spaces) ? deps.autonomyV2Spaces.includes(sid) : deps.autonomyV2Spaces.has?.(sid))
      );

  const spacesDir = path.join(userDataDir, 'spaces');
  const indexPath = path.join(spacesDir, 'index.json');
  const lockDir = deps.lockDir || path.join(userDataDir, 'locks');
  const backupBaseDir = deps.backupBaseDir || path.join(userDataDir, 'backups');

  // 所有空间共享同一个目录锁管理器，保证不同项目并行、同目录/相交目录严格互斥
  const sharedLockManager = deps.lockManager || createProjectLockManager({ lockDir });
  const writer = createSerializedWriter();

  let selectedSpaceId = CASUAL_SPACE_ID;
  let selectionRevision = 1;
  let indexRecoveryNotice = null;
  const spacesMeta = new Map(); // spaceId -> meta
  const spaceStates = new Map(); // spaceId -> persisted state model
  const spaceRecoveryNotices = new Map(); // spaceId -> string
  const runtimes = new Map(); // spaceId -> { spaceId, single, groupChat, leader }

  function stateFilePath(spaceId) {
    if (!isValidSpaceId(spaceId)) throw new Error('INVALID_SPACE_ID');
    return path.join(spacesDir, spaceId, 'state.json');
  }

  function normalizeLeaderBinding(raw, fallbackProvider = 'auto') {
    const prov = typeof raw?.providerId === 'string' && isValidLeaderProvider(raw.providerId)
      ? raw.providerId
      : (typeof fallbackProvider === 'string' && isValidLeaderProvider(fallbackProvider) ? fallbackProvider : 'auto');
    const pendingRaw = raw && raw.pending && typeof raw.pending === 'object' ? raw.pending : null;
    const pending = pendingRaw && typeof pendingRaw.providerId === 'string' && isValidLeaderProvider(pendingRaw.providerId)
      ? {
          providerId: pendingRaw.providerId,
          model: typeof pendingRaw.model === 'string' && pendingRaw.model ? pendingRaw.model : null,
          settingsRevision: Number.isSafeInteger(pendingRaw.settingsRevision) && pendingRaw.settingsRevision >= 0 ? pendingRaw.settingsRevision : 0,
          effectiveRound: Number.isSafeInteger(pendingRaw.effectiveRound) && pendingRaw.effectiveRound >= 1 ? pendingRaw.effectiveRound : null,
          runId: typeof pendingRaw.runId === 'string' ? pendingRaw.runId : null,
          nextRunOnly: Boolean(pendingRaw.nextRunOnly),
        }
      : null;
    return {
      providerId: prov,
      model: typeof raw?.model === 'string' && raw.model ? raw.model : null,
      settingsRevision: Number.isSafeInteger(raw?.settingsRevision) && raw.settingsRevision >= 0 ? raw.settingsRevision : 0,
      pending,
    };
  }

  function normalizeCollaborationMode(raw) {
    const mode = raw && ['auto', 'group', 'independent'].includes(raw.mode) ? raw.mode : 'auto';
    const modeRevision = Number.isSafeInteger(raw?.modeRevision) && raw.modeRevision >= 0 ? raw.modeRevision : 0;
    return { mode, modeRevision };
  }

  function defaultCasualMeta() {
    const now = Date.now();
    return {
      spaceId: CASUAL_SPACE_ID,
      name: '闲聊',
      isCasual: true,
      memberIds: providerOrder.slice(),
      archived: false,
      binding: null,
      leaderBinding: normalizeLeaderBinding(null, 'auto'),
      collaborationMode: normalizeCollaborationMode(null),
      createdAt: now,
      updatedAt: now,
    };
  }

  function serializeIndex() {
    return {
      schemaVersion: 1,
      selectedSpaceId,
      selectionRevision,
      spaces: [...spacesMeta.values()].map((s) => ({
        spaceId: s.spaceId,
        name: s.name,
        isCasual: Boolean(s.isCasual),
        memberIds: Array.isArray(s.memberIds) ? s.memberIds.slice() : providerOrder.slice(),
        archived: Boolean(s.archived),
        binding: s.binding
          ? {
              projectId: s.binding.projectId,
              realPath: s.binding.realPath,
              displayPath: s.binding.displayPath || s.binding.realPath,
              dev: s.binding.dev,
              ino: s.binding.ino,
              isGitRepo: Boolean(s.binding.isGitRepo),
            }
          : null,
        leaderBinding: normalizeLeaderBinding(s.leaderBinding),
        collaborationMode: normalizeCollaborationMode(s.collaborationMode),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })),
    };
  }

  function commitIndexSync() {
    writeJsonAtomicSync(indexPath, serializeIndex());
  }

  function scheduleIndexCommit() {
    return writer.enqueue(indexPath, () => serializeIndex());
  }

  function buildStateSnapshotForDisk(spaceId) {
    const secrets = getExtraSecrets();
    const st = spaceStates.get(spaceId) || createEmptySpaceState(spaceId);
    const rt = runtimes.get(spaceId);
    const retainHistory = entries => spaceId === CASUAL_SPACE_ID ? entries.slice(-MAX_MESSAGES_PER_CHANNEL) : entries;

    const out = {
      schemaVersion: 1,
      spaceId,
      single: {
        sessionId: rt ? rt.single.sessionId : st.single.sessionId,
        seq: rt ? rt.single.seq : st.single.seq,
        messages: retainHistory(rt ? rt.single.messages : st.single.messages)
          .map((m) => sanitizeSingleMsgForDisk(m, secrets))
          .filter(Boolean),
        summary: sanitizeSummaryForDisk(rt ? rt.single.summary : st.single.summary, secrets),
      },
      group: (() => {
        if (rt && rt.groupChat && typeof rt.groupChat.exportPersistState === 'function') {
          const g = rt.groupChat.exportPersistState();
          return {
            sessionId: g.sessionId,
            seq: g.seq,
            messages: retainHistory(g.messages || []).map((m) => sanitizeGroupMsgForDisk(m, secrets)).filter(Boolean),
            summary: sanitizeSummaryForDisk(g.summary, secrets),
            lastTopic: typeof g.lastTopic === 'string' && g.lastTopic ? redactText(g.lastTopic, secrets) : null,
            completedRounds: Number(g.completedRounds || 0),
          };
        }
        return {
          sessionId: st.group.sessionId,
          seq: st.group.seq,
          messages: retainHistory(st.group.messages || []).map((m) => sanitizeGroupMsgForDisk(m, secrets)).filter(Boolean),
          summary: sanitizeSummaryForDisk(st.group.summary, secrets),
          lastTopic: st.group.lastTopic ? redactText(st.group.lastTopic, secrets) : null,
          completedRounds: st.group.completedRounds || 0,
        };
      })(),
      leader: (() => {
        if (rt && rt.leader && typeof rt.leader.exportPersistState === 'function') {
          const l = rt.leader.exportPersistState();
          return {
            sessionId: l.sessionId,
            seq: l.seq,
            log: retainHistory(l.log || []).map((e) => sanitizeLeaderLogForDisk(e, secrets)).filter(Boolean),
            summary: sanitizeSummaryForDisk(l.summary, secrets),
            selectedLeaderProvider: l.selectedLeaderProvider || 'auto',
            draftConversation: (l.draftConversation || []).map((t) => ({
              role: t.role,
              content: redactText(String(t.content || ''), secrets),
              seq: typeof t.seq === 'number' ? t.seq : 0,
            })),
            lastRunSummary: l.lastRunSummary
              ? {
                  runId: String(l.lastRunSummary.runId || ''),
                  status: String(l.lastRunSummary.status || 'complete'),
                  summary: redactText(String(l.lastRunSummary.summary || ''), secrets),
                }
              : null,
            recovery: l.recovery && !l.recovery.resolved
              ? {
                  runId: String(l.recovery.runId || ''),
                  round: Number(l.recovery.round || 0),
                  snapshotId: String(l.recovery.snapshotId || ''),
                  journalPath: l.recovery.journalPath || null,
                  stage: String(l.recovery.stage || 'rolling_back'),
                  reason: redactText(String(l.recovery.reason || ''), secrets),
                  resolved: false,
                }
              : null,
          };
        }
        return st.leader;
      })(),
      updatedAt: Date.now(),
    };
    spaceStates.set(spaceId, out);
    return out;
  }

  function persistSpaceStateSync(spaceId) {
    if (!isValidSpaceId(spaceId)) return;
    writeJsonAtomicSync(stateFilePath(spaceId), buildStateSnapshotForDisk(spaceId));
  }

  function scheduleSpacePersist(spaceId) {
    if (!isValidSpaceId(spaceId)) return Promise.resolve();
    const fp = stateFilePath(spaceId);
    return writer.enqueue(fp, () => buildStateSnapshotForDisk(spaceId));
  }

  // ── 启动加载与校验 ────────────────────────────────────────────────────────

  function activatePendingLeaderBinding(meta) {
    const pending = meta.leaderBinding.pending;
    meta.leaderBinding = {
      providerId: pending.providerId,
      model: pending.model,
      settingsRevision: Math.max(meta.leaderBinding.settingsRevision, pending.settingsRevision),
      pending: null,
    };
    meta.updatedAt = Date.now();
  }

  function loadIndexAndStates() {
    const secrets = getExtraSecrets();
    fs.mkdirSync(spacesDir, { recursive: true, mode: 0o700 });
    let loadedIndex = null;

    if (fs.existsSync(indexPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.spaces)) {
          loadedIndex = parsed;
        } else {
          preserveCorruptFile(indexPath);
          indexRecoveryNotice = '空间索引格式异常，已保留原文件并重建默认索引。';
        }
      } catch (_) {
        preserveCorruptFile(indexPath);
        indexRecoveryNotice = '空间索引文件损坏，已保留原文件并恢复为默认闲聊群。';
      }
    }

    if (loadedIndex) {
      selectionRevision =
        typeof loadedIndex.selectionRevision === 'number' && loadedIndex.selectionRevision >= 1
          ? Math.floor(loadedIndex.selectionRevision)
          : 1;
      for (const item of loadedIndex.spaces) {
        if (!item || !isValidSpaceId(item.spaceId)) continue;
        const isCasual = item.spaceId === CASUAL_SPACE_ID;
        const members = Array.isArray(item.memberIds)
          ? item.memberIds.filter((id) => providerOrder.includes(id))
          : providerOrder.slice();
        spacesMeta.set(item.spaceId, {
          spaceId: item.spaceId,
          name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 60) : (isCasual ? '闲聊' : item.spaceId),
          isCasual,
          memberIds: members.length ? members : providerOrder.slice(),
          archived: isCasual ? false : Boolean(item.archived),
          binding: isCasual ? null : (item.binding && typeof item.binding === 'object' ? { ...item.binding } : null),
          leaderBinding: normalizeLeaderBinding(item.leaderBinding),
          collaborationMode: normalizeCollaborationMode(item.collaborationMode),
          createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
        });
      }
      if (
        typeof loadedIndex.selectedSpaceId === 'string' &&
        spacesMeta.has(loadedIndex.selectedSpaceId) &&
        !spacesMeta.get(loadedIndex.selectedSpaceId).archived
      ) {
        selectedSpaceId = loadedIndex.selectedSpaceId;
      } else {
        selectedSpaceId = CASUAL_SPACE_ID;
      }
    }

    if (!spacesMeta.has(CASUAL_SPACE_ID)) {
      spacesMeta.set(CASUAL_SPACE_ID, defaultCasualMeta());
      selectedSpaceId = CASUAL_SPACE_ID;
    }

    // 启动时没有可继续执行的旧运行，排定的负责人可用于下一次运行。
    let recoveredPendingLeader = false;
    // 加载每个空间的状态文件并校验目录身份与未完成恢复
    for (const meta of spacesMeta.values()) {
      const fp = stateFilePath(meta.spaceId);
      if (fs.existsSync(fp)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
          const norm = normalizeLoadedState(meta.spaceId, parsed, secrets);
          if (!norm.valid) {
            preserveCorruptFile(fp);
            spaceRecoveryNotices.set(meta.spaceId, '该群历史状态文件格式异常，已保留原文件并重置短期记录（项目目录与 PROJECT.md 未受影响）。');
          } else if (norm.hadInterrupted) {
            spaceRecoveryNotices.set(meta.spaceId, '上次退出时存在未完成的流或运行，已自动标为「已中断」（不会重放付费调用）。');
          }
          spaceStates.set(meta.spaceId, norm.state);
          if (!loadedIndex?.spaces?.find((s) => s && s.spaceId === meta.spaceId)?.leaderBinding && norm.state?.leader?.selectedLeaderProvider) {
            meta.leaderBinding = normalizeLeaderBinding(null, norm.state.leader.selectedLeaderProvider);
          }
        } catch (_) {
          preserveCorruptFile(fp);
          spaceRecoveryNotices.set(meta.spaceId, '该群历史状态文件损坏，已保留原文件并恢复为空会话（项目目录与 PROJECT.md 未受影响）。');
          spaceStates.set(meta.spaceId, createEmptySpaceState(meta.spaceId));
        }
      } else {
        spaceStates.set(meta.spaceId, createEmptySpaceState(meta.spaceId));
      }

      if (meta.leaderBinding.pending) {
        activatePendingLeaderBinding(meta);
        recoveredPendingLeader = true;
      }

      if (meta.binding) {
        refreshBindingHealth(meta);
      } else {
        meta.bindingStatus = meta.isCasual ? 'casual' : 'unbound';
        meta.bindingWarning = null;
      }
    }

    // 首次启动落盘默认闲聊状态与索引
    if (!fs.existsSync(stateFilePath(CASUAL_SPACE_ID))) {
      persistSpaceStateSync(CASUAL_SPACE_ID);
    }
    if (recoveredPendingLeader || !fs.existsSync(indexPath)) {
      commitIndexSync();
    }
  }

  // ── 空间公共 DTO 与状态查询 ───────────────────────────────────────────────

  function refreshBindingHealth(meta) {
    if (!meta || meta.isCasual || !meta.binding) return;
    const reval = revalidateBinding(meta.binding);
    if (!reval.ok) {
      if (reval.error === 'BINDING_MISSING') {
        meta.bindingStatus = 'missing';
        meta.bindingWarning = '绑定的项目目录已不存在或被移动；可查看历史记录，重新绑定确认目录后才能派发。';
        return;
      }
      // P2-3: 若仅 dev 变化而 realPath 与 ino 未变（例如 macOS 卷重挂），提示用户确认而非直接拒绝
      try {
        const curReal = fs.realpathSync(meta.binding.realPath);
        const curStat = fs.statSync(curReal);
        if (
          isSamePath(curReal, meta.binding.realPath) &&
          curStat.isDirectory() &&
          curStat.ino === meta.binding.ino &&
          curStat.dev !== meta.binding.dev
        ) {
          meta.bindingStatus = 'dev_changed';
          meta.bindingWarning = '项目文件夹好像换过磁盘，确认后就能继续。';
          return;
        }
      } catch (_) {}
      meta.bindingStatus = 'changed';
      meta.bindingWarning = '绑定的项目目录已被同名替换或更改；可查看历史记录，重新绑定核对身份后才能派发。';
    } else {
      meta.bindingStatus = 'ok';
      meta.bindingWarning = null;
    }
  }

  function confirmBindingDevChange(spaceId) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return { ok: false, error: 'SPACE_NOT_FOUND', detail: '找不到指定的项目群。' };
    }
    const meta = spacesMeta.get(spaceId);
    if (!meta.binding) return { ok: false, error: 'NO_BINDING' };
    refreshBindingHealth(meta);
    if (meta.bindingStatus !== 'dev_changed') {
      return { ok: meta.bindingStatus === 'ok', bindingStatus: meta.bindingStatus, space: toPublicSpace(meta) };
    }
    try {
      const curReal = fs.realpathSync(meta.binding.realPath);
      const curStat = fs.statSync(curReal);
      if (!isSamePath(curReal, meta.binding.realPath) || curStat.ino !== meta.binding.ino) {
        meta.bindingStatus = 'changed';
        return { ok: false, error: 'BINDING_CHANGED', detail: '目录身份已再次变更，请重新选择目录。' };
      }
      meta.binding.dev = curStat.dev;
      meta.bindingStatus = 'ok';
      meta.bindingWarning = null;
      meta.updatedAt = Date.now();
      commitIndexSync();
      const rt = runtimes.get(spaceId);
      if (rt && rt.leader && typeof rt.leader.bindFolder === 'function') {
        try { rt.leader.bindFolder(meta.binding.realPath); } catch (_) {}
      }
      return { ok: true, space: toPublicSpace(meta) };
    } catch (err) {
      return { ok: false, error: 'BINDING_MISSING', detail: err.message };
    }
  }

  // P0-1: 项目群仅当 DeepSeek 是该群成员时才允许调用 deepseek-flash 压缩摘要
  function isDeepSeekSummaryAllowed(spaceId) {
    const meta = spacesMeta.get(spaceId);
    if (!meta) return false;
    if (meta.isCasual) return true;
    return Array.isArray(meta.memberIds) && meta.memberIds.includes('deepseek');
  }

  // P1-4: 拒绝与任何未归档群目录互为祖先/后代的嵌套绑定（同一目录另由 findSpaceByFolderIdentity 定位）
  function findNestedActiveSpace(candidateRealPath, excludeSpaceId = null) {
    for (const meta of spacesMeta.values()) {
      if (meta.archived || meta.isCasual || !meta.binding || !meta.binding.realPath) continue;
      if (excludeSpaceId && meta.spaceId === excludeSpaceId) continue;
      if (isSamePath(meta.binding.realPath, candidateRealPath)) continue;
      if (pathsOverlap(meta.binding.realPath, candidateRealPath)) {
        return meta;
      }
    }
    return null;
  }

  function isSpaceBusy(spaceId) {
    const rt = runtimes.get(spaceId);
    if (!rt) return false;
    if (rt.single && rt.single.activeRequest) return true;
    if (rt.groupChat && rt.groupChat.getActiveRun && rt.groupChat.getActiveRun()) return true;
    if (rt.leader) {
      const ls = rt.leader.getState();
      if (ls.activeDraft || ls.activePlanRun) return true;
      if (ls.project && (ls.project.activeDraft || ls.project.activeRun)) return true;
    }
    return false;
  }

  function toPublicSpace(meta) {
    refreshBindingHealth(meta);
    const st = spaceStates.get(meta.spaceId);
    const recovery = st && st.leader && st.leader.recovery && !st.leader.recovery.resolved ? st.leader.recovery : null;
    return {
      spaceId: meta.spaceId,
      name: meta.name,
      isCasual: Boolean(meta.isCasual),
      memberIds: meta.memberIds.slice(),
      archived: Boolean(meta.archived),
      busy: isSpaceBusy(meta.spaceId),
      binding: meta.binding
        ? {
            projectId: meta.binding.projectId,
            displayPath: toDisplayPath(meta.binding.displayPath || meta.binding.realPath),
            isGitRepo: Boolean(meta.binding.isGitRepo),
          }
        : null,
      bindingStatus: meta.bindingStatus || (meta.isCasual ? 'casual' : 'unbound'),
      bindingWarning: meta.bindingWarning || null,
      recoveryNotice: spaceRecoveryNotices.get(meta.spaceId) || null,
      recoveryBlocked: Boolean(recovery),
      recoveryDetail: recovery ? recovery.reason : null,
      leaderBinding: normalizeLeaderBinding(meta.leaderBinding),
      collaborationMode: normalizeCollaborationMode(meta.collaborationMode),
      autonomyEventsV2: isSpaceAutonomyV2Enabled(meta.spaceId),
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    };
  }

  function listSpaces() {
    const list = [...spacesMeta.values()].map(toPublicSpace);
    // 闲聊置顶，其余按创建时间排序
    list.sort((a, b) => {
      if (a.isCasual !== b.isCasual) return a.isCasual ? -1 : 1;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
    return {
      selectedSpaceId,
      selectionRevision,
      indexRecoveryNotice,
      spaces: list,
    };
  }

  function getSelection() {
    return { spaceId: selectedSpaceId, selectionRevision };
  }

  function getSpaceMeta(spaceId = selectedSpaceId) {
    return spacesMeta.get(spaceId) || null;
  }

  function validateScope(scope, { allowUnscopedOnInitialCasual = false, channel = null } = {}) {
    if (!scope || typeof scope !== 'object') {
      if (allowUnscopedOnInitialCasual && selectionRevision === 1 && selectedSpaceId === CASUAL_SPACE_ID) {
        return { ok: true, spaceId: selectedSpaceId, selectionRevision };
      }
      return {
        ok: false,
        error: 'STALE_CONTEXT',
        detail: '缺少有效的项目群上下文，请刷新后重试。',
      };
    }
    const reqSpaceId = scope.spaceId;
    if (!isValidSpaceId(reqSpaceId) || !spacesMeta.has(reqSpaceId)) {
      return { ok: false, error: 'STALE_CONTEXT', detail: '指定的项目群不存在。' };
    }
    if (reqSpaceId !== selectedSpaceId) {
      return { ok: false, error: 'STALE_CONTEXT', detail: '当前项目群已切换，旧窗口操作已作废。' };
    }
    if (scope.selectionRevision !== undefined && scope.selectionRevision !== selectionRevision) {
      return { ok: false, error: 'STALE_CONTEXT', detail: '项目已切换，从左栏重新打开试试。' };
    }
    if (channel && typeof scope.sessionId === 'string' && scope.sessionId) {
      const rt = getRuntime(reqSpaceId);
      const curSid =
        channel === 'single' ? rt.single.sessionId
          : channel === 'group' ? (rt.groupChat.getSessionId ? rt.groupChat.getSessionId() : null)
            : channel === 'leader' ? (rt.leader.getSessionId ? rt.leader.getSessionId() : null)
              : null;
      if (curSid && curSid !== scope.sessionId) {
        return { ok: false, error: 'STALE_CONTEXT', detail: '这次操作已过期，请刷新后重试。' };
      }
    }
    return { ok: true, spaceId: reqSpaceId, selectionRevision };
  }

  // ── 空间运行时创建（按群独立 single / groupChat / leader，共享锁与额度）────

  function getRuntime(spaceId = selectedSpaceId) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return null;
    }
    if (runtimes.has(spaceId)) return runtimes.get(spaceId);

    const meta = spacesMeta.get(spaceId);
    const st = spaceStates.get(spaceId) || createEmptySpaceState(spaceId);

    // 1. 单聊运行时（按群独立，Kimi 私有回灌仅在内存内，以群与 sessionId 为边界）
    const single = {
      spaceId,
      sessionId: st.single.sessionId || newUniqueId('ssess'),
      seq: st.single.seq || 0,
      messages: (st.single.messages || []).map((m) => ({ ...m })),
      summary: st.single.summary ? { ...st.single.summary } : null,
      kimiSession: null, // 仅内存保存，永不落盘
      activeRequest: null,
    };

    // 2. 群聊运行时（每群独立 createGroupChat）
    const groupChat = createGroupChatFn
      ? createGroupChatFn({
          ...runtimeFactoryDeps,
          spaceId,
          initialState: st.group,
          allowDeepSeekSummary: () => isDeepSeekSummaryAllowed(spaceId),
          getSpaceBinding: () => {
            const m = spacesMeta.get(spaceId);
            return m && m.binding ? { ...m.binding } : null;
          },
          onPersist: () => {
            scheduleSpacePersist(spaceId);
          },
          onEvent: (ev) => {
            onGroupEvent({
              spaceId,
              sessionId: groupChat && groupChat.getSessionId ? groupChat.getSessionId() : st.group.sessionId,
              ...ev,
            });
          },
        })
      : null;

    // 3. 负责人运行时（每群独立 createLeader，注入共享 lockManager 与本群 groupChat）
    const leader = createLeaderFn
      ? createLeaderFn({
          ...runtimeFactoryDeps,
          spaceId,
          groupChat,
          lockManager: sharedLockManager,
          backupBaseDir,
          lockDir,
          appRoot,
          initialState: st.leader,
          autonomyEventsV2: isSpaceAutonomyV2Enabled(spaceId),
          initialLeaderBinding: normalizeLeaderBinding(meta.leaderBinding),
          getSpaceLeaderBinding: () => {
            const m = spacesMeta.get(spaceId);
            return normalizeLeaderBinding(m?.leaderBinding);
          },
          onLeaderBindingActivated: ({ providerId, model, settingsRevision }) => {
            const m = spacesMeta.get(spaceId);
            if (!m) return;
            const cur = normalizeLeaderBinding(m.leaderBinding);
            m.leaderBinding = {
              providerId: providerId || cur.providerId,
              model: model ?? cur.model ?? null,
              settingsRevision: Number.isSafeInteger(settingsRevision) ? settingsRevision : cur.settingsRevision,
              pending: null,
            };
            m.updatedAt = Date.now();
            commitIndexSync();
            const rtCur = runtimes.get(spaceId);
            if (rtCur?.leader && typeof rtCur.leader.setSelectedLeaderProvider === 'function') {
              rtCur.leader.setSelectedLeaderProvider(m.leaderBinding.providerId, {
                model: m.leaderBinding.model,
                settingsRevision: m.leaderBinding.settingsRevision,
              });
            }
          },
          onCollaborationModeChanged: ({ mode, modeRevision }) => {
            const m = spacesMeta.get(spaceId);
            if (!m) return;
            m.collaborationMode = normalizeCollaborationMode({ mode, modeRevision });
            m.updatedAt = Date.now();
            commitIndexSync();
          },
          allowDeepSeekSummary: () => isDeepSeekSummaryAllowed(spaceId),
          getSpaceMembers: () => {
            const m = spacesMeta.get(spaceId);
            return m ? m.memberIds.slice() : providerOrder.slice();
          },
          getSpaceBinding: () => {
            const m = spacesMeta.get(spaceId);
            return m && m.binding ? { ...m.binding } : null;
          },
          isRecoveryBlocked: () => {
            const s = spaceStates.get(spaceId);
            return Boolean(s && s.leader && s.leader.recovery && !s.leader.recovery.resolved);
          },
          setRecoveryRecord: (rec) => {
            const s = spaceStates.get(spaceId);
            if (s && s.leader) {
              s.leader.recovery = rec ? { ...rec } : null;
              persistSpaceStateSync(spaceId);
            }
          },
          onPersist: () => {
            scheduleSpacePersist(spaceId);
          },
          onEvent: (ev) => {
            if (ev?.type === 'project-run-end' || ev?.type === 'run-end') {
              const m = spacesMeta.get(spaceId);
              const p = m?.leaderBinding?.pending;
              if (p && (ev.type === 'project-run-end' || p.runId === ev.runId)) {
                activatePendingLeaderBinding(m);
                commitIndexSync();
                const rtCur = runtimes.get(spaceId);
                if (rtCur?.leader && typeof rtCur.leader.setSelectedLeaderProvider === 'function') {
                  rtCur.leader.setSelectedLeaderProvider(m.leaderBinding.providerId, {
                    model: m.leaderBinding.model,
                    settingsRevision: m.leaderBinding.settingsRevision,
                  });
                }
              }
            }
            onLeaderEvent({
              spaceId,
              sessionId: leader && leader.getSessionId ? leader.getSessionId() : st.leader.sessionId,
              ...ev,
            });
          },
        })
      : null;

    // 如果是项目群且目录健康，自动在 leader.projectManager 内绑定该目录
    if (leader && meta.binding && meta.bindingStatus === 'ok' && typeof leader.bindFolder === 'function') {
      try {
        leader.bindFolder(meta.binding.realPath);
      } catch (_) {}
    }

    const rt = { spaceId, single, groupChat, leader };
    runtimes.set(spaceId, rt);
    return rt;
  }

  // ── 空间增删改选与成员管理 ────────────────────────────────────────────────

  function findSpaceByFolderIdentity(validated) {
    for (const meta of spacesMeta.values()) {
      if (!meta.binding) continue;
      if (
        meta.binding.projectId === validated.projectId ||
        (meta.binding.dev === validated.dev && meta.binding.ino === validated.ino) ||
        isSamePath(meta.binding.realPath, validated.realPath)
      ) {
        return meta;
      }
    }
    return null;
  }

  function selectSpace(spaceId) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return { ok: false, error: 'SPACE_NOT_FOUND', detail: '找不到指定的项目群。' };
    }
    const meta = spacesMeta.get(spaceId);
    if (meta.archived) {
      return { ok: false, error: 'SPACE_ARCHIVED', detail: '该项目群已归档，请先恢复后再切换。' };
    }
    if (selectedSpaceId !== spaceId) {
      selectedSpaceId = spaceId;
      selectionRevision += 1;
      commitIndexSync();
      onSpaceSelected({ spaceId: selectedSpaceId, selectionRevision });
    }
    getRuntime(spaceId);
    return {
      ok: true,
      spaceId: selectedSpaceId,
      selectionRevision,
      space: toPublicSpace(meta),
    };
  }

  function createSpace({ rawDir, name = '', memberIds = null, leaderProviderId = null, leaderOnlyInitial = true, restoreArchived = true } = {}) {
    const v = validateProjectFolder(rawDir, { appRoot });
    if (!v.ok) return v;

    const existing = findSpaceByFolderIdentity(v);
    if (existing) {
      // P1-4: 无论是否归档，刷新绑定前都要校验不与其它未归档群目录互为祖先/后代
      // （目录在磁盘上被移动后重选，realPath 可能变成嵌套路径）。
      const nestedEx = findNestedActiveSpace(v.realPath, existing.spaceId);
      if (nestedEx) {
        return {
          ok: false,
          error: 'NESTED_PROJECT_DIR',
          detail: `该目录与已存在的未归档项目群「${nestedEx.name}」目录互为祖先或后代，禁止嵌套绑定。`,
        };
      }
      if (existing.archived) {
        if (!restoreArchived) {
          return {
            ok: true,
            archivedMatch: true,
            space: toPublicSpace(existing),
          };
        }
        existing.archived = false;
        existing.updatedAt = Date.now();
      }
      // 刷新最新目录身份（防路径大小写或 dev/ino 变更）
      existing.binding = {
        projectId: v.projectId,
        realPath: v.realPath,
        displayPath: toDisplayPath(v.realPath),
        dev: v.dev,
        ino: v.ino,
        isGitRepo: v.isGitRepo,
      };
      existing.bindingStatus = 'ok';
      existing.bindingWarning = null;
      const sel = selectSpace(existing.spaceId);
      const rt = getRuntime(existing.spaceId);
      let bindRes = null;
      if (rt && rt.leader && typeof rt.leader.bindFolder === 'function') {
        bindRes = rt.leader.bindFolder(v.realPath);
      }
      return {
        ok: true,
        alreadyExists: true,
        restored: Boolean(restoreArchived),
        spaceId: existing.spaceId,
        selectionRevision: sel.selectionRevision,
        space: toPublicSpace(existing),
        ...(bindRes && bindRes.folder ? { folder: bindRes.folder } : {}),
        ...(bindRes && bindRes.warning ? { warning: bindRes.warning } : {}),
      };
    }

    // P1-4: 拒绝与任何未归档群目录互为祖先/后代的绑定
    const nested = findNestedActiveSpace(v.realPath);
    if (nested) {
      return {
        ok: false,
        error: 'NESTED_PROJECT_DIR',
        detail: `所选目录与项目群「${nested.name}」的目录互为祖先或后代，禁止嵌套绑定。`,
      };
    }

    const spaceId = newUniqueId('spc');
    const cleanName =
      typeof name === 'string' && name.trim()
        ? name.trim().slice(0, 60)
        : path.basename(v.realPath) || '新项目';
    // X12：新建项目第一步选项目经理（默认 DeepSeek），初始主群仅老板 + 项目经理；显式传 memberIds 时尊重调用方
    const chosenLeader = typeof leaderProviderId === 'string' && leaderProviderId.trim()
      ? leaderProviderId.trim()
      : 'deepseek';
    const validMembers = Array.isArray(memberIds)
      ? memberIds.filter((id) => typeof id === 'string' && id.trim() && !NON_CHAT_MEMBER_IDS.has(id.trim()))
      : (leaderOnlyInitial ? [chosenLeader] : providerOrder.slice());

    const now = Date.now();
    const meta = {
      spaceId,
      name: cleanName,
      isCasual: false,
      memberIds: validMembers.length ? validMembers : [chosenLeader],
      archived: false,
      binding: {
        projectId: v.projectId,
        realPath: v.realPath,
        displayPath: v.realPath,
        dev: v.dev,
        ino: v.ino,
        isGitRepo: v.isGitRepo,
      },
      bindingStatus: 'ok',
      bindingWarning: null,
      leaderBinding: (typeof leaderProviderId === 'string' && leaderProviderId.trim())
        ? normalizeLeaderBinding({ mode: 'pinned', providerId: chosenLeader }, 'pinned')
        : normalizeLeaderBinding(null, 'auto'),
      collaborationMode: normalizeCollaborationMode(null),
      createdAt: now,
      updatedAt: now,
    };

    const initState = createEmptySpaceState(spaceId);
    // 先写新群 state.json，再提交 index.json，最后向窗口确认（Arch §2）
    spaceStates.set(spaceId, initState);
    persistSpaceStateSync(spaceId);

    spacesMeta.set(spaceId, meta);
    selectedSpaceId = spaceId;
    selectionRevision += 1;
    commitIndexSync();

    // 读现有 PROJECT.md（如有）以保留手写段（纯读取，不改文件）
    try { readProjectMd(meta.binding); } catch (_) {}

    const rt = getRuntime(spaceId);
    let bindRes = null;
    if (rt && rt.leader && typeof rt.leader.bindFolder === 'function') {
      bindRes = rt.leader.bindFolder(v.realPath);
    }

    onSpaceSelected({ spaceId: selectedSpaceId, selectionRevision });
    return {
      ok: true,
      created: true,
      spaceId,
      selectionRevision,
      space: toPublicSpace(meta),
      ...(bindRes && bindRes.folder ? { folder: bindRes.folder } : {}),
      ...(bindRes && bindRes.warning ? { warning: bindRes.warning } : {}),
    };
  }

  function renameSpace({ spaceId, name } = {}) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return { ok: false, error: 'SPACE_NOT_FOUND', detail: '找不到指定的项目群。' };
    }
    const clean = typeof name === 'string' ? name.trim().slice(0, 60) : '';
    if (!clean) {
      return { ok: false, error: 'INVALID_NAME', detail: '项目群名称不能为空。' };
    }
    const meta = spacesMeta.get(spaceId);
    if (meta.isCasual) {
      return { ok: false, error: 'CASUAL_IMMUTABLE', detail: '默认「闲聊」群不可改名。' };
    }
    meta.name = clean;
    meta.updatedAt = Date.now();
    commitIndexSync();
    return { ok: true, space: toPublicSpace(meta) };
  }

  function archiveSpace({ spaceId } = {}) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return { ok: false, error: 'SPACE_NOT_FOUND', detail: '找不到指定的项目群。' };
    }
    const meta = spacesMeta.get(spaceId);
    if (meta.isCasual) {
      return { ok: false, error: 'CASUAL_IMMUTABLE', detail: '默认「闲聊」群不可归档。' };
    }
    if (isSpaceBusy(spaceId)) {
      return { ok: false, error: 'SPACE_BUSY', detail: '该项目群当前正在运行任务，请先停止后再归档。' };
    }
    meta.archived = true;
    meta.updatedAt = Date.now();
    let switchedToCasual = false;
    if (selectedSpaceId === spaceId) {
      selectedSpaceId = CASUAL_SPACE_ID;
      selectionRevision += 1;
      switchedToCasual = true;
    }
    commitIndexSync();
    if (switchedToCasual) {
      onSpaceSelected({ spaceId: selectedSpaceId, selectionRevision });
    }
    return {
      ok: true,
      space: toPublicSpace(meta),
      selectedSpaceId,
      selectionRevision,
      switchedToCasual,
    };
  }

  function unarchiveSpace({ spaceId } = {}) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return { ok: false, error: 'SPACE_NOT_FOUND', detail: '找不到指定的项目群。' };
    }
    const meta = spacesMeta.get(spaceId);
    if (meta.binding && meta.binding.realPath) {
      const nested = findNestedActiveSpace(meta.binding.realPath, meta.spaceId);
      if (nested) {
        return {
          ok: false,
          error: 'NESTED_PROJECT_DIR',
          detail: `这个文件夹和「${nested.name}」有重叠，换个文件夹试试。`,
        };
      }
    }
    meta.archived = false;
    meta.updatedAt = Date.now();
    commitIndexSync();
    return { ok: true, space: toPublicSpace(meta) };
  }

  function setMembers({ spaceId = selectedSpaceId, memberIds } = {}) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return { ok: false, error: 'SPACE_NOT_FOUND', detail: '找不到指定的项目群。' };
    }
    if (!Array.isArray(memberIds)) {
      return { ok: false, error: 'INVALID_INPUT', detail: '成员列表必须是数组。' };
    }
    const valid = providerOrder.filter((id) => memberIds.includes(id));
    const meta = spacesMeta.get(spaceId);
    meta.memberIds = valid;
    meta.updatedAt = Date.now();
    commitIndexSync();
    return { ok: true, space: toPublicSpace(meta), memberIds: valid };
  }

  function setSpaceLeader({ spaceId = selectedSpaceId, providerId, model = null, expectedRevision, requestId } = {}) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return { ok: false, error: 'SPACE_NOT_FOUND', detail: '找不到指定的项目群。' };
    }
    const meta = spacesMeta.get(spaceId);
    if (meta.archived) {
      return { ok: false, error: 'SPACE_ARCHIVED', detail: '先恢复项目，再换项目经理。' };
    }
    if (typeof providerId !== 'string' || !isValidLeaderProvider(providerId)) {
      return { ok: false, error: 'INVALID_LEADER_PROVIDER', detail: `这家 AI 暂时不能当项目经理，换一家试试。` };
    }
    const curBinding = normalizeLeaderBinding(meta.leaderBinding);
    if (expectedRevision !== undefined && expectedRevision !== curBinding.settingsRevision) {
      return { ok: false, error: 'STALE_REVISION', detail: '项目经理设置刚改过，重新打开项目再选。' };
    }

    const rt = getRuntime(spaceId);
    const pState = rt?.leader?.getState?.()?.project || null;
    const activeRun = pState?.activeRun || null;
    const plainActiveRun = rt?.leader?.getState?.()?.activePlanRun || null;
    const v2On = isSpaceAutonomyV2Enabled(spaceId);

    if (activeRun) {
      const targetProvider = providerId === 'auto' ? (resolveDefaultLeaderProvider() || 'deepseek') : providerId;
      const targetModel = model || (targetProvider === 'openai' ? 'codex-cli' : targetProvider === 'deepseek' ? (rt?.leader?.getState?.()?.config?.deepseekModel || 'deepseek-v4-pro') : null);
      if (v2On && activeRun.roundLeader && typeof rt?.leader?.projectManager?.scheduleRoundLeader === 'function') {
        const sched = rt.leader.projectManager.scheduleRoundLeader({
          runId: activeRun.runId,
          providerId: targetProvider,
          model: targetModel,
          expectedRevision: activeRun.pendingRoundLeader?.settingsRevision ?? activeRun.roundLeader.settingsRevision ?? 0,
          requestId,
        });
        if (!sched.ok) {
          if (sched.error !== 'NO_NEXT_ROUND') return sched;
          const nextRev = curBinding.settingsRevision + 1;
          meta.leaderBinding = {
            ...curBinding,
            settingsRevision: nextRev,
            pending: {
              providerId,
              model: model || null,
              settingsRevision: nextRev,
              effectiveRound: (activeRun.round || 0) + 1,
              runId: activeRun.runId,
              nextRunOnly: true,
            },
          };
          meta.updatedAt = Date.now();
          commitIndexSync();
          return {
            ok: true,
            scheduled: true,
            nextRunOnly: true,
            spaceId,
            leaderBinding: normalizeLeaderBinding(meta.leaderBinding),
            space: toPublicSpace(meta),
          };
        }
        const nextRev = curBinding.settingsRevision + 1;
        meta.leaderBinding = {
          ...curBinding,
          settingsRevision: nextRev,
          pending: {
            providerId: targetProvider,
            model: targetModel,
            settingsRevision: nextRev,
            effectiveRound: sched.effectiveRound,
            runId: activeRun.runId,
            nextRunOnly: false,
          },
        };
        meta.updatedAt = Date.now();
        commitIndexSync();
        return {
          ok: true,
          scheduled: true,
          effectiveRound: sched.effectiveRound,
          spaceId,
          leaderBinding: normalizeLeaderBinding(meta.leaderBinding),
          space: toPublicSpace(meta),
        };
      }
      const nextRev = curBinding.settingsRevision + 1;
      meta.leaderBinding = {
        ...curBinding,
        settingsRevision: nextRev,
        pending: {
          providerId,
          model: model || null,
          settingsRevision: nextRev,
          effectiveRound: (activeRun.round || 0) + 1,
          runId: activeRun.runId,
          nextRunOnly: true,
        },
      };
      meta.updatedAt = Date.now();
      commitIndexSync();
      return {
        ok: true,
        scheduled: true,
        nextRunOnly: true,
        spaceId,
        leaderBinding: normalizeLeaderBinding(meta.leaderBinding),
        space: toPublicSpace(meta),
      };
    }

    if (plainActiveRun) {
      const nextRev = curBinding.settingsRevision + 1;
      meta.leaderBinding = {
        ...curBinding,
        settingsRevision: nextRev,
        pending: {
          providerId,
          model: model || null,
          settingsRevision: nextRev,
          effectiveRound: null,
          runId: plainActiveRun.runId,
          nextRunOnly: true,
        },
      };
      meta.updatedAt = Date.now();
      commitIndexSync();
      return {
        ok: true,
        scheduled: true,
        nextRunOnly: true,
        spaceId,
        leaderBinding: normalizeLeaderBinding(meta.leaderBinding),
        space: toPublicSpace(meta),
      };
    }

    const nextRev = curBinding.settingsRevision + 1;
    meta.leaderBinding = {
      providerId,
      model: model || null,
      settingsRevision: nextRev,
      pending: null,
    };
    meta.updatedAt = Date.now();
    if (rt?.leader && typeof rt.leader.setSelectedLeaderProvider === 'function') {
      rt.leader.setSelectedLeaderProvider(providerId, { model: model || null, settingsRevision: nextRev });
    }
    commitIndexSync();
    persistSpaceStateSync(spaceId);
    return {
      ok: true,
      scheduled: false,
      spaceId,
      leaderBinding: normalizeLeaderBinding(meta.leaderBinding),
      space: toPublicSpace(meta),
    };
  }

  // ── 清空短期上下文（单聊 / 群聊 / 负责人，三入口独立轮换 sessionId）─────────

  function resetSession({ spaceId = selectedSpaceId, channel } = {}) {
    if (!isValidSpaceId(spaceId) || !spacesMeta.has(spaceId)) {
      return { ok: false, error: 'SPACE_NOT_FOUND', detail: '找不到指定的项目群。' };
    }
    if (!['single', 'group', 'leader'].includes(channel)) {
      return { ok: false, error: 'INVALID_CHANNEL', detail: '无效的会话入口。' };
    }
    if (spaceId !== CASUAL_SPACE_ID) {
      return { ok: false, error: 'PROJECT_HISTORY_PROTECTED', detail: '项目对话会保留。' };
    }
    const rt = getRuntime(spaceId);
    if (!rt) return { ok: false, error: 'SPACE_NOT_FOUND', detail: '空间运行时不可用。' };

    // 运行占用受影响上下文时拒绝清空，要求先停止
    if (channel === 'single' && rt.single.activeRequest) {
      return { ok: false, error: 'BUSY', detail: '当前单聊正在回复中，请停止后再清空上下文。' };
    }
    if (channel === 'group' && rt.groupChat && rt.groupChat.getActiveRun && rt.groupChat.getActiveRun()) {
      return { ok: false, error: 'BUSY', detail: '当前群聊或派工正在运行，请停止后再清空上下文。' };
    }
    if (channel === 'leader' && rt.leader) {
      const ls = rt.leader.getState();
      if (ls.activeDraft || ls.activePlanRun || (ls.project && (ls.project.activeDraft || ls.project.activeRun))) {
        return { ok: false, error: 'BUSY', detail: '项目经理还在忙，停下后可以清空对话。' };
      }
    }

    let nextSessionId = null;
    if (channel === 'single') {
      nextSessionId = newUniqueId('ssess');
      rt.single.sessionId = nextSessionId;
      rt.single.seq = 0;
      rt.single.messages = [];
      rt.single.summary = null;
      rt.single.kimiSession = null;
    } else if (channel === 'group') {
      nextSessionId = newUniqueId('gsess');
      if (rt.groupChat && typeof rt.groupChat.resetSession === 'function') {
        rt.groupChat.resetSession(nextSessionId);
      }
    } else if (channel === 'leader') {
      nextSessionId = newUniqueId('lsess');
      if (rt.leader && typeof rt.leader.resetSession === 'function') {
        rt.leader.resetSession(nextSessionId);
      }
    }

    persistSpaceStateSync(spaceId);
    return {
      ok: true,
      spaceId,
      channel,
      sessionId: nextSessionId,
    };
  }

  function stopAll() {
    for (const rt of runtimes.values()) {
      if (rt.single && rt.single.activeRequest && rt.single.activeRequest.controller) {
        try { rt.single.activeRequest.controller.abort(); } catch (_) {}
      }
      if (rt.groupChat && typeof rt.groupChat.stop === 'function') {
        try { rt.groupChat.stop(); } catch (_) {}
      }
      if (rt.leader && typeof rt.leader.stop === 'function') {
        try { rt.leader.stop(); } catch (_) {}
      }
    }
  }

  async function flushAll() {
    for (const spaceId of runtimes.keys()) {
      scheduleSpacePersist(spaceId);
    }
    scheduleIndexCommit();
    await writer.flush();
  }

  loadIndexAndStates();

  return {
    CASUAL_SPACE_ID,
    spacesDir,
    indexPath,
    sharedLockManager,
    listSpaces,
    getSelection,
    getSpaceMeta,
    validateScope,
    getRuntime,
    selectSpace,
    createSpace,
    renameSpace,
    archiveSpace,
    unarchiveSpace,
    setMembers,
    admitMembers: (spaceId, toAdd = []) => {
      const meta = spacesMeta.get(spaceId);
      if (!meta || meta.isCasual) return { ok: false, error: 'SPACE_NOT_FOUND' };
      const cur = Array.isArray(meta.memberIds) ? meta.memberIds.slice() : [];
      const added = [];
      for (const id of (Array.isArray(toAdd) ? toAdd : [])) {
        const cid = typeof id === 'string' ? id.trim() : '';
        if (cid && !NON_CHAT_MEMBER_IDS.has(cid) && !cur.includes(cid)) {
          cur.push(cid);
          added.push(cid);
        }
      }
      meta.memberIds = cur;
      meta.updatedAt = Date.now();
      commitIndexSync();
      return { ok: true, spaceId, memberIds: cur.slice(), added, space: toPublicSpace(meta) };
    },
    setSpaceLeader,
    isSpaceAutonomyV2Enabled,
    resetSession,
    isSpaceBusy,
    isDeepSeekSummaryAllowed,
    confirmBindingDevChange,
    persistSpaceStateSync,
    scheduleSpacePersist,
    stopAll,
    flushAll,
  };
}

module.exports = {
  CASUAL_SPACE_ID,
  MAX_MESSAGES_PER_CHANNEL,
  isValidSpaceId,
  newUniqueId,
  createEmptySpaceState,
  createSpacesManager,
};
