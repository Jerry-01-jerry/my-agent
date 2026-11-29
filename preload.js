// 桥。窗口（渲染进程）默认是被隔离的，拿不到 node、拿不到 ipc。
// 这里只放行我们想让它用的那几个函数，别的都挡在外面。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // 单聊：支持新带 scope 载荷 { scope, text, selection, requestId }，
  // 并在初始闲聊保留旧签名 chat(history, selection, requestId)。
  chat: (historyOrPayload, selection, requestId) =>
    ipcRenderer.invoke('chat', historyOrPayload, selection, requestId),

  singleGetState: (scope) => ipcRenderer.invoke('single:getState', scope),

  // 某个 provider 有没有配 key（缺省 deepseek，保持旧语义，返回布尔）
  hasKey: (provider) => ipcRenderer.invoke('hasKey', provider),

  // 全部 provider 的配置状态：[{ id, label, keyEnv, hasKey }]
  getProviderStatus: () => ipcRenderer.invoke('getProviderStatus'),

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
  groupSend: (payload) => ipcRenderer.invoke('group:send', payload),
  groupContinue: (payload) => ipcRenderer.invoke('group:continue', payload),
  groupStop: (payload) => ipcRenderer.invoke('group:stop', payload),

  // ── 身份卡接口（R9-UI3）：按群读写，只影响该群成员的说话口吻 ──────────
  identityGetCards: (payload) => ipcRenderer.invoke('identity:getCards', payload),
  identitySetCard: (payload) => ipcRenderer.invoke('identity:setCard', payload),
  onGroupEvent: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on('group:event', handler);
    return () => ipcRenderer.removeListener('group:event', handler);
  },

  // ── 负责人窗口入口（阶段②）─────────────────────────────────────
  openLeaderWindow: () => ipcRenderer.invoke('leader:openWindow'),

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
});
