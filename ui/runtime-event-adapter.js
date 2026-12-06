'use strict';

/**
 * S7F / S8 唯一运行时事件适配层（ui/runtime-event-adapter.js）
 *
 * 将生产代码真实发出的 leader / project / plan / group / roundtable / quota 事件与快照，
 * 统一转换为：
 *   1. C4 群聊人话气泡的结构化事件（plan_proposed / task_started / test_result / review_result / merge_ready / merge_published / round_undone / roundtable_started）；
 *   2. 3D 办公室真实成员状态、圆桌状态、说话气泡与 HUD 额度/待办（office3dRuntime.store）；
 *   3. 悬浮 HUD 小条实时快照推送、派发纸飞机动画与 Toast 提醒（hudRuntime）。
 */

const c4Cards = (() => {
  try { return require('./c4-cards'); } catch (_) { return null; }
})();

const RATE_LIMIT_CODES = new Set(['RATE_LIMIT', 'QUOTA', 'OVERLOADED']);

function isReviewPassed(reviewResult) {
  if (!reviewResult || typeof reviewResult !== 'object') return false;
  if (!reviewResult.ok) return false;
  const v = String(reviewResult.verdict || '').trim().toLowerCase();
  if (!v) return true;
  return v === 'pass' || v === 'passed' || v === 'approve' || v === 'approved' || v === 'ok' || v === 'lgtm';
}

function summarizeBubbleText(c4Ev) {
  if (!c4Ev || !c4Cards || typeof c4Cards.summarizeEventToBubble !== 'function') return '';
  try {
    const b = c4Cards.summarizeEventToBubble(c4Ev);
    return b && b.text ? String(b.text).slice(0, 34) : '';
  } catch (_) {
    return '';
  }
}

function createRuntimeEventAdapter(deps = {}) {
  const getOfficeStore = typeof deps.getOfficeStore === 'function' ? deps.getOfficeStore : () => null;
  const getOfficeProject = deps.getOfficeProject;
  const getHudRuntime = typeof deps.getHudRuntime === 'function' ? deps.getHudRuntime : () => null;
  const getSettings = typeof deps.getSettings === 'function' ? deps.getSettings : () => ({});
  const getSpacesManager = typeof deps.getSpacesManager === 'function' ? deps.getSpacesManager : () => null;
  const getQuotaSnapshot = typeof deps.getQuotaSnapshot === 'function' ? deps.getQuotaSnapshot : () => null;
  const onC4Events = typeof deps.onC4Events === 'function' ? deps.onC4Events : null;

  // 去重游标（同一 run/round/task 状态快照反复推送时，不重复刷屏气泡与派活动画）
  const seenKeys = new Set();
  const activeWorkersBySpace = new Map(); // spaceId -> Set<memberId>
  let lastQuotaDto = null;

  function markOnce(key) {
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    if (seenKeys.size > 4000) {
      const iter = seenKeys.values();
      for (let i = 0; i < 500; i++) {
        const v = iter.next();
        if (v.done) break;
        seenKeys.delete(v.value);
      }
    }
    return true;
  }

  function recordActiveWorker(spaceId, memberId) {
    if (!spaceId || !memberId) return;
    let set = activeWorkersBySpace.get(spaceId);
    if (!set) {
      set = new Set();
      activeWorkersBySpace.set(spaceId, set);
    }
    set.add(memberId);
  }

  function collectPendingApprovalsForOffice() {
    const sm = getSpacesManager();
    if (!sm || typeof sm.listSpaces !== 'function') return [];
    const listRes = sm.listSpaces();
    const spaces = (listRes && Array.isArray(listRes.spaces) ? listRes.spaces : []).filter((s) => !s.isArchived && !s.isCasual);
    const out = [];
    for (const sp of spaces) {
      const rt = sm.getRuntime(sp.spaceId);
      const st = rt && rt.leader && typeof rt.leader.getState === 'function' ? rt.leader.getState() : null;
      const proj = st && st.project ? st.project : null;
      const act = (proj && proj.activeRun && proj.activeRun.pendingAction) || (proj && proj.pendingAction) || null;
      if (act && !act.resolved) {
        out.push({
          id: act.id || `${sp.spaceId}-action`,
          title: act.type === 'candidate_gate_approval'
            ? `${sp.name || '项目'} 合并确认`
            : (act.title || `${sp.name || '项目'} 待确认`),
          statusText: '待确认 ›',
          subtitle: act.detail ? String(act.detail).slice(0, 48) : '等你确认继续',
          time: '',
        });
      } else if (proj && proj.draft && !proj.draft.dispatched) {
        out.push({
          id: proj.draft.planId || `${sp.spaceId}-draft`,
          title: `${sp.name || '项目'} 计划 R${proj.draft.revision || 1}`,
          statusText: '待批准 ›',
          subtitle: '计划已就绪',
          time: '',
        });
      }
    }
    return out;
  }

  function buildOfficeQuotas(dto) {
    if (dto && dto.providers) {
      lastQuotaDto = dto;
    }
    const liveSnap = getQuotaSnapshot();
    const baseProviders = (liveSnap && liveSnap.providers) || {};
    const cachedProviders = (lastQuotaDto && lastQuotaDto.providers) || {};
    const incomingProviders = (dto && dto.providers) || {};
    const p = { ...baseProviders, ...cachedProviders, ...incomingProviders };
    const quotas = [];
    const codex = p.openai || p.codex;
    if (codex && typeof codex.fiveHourRemainingPct === 'number') {
      quotas.push({ label: 'Codex 额度', value: `${codex.fiveHourRemainingPct}%`, unit: '5h', percent: codex.fiveHourRemainingPct });
    } else {
      quotas.push({ label: 'Codex 额度', value: '暂无数据', unit: '', percent: 0 });
    }
    const ds = p.deepseek;
    if (ds && (typeof ds.balanceCny === 'number' || ds.balanceText)) {
      quotas.push({
        label: 'DeepSeek 余额',
        value: ds.balanceText || `¥${ds.balanceCny.toFixed(2)}`,
        unit: '',
        percent: 60,
      });
    } else {
      quotas.push({ label: 'DeepSeek 余额', value: '暂无数据', unit: '', percent: 0 });
    }
    return quotas;
  }

  function syncOfficeHud(quotaDto) {
    const office = getOfficeStore();
    if (!office || typeof office.updateHud !== 'function') return;
    office.updateHud({
      quotas: buildOfficeQuotas(quotaDto),
      pendingApprovals: collectPendingApprovalsForOffice(),
    });
  }

  function pushHudRefresh() {
    const hud = getHudRuntime();
    if (hud && typeof hud.pushUpdate === 'function') {
      hud.pushUpdate();
    }
  }

  function syncOfficeProject(spaceId, select = false) {
    const office = getOfficeStore();
    const project = getOfficeProject?.(spaceId);
    if (!office || !project) return null;
    office.setProject(project, select);
    return project;
  }

  function officeForSpace(spaceId) {
    const office = getOfficeStore();
    if (!office || !getOfficeProject) return office;
    return {
      applyMemberEvent: event => office.applyMemberEvent(event, spaceId),
      applyRoundtableEvent: event => office.applyRoundtableEvent(event, spaceId),
    };
  }

  function setDraftActivity(office, project) {
    if (!office || !project?.leaderId) return;
    const activity = project.draftActivity;
    office.applyMemberEvent({
      memberId: project.leaderId,
      status: activity === 'planning' ? 'drafting' : activity === 'pending' ? 'reviewing' : 'idle',
      taskText: activity === 'planning' ? '正在出计划' : activity === 'pending' ? '计划待批' : '空闲',
      bubble: '',
    });
  }

  function emitHudPlane(spaceId, fromId, toId) {
    const settings = getSettings() || {};
    if (settings.planeAnimation === false) return;
    const hud = getHudRuntime();
    if (!hud || typeof hud.emitDispatchAnim !== 'function') return;
    if (!spaceId || !fromId || !toId || fromId === toId) return;
    hud.emitDispatchAnim(`${spaceId}-${fromId}`, `${spaceId}-${toId}`);
  }

  function emitHudToast(who, say, ok) {
    const hud = getHudRuntime();
    if (!hud || typeof hud.emitToast !== 'function') return;
    hud.emitToast({ who: who || 'my-agent', say: say || '', ok: ok || '' });
  }

  function handleLeaderEvent(ev) {
    if (!ev || typeof ev !== 'object') return [];
    const type = String(ev.type || '').trim();
    const spaceId = ev.spaceId || 'casual';
    const office = officeForSpace(spaceId);
    const c4Events = [];

    if (type === 'draft-start' || type === 'draft-end') {
      setDraftActivity(office, syncOfficeProject(spaceId));
    }
    if (['draft-ready', 'project-draft-ready', 'plan-update', 'project-update'].includes(type)) {
      syncOfficeProject(spaceId);
    }

    const emitC4 = (obj) => {
      const full = { spaceId, ts: Date.now(), ...obj };
      c4Events.push(full);
      return full;
    };

    // 1) 圆桌事件（A2 标准协议与兼容事件名）
    if (type.startsWith('roundtable:') || type === 'roundtable_started') {
      if (office && typeof office.applyRoundtableEvent === 'function') {
        office.applyRoundtableEvent(type === 'roundtable_started' ? { ...ev, type: 'roundtable:start' } : ev);
      }
      if (!ev.standalone && (type === 'roundtable:start' || type === 'roundtable_started')) {
        const key = `rt-start:${spaceId}:${ev.roundtableId || ev.id || ev.topic || 'default'}`;
        if (markOnce(key)) {
          emitC4({
            type: 'roundtable_started',
            actorId: ev.actorId || 'leader',
            role: '项目经理',
            topic: ev.topic || '',
          });
          emitHudToast('项目经理', `开启圆桌讨论${ev.topic ? `：${String(ev.topic).slice(0, 26)}` : ''}`, '圆桌中');
        }
      }
      syncOfficeHud();
      pushHudRefresh();
      if (onC4Events && c4Events.length) onC4Events(c4Events, ev);
      return c4Events;
    }

    // 2) 计划草案就绪（真实事件：draft-ready / project-draft-ready）
    if (type === 'draft-ready' || type === 'project-draft-ready') {
      if (Object.hasOwn(ev, 'draft') && !ev.draft) {
        setDraftActivity(office, syncOfficeProject(spaceId));
        syncOfficeHud();
        pushHudRefresh();
        return c4Events;
      }
      const draft = ev.draft || {};
      const leaderId = ev.providerId || (ev.leaderRuntime && ev.leaderRuntime.providerId)
        || (draft.leaderRuntime && draft.leaderRuntime.providerId)
        || (getOfficeProject ? 'leader' : 'openai');
      const tasks = (draft.plan && Array.isArray(draft.plan.tasks))
        ? draft.plan.tasks
        : (Array.isArray(draft.tasks) ? draft.tasks : []);
      const planKey = `draft:${spaceId}:${draft.planId || 'none'}:r${draft.revision || 1}`;
      if (markOnce(planKey)) {
        const c4 = emitC4({
          type: 'plan_proposed',
          actorId: leaderId,
          role: '项目经理',
          taskCount: tasks.length,
          title: (draft.plan && draft.plan.title) || draft.goal || '',
        });
        if (office) {
          office.applyMemberEvent({
            memberId: leaderId,
            status: 'reviewing',
            taskText: '计划待批',
            bubble: summarizeBubbleText(c4) || '计划好了，等你批准',
          });
        }
        emitHudToast(c4Cards ? c4Cards.labelOf(leaderId) : '项目经理', `计划 R${draft.revision || 1} 已出（${tasks.length} 个任务）`, '待你批准');
      }
      syncOfficeHud();
      pushHudRefresh();
      if (onC4Events && c4Events.length) onC4Events(c4Events, ev);
      return c4Events;
    }

    // 3) 普通计划运行快照（真实事件：plan-update）
    if (type === 'plan-update' && ev.planRun) {
      const run = ev.planRun;
      const leaderId = (run.leaderRuntime && run.leaderRuntime.providerId) || 'openai';
      const tasks = Array.isArray(run.tasks) ? run.tasks : [];

      for (const t of tasks) {
        if (!t || !t.providerId) continue;
        const tId = t.id || t.title || t.providerId;
        if (t.status === 'running') {
          recordActiveWorker(spaceId, t.providerId);
          if (markOnce(`plan-task-start:${run.runId}:${tId}:a${t.attempts || 1}`)) {
            const c4 = emitC4({
              type: 'task_started',
              actorId: t.providerId,
              role: '工程师',
              taskTitle: t.title || t.id,
            });
            if (office) {
              office.applyMemberEvent({
                memberId: t.providerId,
                status: 'writing',
                taskText: t.title || '写代码中',
                bubble: summarizeBubbleText(c4),
              });
            }
            emitHudPlane(spaceId, leaderId, t.providerId);
          }
        } else if (t.status === 'failed' && RATE_LIMIT_CODES.has(String(t.errorCode || '').toUpperCase())) {
          if (office) {
            office.applyMemberEvent({
              memberId: t.providerId,
              status: 'resting',
              taskText: '限流休息',
              bubble: '触发限流，稍后继续',
            });
          }
        } else if (t.status === 'completed' || t.status === 'succeeded' || t.status === 'cancelled' || t.status === 'failed') {
          if (office) {
            office.applyMemberEvent({
              memberId: t.providerId,
              status: 'idle',
              taskText: '空闲',
              bubble: '',
            });
          }
        }
      }

      if (run.review && run.review.summary && markOnce(`plan-review:${run.runId}`)) {
        const revPassed = run.review.passed !== false && !run.review.needsRework;
        const c4 = emitC4({
          type: 'review_result',
          actorId: run.review.reviewerProviderId || leaderId,
          role: '评审专家',
          passed: revPassed,
          summary: run.review.summary,
        });
        if (office) {
          office.applyMemberEvent({
            memberId: run.review.reviewerProviderId || leaderId,
            status: 'reviewing',
            taskText: revPassed ? '评审通过' : '评审发现问题',
            bubble: summarizeBubbleText(c4),
          });
        }
      }

      syncOfficeHud();
      pushHudRefresh();
      if (onC4Events && c4Events.length) onC4Events(c4Events, ev);
      return c4Events;
    }

    // 4) 项目模式运行快照（真实事件：project-update）
    if (type === 'project-update' && ev.projectRun) {
      const run = ev.projectRun;
      const leaderId = (run.roundLeader && run.roundLeader.providerId) || 'openai';
      const rounds = Array.isArray(run.rounds) ? run.rounds : [];
      const latestRound = rounds.length ? rounds[rounds.length - 1] : null;
      const roundNo = (latestRound && latestRound.round) || run.round || 1;

      if (latestRound) {
        const tasks = Array.isArray(latestRound.tasks) ? latestRound.tasks : [];
        for (const t of tasks) {
          if (!t || !t.providerId) continue;
          const tId = t.id || t.title || t.providerId;
          if (t.status === 'running') {
            recordActiveWorker(spaceId, t.providerId);
            if (markOnce(`proj-task-start:${run.runId}:r${roundNo}:${tId}:a${t.attempts || 1}`)) {
              const c4 = emitC4({
                type: 'task_started',
                actorId: t.providerId,
                role: '工程师',
                taskTitle: t.title || t.id,
              });
              if (office) {
                office.applyMemberEvent({
                  memberId: t.providerId,
                  status: 'writing',
                  taskText: t.title || '写代码中',
                  bubble: summarizeBubbleText(c4),
                });
              }
              emitHudPlane(spaceId, leaderId, t.providerId);
            }
          } else if (RATE_LIMIT_CODES.has(String(t.errorCode || '').toUpperCase())) {
            if (office) {
              office.applyMemberEvent({
                memberId: t.providerId,
                status: 'resting',
                taskText: '限流休息',
                bubble: '额度或频次受限，休息中',
              });
            }
          } else if (t.status === 'completed' || t.status === 'succeeded') {
            if (office && run.phase !== 'writing') {
              office.applyMemberEvent({
                memberId: t.providerId,
                status: 'idle',
                taskText: '空闲',
                bubble: '',
              });
            }
          }
        }

        // X1：写手撞上限/打转停 → 「可续跑」卡（W1 ④：任务带 resumable:true + resume；打转停没有 resume 时只给人话说明）
        for (const t of tasks) {
          if (!t || !t.providerId || t.status !== 'failed') continue;
          const resumeState = t.resume && typeof t.resume === 'object' ? t.resume : null;
          const stopCode = String(t.errorCode || (resumeState && resumeState.stopCode) || '').toUpperCase();
          const isSpin = stopCode === 'WRITER_SPIN_DETECTED';
          if (!(t.resumable && resumeState) && !isSpin) continue;
          const tId = t.id || t.title || t.providerId;
          const attemptNo = (resumeState && resumeState.attempts) || t.attempts || 1;
          if (!markOnce(`proj-resumable:${run.runId}:r${roundNo}:${tId}:a${attemptNo}`)) continue;
          recordActiveWorker(spaceId, t.providerId);
          const c4 = emitC4({
            type: 'writer_resumable',
            actorId: t.providerId,
            role: '工程师',
            runId: run.runId,
            taskId: t.id || null,
            taskTitle: t.title || t.id || '',
            stopCode,
            stopDetail: t.detail || t.errorDetail || t.failDetail || (resumeState && resumeState.stopDetail) || latestRound.conclusion || '',
            resumable: Boolean(t.resumable && resumeState),
            resume: resumeState,
            budgetYuan: t.budgetYuan != null ? t.budgetYuan : (run.taskBudgetYuan != null ? run.taskBudgetYuan : null),
          });
          if (office) {
            office.applyMemberEvent({
              memberId: t.providerId,
              status: 'resting',
              taskText: isSpin ? '原地打转，已停下' : '撞上限，已停下',
              bubble: summarizeBubbleText(c4),
            });
          }
          emitHudToast('工程师', isSpin ? '工程师原地打转，已停下' : '工程师撞到上限，等你定要不要接着做', '待确认');
        }

        // 阶段驱动 3D 办公室：testing / reviewing
        if (run.phase === 'testing' && office) {
          const testerId = (tasks[0] && tasks[0].providerId) || 'deepseek';
          recordActiveWorker(spaceId, testerId);
          office.applyMemberEvent({
            memberId: testerId,
            status: 'testing',
            taskText: '跑测试中',
            bubble: '正在运行程序测试…',
          });
        }

        // 测试结果 → C4 test_result + 3D 办公室
        if (latestRound.testResult && latestRound.testResult.ran && !latestRound.testResult.invalidated) {
          const tr = latestRound.testResult;
          const tKey = `proj-test:${run.runId}:r${roundNo}:${tr.passed ? 'p' : 'f'}:${tr.exitCode}`;
          if (markOnce(tKey)) {
            const actorId = (tasks[0] && tasks[0].providerId) || 'deepseek';
            const c4 = emitC4({
              type: 'test_result',
              actorId,
              role: '测试工程师',
              passed: Boolean(tr.passed),
              summary: tr.passed ? '' : `退出码 ${tr.exitCode}`,
            });
            if (office) {
              office.applyMemberEvent({
                memberId: actorId,
                status: tr.passed ? 'testing' : 'writing',
                taskText: tr.passed ? '测试通过' : '测试未过',
                bubble: summarizeBubbleText(c4),
              });
            }
          }
        }

        // 异厂独立复核结果 → C4 review_result + 3D 办公室
        if (latestRound.reviewResult && !latestRound.reviewResult.invalidated) {
          const rr = latestRound.reviewResult;
          const revPassed = isReviewPassed(rr);
          const revActor = rr.reviewerProviderId || 'zhipu';
          const rKey = `proj-review:${run.runId}:r${roundNo}:${revPassed ? 'p' : 'f'}:${revActor}`;
          if (markOnce(rKey)) {
            recordActiveWorker(spaceId, revActor);
            const c4 = emitC4({
              type: 'review_result',
              actorId: revActor,
              role: '评审专家',
              passed: revPassed,
              issueCount: Array.isArray(rr.unmetAcceptanceIds) && rr.unmetAcceptanceIds.length ? rr.unmetAcceptanceIds.length : (revPassed ? 0 : 1),
              summary: rr.summary || '',
            });
            if (office) {
              office.applyMemberEvent({
                memberId: revActor,
                status: 'reviewing',
                taskText: revPassed ? '评审通过' : '退回修改',
                bubble: summarizeBubbleText(c4),
              });
            }
          }
        }

        // 合并已发布 → C4 merge_published
        if (latestRound.gateResult && latestRound.gateResult.published) {
          const pubKey = `proj-pub:${run.runId}:r${roundNo}`;
          if (markOnce(pubKey)) {
            const c4 = emitC4({
              type: 'merge_published',
              actorId: leaderId,
              role: '项目经理',
            });
            if (office) {
              office.applyMemberEvent({
                memberId: leaderId,
                status: 'idle',
                taskText: '空闲',
                bubble: summarizeBubbleText(c4),
              });
            }
            emitHudToast('项目经理', '本轮改动已合并进项目目录', '已合并');
          }
        }

        // 撤销上一轮 → C4 round_undone
        if (latestRound.undone) {
          const undoKey = `proj-undo:${run.runId}:r${roundNo}`;
          if (markOnce(undoKey)) {
            emitC4({
              type: 'round_undone',
              actorId: leaderId,
              role: '项目经理',
            });
            emitHudToast('项目经理', '已撤回上一轮改动', '已撤销');
          }
        }
      }

      // 待老板确认操作（含 candidate_gate_approval）→ C4 merge_ready + 3D 办公室 + HUD Toast
      if (run.pendingAction && !run.pendingAction.resolved) {
        const pa = run.pendingAction;
        const paKey = `proj-pa:${run.runId}:${pa.id || pa.type}:r${roundNo}`;
        if (markOnce(paKey)) {
          const filesChanged = (latestRound && Array.isArray(latestRound.changedFiles) ? latestRound.changedFiles.length : 0)
            || (Array.isArray(pa.deletedFiles) ? pa.deletedFiles.length : 0)
            + (Array.isArray(pa.movedFiles) ? pa.movedFiles.length : 0)
            + (Array.isArray(pa.executableConfigFiles) ? pa.executableConfigFiles.length : 0);
          if (pa.type === 'candidate_gate_approval') {
            const c4 = emitC4({
              type: 'merge_ready',
              actorId: leaderId,
              role: '项目经理',
              filesChanged,
            });
            if (office) {
              office.applyMemberEvent({
                memberId: leaderId,
                status: 'reviewing',
                taskText: '待批准合并',
                bubble: summarizeBubbleText(c4),
              });
            }
          }
          emitHudToast('项目经理', pa.detail ? String(pa.detail).slice(0, 36) : '有待确认操作，等你确认', '待确认');
        }
      }

      // 项目运行结束 → 复位空闲
      if (['completed', 'failed', 'cancelled'].includes(run.status)) {
        const endKey = `proj-end:${run.runId}:${run.status}`;
        if (markOnce(endKey)) {
          const workers = activeWorkersBySpace.get(spaceId);
          if (office && workers) {
            for (const wid of workers) {
              office.applyMemberEvent({ memberId: wid, status: 'idle', taskText: '空闲', bubble: '' });
            }
            workers.clear();
          }
          if (office) {
            office.applyMemberEvent({ memberId: leaderId, status: 'idle', taskText: '空闲', bubble: '' });
          }
          emitHudToast('项目经理', run.status === 'completed' ? '本轮项目任务已完成' : '本轮项目运行已结束', run.status === 'completed' ? '完成' : '已结束');
        }
      }

      syncOfficeHud();
      pushHudRefresh();
      if (onC4Events && c4Events.length) onC4Events(c4Events, ev);
      return c4Events;
    }

    // 5) 计划运行结束（真实事件：run-end）
    if (type === 'run-end') {
      const workers = activeWorkersBySpace.get(spaceId);
      if (office && workers) {
        for (const wid of workers) {
          office.applyMemberEvent({ memberId: wid, status: 'idle', taskText: '空闲', bubble: '' });
        }
        workers.clear();
      }
      if (office) {
        office.applyMemberEvent({ memberId: 'leader', status: 'idle', taskText: '空闲', bubble: '' });
      }
      if (markOnce(`run-end:${spaceId}:${ev.runId || ev.planId || 'none'}:${ev.status || ''}`)) {
        emitHudToast('项目经理', ev.status === 'completed' ? '计划已执行完成' : '计划已结束', ev.status === 'completed' ? '完成' : '已结束');
      }
      syncOfficeHud();
      pushHudRefresh();
      if (onC4Events && c4Events.length) onC4Events(c4Events, ev);
      return c4Events;
    }

    // 6) 透传已结构化的 C4 事件（兼容直接事件）
    if (['plan_proposed', 'task_started', 'test_result', 'review_result', 'merge_ready', 'merge_published', 'round_undone', 'writer_resumable', 'restart_recovery'].includes(type)) {
      emitC4(ev);
      if (onC4Events && c4Events.length) onC4Events(c4Events, ev);
      return c4Events;
    }

    return c4Events;
  }

  function handleGroupEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    const office = officeForSpace(ev.spaceId || 'casual');
    const msg = ev.message;
    if (office && (ev.type === 'message-add' || ev.type === 'message-update') && msg && msg.authorId) {
      if (msg.status === 'streaming') {
        office.applyMemberEvent({
          memberId: msg.authorId,
          status: 'writing',
          taskText: '发言中',
          bubble: '正在回复…',
        });
      } else if (msg.status === 'complete' || msg.status === 'failed' || msg.status === 'cancelled') {
        const isLimit = RATE_LIMIT_CODES.has(String(msg.errorCode || '').toUpperCase());
        office.applyMemberEvent({
          memberId: msg.authorId,
          status: isLimit ? 'resting' : 'idle',
          taskText: isLimit ? '限流休息' : '空闲',
          bubble: isLimit ? '触发限流，稍后继续' : '',
        });
      }
    }
    pushHudRefresh();
  }

  function handleQuotaUpdate(dto) {
    syncOfficeHud(dto);
    pushHudRefresh();
  }

  function handleSpaceChange() {
    const spaceId = getSpacesManager()?.getSelection?.()?.spaceId;
    if (spaceId) {
      const project = syncOfficeProject(spaceId, true);
      if (project?.draftActivity) setDraftActivity(officeForSpace(spaceId), project);
    }
    syncOfficeHud();
    pushHudRefresh();
  }

  return {
    handleLeaderEvent,
    handleGroupEvent,
    handleQuotaUpdate,
    handleSpaceChange,
    syncOfficeHud,
    pushHudRefresh,
    collectPendingApprovalsForOffice,
  };
}

module.exports = {
  createRuntimeEventAdapter,
  isReviewPassed,
};
