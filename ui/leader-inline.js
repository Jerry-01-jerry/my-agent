// 单窗口内嵌负责人（C1）：把 leader.html 的出计划、开工前问题、计划卡、派发、进度、
// 审批与合并卡全部做成主窗口内的消息卡片（负责人私聊 + 项目主群），不再开第二个窗口。
(function (root) {
  'use strict';
  if (typeof document === 'undefined') return;

  const Logos = root.UiLogos || { LOGOS: {} };
  const PROVIDER_NAMES = {
    openai: 'GPT',
    deepseek: 'DeepSeek',
    kimi: 'Kimi',
    gemini: 'Gemini',
    doubao: '豆包',
    qwen: '千问',
    zhipu: '智谱 GLM',
    qoder: 'Qoder',
    codebuddy: 'CodeBuddy',
    claude: 'Claude',
    leader: '项目经理',
  };

  function nameOf(id) {
    if (PROVIDER_NAMES[id]) return PROVIDER_NAMES[id];
    const extra = safe(() => (typeof window.getAllAiEntries === 'function' ? window.getAllAiEntries().find((e) => e && e.id === id) : null));
    if (extra && extra.label) return extra.label;
    return id || 'AI';
  }

  function makeLeaderWhoClickable(whoEl) {
    if (!whoEl) return;
    whoEl.style.cursor = 'pointer';
    whoEl.title = '点击切换项目经理';
    whoEl.setAttribute('data-leader-picker-trigger', '1');
    whoEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (window.V32Shell && typeof window.V32Shell.openLeaderPickerPopover === 'function') {
        window.V32Shell.openLeaderPickerPopover(whoEl);
      }
    });
  }

  function safe(fn) {
    try { return fn(); } catch (_) { return undefined; }
  }

  function makeLogoAvatar(id, sizePx) {
    const span = document.createElement('span');
    const logo = Logos.LOGOS && Logos.LOGOS[id];
    const dark = id === 'kimi' || id === 'claude';
    span.className = 'v32-av' + (dark ? ' dark-plate' : '') + (logo ? '' : ' text-av av-' + (id || 'default'));
    span.style.width = sizePx + 'px';
    span.style.height = sizePx + 'px';
    if (logo) {
      span.innerHTML = logo.svg;
    } else {
      const txt = id === 'doubao' ? '豆' : id === 'leader' ? '负' : String(nameOf(id)).slice(0, 2);
      span.textContent = txt;
    }
    return span;
  }

  const ICONS = {
    globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.5 2.6 2.5 13.4 0 16M12 4c-2.5 2.6-2.5 13.4 0 16"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M6 3.5h8l4 4V20.5H6z"/><path d="M14 3.5v4h4"/></svg>',
    spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 4v4M12 16v4M4 12h4M16 12h4"/></svg>',
  };

  function iconEl(svg) {
    const i = document.createElement('i');
    i.className = 'v32-ic';
    i.innerHTML = svg;
    return i;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  let leaderState = null;
  let actionBusy = false;
  let statusMessage = '';
  let clarifySelections = new Map();
  let lastClarifyReqId = '';
  let onStateChangeCb = null;
  const planSourceBySpace = new Map(); // spaceId -> 'main' | 'leader'（默认 'main'）
  const draftingRequestsBySpace = new Map();
  const expiredDraftingCardsBySpace = new Map();
  let pendingChat = null;
  const finishedThoughts = new Map();
  let draftingExpiryTimer = null;
  const lastDraftingCardBySpace = new Map();
  const dismissedRestartIds = new Set();
  const expiredCards = new Set();

  function isExpired(result) {
    return ['APPROVAL_EXPIRED', 'STALE_CONTEXT', 'STALE_REVISION', 'STALE_BINDING_EPOCH',
      'CARD_NOT_FOUND', 'CLARIFICATION_NOT_FOUND', 'PLAN_MISMATCH', 'NO_DRAFT', 'RUN_MISMATCH'].includes(result?.error);
  }

  function getScope() {
    const spaceId = safe(() => currentSpaceId) || 'casual';
    const selRev = safe(() => currentSelectionRevision) || 1;
    const sessionId = leaderState?.spaceId === spaceId ? leaderState.sessionId : undefined;
    return {
      spaceId,
      selectionRevision: selRev,
      channel: 'leader',
      ...(sessionId ? { sessionId } : {}),
    };
  }

  function getSelectedLeaderProvider() {
    const selEl = document.getElementById('space-leader-select');
    if (selEl && selEl.value) return selEl.value;
    return (leaderState && leaderState.selectedLeaderProvider) || 'auto';
  }

  function resolveLeaderProviderId() {
    const bound = safe(() => currentSpaceMeta()?.leaderBinding?.providerId);
    if (getScope().spaceId !== 'casual' && bound && bound !== 'auto') return bound;
    const rt = leaderState && leaderState.leaderRuntime;
    if (getScope().spaceId === 'casual' && rt?.providerId) return rt.providerId;
    const sel = getSelectedLeaderProvider();
    if (sel && sel !== 'auto') return sel;
    const globalDef = safe(() => window.V32Shell && window.V32Shell.getState && window.V32Shell.getState().appSettings && window.V32Shell.getState().appSettings.defaultLeader);
    if (globalDef && globalDef !== 'auto') return globalDef;
    if (getScope().spaceId !== 'casual') return 'deepseek';
    const opts = safe(() => (typeof window.buildLeaderPickerOptions === 'function' ? window.buildLeaderPickerOptions() : []));
    if (Array.isArray(opts) && opts.length) {
      const firstApi = opts.find((o) => o && o.value !== 'auto' && !o.isExternal && o.ready);
      if (firstApi) return firstApi.value;
      const ext = opts.find((o) => o && o.isExternal && o.ready);
      if (ext) return ext.value;
    }
    const ps = safe(() => providerStatus) || [];
    for (const id of ['deepseek', 'kimi', 'doubao', 'zhipu', 'qwen', 'gemini']) {
      const hit = ps.find((p) => p.id === id);
      if (hit && hit.availability === 'ready') return id;
    }
    const openai = ps.find((p) => p.id === 'openai');
    if (openai && (openai.availability === 'ready' || openai.availability === 'unknown')) return 'openai';
    return 'deepseek';
  }

  function notifyChange() {
    renderLeaderFeeds();
    if (typeof onStateChangeCb === 'function') {
      try { onStateChangeCb(getSummary()); } catch (_) {}
    }
  }

  async function loadRestartRecovery(spaceId) {
    if (!window.api || typeof window.api.leaderGetRestartRecovery !== 'function') return null;
    try {
      const res = await window.api.leaderGetRestartRecovery(spaceId ? { spaceId } : {});
      if (res && res.ok && res.bySpace) {
        applyRestartRecoveryBySpace(res.bySpace);
      }
      return res;
    } catch (_) {
      return null;
    }
  }

  async function loadLeaderState() {
    if (!window.api || typeof window.api.leaderGetState !== 'function') return null;
    try {
      const spaceId = safe(() => currentSpaceId) || 'casual';
      const selRev = safe(() => currentSelectionRevision) || 1;
      const snap = await window.api.leaderGetState({ spaceId, selectionRevision: selRev });
      if (snap && !snap.error && spaceId === (safe(() => currentSpaceId) || 'casual') &&
        selRev === (safe(() => currentSelectionRevision) || 1) &&
        (snap.sessionId !== leaderState?.sessionId || (snap.eventSeq ?? 0) >= (leaderState?.eventSeq ?? 0))) {
        const previous = lastDraftingCardBySpace.get(spaceId);
        if (snap.project?.pendingDraftingCard) lastDraftingCardBySpace.set(spaceId, snap.project.pendingDraftingCard);
        else if (previous && (Date.parse(previous.deadline) <= Date.now() ||
          previous.modeRevision !== snap.project?.collaborationMode?.modeRevision ||
          (leaderState?.spaceId === spaceId && leaderState.sessionId !== snap.sessionId))) {
          expiredDraftingCardsBySpace.set(spaceId, previous);
          lastDraftingCardBySpace.delete(spaceId);
        }
        leaderState = snap;
        notifyChange();
        if (spaceId && spaceId !== 'casual') {
          loadRestartRecovery(spaceId).catch(() => {});
        }
        return snap;
      }
    } catch (_) {}
    return leaderState;
  }

  function getActiveDraft() {
    const proj = leaderState && leaderState.project;
    if (proj && proj.draft && !proj.draft.dispatched) return { kind: 'project', draft: proj.draft };
    if (leaderState && leaderState.draft && !leaderState.draft.dispatched) return { kind: 'plain', draft: leaderState.draft };
    return null;
  }

  function getPendingCount() {
    let n = 0;
    const mv = safe(() => memberViewState) || null;
    const proj = leaderState && leaderState.project;
    if (getActiveDraft()) n++;
    if (proj && proj.pendingClarification) n++;
    else if (mv && mv.pendingClarification) n++;
    if (proj && proj.pendingDraftingCard) n++;
    else if (mv && mv.pendingDraftingCard) n++;
    if (proj && proj.activeRun && proj.activeRun.pendingAction) n++;
    if (mv && mv.pendingCard) n++;
    if (mv && mv.independentDraft) n++;
    if (mv && mv.roleSplit) {
      const rs = mv.roleSplit;
      if (rs.pendingPlanCard || (rs.pendingDeltaCard && !rs.pendingDeltaCard.invalidated) || rs.pendingMergeCard) n++;
    }
    return n;
  }

  function getProgress() {
    const proj = leaderState && leaderState.project;
    const pRun = proj && (proj.activeRun || proj.lastRun);
    if (pRun) {
      if (pRun.workSteps) {
        const { done, total } = pRun.workSteps;
        const step = proj.activeRun ? Math.min(total, done + 1) : done;
        return { done: step, total, running: Boolean(proj.activeRun), label: `第 ${step}/${total} 步` };
      }
      const total = Math.max(1, Number(pRun.maxRounds) || 4);
      const done = Math.min(total, Math.max(1, Number(pRun.currentRound) || (pRun.status === 'completed' ? total : 1)));
      return { done, total, running: Boolean(proj.activeRun), label: `第 ${done}/${total} 步` };
    }
    const planRun = leaderState && (leaderState.activePlanRun || leaderState.lastPlanRun);
    if (planRun && Array.isArray(planRun.tasks) && planRun.tasks.length) {
      const total = planRun.tasks.length;
      const done = planRun.tasks.filter((t) => t.status === 'completed' || t.status === 'succeeded' || t.status === 'done').length;
      return { done, total, running: Boolean(leaderState.activePlanRun), label: `第 ${done}/${total} 步` };
    }
    const activeD = getActiveDraft();
    if (activeD) {
      return { done: 1, total: 4, running: false, label: '待你批准' };
    }
    return null;
  }

  function isRunning() {
    const proj = leaderState && leaderState.project;
    return Boolean(
      actionBusy ||
      (leaderState && (leaderState.activeDraft || leaderState.activePlanRun)) ||
      (proj && (proj.activeDraft || proj.activeRun))
    );
  }

  function getLatestLeaderPreview() {
    const proj = leaderState && leaderState.project;
    if (proj && proj.pendingClarification) {
      const q0 = proj.pendingClarification.clarification && proj.pendingClarification.clarification.questions && proj.pendingClarification.clarification.questions[0];
      if (q0 && q0.prompt) return q0.prompt;
    }
    const ad = getActiveDraft();
    if (ad) return '计划已出，待你批准';
    if (proj && proj.activeRun) {
      if (proj.activeRun.pendingAction) return '有待审批操作';
      return '正在推进第 ' + (proj.activeRun.currentRound || 1) + ' 轮…';
    }
    const logs = (leaderState && leaderState.log) || [];
    for (let i = logs.length - 1; i >= 0; i--) {
      const e = logs[i];
      if (e && e.text) return String(e.text).replace(/\s+/g, ' ').slice(0, 32);
    }
    return '';
  }

  function getSummary() {
    return {
      leaderProviderId: resolveLeaderProviderId(),
      pendingCount: getPendingCount(),
      progress: getProgress(),
      running: isRunning(),
      latestPreview: getLatestLeaderPreview(),
      state: leaderState,
    };
  }

  // ── 动作提交 ────────────────────────────────────────────────────
  async function sendToLeader(text, mode, opts = {}) {
    const images = Array.isArray(opts && opts.images) ? opts.images.filter((p) => typeof p === 'string' && p.trim()) : [];
    const attachments = Array.isArray(opts && opts.attachments) ? opts.attachments.slice(0, 4) : [];
    const clean = String(text || '').trim();
    if ((!clean && !images.length && !opts.retryId && mode !== 'plan') || actionBusy) return { ok: false, error: 'EMPTY_OR_BUSY' };
    if (!window.api) return { ok: false, error: 'NO_API' };
    const spaceId = safe(() => currentSpaceId) || 'casual';
    const sourceView = opts.sourceView === 'leader' ? 'leader' : 'main';
    const requestId = window.crypto.randomUUID();
    if (mode === 'plan') planSourceBySpace.set(spaceId, sourceView);
    pendingChat = { spaceId, sourceView, requestId, text: clean, attachments, retryId: opts.retryId,
      providerId: opts.providerId || resolveLeaderProviderId(),
      progress: { started: Date.now(), text: '', reasoning: '', planning: mode === 'plan' } };
    statusMessage = '';
    actionBusy = true;
    notifyChange();
    const progressTimer = pendingChat && setInterval(() => {
      if (pendingChat?.progress.planning || (pendingChat?.progress.reasoning && !pendingChat.progress.text)) drawPendingChat();
    }, 1000);
    try {
      const proj = leaderState && leaderState.project;
      const folderId = proj && proj.selectedFolder ? proj.selectedFolder.folderId : undefined;
      const curDraft = leaderState && leaderState.draft && !leaderState.draft.dispatched ? leaderState.draft : null;
      const providerId = opts.providerId || getSelectedLeaderProvider();
      const useMessage = leaderState && leaderState.autonomyEventsV2 && typeof window.api.leaderSendMessage === 'function';
      let res;
      if (useMessage) {
        res = await window.api.leaderSendMessage({
          scope: getScope(),
          action: mode === 'plan' ? 'plan' : 'discuss',
          chatView: sourceView,
          requestId,
          ...(opts.retryId ? { retryId: opts.retryId } : {}),
          ...(opts.continueEntryId ? { continueEntryId: opts.continueEntryId } : {}),
          ...(opts.clarificationId ? { clarificationId: opts.clarificationId,
            skipClarification: opts.skipClarification, clarificationAnswers: opts.clarificationAnswers } : {}),
          ...(opts.draftingApprovalRef ? { draftingApprovalRef: opts.draftingApprovalRef } : {}),
          text: clean,
          ...(images.length > 0 ? { images } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          providerId,
          ...(folderId ? { folderId } : {}),
          ...(curDraft ? { baseRevision: curDraft.revision } : {}),
        });
      } else {
        res = await window.api.leaderPropose({
          scope: getScope(),
          text: clean,
          ...(images.length > 0 ? { images } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          providerId,
          ...(folderId ? { folderId } : {}),
          ...(curDraft ? { baseRevision: curDraft.revision } : {}),
        });
      }
      const finalThought = pendingChat?.requestId === requestId ? pendingChat.progress : null;
      if (pendingChat?.requestId === requestId) pendingChat = null;
      if (res?.draftingCard && mode === 'plan') {
        draftingRequestsBySpace.set(spaceId, {
          text: clean, opts: { sourceView, images, attachments, providerId }, cardId: res.draftingCard.cardId,
        });
      } else if (res && !res.ok && res.error !== 'CANCELLED') {
        if (opts.clarificationId && isExpired(res)) expiredCards.add(opts.clarificationId);
        else statusMessage = isExpired(res) ? '这次操作已过期，请重新发送。' : res.detail || '发送给项目经理失败。';
      } else if (mode === 'plan') {
        draftingRequestsBySpace.delete(spaceId);
        lastDraftingCardBySpace.delete(spaceId);
      }
      const snapshot = await loadLeaderState();
      if (res?.ok && !finalThought?.planning && finalThought?.reasoning && snapshot?.spaceId === spaceId) {
        const entry = opts.retryId ? snapshot.log?.find(item => item.id === opts.retryId)
          : snapshot.log?.findLast(item => item.kind === 'leader' && item.chatView === sourceView);
        if (entry) finishedThoughts.set(entry.id, finalThought);
        if (finishedThoughts.size > 40) finishedThoughts.delete(finishedThoughts.keys().next().value);
      }
      if (typeof safe(() => loadMemberCollabView) === 'function') {
        try { await loadMemberCollabView(); } catch (_) {}
      }
      if (sourceView === 'main') {
        const gl = document.getElementById('group-log');
        if (gl && typeof window.__scrollChatToBottom === 'function') {
          window.__scrollChatToBottom(gl, true);
        }
      } else {
        const ll = document.getElementById('leader-log');
        if (ll && typeof window.__scrollChatToBottom === 'function') {
          window.__scrollChatToBottom(ll, true);
        }
      }
      return res;
    } catch (err) {
      statusMessage = '请求失败：' + String(err && err.message ? err.message : err);
      return { ok: false, error: 'EXCEPTION', detail: statusMessage };
    } finally {
      clearInterval(progressTimer);
      if (pendingChat?.requestId === requestId) pendingChat = null;
      actionBusy = false;
      notifyChange();
    }
  }

  async function dispatchDraft(draftWrap, overrides) {
    if (!draftWrap || actionBusy || !window.api || typeof window.api.leaderDispatch !== 'function') return;
    statusMessage = '';
    actionBusy = true;
    notifyChange();
    try {
      const d = draftWrap.draft;
      let payload;
      if (draftWrap.kind === 'project') {
        payload = {
          scope: getScope(),
          planId: d.planId,
          revision: d.revision,
          ...(d.memberCard ? {
            expectedModeRevision: d.memberCard.modeRevision,
            requestId: 'member-dispatch-' + Date.now().toString(36),
          } : {}),
          ...(d.desktopWork ? { rosterChanges: overrides?.rosterChanges } : {}),
          testCommand: (overrides && overrides.testCommand) || d.testCommand || '',
          maxRounds: Number((overrides && overrides.maxRounds) || d.maxRounds) || 2,
          kimiSummaryEnabled: Boolean(d.kimiSummaryEnabled),
          experimentalQoderSandbox: Boolean(d.experimentalQoderSandbox),
        };
      } else {
        payload = {
          scope: getScope(),
          planId: d.planId,
          revision: d.revision,
          providerId: getSelectedLeaderProvider(),
        };
      }
      const res = await window.api.leaderDispatch(payload);
      if (res && !res.ok && !res.cancelled && res.error !== 'CANCELLED') {
        if (isExpired(res)) expiredCards.add(`${d.planId}:${d.revision}`);
        else statusMessage = res.detail || '派发失败。';
      }
      await loadLeaderState();
      if (typeof safe(() => loadMemberCollabView) === 'function') {
        try { await loadMemberCollabView(); } catch (_) {}
      }
    } catch (err) {
      statusMessage = '派发失败：' + String(err && err.message ? err.message : err);
    } finally {
      actionBusy = false;
      notifyChange();
    }
  }

  async function answerClarification(clarify, skip, view, inline) {
    const answers = Object.fromEntries(clarifySelections);
    if (inline) {
      return sendToLeader('', 'plan', { sourceView: view, clarificationId: clarify.requirementId,
        skipClarification: skip, clarificationAnswers: skip ? undefined : answers });
    }
    if (!clarify || actionBusy || !window.api || typeof window.api.leaderAnswerClarification !== 'function') return;
    statusMessage = '';
    actionBusy = true;
    notifyChange();
    try {
      const res = await window.api.leaderAnswerClarification({
        scope: getScope(),
        requirementId: clarify.requirementId,
        ...(skip ? { skip: true } : { answers }),
      });
      if (res && res.ok) {
        statusMessage = skip ? '已按推荐项继续，点击「出计划」生成方案。' : '已提交你的方向选择，点击「出计划」生成方案。';
      } else {
        if (isExpired(res)) expiredCards.add(clarify.requirementId);
        else statusMessage = res?.detail || '提交澄清失败。';
      }
      await loadLeaderState();
    } catch (err) {
      statusMessage = '提交澄清失败：' + String(err);
    } finally {
      actionBusy = false;
      notifyChange();
    }
  }

  async function decideDrafting(card, decision) {
    if (!card || actionBusy || !window.api?.leaderDecideDraftingCard) return;
    const scope = getScope();
    const request = draftingRequestsBySpace.get(scope.spaceId);
    statusMessage = '';
    actionBusy = true;
    notifyChange();
    let resumeOptions = null;
    try {
      const res = await window.api.leaderDecideDraftingCard({
        scope, cardId: card.cardId, decision, expectedModeRevision: card.modeRevision,
        requestId: window.crypto.randomUUID(),
      });
      const expired = ['APPROVAL_EXPIRED', 'STALE_CONTEXT', 'STALE_REVISION', 'STALE_BINDING_EPOCH', 'CARD_NOT_FOUND'].includes(res?.error);
      if (expired) {
        expiredDraftingCardsBySpace.set(scope.spaceId, card);
        if (decision === 'approve' && request?.cardId === card.cardId) resumeOptions = request.opts;
      } else if (res?.ok && decision === 'approve' && request?.cardId === card.cardId) {
        resumeOptions = { ...request.opts, draftingApprovalRef: res.approvalRef };
      } else if (!res?.ok) {
        statusMessage = res?.detail || '确认失败，请重试。';
      }
      await loadLeaderState();
    } catch (_) {
      statusMessage = '确认失败，请重试。';
    } finally {
      actionBusy = false;
      notifyChange();
    }
    if (resumeOptions && scope.spaceId === getScope().spaceId) {
      await sendToLeader(request.text, 'plan', resumeOptions);
    }
  }

  // X1 / X5 ①：写手可续跑卡与重启恢复卡的「接着做」。只带程序给的 resume 状态与原任务预算，不重头来；入口还没接上时返回人话。
  async function resumeWriterFromCard(model, bubble) {
    if (!model || !window.api || typeof window.api.leaderResumeWriter !== 'function') {
      return { ok: false, detail: '续跑入口还没接上，已改的文件都还在。' };
    }
    const recoveryId = (model && model.recoveryId) || (bubble && bubble.recoveryId) || undefined;
    const res = await window.api.leaderResumeWriter({
      scope: getScope(),
      runId: model.runId || undefined,
      taskId: model.taskId || undefined,
      ...(recoveryId ? { recoveryId } : {}),
      resume: model.resume,
      budgetYuan: model.budgetYuan,
    });
    if (res && res.ok) {
      if (recoveryId) dismissedRestartIds.add(recoveryId);
      return { ok: true, detail: res.detail || '已带着上次的进度接着做。' };
    }
    return { ok: false, detail: (res && (res.detail || res.error)) || '续跑没有成功，已改的文件还在，可以再点一次。' };
  }

  // 「先停 / 先不管」：不调用写手，已改文件原样保留；重启恢复卡同时通知主进程记下不再重复弹出。
  function stopResumeCard(model, bubble) {
    const isRestart = Boolean((model && model.kind === 'restart_recovery') || (bubble && bubble.type === 'restart_recovery'));
    if (!isRestart) return;
    const recoveryId = (model && model.recoveryId) || (bubble && bubble.recoveryId) || '';
    const spId = (bubble && bubble.spaceId) || safe(() => currentSpaceId) || '';
    if (recoveryId) dismissedRestartIds.add(recoveryId);
    if (window.api && typeof window.api.leaderDismissRestartRecovery === 'function') {
      window.api.leaderDismissRestartRecovery({ spaceId: spId, recoveryId }).catch(() => {});
    }
  }

  async function resolvePendingAction(act, decision) {
    if (!act || actionBusy || !window.api || typeof window.api.leaderResolveAction !== 'function') return;
    statusMessage = '';
    actionBusy = true;
    notifyChange();
    try {
      const res = await window.api.leaderResolveAction({
        scope: getScope(),
        runId: act.runId,
        round: act.round,
        requestId: act.requestId,
        revision: act.revision,
        decision,
      });
      if (res && !res.ok && !res.cancelled) {
        if (isExpired(res)) expiredCards.add(act.requestId);
        else statusMessage = res.detail || '审批提交失败。';
      }
      await loadLeaderState();
    } finally {
      actionBusy = false;
      notifyChange();
    }
  }

  async function undoLastRound() {
    const proj = leaderState && leaderState.project;
    const showRun = proj && (proj.activeRun || proj.lastRun);
    if (!showRun || !showRun.canUndoRound || actionBusy) return;
    statusMessage = '';
    actionBusy = true;
    notifyChange();
    try {
      const res = await window.api.leaderUndoRound({
        scope: getScope(),
        runId: showRun.runId,
        round: showRun.canUndoRound.round,
        snapshotId: showRun.canUndoRound.snapshotId,
      });
      if (res && res.ok) statusMessage = `已撤销第 ${res.round} 轮改动。`;
      else if (res && !res.cancelled) statusMessage = res.detail || res.error || '撤销失败。';
      await loadLeaderState();
    } finally {
      actionBusy = false;
      notifyChange();
    }
  }

  async function stopLeader() {
    if (!window.api || typeof window.api.leaderStop !== 'function') return;
    const proj = leaderState && leaderState.project;
    const runId =
      (proj && proj.activeRun && proj.activeRun.runId) ||
      (proj && proj.activeDraft && proj.activeDraft.draftId) ||
      (leaderState && leaderState.activePlanRun && leaderState.activePlanRun.runId) ||
      (leaderState && leaderState.activeDraft && leaderState.activeDraft.draftId);
    if (!runId) return;
    try {
      await window.api.leaderStop({ scope: getScope(), runId });
      await loadLeaderState();
    } catch (_) {}
  }

  // ── v32 卡片渲染构造器 ──────────────────────────────────────────
  function renderPlanCard(draftWrap) {
    const d = draftWrap.draft;
    const isProj = draftWrap.kind === 'project';
    const plan = d.roundPlan || d.plan;
    const card = document.createElement('div');
    card.className = 'v32-plan';
    card.dataset.planId = d.planId || '';
    if (isProj) card.dataset.workApproval = 'true';

    const ph = document.createElement('div');
    ph.className = 'v32-ph';
    const title = document.createElement('b');
    title.textContent = plan?.title || `计划 R${d.revision || 1}`;
    const st = document.createElement('span');
    st.className = 'v32-st';
    st.textContent = d.dispatched ? '已派发' : '待你批准';
    ph.append(title, st);
    card.appendChild(ph);
    if (d.planThought?.reasoning) {
      const thought = document.createElement('div');
      window.V32Shell?.renderChatProgress(thought, { ...d.planThought, done: true });
      card.appendChild(thought);
    }

    // 4 栏摘要：谁写 / 谁查 / 改动 / 预计
    const tasks = plan?.tasks || d.tasks || [];
    const writerIds = Array.from(new Set(tasks.map(t => t.providerId || t.memberId).filter(Boolean)));
    if (!writerIds.length && d.memberCard?.memberId) writerIds.push(d.memberCard.memberId);
    const writersText = writerIds.length ? writerIds.map(nameOf).join(' / ') : '内置工程师';
    const revText = (plan?.reviewerPreference && nameOf(plan.reviewerPreference.providerId)) ||
      (d.reviewerStatus && d.reviewerStatus.selectedLabel) ||
      (d.reviewerPreference && nameOf(d.reviewerPreference.providerId)) ||
      (d.memberCard && d.memberCard.reviewerPool && d.memberCard.reviewerPool.map(nameOf).join(' / ')) ||
      '异厂评审专家';
    const changeText = isProj && !d.featurePlan && d.maxRounds
      ? `最多 ${d.maxRounds} 轮`
      : `${tasks.length || 1} 个子任务`;
    const roundCap = d.desktopWork ? d.workCapFen / 100 : leaderState?.budgetLimits?.budgetPerRoundCny;
    const monthCap = leaderState?.budgetLimits?.budgetMonthlyCny;
    const estimateCap = rounds => Math.min(roundCap * (d.desktopWork && d.featurePlan ? 1 : rounds), monthCap || Infinity);
    const estText = isProj && Number.isFinite(roundCap) ? `最多花 ¥${estimateCap(d.maxRounds || 1).toFixed(2)}` : d.estimatedCost || (d.limits && d.limits.feeLimit && d.limits.feeLimit.display) || '按实计费';

    const pg = document.createElement('div');
    pg.className = 'v32-pg';
    [
      ['谁写', writersText],
      ['谁查', revText],
      ['改动', changeText],
      ['预计', estText],
    ].forEach(([k, v]) => {
      const cell = document.createElement('div');
      const sm = document.createElement('small');
      sm.textContent = k;
      const sp = document.createElement('span');
      sp.textContent = v;
      sp.title = v;
      cell.append(sm, sp);
      pg.appendChild(cell);
    });
    card.appendChild(pg);

    // X12：计划卡内阵容段（拉谁进群、做什么、为什么选，支持内联换人或移除，批准后进群）
    const rosterItems = (tasks.length > 0 ? tasks : [{ providerId: writerIds[0] || 'deepseek', title: d.goal || '项目执行', selectionReason: '主执行成员' }]).map((t, idx) => ({
      idx, taskId: t.id, originalProviderId: t.providerId,
      memberId: t.providerId || t.memberId || writerIds[0] || 'deepseek',
      task: t.title || t.goal || t.id || `子任务 ${idx + 1}`,
      reason: t.selectionReason || '按分工与能力匹配',
      removed: false,
    }));
    const availOpts = typeof window.buildLeaderPickerOptions === 'function'
      ? window.buildLeaderPickerOptions()
      : ['deepseek', 'kimi', 'doubao', 'openai', 'qwen', 'zhipu'].map((id) => ({ value: id, label: nameOf(id) }));

    const rosterBox = document.createElement('div');
    rosterBox.className = 'v32-plan-roster';
    const rosterHead = document.createElement('div');
    rosterHead.className = 'v32-roster-head';
    rosterHead.textContent = '拟邀进群阵容';
    rosterBox.appendChild(rosterHead);

    rosterItems.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'v32-roster-row';
      row.appendChild(makeLogoAvatar(item.memberId, 18));
      const sel = document.createElement('select');
      sel.className = 'v32-roster-sel';
      sel.setAttribute('aria-label', '更换成员');
      const options = d.desktopWork
        ? [...new Set([item.memberId, ...(d.rosterOptions?.[item.taskId] || [])])]
          .map(value => ({ value, label: nameOf(value) }))
        : availOpts.filter(option => !option.disabled);
      options.forEach((opt) => {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        if (opt.value === item.memberId) o.selected = true;
        sel.appendChild(o);
      });
      sel.disabled = Boolean(d.dispatched);
      sel.addEventListener('change', () => { item.memberId = sel.value; });
      const info = document.createElement('span');
      info.className = 'v32-roster-info';
      info.textContent = `${item.task}（${item.reason}）`;
      row.appendChild(sel);
      row.appendChild(info);
      if (!d.dispatched) {
        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'v32-roster-rm';
        rmBtn.textContent = '移除';
        rmBtn.addEventListener('click', () => {
          item.removed = !item.removed;
          row.classList.toggle('removed', item.removed);
          rmBtn.textContent = item.removed ? '恢复' : '移除';
        });
        row.appendChild(rmBtn);
      }
      rosterBox.appendChild(row);
    });
    card.appendChild(rosterBox);

    // 折叠详情（测试命令、轮数、技术细节）
    const details = document.createElement('div');
    details.className = 'v32-plan-details';
    const infoLines = [];
    if (d.goal) infoLines.push('目标：' + d.goal);
    if (d.documentWork) infoLines.push('验收方式：内置文件检查');
    else if (d.testCommand) infoLines.push('测试命令：' + d.testCommand);
    if (plan?.summary) infoLines.push('说明：' + plan.summary);
    if (d.projectNotesNotice) infoLines.push(d.projectNotesNotice);
    const extra = safe(() => formatMemberCollapsibleDetails(d.collapsibleDetails));
    if (extra) infoLines.push(extra);
    if (d.acceptance && d.acceptance.length) {
      infoLines.push('验收：' + d.acceptance.map((a) => a.text || a).join('；'));
    }
    const infoNode = document.createElement('div');
    const detailText = infoLines.join('\n') || '无附加细节';
    if (typeof root.showSourceLinks === 'function') root.showSourceLinks(infoNode, detailText);
    else infoNode.textContent = detailText;
    details.appendChild(infoNode);

    let testCmdInput = null;
    let maxRoundsInput = null;
    if (isProj && !d.dispatched) {
      const editRow = document.createElement('div');
      editRow.className = 'v32-plan-edit-row';
      if (!d.documentWork) {
        testCmdInput = document.createElement('input');
        testCmdInput.type = 'text';
        testCmdInput.className = 'v32-plan-input';
        testCmdInput.placeholder = '测试命令（如 npm test）';
        testCmdInput.value = d.testCommand || '';
        editRow.append(testCmdInput);
      }
      maxRoundsInput = document.createElement('input');
      maxRoundsInput.type = 'number';
      maxRoundsInput.min = '1';
      maxRoundsInput.max = '8';
      maxRoundsInput.className = 'v32-plan-input';
      maxRoundsInput.style.maxWidth = '84px';
      maxRoundsInput.value = String(d.maxRounds || 2);
      maxRoundsInput.addEventListener('input', () => {
        const amount = pg.lastElementChild?.querySelector('span');
        if (amount && Number.isFinite(roundCap)) {
          amount.textContent = `最多花 ¥${estimateCap(Math.max(1, Math.min(Number(maxRoundsInput.max), Number(maxRoundsInput.value) || 1))).toFixed(2)}`;
          amount.title = amount.textContent;
        }
      });
      editRow.append(maxRoundsInput);
      details.appendChild(editRow);
    }
    card.appendChild(details);

    // 操作按钮：批准（先拉选中阵容进群再派发）/ 查看详情 / 改一下
    const pa = document.createElement('div');
    pa.className = 'v32-pa';
    if (!d.dispatched) {
      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'v32-btn pri';
      approveBtn.textContent = isProj ? '开工' : '批准';
      approveBtn.disabled = actionBusy || (!isProj && d.dispatchable === false);
      approveBtn.addEventListener('click', async () => {
        const admitted = Array.from(new Set(rosterItems.filter((it) => !it.removed).map((it) => it.memberId).filter(Boolean)));
        if (!d.desktopWork && admitted.length && window.api && typeof window.api.spaceAdmitMembers === 'function') {
          try { await window.api.spaceAdmitMembers({ scope: getScope(), memberIds: admitted }); } catch (_) {}
        }
        dispatchDraft(draftWrap, {
          testCommand: testCmdInput ? testCmdInput.value.trim() : d.testCommand,
          maxRounds: maxRoundsInput ? Number(maxRoundsInput.value) : d.maxRounds,
          rosterChanges: rosterItems.filter(item => item.removed || item.memberId !== item.originalProviderId)
            .map(item => ({ taskId: item.taskId, providerId: item.removed ? null : item.memberId })),
        });
      });
      pa.appendChild(approveBtn);
    }
    const detailBtn = document.createElement('button');
    detailBtn.type = 'button';
    detailBtn.className = 'v32-btn';
    detailBtn.textContent = '查看详情';
    detailBtn.addEventListener('click', () => {
      const open = details.classList.toggle('open');
      detailBtn.textContent = open ? '收起详情' : '查看详情';
    });
    pa.appendChild(detailBtn);

    if (!d.dispatched) {
      const reviseBtn = document.createElement('button');
      reviseBtn.type = 'button';
      reviseBtn.className = 'v32-btn';
      reviseBtn.textContent = '改一下';
      reviseBtn.addEventListener('click', () => {
        const box = document.getElementById('box');
        if (box) {
          box.focus();
          if (!box.value.trim()) box.placeholder = '说说计划哪里要调整，回车或点「出计划」更新';
        }
      });
      pa.appendChild(reviseBtn);
    }
    card.appendChild(pa);
    return card;
  }

  function renderClarificationBlock(clarify, { view, providerId, inline = false, expired = false, resolvedStatus = null, selectedLabels = null, selectedOptionIds = null } = {}) {
    const questions = (clarify && clarify.clarification && clarify.clarification.questions) || [];
    if (!questions.length) return null;
    const answered = resolvedStatus === 'answered';
    const inactive = expired || answered;
    if (!inactive && lastClarifyReqId !== clarify.requirementId) {
      lastClarifyReqId = clarify.requirementId;
      clarifySelections.clear();
      questions.forEach((q) => {
        const rec = (q.options || []).find((o) => o.recommended) || (q.options || [])[0];
        if (rec) clarifySelections.set(q.id, rec.id);
      });
    }
    const { msg, body: wrap } = createLeaderReply(providerId || resolveLeaderProviderId(), 'manager');
    msg.dataset.clarification = clarify.requirementId;
    if (expired && !answered) msg.classList.add('v32-expired-card');
    else if (answered) msg.classList.add('v32-resolved-card');
    const intro = document.createElement('div');
    intro.textContent = '开工前请确认这几个选择。';
    wrap.appendChild(intro);

    questions.forEach((q) => {
      const promptEl = document.createElement('div');
      promptEl.textContent = q.prompt || '';
      wrap.appendChild(promptEl);
      const chips = document.createElement('div');
      chips.className = 'v32-chips';
      (q.options || []).forEach((opt) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        const isSel = answered
          ? (selectedOptionIds && selectedOptionIds[q.id] === opt.id)
          : (!inactive && clarifySelections.get(q.id) === opt.id);
        btn.className = 'v32-chip' + (opt.recommended ? ' rec' : '') + (isSel ? ' selected' : '');
        btn.textContent = opt.label || opt.id;
        btn.disabled = inactive || actionBusy;
        btn.setAttribute('aria-pressed', String(isSel));
        if (opt.recommended) {
          const sm = document.createElement('small');
          sm.textContent = '推荐';
          btn.appendChild(sm);
        }
        btn.addEventListener('click', () => {
          clarifySelections.set(q.id, opt.id);
          notifyChange();
        });
        chips.appendChild(btn);
      });
      wrap.appendChild(chips);
    });

    if (answered) {
      const labels = Array.isArray(selectedLabels) && selectedLabels.length ? selectedLabels.join('、') : '';
      wrap.appendChild(statusLabel(labels ? `已选：${labels}` : '已回答'));
    } else if (expired) {
      wrap.appendChild(expiredLabel());
    } else {
      const actions = document.createElement('div');
      actions.className = 'v32-chips';
      actions.style.marginTop = '10px';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'v32-btn pri';
      okBtn.textContent = '确认所选方向';
      okBtn.disabled = actionBusy;
      okBtn.addEventListener('click', () => answerClarification(clarify, false, view, inline));
      const skipBtn = document.createElement('button');
      skipBtn.type = 'button';
      skipBtn.className = 'v32-btn';
      skipBtn.textContent = '按推荐继续';
      skipBtn.disabled = actionBusy;
      skipBtn.addEventListener('click', () => answerClarification(clarify, true, view, inline));
      actions.append(okBtn, skipBtn);
      wrap.appendChild(actions);
    }
    return msg;
  }

  function statusLabel(text) {
    const label = document.createElement('span');
    label.className = 'v32-st';
    label.textContent = text;
    return label;
  }

  function expiredLabel() {
    return statusLabel('已过期');
  }

  function renderPendingActionCard(act) {
    if (root.UiC4Cards && typeof root.UiC4Cards.renderPermissionCard === 'function') {
      return root.UiC4Cards.renderPermissionCard({
        opType: act.opType || act.type || 'other',
        type: act.type,
        title: act.title || (act.type === 'candidate_gate_approval'
          ? `第 ${act.round || 1} 轮合并确认`
          : `第 ${act.round || 1} 轮敏感操作确认`),
        round: act.round || 1,
        files: Array.isArray(act.files) ? act.files : (Array.isArray(act.changedFiles) ? act.changedFiles : []),
        deletedFiles: Array.isArray(act.deletedFiles) ? act.deletedFiles : [],
        movedFiles: Array.isArray(act.movedFiles) ? act.movedFiles : [],
        executableConfigFiles: Array.isArray(act.executableConfigFiles) ? act.executableConfigFiles : [],
        sensitiveOperations: Array.isArray(act.sensitiveOperations) ? act.sensitiveOperations : [],
        dependencyChanges: act.dependencyChanges || null,
        confirmationCard: act.confirmationCard || null,
        residualRisk: act.residualRisk || (act.confirmationCard && act.confirmationCard.residualRisk) || null,
        newCommand: act.newCommand || null,
        deleteCount: act.deleteCount,
        outsideFolder: Boolean(act.outsideFolder),
        amountCny: act.amountCny,
        maxCalls: act.maxCalls,
        targetFolder: act.targetFolder,
        reversible: act.reversible !== undefined ? act.reversible : (act.type === 'candidate_gate_approval'),
        aiReason: act.aiReason || act.reason || act.detail || act.message || '',
        approveLabel: act.type === 'candidate_gate_approval' ? '批准合并' : '批准继续',
        rejectLabel: '拒绝',
      }, {
        compact: act.type === 'candidate_gate_approval',
        disabled: actionBusy,
        onApprove: () => resolvePendingAction(act, 'approve'),
        onReject: () => resolvePendingAction(act, 'reject'),
      });
    }
    const card = document.createElement('div');
    card.className = 'v32-plan';
    const ph = document.createElement('div');
    ph.className = 'v32-ph';
    const title = document.createElement('b');
    title.textContent = act.type === 'candidate_gate_approval'
      ? `第 ${act.round || 1} 轮合并确认`
      : `第 ${act.round || 1} 轮确认`;
    const st = document.createElement('span');
    st.className = 'v32-st';
    st.textContent = '需要确认';
    ph.append(title, st);
    card.appendChild(ph);

    const body = document.createElement('div');
    body.className = 'v32-lanes';
    body.textContent = act.detail || act.message || act.type || '请确认是否继续执行此敏感操作。';
    card.appendChild(body);

    const pa = document.createElement('div');
    pa.className = 'v32-pa';
    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'v32-btn pri';
    approveBtn.textContent = act.type === 'candidate_gate_approval' ? '批准合并' : '批准';
    approveBtn.disabled = actionBusy;
    approveBtn.addEventListener('click', () => resolvePendingAction(act, 'approve'));
    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'v32-btn';
    rejectBtn.textContent = '拒绝';
    rejectBtn.disabled = actionBusy;
    rejectBtn.addEventListener('click', () => resolvePendingAction(act, 'reject'));
    pa.append(approveBtn, rejectBtn);
    card.appendChild(pa);
    return card;
  }

  function renderPaidDraftingCard(pdCard, expired) {
    const card = document.createElement('div');
    card.className = 'v32-plan';
    card.dataset.draftingCardId = pdCard.cardId;
    const title = document.createElement('b');
    const amount = pdCard.budget?.maxSpend?.find(item => item.unit === 'cny_fen')?.amount;
    title.textContent = Number.isFinite(amount) ? `出计划 · 最多花 ¥${(amount / 100).toFixed(2)}` : '确认出计划';
    card.appendChild(title);

    const actions = document.createElement('div');
    actions.className = 'v32-pa';
    const approve = document.createElement('button');
    approve.type = 'button';
    approve.className = 'v32-btn pri';
    approve.textContent = expired ? '已过期' : '继续出计划';
    approve.disabled = expired || actionBusy;
    approve.addEventListener('click', () => decideDrafting(pdCard, 'approve'));
    actions.appendChild(approve);
    if (!expired) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'v32-btn';
      cancel.textContent = '取消';
      cancel.disabled = actionBusy;
      cancel.addEventListener('click', () => decideDrafting(pdCard, 'reject'));
      actions.appendChild(cancel);
    }
    card.appendChild(actions);
    return card;
  }

  function renderRunSummaryBlock(run, isActive) {
    const wrap = document.createElement('div');
    wrap.className = 'v32-act';
    wrap.appendChild(iconEl(isActive ? ICONS.spark : ICONS.file));
    const span = document.createElement('span');
    const stText = isActive
      ? `正在执行第 ${run.currentRound || 1}/${run.maxRounds || 2} 轮`
      : `上一轮：${run.status === 'completed' ? '已完成' : (run.status || '已结束')}`;
    span.textContent = stText + (run.summary ? '，' + String(run.summary).slice(0, 80) : '');
    wrap.appendChild(span);
    if (!isActive && run.canUndoRound) {
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'v32-btn';
      undoBtn.style.marginLeft = 'auto';
      undoBtn.style.padding = '3px 10px';
      undoBtn.style.fontSize = '12px';
      undoBtn.textContent = '撤销上一轮';
      undoBtn.disabled = actionBusy;
      undoBtn.addEventListener('click', undoLastRound);
      wrap.appendChild(undoBtn);
    }
    return wrap;
  }

  function createLeaderReply(providerId, workRole) {
    const msg = document.createElement('div');
    msg.className = 'single-reply v32-leader-reply';
    msg.dataset.provider = providerId;
    const avatar = makeLogoAvatar(providerId, 28);
    avatar.classList.add('avatar-sm');
    const content = document.createElement('div');
    content.className = 'single-reply-content';
    const who = document.createElement('div');
    who.className = 'single-author v32-who';
    const name = document.createElement('b');
    name.textContent = nameOf(providerId);
    const tag = document.createElement('span');
    tag.className = 'v32-tag';
    const role = workRole || (providerId === resolveLeaderProviderId() ? 'manager' : null);
    tag.textContent = { manager: '项目经理', engineer: '工程师', reviewer: '评审专家' }[role] || '';
    who.appendChild(name);
    if (role) who.appendChild(tag);
    if (role === 'manager') makeLeaderWhoClickable(who);
    const body = document.createElement('div');
    body.className = 'msg ai v32-lmsg-bubble';
    content.append(who, body);
    msg.append(avatar, content);
    return { msg, content, body };
  }

  function drawPendingChat() {
    if (!pendingChat || pendingChat.spaceId !== getScope().spaceId) return;
    const log = document.getElementById(pendingChat.sourceView === 'leader' ? 'leader-log' : 'group-log');
    const body = log?.querySelector('[data-leader-stream] .msg.ai');
    if (body) {
      window.V32Shell?.renderChatProgress(body, pendingChat.progress);
      window.__scrollChatToBottom?.(log, false);
    }
  }

  function appendPendingChat(container, chat) {
    const { msg, body } = createLeaderReply(chat.providerId);
    msg.dataset.leaderStream = chat.requestId;
    container.appendChild(msg);
    window.V32Shell?.renderChatProgress(body, chat.progress);
  }

  function renderLogEntries(container, logs, view) {
    const chat = pendingChat?.spaceId === getScope().spaceId && pendingChat.sourceView === view ? pendingChat : null;
    const shell = window.V32Shell;
    const project = leaderState?.project;
    const draft = getActiveDraft();
    const action = project?.activeRun?.pendingAction;
    for (const entry of logs) {
      const previous = container.lastElementChild;
      if (entry.kind === 'user' || entry.role === 'user') {
        container.appendChild(shell.makeOwnerMessage(entry.displayText ?? entry.text, entry.attachments));
      } else if (entry.kind === 'work_clarification') {
        const answered = entry.resolvedStatus === 'answered';
        const expired = !answered && (project?.pendingClarification?.requirementId !== entry.cardId || expiredCards.has(entry.cardId));
        const block = renderClarificationBlock({ requirementId: entry.cardId, clarification: { questions: entry.questions } },
          { view, providerId: entry.providerId, inline: true, expired, resolvedStatus: entry.resolvedStatus,
            selectedLabels: entry.selectedLabels, selectedOptionIds: entry.selectedOptionIds });
        if (block) container.appendChild(block);
      } else if (entry.kind === 'work_plan' || entry.kind === 'work_merge') {
        const isPlan = entry.kind === 'work_plan';
        const cardId = isPlan ? `${entry.planId}:${entry.revision}` : entry.cardId;
        const expired = expiredCards.has(cardId);
        if (!expired && !entry.resolvedStatus && isPlan && draft?.draft.planId === entry.planId && draft.draft.revision === entry.revision) {
          container.appendChild(renderPlanCard(draft));
        } else if (!expired && !entry.resolvedStatus && !isPlan && action?.requestId === entry.cardId) {
          container.appendChild(renderPendingActionCard(action));
        } else {
          const { msg, body } = createLeaderReply(resolveLeaderProviderId(), 'manager');
          const resolvedText = isPlan
            ? (entry.resolvedStatus === 'dispatched' ? '已开工' : null)
            : (entry.resolvedStatus === 'approved' ? '已批准合并' : (entry.resolvedStatus === 'rejected' ? '已拒绝' : null));
          msg.classList.add(resolvedText ? 'v32-resolved-card' : 'v32-expired-card');
          body.append(document.createTextNode(entry.text + ' '), statusLabel(resolvedText || '已过期'));
          container.appendChild(msg);
        }
      } else if (entry.kind === 'work_progress') {
        const row = document.createElement('div');
        row.className = 'v32-act';
        row.dataset.workProgress = 'true';
        const name = nameOf(entry.providerId);
        if (entry.providerId) row.appendChild(makeLogoAvatar(entry.providerId, 20));
        const count = entry.repeatCount > 1 ? ' ×' + entry.repeatCount : '';
        row.appendChild(document.createTextNode(name + ' ' + entry.text + count));
        container.appendChild(row);
      } else if (entry.kind === 'delivery') {
        const { msg, body } = createLeaderReply(entry.providerId || resolveLeaderProviderId());
        body.classList.add('v32-delivery');
        body.textContent = entry.text;
        for (const file of entry.deliverables || []) {
          const row = document.createElement('div');
          row.className = 'v32-pa';
          row.appendChild(document.createTextNode(file));
          for (const [action, label] of [['open', '打开文件'], ['reveal', '在访达中显示']]) {
            const btn = document.createElement('button');
            btn.className = 'v32-btn';
            btn.textContent = label;
            btn.addEventListener('click', async () => {
              const result = await window.api.openProjectDeliverable({ scope: getScope(), entryId: entry.id, file, action });
              if (!result?.ok) btn.textContent = '文件不可用';
            });
            row.appendChild(btn);
          }
          body.appendChild(row);
        }
        if (entry.canContinue) {
          const btn = document.createElement('button');
          btn.className = 'v32-btn';
          btn.textContent = '接着做';
          btn.disabled = actionBusy || Boolean(leaderState?.project?.activeRun);
          btn.addEventListener('click', () => sendToLeader('', 'plan', { sourceView: 'main', continueEntryId: entry.id }));
          body.appendChild(btn);
        }
        if (entry.technicalDetail) {
          const details = document.createElement('details');
          const summary = document.createElement('summary');
          summary.textContent = '查看详情';
          const report = document.createElement('pre');
          report.textContent = entry.technicalDetail;
          details.append(summary, report);
          const project = leaderState?.project;
          if (!project?.activeRun && project?.lastRun?.runId === entry.runId && project.lastRun.canUndoRound) {
            const undo = document.createElement('button');
            undo.className = 'v32-btn';
            undo.textContent = '撤销上一轮';
            undo.disabled = actionBusy;
            undo.addEventListener('click', undoLastRound);
            details.appendChild(undo);
          }
          body.appendChild(details);
        }
        container.appendChild(msg);
      } else if (['step', 'system', 'status', 'activity', 'error', 'info', 'notice'].includes(entry.kind)) {
        const act = document.createElement('div');
        act.className = 'v32-act';
        act.appendChild(iconEl(entry.text.includes('打开') || entry.text.includes('http') ? ICONS.globe : ICONS.check));
        const label = document.createElement('span');
        label.textContent = entry.text;
        act.appendChild(label);
        container.appendChild(act);
      } else if (entry.id && entry.id === chat?.retryId) {
        appendPendingChat(container, chat);
      } else {
        const providerId = entry.providerId || resolveLeaderProviderId();
        const { msg, body, content } = createLeaderReply(providerId, entry.workRole);
        if (entry.kind === 'work_message') msg.dataset.workMessage = 'true';
        shell.formatMessageBody(body, entry.text, {
          toggleHost: content,
          actions: entry.kind !== 'work_message',
          onRetry: entry.kind === 'leader' && entry.chatView && entry.id && providerId === resolveLeaderProviderId()
            ? () => sendToLeader('', 'discuss', { sourceView: view, retryId: entry.id, providerId })
            : undefined,
        });
        if (entry.kind === 'leader' && entry.chatView && /出计划|起草计划|可以开工/.test(entry.text)) {
          const button = document.createElement('button');
          button.className = 'v32-btn';
          button.textContent = '出计划';
          button.addEventListener('click', () => sendToLeader('', 'plan', { sourceView: view }));
          body.appendChild(button);
        }
        const thought = finishedThoughts.get(entry.id);
        if (thought) {
          const progress = document.createElement('div');
          shell.renderChatProgress(progress, { ...thought, text: '', done: true });
          body.prepend(progress.firstElementChild);
        }
        container.appendChild(msg);
      }
      const node = container.lastElementChild;
      if (node && node !== previous) node.dataset.timelineTime = safe(() => messageTime(entry.id)) || 0;
    }
    if (chat && !chat.retryId) {
      if ((chat.text || chat.attachments.length) && !logs.some(entry => entry.requestId === chat.requestId)) {
        container.appendChild(shell.makeOwnerMessage(chat.text, chat.attachments));
      }
      appendPendingChat(container, chat);
    }
  }

  function renderLeaderCardsInto(container, opts) {
    if (!container) return;
    const cfg = typeof opts === 'boolean'
      ? { includeFullLog: opts, includeWelcome: opts, includeDraftAndClarify: true, includeRunAndApproval: true }
      : {
          view: opts?.view || 'main',
          includeFullLog: Boolean(opts && opts.includeFullLog),
          includeWelcome: Boolean(opts && opts.includeWelcome),
          includeDraftAndClarify: opts && opts.includeDraftAndClarify !== undefined ? Boolean(opts.includeDraftAndClarify) : true,
          includeRunAndApproval: opts && opts.includeRunAndApproval !== undefined ? Boolean(opts.includeRunAndApproval) : true,
        };
    container.textContent = '';
    const proj = leaderState && leaderState.project;
    const history = leaderState?.log || [];
    if (cfg.includeFullLog) {
      const logs = history.filter(
        entry => entry && (entry.chatView || 'main') === cfg.view
      );
      const sendingHere = pendingChat?.spaceId === getScope().spaceId && pendingChat.sourceView === cfg.view;
      if (!logs.length && !sendingHere && !getActiveDraft() && !(proj && proj.pendingClarification)) {
        if (cfg.includeWelcome) {
          const leaderId = resolveLeaderProviderId();
          const welcome = document.createElement('div');
          welcome.className = 'v32-lmsg';
          const who = document.createElement('div');
          who.className = 'v32-who';
          who.appendChild(makeLogoAvatar(leaderId, 20));
          const b = document.createElement('b');
          b.textContent = nameOf(leaderId);
          const tag = document.createElement('span');
          tag.className = 'v32-tag';
          tag.textContent = '项目经理';
          who.append(b, tag);
          makeLeaderWhoClickable(who);
          welcome.appendChild(who);
          const p = document.createElement('div');
          const meta = safe(() => currentSpaceMeta());
          p.textContent = meta && !meta.isCasual
            ? `这里是「${meta.name}」的项目经理私聊。在这里出计划也可以派活，进度和合并卡仍会发到主群。`
            : '先在左侧新建或选择一个项目，或者直接说你的想法。';
          welcome.appendChild(p);
          container.appendChild(welcome);
        }
      } else {
        if (window.V32Shell) renderLogEntries(container, logs, cfg.view);
      }
    }

    if (cfg.includeDraftAndClarify) {
      const expired = expiredDraftingCardsBySpace.get(getScope().spaceId);
      const pending = proj?.pendingDraftingCard;
      if (expired && expired.cardId !== pending?.cardId) container.appendChild(renderPaidDraftingCard(expired, true));
      if (pending) container.appendChild(renderPaidDraftingCard(pending, Date.parse(pending.deadline) <= Date.now() ||
        expired?.cardId === pending.cardId));
      if (proj?.pendingClarification && !history.some(entry => entry.kind === 'work_clarification' &&
        entry.cardId === proj.pendingClarification.requirementId)) {
        const cBlock = renderClarificationBlock(proj.pendingClarification, { view: cfg.view,
          expired: expiredCards.has(proj.pendingClarification.requirementId) });
        if (cBlock) container.appendChild(cBlock);
      }
      const activeDraft = getActiveDraft();
      if (activeDraft && !pending && !history.some(entry => entry.kind === 'work_plan' &&
        entry.planId === activeDraft.draft.planId && entry.revision === activeDraft.draft.revision)) {
        container.appendChild(renderPlanCard(activeDraft));
      }
    }
    if (cfg.includeRunAndApproval) {
      if (proj && proj.activeRun) {
        const action = proj.activeRun.pendingAction;
        if (action && (!proj.activeRun.desktopWork || cfg.view === 'main') &&
          !history.some(entry => entry.kind === 'work_merge' && entry.cardId === action.requestId)) {
          container.appendChild(renderPendingActionCard(action));
        }
        if (!proj.activeRun.desktopWork) container.appendChild(renderRunSummaryBlock(proj.activeRun, true));
      } else if (proj && proj.lastRun && !proj.lastRun.desktopWork) {
        container.appendChild(renderRunSummaryBlock(proj.lastRun, false));
      }
    }
    if (leaderState && leaderState.activeDraft && cfg.includeDraftAndClarify) {
      const act = document.createElement('div');
      act.className = 'v32-act';
      act.appendChild(iconEl(ICONS.spark));
      const sp = document.createElement('span');
      sp.textContent = '项目经理正在起草计划…';
      act.appendChild(sp);
      container.appendChild(act);
    }
    if (statusMessage && cfg.includeDraftAndClarify) {
      const st = document.createElement('div');
      st.className = 'v32-act';
      st.appendChild(iconEl(ICONS.spark));
      const sp = document.createElement('span');
      sp.textContent = statusMessage;
      st.appendChild(sp);
      container.appendChild(st);
    }
  }

  function ensureLeaderLogEl() {
    let el = document.getElementById('leader-log');
    if (el) return el;
    const mainPane = document.getElementById('main-pane');
    const footer = mainPane && mainPane.querySelector('footer');
    if (!mainPane) return null;
    el = document.createElement('div');
    el.id = 'leader-log';
    el.className = 'chat-log';
    el.style.display = 'none';
    if (footer) mainPane.insertBefore(el, footer);
    else mainPane.appendChild(el);
    if (typeof window.__bindAutoPinTracker === 'function') window.__bindAutoPinTracker(el);
    if (window.UiRubberScroll) window.UiRubberScroll.attach(el);
    return el;
  }

  function ensureGroupLeaderSlot() {
    const groupLog = document.getElementById('group-log');
    if (!groupLog) return null;
    let slot = document.getElementById('v32-group-leader-slot');
    if (!slot) {
      slot = document.createElement('div');
      slot.id = 'v32-group-leader-slot';
      slot.className = 'v32-inline-cards';
      groupLog.insertBefore(slot, groupLog.querySelector('#member-collab-panel'));
    }
    return slot;
  }

  // C4：按空间维护结构化事件投影出的人话群聊气泡（绝不从聊天文本解析命令）
  const groupEventBubblesBySpace = new Map();

  function pushGroupEvent(ev) {
    if (!ev || typeof ev !== 'object') return null;
    if (!root.UiC4Cards || typeof root.UiC4Cards.summarizeEventToBubble !== 'function') return null;
    const bubble = root.UiC4Cards.summarizeEventToBubble(ev);
    if (!bubble) return null;
    const spId = ev.spaceId || safe(() => currentSpaceId) || 'casual';
    bubble.spaceId = spId;
    if (ev.id) bubble.recoveryId = ev.id;
    const arr = groupEventBubblesBySpace.get(spId) || [];
    if (bubble.type === 'restart_recovery' && bubble.recoveryId) {
      const existIdx = arr.findIndex((b) => b && b.type === 'restart_recovery' && b.recoveryId === bubble.recoveryId);
      if (existIdx >= 0) {
        arr[existIdx] = bubble;
      } else {
        arr.unshift(bubble);
      }
    } else {
      arr.push(bubble);
    }
    if (arr.length > 40) arr.splice(0, arr.length - 40);
    groupEventBubblesBySpace.set(spId, arr);
    renderLeaderFeeds();
    return bubble;
  }

  function applyRestartRecoveryBySpace(bySpace) {
    if (!bySpace || typeof bySpace !== 'object') return;
    let changed = false;
    for (const [spId, items] of Object.entries(bySpace)) {
      if (!spId || spId === 'casual' || !Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || (item.id && dismissedRestartIds.has(item.id))) continue;
        if (!root.UiC4Cards || typeof root.UiC4Cards.summarizeEventToBubble !== 'function') continue;
        const bubble = root.UiC4Cards.summarizeEventToBubble({ ...item, type: 'restart_recovery', spaceId: spId });
        if (!bubble) continue;
        bubble.spaceId = spId;
        if (item.id) bubble.recoveryId = item.id;
        const arr = groupEventBubblesBySpace.get(spId) || [];
        const existIdx = item.id
          ? arr.findIndex((b) => b && b.type === 'restart_recovery' && b.recoveryId === item.id)
          : -1;
        if (existIdx >= 0) {
          arr[existIdx] = bubble;
        } else {
          arr.unshift(bubble);
          changed = true;
        }
        groupEventBubblesBySpace.set(spId, arr);
      }
    }
    if (changed) renderLeaderFeeds();
  }

  function mapRawLeaderEventToStructured(ev) {
    if (!ev || typeof ev !== 'object') return null;
    const t = String(ev.type || '');
    const base = { spaceId: ev.spaceId || safe(() => currentSpaceId) };
    if (t === 'draft_ready' || t === 'plan_proposed') {
      return { ...base, type: 'plan_proposed', actorId: resolveLeaderProviderId(), role: '项目经理', taskCount: ev.taskCount };
    }
    if (t === 'dispatch_started' || t === 'task_started') {
      return { ...base, type: 'task_started', actorId: ev.providerId || ev.memberId || resolveLeaderProviderId(), role: '工程师', taskTitle: ev.taskTitle || ev.title };
    }
    if (t === 'test_result' || t === 'review_result' || t === 'merge_ready' || t === 'merge_published' || t === 'round_undone' || t === 'roundtable_started' || t === 'writer_resumable') {
      return { ...base, ...ev };
    }
    return null;
  }

  function renderLeaderFeeds() {
    const curSp = safe(() => currentSpaceId) || 'casual';
    if (leaderState?.spaceId && leaderState.spaceId !== curSp) leaderState = null;
    const isProj = curSp && curSp !== 'casual';
    const planSource = planSourceBySpace.get(curSp) || 'main';
    clearTimeout(draftingExpiryTimer);
    const pendingDrafting = leaderState?.project?.pendingDraftingCard;
    const remaining = Date.parse(pendingDrafting?.deadline) - Date.now();
    if (remaining > 0) {
      draftingExpiryTimer = setTimeout(() => {
        expiredDraftingCardsBySpace.set(curSp, pendingDrafting);
        renderLeaderFeeds();
      }, remaining);
    }

    const leaderLog = ensureLeaderLogEl();
    if (leaderLog) {
      renderLeaderCardsInto(leaderLog, {
        view: 'leader',
        includeFullLog: true,
        includeWelcome: true,
        includeDraftAndClarify: planSource === 'leader',
        includeRunAndApproval: true,
      });
      if (typeof window.__scrollChatToBottom === 'function') {
        window.__scrollChatToBottom(leaderLog, false);
      }
    }

    const slot = ensureGroupLeaderSlot();
    if (slot) {
      if (isProj) {
        // C8 ⑤：主群提需求/出计划时，项目经理回复、开工前问题、计划卡、进度、合并卡全部在主群；
        // 若用户在项目经理私聊里出计划（planSource === 'leader'），计划卡弹在私聊，进度和合并卡仍进主群。
        renderLeaderCardsInto(slot, {
          view: 'main',
          includeFullLog: true,
          includeWelcome: false,
          includeDraftAndClarify: planSource !== 'leader',
          includeRunAndApproval: true,
        });
        if (typeof restoreProjectGroupTimeline === 'function') restoreProjectGroupTimeline();
        const proj = leaderState?.project;
        const hasDesktopPlan = proj?.draft?.desktopWork || proj?.activeRun?.desktopWork || proj?.lastRun?.desktopWork;
        const bubbles = (groupEventBubblesBySpace.get(curSp) || []).filter(bubble =>
          !hasDesktopPlan || !['plan_proposed', 'task_started', 'dispatch_started', 'merge_published'].includes(bubble.type));
        if (bubbles.length && root.UiC4Cards && typeof root.UiC4Cards.renderEventBubble === 'function') {
          const bWrap = document.createElement('div');
          bWrap.id = 'v32-c4-bubbles';
          bWrap.className = 'v32-c4-bubbles';
          bubbles.forEach((b) => {
            bWrap.appendChild(root.UiC4Cards.renderEventBubble(b, { onResume: resumeWriterFromCard, onStop: stopResumeCard }));
          });
          const delivery = slot.querySelector('.v32-delivery')?.closest('.v32-leader-reply');
          slot.insertBefore(bWrap, delivery || null);
        }
        slot.style.display = slot.childElementCount > 0 ? 'block' : 'none';
        const gl = document.getElementById('group-log');
        if (gl && slot.childElementCount > 0) {
          const welcome = gl.querySelector('[data-welcome="true"]');
          if (welcome) welcome.remove();
          if (typeof window.__scrollChatToBottom === 'function') {
            window.__scrollChatToBottom(gl, false);
          }
        }
      } else {
        slot.textContent = '';
        slot.style.display = 'none';
      }
    }
  }

  function init(opts) {
    onStateChangeCb = opts && typeof opts.onChange === 'function' ? opts.onChange : null;
    ensureLeaderLogEl();
    if (window.api && typeof window.api.onRestartRecovery === 'function') {
      window.api.onRestartRecovery((payload) => {
        if (payload && payload.bySpace) applyRestartRecoveryBySpace(payload.bySpace);
      });
    }
    if (window.api && typeof window.api.onLeaderEvent === 'function') {
      window.api.onLeaderEvent((ev) => {
        if (ev?.type === 'draft-start' && pendingChat?.requestId === ev.requestId && pendingChat?.spaceId === ev.spaceId) {
          pendingChat.progress.planning = true;
          planSourceBySpace.set(ev.spaceId, pendingChat.sourceView);
          drawPendingChat();
        }
        if (ev?.type === 'leader_delta') {
          if (pendingChat?.requestId === ev.requestId && pendingChat?.spaceId === ev.spaceId &&
              (!ev.sessionId || ev.sessionId === getScope().sessionId)) {
            const progress = pendingChat.progress;
            if (ev.reasoning) progress.reasoning += ev.delta;
            else {
              progress.thoughtMs ??= Date.now() - progress.started;
              progress.text += ev.delta;
            }
            drawPendingChat();
          }
          return;
        }
        if (ev?.type === 'session-reset' && ev.spaceId === getScope().spaceId && leaderState?.project?.pendingDraftingCard) {
          expiredDraftingCardsBySpace.set(ev.spaceId, leaderState.project.pendingDraftingCard);
        }
        // S7F P1-2：优先消费主进程唯一适配层生成的 __c4Events，零重复逻辑
        if (ev && Array.isArray(ev.__c4Events) && ev.__c4Events.length) {
          ev.__c4Events.forEach((c4Ev) => pushGroupEvent(c4Ev));
        } else {
          const mapped = mapRawLeaderEventToStructured(ev);
          if (mapped) pushGroupEvent(mapped);
        }
        if (ev && ev.spaceId && ev.spaceId !== safe(() => currentSpaceId)) return;
        loadLeaderState();
      });
    }
    if (window.api && typeof window.api.onProjectMemberEvent === 'function') {
      window.api.onProjectMemberEvent((ev) => {
        const mapped = mapRawLeaderEventToStructured(ev);
        if (mapped) pushGroupEvent(mapped);
      });
    }
    loadRestartRecovery();
    loadLeaderState();
  }

  root.UiLeaderInline = {
    init,
    loadLeaderState,
    loadRestartRecovery,
    applyRestartRecoveryBySpace,
    sendToLeader,
    stopLeader,
    undoLastRound,
    pushGroupEvent,
    getGroupBubbles: (spId) => (groupEventBubblesBySpace.get(spId || safe(() => currentSpaceId) || 'casual') || []).slice(),
    getSummary,
    renderLeaderFeeds,
    makeLogoAvatar,
    nameOf,
  };
})(typeof window !== 'undefined' ? window : globalThis);
