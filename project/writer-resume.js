'use strict';

const { estimateCallCostBound, computeActualSpend } = require('./leader-budget');
const { estimateFenFromTokens } = require('../ipc/balance');
const { isDeepStrictEqual } = require('node:util');

// A checkpoint belongs to a live call frame holding its private copy and pre-write baseline.
// Keep one waiter per task so parallel lines can be resumed in either order.
function createWriterResumes() {
  const pending = new Map();

  function wait(task, signal, notify) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const finish = () => {
        pending.delete(task.id);
        signal.removeEventListener('abort', cancel);
      };
      const cancel = () => { finish(); reject(Error('项目已停止')); };
      pending.set(task.id, { task, accept() { finish(); resolve(); } });
      signal.addEventListener('abort', cancel, { once: true });
      try { notify?.(); } catch (error) { finish(); reject(error); }
    });
  }

  function resume({ taskId, resume, budgetYuan }) {
    const entry = pending.get(taskId);
    if (!entry || !isDeepStrictEqual(resume, entry.task.resume)) {
      return { ok: false, error: 'STALE_RESUME', detail: '这张续跑卡已失效，请查看项目主群的最新进度。' };
    }
    const task = entry.task;
    const amount = budgetYuan ?? 0;
    const fen = Math.round(amount * 100);
    if (amount !== task.budgetYuan || fen / 100 !== amount || fen < 0 ||
        !Number.isSafeInteger(task.writerBudget.limitFen + fen)) {
      return { ok: false, error: 'INVALID_RESUME_BUDGET', detail: '追加金额与这张续跑卡的预算不一致。' };
    }
    task.writerBudget.limitFen += fen;
    entry.accept();
    return { ok: true };
  }
  return { wait, resume };
}

function initialWriterBudget(task, run) {
  const card = run.approvedAutonomyCard;
  const grants = card?.paidGrants?.filter(g => g.provider === task.providerId && g.model === task.model &&
    g.purpose === 'work' && g.unit === 'cny_fen' && g.strength === (task.strength || 'default')) || [];
  // Older plans authorize a writer grant without dividing it between tasks.
  // Its shared balance continues to be enforced by the project ledger.
  const grant = grants.length ? Math.max(...grants.map(g => g.maxSpend)) : null;
  const limitFen = task.budgetYuan != null ? Math.round(task.budgetYuan * 100)
    : grant;
  return { limitFen, spentFen: 0 };
}

// Reserve before dispatch, including nested planning/subtask calls. The outer ledger
// independently enforces native-unit grants, remaining calls and review reserves.
async function invokeWriterCall({ budget, selection, pricingTable, invoke, send }) {
  const bound = estimateCallCostBound({ ...selection, pricingTable });
  if (!bound.ok) return bound;
  function asFen(nativeAmount, inputTokens, outputTokens) {
    if (!bound.paid) return 0;
    if (bound.unit === 'cny_fen') return nativeAmount;
    return Math.ceil(estimateFenFromTokens(selection.provider, inputTokens, outputTokens));
  }
  const held = asFen(bound.upperBoundAmount, bound.maxInputTokens, bound.maxOutputTokens);
  if (budget.limitFen != null && budget.spentFen + held > budget.limitFen) {
    return { ok: false, error: 'WRITER_TASK_BUDGET', detail: '本任务剩余预算不足以支付下一次请求。' };
  }
  budget.spentFen += held;
  let sent = false, result;
  try {
    result = await invoke(selection, () => { sent = true; return send(); });
    return result;
  } finally {
    if (!sent) budget.spentFen -= held;
    else {
      const usage = result?.usage || {};
      const actual = computeActualSpend({ provider: selection.provider, model: selection.model, pricingTable,
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
        reportedAmount: usage.reportedUnit === bound.unit ? usage.reportedAmount : null });
      // For a sent request without usable cost evidence keep the reservation.
      if (actual.amount != null && (bound.unit === 'cny_fen' || !bound.paid ||
          (Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens)))) {
        budget.spentFen += asFen(actual.amount, usage.inputTokens, usage.outputTokens) - held;
      }
    }
  }
}

module.exports = { createWriterResumes, initialWriterBudget, invokeWriterCall };
