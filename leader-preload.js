// 负责人窗口专用 preload 桥（contextIsolation: true, nodeIntegration: false）。
// 仅放行负责人窗口所需的最小 IPC 白名单。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('leaderApi', {
  getState: (scope) => ipcRenderer.invoke('leader:getState', scope),
  getProviderStatus: (scope) => ipcRenderer.invoke('leader:getProviderStatus', scope),
  spaceList: () => ipcRenderer.invoke('space:list'),
  spaceSetLeader: (payload) => ipcRenderer.invoke('space:setLeader', payload),
  onSpaceSelected: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on('space:selected', handler);
    return () => ipcRenderer.removeListener('space:selected', handler);
  },
  quotaGet: () => ipcRenderer.invoke('quota:get'),
  quotaRecheck: () => ipcRenderer.invoke('quota:recheck'),
  reviewerGetStatus: (opts) => ipcRenderer.invoke('reviewer:getStatus', opts),
  onReviewerUpdate: (cb) => {
    const handler = (_event, dto) => cb(dto);
    ipcRenderer.on('reviewer:update', handler);
    return () => ipcRenderer.removeListener('reviewer:update', handler);
  },
  spaceConfirmBinding: (payload) => ipcRenderer.invoke('space:confirmBinding', payload),
  onQuotaUpdate: (cb) => {
    const handler = (_event, dto) => cb(dto);
    ipcRenderer.on('quota:update', handler);
    return () => ipcRenderer.removeListener('quota:update', handler);
  },
  sessionReset: (payload) => ipcRenderer.invoke('session:reset', payload),
  chooseFolder: (payload) => ipcRenderer.invoke('leader:chooseFolder', payload),
  findFolder: (payload) => ipcRenderer.invoke('leader:findFolder', payload),
  confirmSuggestedFolder: (payload) => ipcRenderer.invoke('leader:confirmSuggestedFolder', payload),
  dismissFolderSuggestion: (payload) => ipcRenderer.invoke('leader:dismissFolderSuggestion', payload),
  clearFolder: (payload) => ipcRenderer.invoke('leader:clearFolder', payload),
  updateDraft: (payload) => ipcRenderer.invoke('leader:updateDraft', payload),
  propose: (payload) => ipcRenderer.invoke('leader:propose', payload),
  sendMessage: (payload) => ipcRenderer.invoke('leader:message', payload),
  answerClarification: (payload) => ipcRenderer.invoke('leader:answerClarification', payload),
  decideDraftingCard: (payload) => ipcRenderer.invoke('leader:decideDraftingCard', payload),
  dispatch: (payload) => ipcRenderer.invoke('leader:dispatch', payload),
  resolveAction: (payload) => ipcRenderer.invoke('leader:resolveAction', payload),
  resumeWriter: (payload) => ipcRenderer.invoke('leader:resumeWriter', payload),
  previewUndo: (payload) => ipcRenderer.invoke('leader:previewUndo', payload),
  undoRound: (payload) => ipcRenderer.invoke('leader:undoRound', payload),
  stop: (payload) => ipcRenderer.invoke('leader:stop', payload),
  onEvent: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on('leader:event', handler);
    return () => ipcRenderer.removeListener('leader:event', handler);
  },

  // ── R9-L8 二期项目成员任务视图、模式与依据白名单 IPC ────────────
  projectMemberListDispatchable: (scope) => ipcRenderer.invoke('projectMember:listDispatchable', { scope }),
  projectMemberConfirm: (payload) => ipcRenderer.invoke('projectMember:confirm', payload),
  projectMemberAnswer: (payload) => ipcRenderer.invoke('projectMember:answer', payload),
  projectMemberSetMode: (payload) => ipcRenderer.invoke('projectMember:setMode', payload),
  projectMemberReadEvidence: (payload) => ipcRenderer.invoke('projectMember:readEvidence', payload),
  projectMemberReadView: (payload) => ipcRenderer.invoke('projectMember:readView', payload),
  projectMemberStop: (payload) => ipcRenderer.invoke('projectMember:stop', payload),
  projectMemberUndo: (payload) => ipcRenderer.invoke('projectMember:undo', payload),
  projectMemberProposeIndependent: (payload) => ipcRenderer.invoke('projectMember:proposeIndependent', payload),
  projectMemberConfirmIndependent: (payload) => ipcRenderer.invoke('projectMember:confirmIndependent', payload),
  projectMemberSelectCandidate: (payload) => ipcRenderer.invoke('projectMember:selectCandidate', payload),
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
