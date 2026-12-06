// 桥。窗口（渲染进程）默认是被隔离的，拿不到 node、拿不到 ipc。
// 这里只放行我们想让它用的那几个函数，别的都挡在外面。
const { contextBridge, ipcRenderer } = require('electron');

let queuedSendAttachments = null;
function consumeQueuedSendAttachments() {
  const cur = queuedSendAttachments;
  queuedSendAttachments = null;
  return cur;
}

contextBridge.exposeInMainWorld('api', {
  // 单聊：支持新带 scope 载荷 { scope, text, selection, requestId }，
  // 并在初始闲聊保留旧签名 chat(history, selection, requestId)。
  chat: (historyOrPayload, selection, requestId) => {
    const staged = consumeQueuedSendAttachments();
    if (staged && historyOrPayload && typeof historyOrPayload === 'object' && !Array.isArray(historyOrPayload)) {
      return ipcRenderer.invoke('chat', {
        ...historyOrPayload,
        ...(Array.isArray(staged.images) && staged.images.length ? { images: staged.images } : {}),
        ...(Array.isArray(staged.attachments) && staged.attachments.length ? { attachments: staged.attachments } : {}),
      }, selection, requestId);
    }
    return ipcRenderer.invoke('chat', historyOrPayload, selection, requestId);
  },

  singleGetState: (scope) => ipcRenderer.invoke('single:getState', scope),

  // 某个 provider 有没有配 key（缺省 deepseek，保持旧语义，返回布尔）
  hasKey: (provider) => ipcRenderer.invoke('hasKey', provider),

  // 全部 provider 的配置状态：[{ id, label, keyEnv, hasKey }]
  getProviderStatus: () => ipcRenderer.invoke('getProviderStatus').then((list) => {
    try {
      if (typeof window !== 'undefined' && Array.isArray(list)) {
        window.dispatchEvent(new CustomEvent('my-agent:provider-status', { detail: list }));
      }
    } catch (_) {}
    return list;
  }),

  // 模型吐字的时候一条一条推过来（流式输出）
  onChunk: (cb) => {
    const handler = (_event, chunk) => cb(chunk);
    ipcRenderer.on('agent-chunk', handler);
    return () => ipcRenderer.removeListener('agent-chunk', handler);
  },

  // 主进程每干完一件工具活，就往这里推一条（界面用来显示「正在读 xxx」）
  onStep: (cb) => {
    const handler = (_event, step) => cb(step);
    ipcRenderer.on('agent-step', handler);
    return () => ipcRenderer.removeListener('agent-step', handler);
  },

  // 路由/回退/选中/流开始/摘要提示等状态事件
  onStatus: (cb) => {
    const handler = (_event, status) => cb(status);
    ipcRenderer.on('agent-status', handler);
    return () => ipcRenderer.removeListener('agent-status', handler);
  },

  // ── 多项目群（R7-A）────────────────────────────────────────────
  spaceList: () => ipcRenderer.invoke('space:list'),
  spaceCreate: (payload) => ipcRenderer.invoke('space:create', payload),
  spaceRename: (payload) => ipcRenderer.invoke('space:rename', payload),
  spaceArchive: (payload) => ipcRenderer.invoke('space:archive', payload),
  spaceUnarchive: (payload) => ipcRenderer.invoke('space:unarchive', payload),
  spaceSelect: (payload) => ipcRenderer.invoke('space:select', payload),
  spaceSetMembers: (payload) => ipcRenderer.invoke('space:setMembers', payload),
  spaceSetLeader: (payload) => ipcRenderer.invoke('space:setLeader', payload),
  spaceAdmitMembers: (payload) => ipcRenderer.invoke('space:admitMembers', payload),
  spaceConfirmBinding: (payload) => ipcRenderer.invoke('space:confirmBinding', payload),
  onSpaceSelected: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on('space:selected', handler);
    return () => ipcRenderer.removeListener('space:selected', handler);
  },

  // ── 清空上下文（主进程二次确认，仅限主窗 single / group）──────────
  sessionReset: (payload) => ipcRenderer.invoke('session:reset', payload),

  // ── 额度面板（只读公共 DTO + 手动重查冷却，不含任何凭据）──────────
  quotaGet: () => ipcRenderer.invoke('quota:get'),
  quotaRecheck: () => ipcRenderer.invoke('quota:recheck'),
  onQuotaUpdate: (cb) => {
    const handler = (_event, dto) => cb(dto);
    ipcRenderer.on('quota:update', handler);
    return () => ipcRenderer.removeListener('quota:update', handler);
  },

  // ── CLI/API 复核者可用性与模型配置（R7C-A / R7C-G）──────────────────
  reviewerGetStatus: (opts) => ipcRenderer.invoke('reviewer:getStatus', opts),
  reviewerSetCodeBuddyModel: (modelId) => ipcRenderer.invoke('reviewer:setCodeBuddyModel', modelId),
  reviewerSetZhipuModel: (modelId) => ipcRenderer.invoke('reviewer:setZhipuModel', modelId),
  onReviewerUpdate: (cb) => {
    const handler = (_event, dto) => cb(dto);
    ipcRenderer.on('reviewer:update', handler);
    return () => ipcRenderer.removeListener('reviewer:update', handler);
  },

  // ── 群聊接口（阶段① + R7-A scope）───────────────────────────────
  groupGetState: (scope) => ipcRenderer.invoke('group:getState', scope),
  groupSend: (payload) => {
    const staged = consumeQueuedSendAttachments();
    if (staged && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      return ipcRenderer.invoke('group:send', {
        ...payload,
        ...(Array.isArray(staged.images) && staged.images.length ? { images: staged.images } : {}),
        ...(Array.isArray(staged.attachments) && staged.attachments.length ? { attachments: staged.attachments } : {}),
      });
    }
    return ipcRenderer.invoke('group:send', payload);
  },
  groupContinue: (payload) => ipcRenderer.invoke('group:continue', payload),
  groupStop: (payload) => ipcRenderer.invoke('group:stop', payload),
  roundtableSend: (payload) => ipcRenderer.invoke('roundtable:send', payload),
  onRoundtableEvent: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on('roundtable:event', handler);
    return () => ipcRenderer.removeListener('roundtable:event', handler);
  },

  // ── 身份卡接口（R9-UI3）：按群读写，只影响该群成员的说话口吻 ──────────
  identityGetCards: (payload) => ipcRenderer.invoke('identity:getCards', payload),
  identitySetCard: (payload) => ipcRenderer.invoke('identity:setCard', payload),
  onGroupEvent: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on('group:event', handler);
    return () => ipcRenderer.removeListener('group:event', handler);
  },

  // ── 负责人内嵌单窗口 IPC（C1/C1F：主窗口内完成出计划/私聊/派发/审批/合并，不再开第二窗口）──
  platform: process.platform,
  controlMainWindow: (action, alternate = false) => ipcRenderer.send('main-window:control', action, alternate),
  openLeaderWindow: (payload) => ipcRenderer.invoke('leader:openWindow', payload),
  onLeaderOpenInline: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('leader:openInline', handler);
    return () => ipcRenderer.removeListener('leader:openInline', handler);
  },
  leaderGetState: (scope) => ipcRenderer.invoke('leader:getState', scope),
  leaderGetProviderStatus: (scope) => ipcRenderer.invoke('leader:getProviderStatus', scope),
  leaderChooseFolder: (payload) => ipcRenderer.invoke('leader:chooseFolder', payload),
  leaderFindFolder: (payload) => ipcRenderer.invoke('leader:findFolder', payload),
  leaderConfirmSuggestedFolder: (payload) => ipcRenderer.invoke('leader:confirmSuggestedFolder', payload),
  leaderDismissFolderSuggestion: (payload) => ipcRenderer.invoke('leader:dismissFolderSuggestion', payload),
  leaderClearFolder: (payload) => ipcRenderer.invoke('leader:clearFolder', payload),
  leaderUpdateDraft: (payload) => ipcRenderer.invoke('leader:updateDraft', payload),
  leaderPropose: (payload) => ipcRenderer.invoke('leader:propose', payload),
  leaderSendMessage: (payload) => ipcRenderer.invoke('leader:message', payload),
  leaderDispatch: (payload) => ipcRenderer.invoke('leader:dispatch', payload),
  leaderResolveAction: (payload) => ipcRenderer.invoke('leader:resolveAction', payload),
  leaderResumeWriter: (payload) => ipcRenderer.invoke('leader:resumeWriter', payload),
  leaderGetRestartRecovery: (payload) => ipcRenderer.invoke('leader:getRestartRecovery', payload || {}),
  leaderDismissRestartRecovery: (payload) => ipcRenderer.invoke('leader:dismissRestartRecovery', payload || {}),
  onRestartRecovery: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('leader:restartRecovery', handler);
    return () => ipcRenderer.removeListener('leader:restartRecovery', handler);
  },
  attachmentsPickImages: (payload) => ipcRenderer.invoke('attachments:pickImages', payload || {}),
  attachmentsSaveImages: (payload) => ipcRenderer.invoke('attachments:saveImages', payload || {}),
  attachmentsStageNextSend: (payload) => {
    queuedSendAttachments = payload && typeof payload === 'object' ? payload : null;
  },
  leaderPreviewUndo: (payload) => ipcRenderer.invoke('leader:previewUndo', payload),
  leaderUndoRound: (payload) => ipcRenderer.invoke('leader:undoRound', payload),
  leaderStop: (payload) => ipcRenderer.invoke('leader:stop', payload),
  openProjectDeliverable: (payload) => ipcRenderer.invoke('project:openDeliverable', payload),
  onLeaderEvent: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on('leader:event', handler);
    return () => ipcRenderer.removeListener('leader:event', handler);
  },

  // ── R9-L8 二期项目成员群聊、协作模式与依据白名单 IPC ────────────
  projectMemberListDispatchable: (scope) => ipcRenderer.invoke('projectMember:listDispatchable', { scope }),
  projectMemberPropose: (payload) => ipcRenderer.invoke('projectMember:propose', payload),
  projectMemberConfirm: (payload) => ipcRenderer.invoke('projectMember:confirm', payload),
  projectMemberAnswer: (payload) => ipcRenderer.invoke('projectMember:answer', payload),
  projectMemberSetMode: (payload) => ipcRenderer.invoke('projectMember:setMode', payload),
  projectMemberPostChat: (payload) => ipcRenderer.invoke('projectMember:postChat', payload),
  projectMemberReadEvidence: (payload) => ipcRenderer.invoke('projectMember:readEvidence', payload),
  projectMemberReadView: (payload) => ipcRenderer.invoke('projectMember:readView', payload),
  projectMemberStop: (payload) => ipcRenderer.invoke('projectMember:stop', payload),
  projectMemberUndo: (payload) => ipcRenderer.invoke('projectMember:undo', payload),
  projectMemberProposeIndependent: (payload) => ipcRenderer.invoke('projectMember:proposeIndependent', payload),
  projectMemberConfirmIndependent: (payload) => ipcRenderer.invoke('projectMember:confirmIndependent', payload),
  projectMemberSelectCandidate: (payload) => ipcRenderer.invoke('projectMember:selectCandidate', payload),
  leaderAnswerClarification: (payload) => ipcRenderer.invoke('leader:answerClarification', payload),
  leaderDecideDraftingCard: (payload) => ipcRenderer.invoke('leader:decideDraftingCard', payload),
  roleSplitGetState: (payload) => ipcRenderer.invoke('roleSplit:getState', payload),
  roleSplitPropose: (payload) => ipcRenderer.invoke('roleSplit:propose', payload),
  roleSplitApprovePlan: (payload) => ipcRenderer.invoke('roleSplit:approvePlan', payload),
  roleSplitApproveDelta: (payload) => ipcRenderer.invoke('roleSplit:approveDelta', payload),
  roleSplitApproveMerge: (payload) => ipcRenderer.invoke('roleSplit:approveMerge', payload),
  roleSplitUnlockPublish: (payload) => ipcRenderer.invoke('roleSplit:unlockPublish', payload),
  roleSplitRecover: (payload) => ipcRenderer.invoke('roleSplit:recover', payload),
  onProjectMemberEvent: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on('projectMember:event', handler);
    return () => ipcRenderer.removeListener('projectMember:event', handler);
  },

  // ── C2/C7：设置居中浮层、悬浮 HUD、3D 办公室与引导动画单窗口统一入口 ──
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsUpdate: (patch) => ipcRenderer.invoke('settings:update', patch),
  settingsAddMemory: (text) => ipcRenderer.invoke('settings:memoryAdd', { text }),
  settingsRemoveMemory: (id) => ipcRenderer.invoke('settings:memoryRemove', { id }),
  settingsOpenDataFolder: () => ipcRenderer.invoke('settings:openDataFolder'),
  settingsOpenWindow: (payload) => ipcRenderer.invoke('settings:openWindow', payload || {}),
  onSettingsChanged: (cb) => {
    const handler = (_event, settings) => cb(settings);
    ipcRenderer.on('settings:changed', handler);
    return () => ipcRenderer.removeListener('settings:changed', handler);
  },
  onSettingsOpenInline: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('settings:openInline', handler);
    return () => ipcRenderer.removeListener('settings:openInline', handler);
  },
  hudGetSnapshot: () => ipcRenderer.invoke('hud:getSnapshot'),
  hudSetVisible: (visible) => ipcRenderer.invoke('hud:setVisible', { visible: Boolean(visible) }),
  hudSetDock: (dock) => ipcRenderer.invoke('hud:setDock', { dock }),
  office3dOpenWindow: (opts) => ipcRenderer.invoke('office3d:openWindow', opts || {}),
  office3dGetState: () => ipcRenderer.invoke('office3d:get-state'),
  office3dSetEnabled: (enabled) => ipcRenderer.invoke('office3d:set-enabled', { enabled: Boolean(enabled) }),
  office3dSendAction: (payload) => ipcRenderer.invoke('office3d:action', payload),
  office3dReadModel: (filename) => ipcRenderer.invoke('office3d:read-model', String(filename || '')),
  onOffice3dState: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('office3d:state', handler);
    return () => ipcRenderer.removeListener('office3d:state', handler);
  },
  onOffice3dOpenInline: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('office3d:openInline', handler);
    return () => ipcRenderer.removeListener('office3d:openInline', handler);
  },
  keysList: () => ipcRenderer.invoke('keys:list'),
  balanceGet: (payload) => ipcRenderer.invoke('balance:get', payload || {}),
  onboardingGetState: () => ipcRenderer.invoke('onboarding:get-state'),
  onboardingReplay: () => ipcRenderer.invoke('onboarding:replay'),
  onOnboardingOpenInline: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('onboarding:openInline', handler);
    return () => ipcRenderer.removeListener('onboarding:openInline', handler);
  },
  outroGetState: () => ipcRenderer.invoke('outro:get-state'),
  onOutroOpenInline: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('outro:openInline', handler);
    return () => ipcRenderer.removeListener('outro:openInline', handler);
  },

  // ── C4：私聊成员「交给负责人」结构化上报（A1 16:02 约定） ────────
  projectMemberEscalateToLeader: (payload) => ipcRenderer.invoke('projectMember:escalateToLeader', payload || {}),
  projectMemberListEscalations: (payload) => ipcRenderer.invoke('projectMember:listEscalations', payload || {}),
  onEscalationReceipt: (cb) => {
    const handler = (_event, receipt) => cb(receipt);
    ipcRenderer.on('projectMember:escalationReceipt', handler);
    return () => ipcRenderer.removeListener('projectMember:escalationReceipt', handler);
  },
});

// C7：主窗口内嵌设置浮层与首次引导的独立桥接对象（与 window.api 隔离，不往 window.api 暴露 MCP 等设置管理键）
contextBridge.exposeInMainWorld('settingsBridge', {
  settingsAddMemory: (text) => ipcRenderer.invoke('settings:memoryAdd', { text }),
  settingsRemoveMemory: (id) => ipcRenderer.invoke('settings:memoryRemove', { id }),
  settingsOpenDataFolder: () => ipcRenderer.invoke('settings:openDataFolder'),
  keysList: () => ipcRenderer.invoke('keys:list'),
  keysSet: (payload) => ipcRenderer.invoke('keys:set', payload),
  keysDelete: (providerId) => ipcRenderer.invoke('keys:delete', { providerId }),
  keysAddCustom: (payload) => ipcRenderer.invoke('keys:add-custom', payload),
  keysRemoveCustom: (id) => ipcRenderer.invoke('keys:remove-custom', { id }),
  keysTest: (payload) => ipcRenderer.invoke('keys:test', payload),
  keysGuide: () => ipcRenderer.invoke('keys:guide'),
  keysPresets: () => ipcRenderer.invoke('keys:presets'),
  balanceGet: (payload) => ipcRenderer.invoke('balance:get', payload || {}),
  balanceResetEstimates: (providerId) => ipcRenderer.invoke('balance:reset-estimates', { providerId }),
  chatgptStatus: () => ipcRenderer.invoke('auth:chatgpt:status'),
  chatgptSignIn: () => ipcRenderer.invoke('auth:chatgpt:sign-in'),
  chatgptSignOut: () => ipcRenderer.invoke('auth:chatgpt:sign-out'),
  mcpList: () => ipcRenderer.invoke('mcp:list'),
  mcpAdd: (spec) => ipcRenderer.invoke('mcp:add', spec),
  mcpRemove: (id) => ipcRenderer.invoke('mcp:remove', { id }),
  mcpToggle: (id, enabled) => ipcRenderer.invoke('mcp:toggle', { id, enabled }),
  mcpTest: (payload) => ipcRenderer.invoke('mcp:test', payload),
  externalList: () => ipcRenderer.invoke('external:list'),
  externalDetect: (opts) => ipcRenderer.invoke('external:detect', opts || {}),
  externalToggle: (payload) => ipcRenderer.invoke('external:toggle', payload),
  onboardingComplete: (payload) => ipcRenderer.invoke('onboarding:complete', payload || {}),
  onboardingSkip: () => ipcRenderer.invoke('onboarding:skip'),
  onboardingReset: () => ipcRenderer.invoke('onboarding:reset'),
  onboardingPickFolder: () => ipcRenderer.invoke('onboarding:pick-folder'),
  outroShouldPlay: (delivery) => ipcRenderer.invoke('outro:should-play', delivery || {}),
  outroMarkPlayed: (meta) => ipcRenderer.invoke('outro:mark-played', meta || {}),
  outroSetEnabled: (enabled) => ipcRenderer.invoke('outro:set-enabled', { enabled: Boolean(enabled) }),
  outroClose: (payload) => ipcRenderer.invoke('outro:close', payload || {}),
  outroAction: (action, payload) => ipcRenderer.invoke('outro:action', { action, payload }),
});
