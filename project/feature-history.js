'use strict';

const { recordFromRunOutcome } = require('./member-history');

function recordFeatureHistory(store, run, tasks, spaceId, spendForCall) {
  if (!store) return;
  const { calls, merges } = run.featureEvidence;
  function record(row, memberCalls) {
    const spend = {};
    for (const call of memberCalls) {
      const amount = spendForCall(call.member, call.model || row.model, call);
      if (amount.amount == null) continue;
      spend[amount.unit] = (spend[amount.unit] || 0) + amount.amount;
    }
    recordFromRunOutcome(store, { ...row, spendTotalsByUnit: spend, runId: run.runId, spaceId });
  }
  for (const task of tasks) {
    if (!task.attempts) continue;
    const featureRound = run.rounds.find(r => r.feature === task.feature);
    const merged = merges.some(m => m.feature === task.feature);
    const outcome = merged ? 'pass' : task.status === 'failed' && !run.signal?.aborted ? 'fail'
      : featureRound?.testResult?.exitCode > 0 ? 'fail' : 'cancelled';
    const mine = calls.filter(c => c.role === 'writer' && c.taskId === task.id);
    const participants = Map.groupBy(mine, c => JSON.stringify([c.member, c.requestedModel]));
    if (!participants.size) participants.set(JSON.stringify([task.providerId, task.model]), []);
    for (const [key, callsForModel] of participants) {
      const [memberId, requested] = JSON.parse(key);
      const observed = callsForModel.findLast(c => c.model)?.model;
      record({ task, memberId, model: observed || requested, role: 'writer', outcome,
        rounds: task.attempts, error: task.failureReason, testPassed: featureRound?.testResult?.passed,
        reviewIssueCount: featureRound?.reviewResult?.findings?.filter(f => f.taskId === task.id).length }, callsForModel);
    }
  }
  for (const feature of run.featurePlan.features) {
    const mine = calls.filter(c => c.role === 'reviewer' && c.feature === feature.name);
    if (!mine.length) continue;
    const verdict = run.rounds.find(r => r.feature === feature.name)?.reviewResult;
    record({ feature: feature.name, memberId: mine[0].member, model: mine.at(-1).model || mine[0].requestedModel,
      role: 'reviewer', outcome: verdict?.ok ? 'pass' : run.signal?.aborted ? 'cancelled' : 'fail',
      rounds: mine.length, reviewIssueCount: verdict?.findings.length }, mine);
  }
}
module.exports = { recordFeatureHistory };
