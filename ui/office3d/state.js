'use strict';

/**
 * 3D 办公室 + 圆桌会议室 —— 主进程状态存储、事件归一化与 IPC 注册（C5）
 *
 * 设计约束：
 * - 纯 Node 实现（不依赖 DOM / Electron 即可单测），供 ui/office3d/index.js 与主进程复用。
 * - 设置开关持久化到 ~/.my-agent/ui-office3d.json（原子写入 0o600），默认 enabled: true。
 * - 成员状态严格由真实事件驱动（写/测/审/空闲/休息/圆桌），不伪造工作状态。
 * - 预留 A2 圆桌事件接入协议（roundtable:start / roundtable:phase / roundtable:speak / roundtable:end），
 *   方便 A2 交付后直接透传。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const MEMBER_STATES = Object.freeze({
  WRITING: 'writing',
  TESTING: 'testing',
  REVIEWING: 'reviewing',
  IDLE: 'idle',
  RESTING: 'resting',
  ROUNDTABLE: 'roundtable',
});

const VALID_STATES = new Set(Object.values(MEMBER_STATES));

const ROUNDTABLE_PHASES = Object.freeze({
  BLIND_DRAFT: 'blind_draft',     // 盲写方案
  CROSS_CRITIQUE: 'cross_critique', // 互批
  LEADER_DECIDE: 'leader_decide', // 负责人定案
  REPRODUCE: 'reproduce',         // 复现验证
  CONCLUDED: 'concluded',         // 已结束
});

const ROUNDTABLE_PHASE_LABELS = Object.freeze({
  blind_draft: '盲写方案',
  cross_critique: '互批讨论',
  leader_decide: '项目经理定案',
  reproduce: '复现验证',
  concluded: '会议结束',
});

const OFFICE3D_CHANNELS = Object.freeze({
  GET_STATE: 'office3d:get-state',
  SET_ENABLED: 'office3d:set-enabled',
  UPDATE_MEMBER: 'office3d:update-member',
  ROUNDTABLE_EVENT: 'office3d:roundtable-event',
  UPDATE_HUD: 'office3d:update-hud',
  ACTION: 'office3d:action',
  READ_MODEL: 'office3d:read-model',
  STATE_PUSH: 'office3d:state',
});

const DEFAULT_MEMBERS = Object.freeze([
  { id: 'leader', name: '项目经理 GPT', role: 'leader', provider: 'openai', status: MEMBER_STATES.IDLE, taskText: '空闲', bubble: '' },
  { id: 'gemini', name: '工程师 Gemini', role: 'writer', provider: 'gemini', status: MEMBER_STATES.IDLE, taskText: '空闲', bubble: '' },
  { id: 'claude', name: '评审专家 Claude', role: 'reviewer', provider: 'claude', status: MEMBER_STATES.IDLE, taskText: '空闲', bubble: '' },
  { id: 'deepseek', name: '工程师 DeepSeek', role: 'writer', provider: 'deepseek', status: MEMBER_STATES.IDLE, taskText: '空闲', bubble: '' },
  { id: 'kimi', name: '评审专家 Kimi', role: 'reviewer', provider: 'kimi', status: MEMBER_STATES.IDLE, taskText: '空闲', bubble: '' },
  { id: 'zhipu', name: '成员 智谱', role: 'writer', provider: 'zhipu', status: MEMBER_STATES.IDLE, taskText: '空闲', bubble: '' },
]);

const DEFAULT_PREFS_PATH = () => path.join(os.homedir(), '.my-agent', 'ui-office3d.json');

const ALLOWED_MODEL_FILES = new Set([
  'gpt.glb',
  'gemini.glb',
  'deepseek.glb',
  'claude.glb',
  'kimi.glb',
  'zhipu.glb',
]);

/**
 * 将外部各类状态字符串/事件名归一化为 6 种标准成员状态。
 */
function normalizeMemberStatus(raw) {
  if (!raw || typeof raw !== 'string') return MEMBER_STATES.IDLE;
  const s = raw.trim().toLowerCase();
  if (VALID_STATES.has(s)) return s;
  if (/^(write|writing|code|coding|edit|editing|draft|drafting|implement|working|busy|running)$/.test(s)) {
    return MEMBER_STATES.WRITING;
  }
  if (/^(test|testing|verify|verifying|check|checking|assert|mutation|repro|reproducing)$/.test(s)) {
    return MEMBER_STATES.TESTING;
  }
  if (/^(review|reviewing|audit|auditing|diff|critique|critiquing|inspect|inspecting)$/.test(s)) {
    return MEMBER_STATES.REVIEWING;
  }
  if (/^(roundtable|meeting|conference|discussing|debating)$/.test(s)) {
    return MEMBER_STATES.ROUNDTABLE;
  }
  if (/^(rest|resting|rate_limited|ratelimit|quota_exhausted|cooldown|sleeping|offline|paused)$/.test(s)) {
    return MEMBER_STATES.RESTING;
  }
  return MEMBER_STATES.IDLE;
}

function defaultTaskTextForStatus(status) {
  switch (status) {
    case MEMBER_STATES.WRITING: return '正在写代码';
    case MEMBER_STATES.TESTING: return '正在跑测试';
    case MEMBER_STATES.REVIEWING: return '正在评审';
    case MEMBER_STATES.ROUNDTABLE: return '圆桌会议中';
    case MEMBER_STATES.RESTING: return '休息中';
    default: return '空闲';
  }
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function safeReadPrefs(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { enabled: true };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        enabled: parsed.enabled !== false,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      };
    }
  } catch {
    // 损坏文件回退默认值，不阻塞启动
  }
  return { enabled: true, updatedAt: null };
}

function resolveMemberId(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim().toLowerCase();
  if (s === 'gpt' || s === 'openai' || s === 'codex' || s === 'leader') return 'leader';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('claude') || s.includes('anthropic')) return 'claude';
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi';
  if (s.includes('zhipu') || s.includes('glm') || s.includes('智谱')) return 'zhipu';
  return s;
}

/**
 * 创建 3D 办公室状态存储（支持持久化开关、成员真实状态、圆桌会议室状态、HUD 额度与待确认列表）。
 */
function createOffice3dStore(options = {}) {
  const prefsPath = options.prefsPath || DEFAULT_PREFS_PATH();
  const prefs = safeReadPrefs(prefsPath);

  let enabled = prefs.enabled;
  let quotas = Array.isArray(options.quotas) ? options.quotas.slice() : [];
  let pendingApprovals = Array.isArray(options.pendingApprovals) ? options.pendingApprovals.slice() : [];
  const emptyRoundtable = () => ({
    active: false,
    id: null,
    topic: '',
    phase: null,
    phaseLabel: '',
    participants: [],
    speakerId: null,
    startedAt: null,
  });
  const rooms = new Map();
  let selectedRoom = {
    title: options.projectTitle || '办公室',
    members: new Map((options.projectScoped ? [] : DEFAULT_MEMBERS).map(m =>
      [m.id, { ...m, prevStatus: m.status, prevTaskText: m.taskText }])),
    roundtable: emptyRoundtable(),
  };

  const listeners = new Set();

  function getState() {
    const members = {};
    for (const [id, m] of selectedRoom.members.entries()) {
      members[id] = {
        id: m.id,
        name: m.name,
        role: m.role,
        provider: m.provider,
        status: m.status,
        taskText: m.taskText,
        bubble: m.bubble || '',
      };
    }
    const roundtable = selectedRoom.roundtable;
    return {
      enabled,
      projectTitle: selectedRoom.title,
      members,
      roundtable: {
        ...roundtable,
        participants: roundtable.participants.slice(),
      },
      quotas: quotas.map(q => ({ ...q })),
      pendingApprovals: pendingApprovals.map(a => ({ ...a })),
    };
  }

  function emit() {
    const snapshot = getState();
    for (const fn of listeners) {
      try { fn(snapshot); } catch { /* 单监听器异常不影响其他订阅者 */ }
    }
    return snapshot;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function setProject({ spaceId, title, members }, select = false) {
    let room = rooms.get(spaceId);
    if (!room) {
      room = { title, members: new Map(), roundtable: emptyRoundtable() };
      rooms.set(spaceId, room);
    }
    const changed = room.title !== title || members.length !== room.members.size || members.some(member => {
      const old = room.members.get(member.id);
      return !old || old.name !== member.name || old.role !== member.role;
    });
    if (changed) {
      room.title = title;
      room.members = new Map(members.map(member => [member.id, {
        status: MEMBER_STATES.IDLE, taskText: '空闲', bubble: '',
        ...room.members.get(member.id), ...member,
      }]));
      room.roundtable.participants = room.roundtable.participants.filter(id => room.members.has(id));
    }
    const switched = select && room !== selectedRoom;
    if (select) selectedRoom = room;
    if (switched || (changed && room === selectedRoom)) return emit();
  }

  function memberIdFor(room, id) {
    if (room.members.has(id)) return id;
    if (!options.projectScoped) return resolveMemberId(id);
    if (id === 'leader') return [...room.members.values()].find(member => member.role === 'leader')?.id;
    return null;
  }

  function isEnabled() {
    return enabled;
  }

  function setEnabled(nextEnabled) {
    const flag = Boolean(nextEnabled);
    enabled = flag;
    atomicWriteJson(prefsPath, {
      enabled: flag,
      updatedAt: new Date().toISOString(),
    });
    return emit();
  }

  /**
   * 消费单条真实成员状态事件（兼容 projectMember:event 或主进程直接推送）。
   */
  function applyMemberEvent(evt, spaceId) {
    if (!evt || typeof evt !== 'object') return getState();
    const room = options.projectScoped && spaceId ? rooms.get(spaceId) : selectedRoom;
    if (!room) return getState();
    const { members: memberMap, roundtable } = room;
    const publish = () => room === selectedRoom ? emit() : getState();
    const id = memberIdFor(room, evt.memberId || evt.id || evt.provider || evt.role);
    if (!id || !memberMap.has(id)) return getState();

    const m = memberMap.get(id);
    const nextStatus = normalizeMemberStatus(evt.status || evt.state || evt.phase || evt.action);
    const nextTask = typeof evt.taskText === 'string' && evt.taskText.trim()
      ? evt.taskText.trim()
      : (typeof evt.label === 'string' && evt.label.trim() ? evt.label.trim() : defaultTaskTextForStatus(nextStatus));
    const nextBubble = typeof evt.bubble === 'string' ? evt.bubble.trim() : m.bubble;

    // 若当前在圆桌会议中，先记录会议后的目标状态，避免把正在开会的成员硬拉出会议室
    if (roundtable.active && roundtable.participants.includes(id) && nextStatus !== MEMBER_STATES.ROUNDTABLE) {
      m.prevStatus = nextStatus;
      m.prevTaskText = nextTask;
      if (typeof evt.bubble === 'string') m.bubble = nextBubble;
      return publish();
    }

    m.status = nextStatus;
    m.taskText = nextTask;
    m.bubble = nextBubble;
    if (nextStatus !== MEMBER_STATES.ROUNDTABLE) {
      m.prevStatus = nextStatus;
      m.prevTaskText = nextTask;
    }
    if (typeof evt.name === 'string' && evt.name.trim()) m.name = evt.name.trim();
    return publish();
  }

  /**
   * 消费 A2 圆桌会议事件：
   * - type: 'roundtable:start' | 'start' -> 参与成员进入圆桌会议室
   * - type: 'roundtable:phase' | 'phase' -> 更新阶段（blind_draft / cross_critique / leader_decide / reproduce）
   * - type: 'roundtable:speak' | 'speak' -> 高亮当前发言者与气泡
   * - type: 'roundtable:end' | 'end'     -> 结束会议，成员平滑回到各自原状态（工位或休闲区）
   */
  function applyRoundtableEvent(evt, spaceId) {
    if (!evt || typeof evt !== 'object') return getState();
    const room = options.projectScoped && spaceId ? rooms.get(spaceId) : selectedRoom;
    if (!room) return getState();
    const { members: memberMap, roundtable } = room;
    const publish = () => room === selectedRoom ? emit() : getState();
    const memberId = (id) => memberIdFor(room, id);
    const rawType = String(evt.type || evt.event || '').trim().toLowerCase();
    if (evt.roundtableId && roundtable.id !== evt.roundtableId &&
        rawType !== 'roundtable:start' && rawType !== 'start') return getState();

    if (rawType === 'roundtable:start' || rawType === 'start') {
      const rawList = Array.isArray(evt.participants) && evt.participants.length
        ? evt.participants
        : Array.from(memberMap.keys());
      const participants = [];
      for (const item of rawList) {
        const id = memberId(typeof item === 'string' ? item : (item && (item.id || item.memberId || item.provider)));
        if (id && memberMap.has(id) && !participants.includes(id)) {
          participants.push(id);
        }
      }
      const phase = evt.standalone ? null : (ROUNDTABLE_PHASE_LABELS[evt.phase] ? evt.phase : ROUNDTABLE_PHASES.BLIND_DRAFT);
      const phaseLabel = evt.phaseLabel || ROUNDTABLE_PHASE_LABELS[phase] || '讨论中';

      room.roundtable = {
        active: true,
        id: evt.roundtableId || evt.id || `rt-${Date.now()}`,
        topic: typeof evt.topic === 'string' ? evt.topic.trim() : '圆桌讨论',
        phase,
        phaseLabel,
        participants,
        speakerId: memberId(evt.speakerId || '') || null,
        startedAt: evt.startedAt || new Date().toISOString(),
      };

      for (const id of participants) {
        const m = memberMap.get(id);
        if (m.status !== MEMBER_STATES.ROUNDTABLE) {
          m.prevStatus = m.status;
          m.prevTaskText = m.taskText;
        }
        m.status = MEMBER_STATES.ROUNDTABLE;
        m.taskText = `圆桌 ${phaseLabel}`;
      }
      return publish();
    }

    if (rawType === 'roundtable:phase' || rawType === 'phase') {
      if (!roundtable.active) {
        return applyRoundtableEvent({ ...evt, type: 'roundtable:start' }, spaceId);
      }
      const phase = evt.phase || roundtable.phase;
      const phaseLabel = evt.phaseLabel || ROUNDTABLE_PHASE_LABELS[phase] || String(phase || '圆桌讨论');
      roundtable.phase = phase;
      roundtable.phaseLabel = phaseLabel;
      if (typeof evt.topic === 'string' && evt.topic.trim()) {
        roundtable.topic = evt.topic.trim();
      }
      if (evt.speakerId !== undefined) {
        roundtable.speakerId = memberId(evt.speakerId || '') || null;
      }
      for (const id of roundtable.participants) {
        const m = memberMap.get(id);
        if (m) m.taskText = `圆桌 · ${phaseLabel}`;
      }
      return publish();
    }

    if (rawType === 'roundtable:speak' || rawType === 'speak') {
      if (!roundtable.active) return getState();
      const speakerId = memberId(evt.speakerId || evt.memberId || evt.id || '');
      roundtable.speakerId = speakerId && memberMap.has(speakerId) ? speakerId : null;
      const text = evt.summary || evt.text;
      if (roundtable.speakerId && typeof text === 'string') {
        const m = memberMap.get(roundtable.speakerId);
        m.bubble = text.trim().slice(0, 36);
      }
      return publish();
    }

    if (rawType === 'roundtable:end' || rawType === 'end') {
      const prevParticipants = roundtable.participants.slice();
      room.roundtable = {
        active: false,
        id: roundtable.id,
        topic: roundtable.topic,
        phase: ROUNDTABLE_PHASES.CONCLUDED,
        phaseLabel: ROUNDTABLE_PHASE_LABELS.concluded,
        participants: [],
        speakerId: null,
        startedAt: roundtable.startedAt,
      };
      for (const id of prevParticipants) {
        const m = memberMap.get(id);
        if (!m) continue;
        m.status = m.prevStatus && m.prevStatus !== MEMBER_STATES.ROUNDTABLE
          ? m.prevStatus
          : MEMBER_STATES.IDLE;
        m.taskText = m.prevTaskText || defaultTaskTextForStatus(m.status);
        m.bubble = '';
      }
      return publish();
    }

    return getState();
  }

  function updateHud(payload = {}) {
    if (typeof payload.projectTitle === 'string' && payload.projectTitle.trim()) {
      selectedRoom.title = payload.projectTitle.trim();
    }
    if (Array.isArray(payload.quotas)) {
      quotas = payload.quotas.slice(0, 8).map(q => ({
        label: String(q.label || ''),
        value: String(q.value ?? ''),
        unit: q.unit ? String(q.unit) : '',
        percent: typeof q.percent === 'number' ? Math.max(0, Math.min(100, q.percent)) : 0,
      }));
    }
    if (Array.isArray(payload.pendingApprovals)) {
      pendingApprovals = payload.pendingApprovals.slice(0, 12).map(item => ({
        id: String(item.id || ''),
        title: String(item.title || ''),
        statusText: String(item.statusText || '待确认 ›'),
        subtitle: String(item.subtitle || ''),
        time: String(item.time || ''),
      }));
    }
    return emit();
  }

  return {
    prefsPath,
    getState,
    subscribe,
    isEnabled,
    setEnabled,
    setProject,
    applyMemberEvent,
    applyRoundtableEvent,
    updateHud,
  };
}

/**
 * 注册 3D 办公室主进程 IPC 通道。
 * @param {object} ipcMain - Electron ipcMain（或测试桩）
 * @param {object} opts - { store, getTargets, onAction, modelsDir }
 */
function register(ipcMain, opts = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('office3d.register requires an ipcMain with .handle()');
  }
  const store = opts.store || createOffice3dStore(opts);
  const modelsDir = opts.modelsDir || path.join(__dirname, 'models');
  const getTargets = typeof opts.getTargets === 'function' ? opts.getTargets : () => [];

  const broadcast = (snapshot) => {
    const targets = getTargets() || [];
    for (const wc of targets) {
      if (wc && typeof wc.send === 'function' && (!wc.isDestroyed || !wc.isDestroyed())) {
        try { wc.send(OFFICE3D_CHANNELS.STATE_PUSH, snapshot); } catch { /* 忽略已关闭窗口 */ }
      }
    }
  };
  const unsubscribe = store.subscribe(broadcast);

  const safeHandle = (channel, handler) => {
    if (typeof ipcMain.removeHandler === 'function') {
      ipcMain.removeHandler(channel);
    }
    ipcMain.handle(channel, handler);
  };

  safeHandle(OFFICE3D_CHANNELS.GET_STATE, () => ({ ok: true, state: store.getState() }));

  safeHandle(OFFICE3D_CHANNELS.SET_ENABLED, async (_evt, payload) => {
    const next = typeof payload === 'boolean' ? payload : Boolean(payload && payload.enabled);
    // S8 P2-1：若宿主传入权威设置源回调（settingsStore.officeEnabled），走同一设置事务，避免双份状态漂移
    if (typeof opts.onSetEnabled === 'function') {
      const authoritative = await opts.onSetEnabled(next);
      const finalEnabled = typeof authoritative === 'boolean' ? authoritative : next;
      const state = store.setEnabled(finalEnabled);
      return { ok: true, enabled: state.enabled, state };
    }
    const state = store.setEnabled(next);
    return { ok: true, enabled: state.enabled, state };
  });

  safeHandle(OFFICE3D_CHANNELS.UPDATE_MEMBER, (_evt, payload) => {
    const state = store.applyMemberEvent(payload);
    return { ok: true, state };
  });

  safeHandle(OFFICE3D_CHANNELS.ROUNDTABLE_EVENT, (_evt, payload) => {
    const state = store.applyRoundtableEvent(payload);
    return { ok: true, state };
  });

  safeHandle(OFFICE3D_CHANNELS.UPDATE_HUD, (_evt, payload) => {
    const state = store.updateHud(payload);
    return { ok: true, state };
  });

  safeHandle(OFFICE3D_CHANNELS.ACTION, async (_evt, payload) => {
    if (typeof opts.onAction === 'function') {
      return await opts.onAction(payload);
    }
    return { ok: true, handled: false, payload };
  });

  safeHandle(OFFICE3D_CHANNELS.READ_MODEL, (_evt, filename) => {
    const base = path.basename(String(filename || ''));
    if (!ALLOWED_MODEL_FILES.has(base)) {
      return { ok: false, error: 'MODEL_NOT_ALLOWED' };
    }
    const full = path.join(modelsDir, base);
    if (!fs.existsSync(full)) {
      return { ok: false, error: 'MODEL_NOT_FOUND' };
    }
    const buf = fs.readFileSync(full);
    return { ok: true, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  });

  return {
    store,
    unsubscribe,
    broadcast,
  };
}

module.exports = {
  MEMBER_STATES,
  ROUNDTABLE_PHASES,
  ROUNDTABLE_PHASE_LABELS,
  OFFICE3D_CHANNELS,
  DEFAULT_MEMBERS,
  ALLOWED_MODEL_FILES,
  normalizeMemberStatus,
  resolveMemberId,
  createOffice3dStore,
  register,
};
