'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { runLines, planFeatureLines, captureChanges, applyChanges } = require('./feature-lines');
const { ensureSandboxAppDataLayout, copyAcceptedBaselineToSandbox, publishFrozenToBinding, buildUnifiedDiffFromFrozen } = require('../workers/qoder-writer');
const { freezeCandidateToStaging, cleanupReadOnlyStagingDir } = require('../workers/sandbox/launcher');
const { evaluateCandidate } = require('./candidate-gate');
const { createSnapshot, verifyWorkingTreeMatchesSnapshot } = require('./snapshot');
const { computeTestConfigFingerprint, diffTestConfigFingerprint } = require('./test-runner');
const { initialWriterBudget } = require('./writer-resume');
const { isDocumentPath, retainReviewDocuments, restoreReviewDocument } = require('./document-delivery');

function requireOk(result) {
  if (!result?.ok) throw Error(result?.detail || result?.error || result?.code || '操作失败');
  return result;
}
function bindCopy(binding, dir) {
  const realPath = fs.realpathSync(dir);
  const { dev, ino } = fs.statSync(realPath);
  return { ...binding, realPath, dev, ino, isGitRepo: false, gitDir: null };
}

async function executeFeaturePlan({ run, backupBaseDir, write, review, ask, test, secrets = [], onUpdate, onFinished, alive, writerResumes, onTaskFinished, now = Date.now }) {
  const layout = ensureSandboxAppDataLayout(path.join(backupBaseDir, 'features-' + crypto.randomUUID()));
  const base = path.join(layout.baselinesRoot, 'project');
  const seed = path.join(layout.copiesRoot, 'seed');
  const tasks = new Map(run.initialRoundPlan.tasks.map(t => [t.id, { ...t, status: 'pending', attempts: 0 }]));
  const changes = new Map();
  const summaries = new Map();
  const evidence = run.featureEvidence = { peakWriters: 0, reviews: [], merges: [], repairs: [], calls: [] };
  const check = () => { if (!alive()) throw Error('项目已停止'); };
  const failedLine = new AbortController();
  const pauseSignal = run.signal ? AbortSignal.any([run.signal, failedLine.signal]) : failedLine.signal;
  const approval = async spec => {
    check();
    const decision = await ask(spec);
    check();
    if (decision.decision !== 'approve') throw Error('用户未批准 ' + spec.detail);
  };
  let active = 0;
  async function attempt(task, dir, feedback) {
    check();
    const backup = path.join(layout.baselinesRoot, crypto.randomUUID());
    fs.cpSync(dir, backup, { recursive: true });
    task.writerBudget ??= initialWriterBudget(task, run);
    const binding = bindCopy(run.binding, dir);
    const restored = task.attempts === 0 && run.reviewSource
      ? task.writeScope.filter(file => run.reviewSource.files.includes(file) && isDocumentPath(run.documentSpec, file)
        && restoreReviewDocument(backupBaseDir, run.reviewSource.runId, binding, file))
      : [];
    const assignment = restored.length ? { ...task, instruction: task.instruction +
      '\n已恢复上次待评审文件：' + restored.join('、') + '。先检查已有文件，只改还不满足要求的地方。' } : task;
    const upstream = task.dependsOn.map(id => summaries.get(id)).filter(Boolean);
    active++;
    evidence.peakWriters = Math.max(evidence.peakWriters, active);
    try {
      let checkpoint = null;
      let result;
      do {
        check();
        task.status = 'running';
        task.attempts++;
        delete task.resumable;
        delete task.resume;
        delete task.errorCode;
        onUpdate();
        result = await write(assignment, binding, feedback, upstream, checkpoint);
        task.activeWriterId = result?.activeProviderId || task.providerId;
        task.activeWriterModel = result?.activeModel || task.model;
        check();
        if (!result?.resumable || !result.resume || !writerResumes) break;
        task.status = 'failed';
        task.errorCode = result.code || result.error;
        task.writerBudget.limitFen ??= task.writerBudget.spentFen;
        task.budgetYuan ??= task.writerBudget.limitFen / 100;
        task.resume = { ...result.resume, runId: run.runId, taskId: task.id, attempts: task.attempts,
          spent: { ...result.resume.spent, yuan: task.writerBudget.spentFen / 100 } };
        task.resumable = true;
        checkpoint = { resume: task.resume, providerId: task.activeWriterId, model: task.activeWriterModel };
        await writerResumes.wait(task, pauseSignal, onUpdate);
      } while (true);
      requireOk(result);
      check();
      const edits = captureChanges(backup, dir, task.writeScope, run.documentSpec ? { publishOnly: task.writeScope } : undefined);
      summaries.set(task.id, { taskId: task.id, summary: (result.text || result.summary || '').slice(0, 2000) });
      task.status = 'succeeded';
      task.writerFamily = result.family;
      task.actualModel = result.observedModel;
      onTaskFinished?.(task, edits);
      return edits;
    } catch (error) {
      delete task.resumable;
      delete task.resume;
      task.status = 'failed';
      task.failureReason = require('../providers/chat-completions').sanitizeErrorDetail(error.message);
      throw error;
    } finally { active--; onUpdate(); }
  }
  try {
    run.round = 1;
    const initial = requireOk(createSnapshot(run.binding, { backupBaseDir, runId: run.runId, round: 1, tag: 'feature-start' })).snapshot;
    requireOk(copyAcceptedBaselineToSandbox({ binding: run.binding, baselineDir: base, copyDir: seed }));
    const schedule = run.featurePlan;
    const auditLines = dir => {
      const current = planFeatureLines([...tasks.values()], run.initialTopoOrder, dir, schedule.tier);
      for (const line of current.lines) {
        if (!schedule.lines.some(approved => line.taskIds.every(id => approved.taskIds.includes(id)))) {
          throw Error('文件调用关系已改变，需要负责人重新分线。');
        }
      }
    };
    auditLines(seed);
    const firstRecord = { round: 1, status: 'executing', tasks: [...tasks.values()], snapshot: initial };
    run.rounds.push(firstRecord);
    await runLines(schedule.lines, schedule.limit, async (line, failed) => {
      const dir = path.join(layout.copiesRoot, line.id);
      fs.cpSync(seed, dir, { recursive: true });
      for (const id of line.taskIds) {
        if (failed()) return;
        changes.set(id, await attempt(tasks.get(id), dir));
      }
    }, () => failedLine.abort());
    for (const id of run.initialTopoOrder) applyChanges(seed, changes.get(id));
    auditLines(seed);
    requireOk(verifyWorkingTreeMatchesSnapshot(run.binding, initial));
    const changedLines = new Set();
    for (const [index, feature] of schedule.features.entries()) {
      check();
      const featureTasks = feature.taskIds.map(id => tasks.get(id));
      const baseline = path.join(layout.baselinesRoot, 'feature-' + index);
      const candidate = path.join(layout.copiesRoot, 'feature-' + index);
      const snapshot = requireOk(createSnapshot(run.binding, { backupBaseDir, runId: run.runId, round: 1, tag: 'feature-' + index })).snapshot;
      requireOk(copyAcceptedBaselineToSandbox({ binding: run.binding, baselineDir: baseline, copyDir: candidate }));
      const rd = index === 0 ? firstRecord : { round: 1, status: 'executing' };
      if (index > 0) run.rounds.push(rd);
      Object.assign(rd, { feature: feature.name, tasks: featureTasks, snapshot });
      for (const task of featureTasks) {
        const owner = schedule.lines.find(line => line.taskIds.includes(task.id));
        if (changedLines.has(owner.id)) await attempt(task, candidate);
        else applyChanges(candidate, changes.get(task.id));
      }
      async function inspect() {
        check();
        const frozen = freezeCandidateToStaging({ ...layout, sourceDir: candidate, realHome: fs.realpathSync(os.homedir()), runId: crypto.randomUUID() });
        const gate = await evaluateCandidate({ baselineDir: baseline, candidateDir: frozen.stagingDir, runTests: false, secrets });
        if (!gate.releaseAllowed) throw Error((gate.reasons || []).map(item => item.detail || item.code).join('、') || '候选文件未通过发布检查');
        const frozenBinding = bindCopy(run.binding, frozen.stagingDir);
        if (!run.documentSpec) {
          const fp = requireOk(computeTestConfigFingerprint(frozenBinding, run.parsedTestSteps));
          const delta = diffTestConfigFingerprint(run.testConfigFingerprint, fp);
          if (delta.changed) {
            await approval({ type: 'test_command_change', detail: '确认功能测试配置变更', diffs: delta.diffs, newCommand: run.testCommand });
            run.testConfigFingerprint = fp;
          }
        }
        const files = [...new Set(featureTasks.flatMap(task => task.writeScope))];
        const outcome = await test(frozenBinding, files);
        if (!outcome?.ran || !Number.isInteger(outcome.exitCode) || outcome.treeChangedDuringTest) {
          throw Error('功能测试未通过，退出码 ' + (outcome?.exitCode ?? '未运行'));
        }
        rd.testResult = outcome;
        rd.diff = buildUnifiedDiffFromFrozen({ baselineDir: baseline, frozenDir: frozen.stagingDir, diff: gate.diff, snapshotId: snapshot.snapshotId });
        return { frozen, gate };
      }
      let checked = await inspect();
      const acceptance = run.acceptance.filter(a => featureTasks.some(t => t.acceptanceIds.includes(a.id)));
      let verdict;
      try {
        verdict = await review({ feature, tasks: featureTasks, acceptance, diff: rd.diff, test: rd.testResult });
      } catch (error) {
        if (error.code === 'REVIEW_AUTH' && run.documentSpec && rd.testResult.passed && alive()) {
          const files = rd.diff.files.filter(file => file.status !== 'deleted' && isDocumentPath(run.documentSpec, file.path))
            .map(file => file.path);
          run.pendingReviewFiles = retainReviewDocuments(backupBaseDir, run.runId, bindCopy(run.binding, checked.frozen.stagingDir), files);
        }
        throw error;
      }
      check();
      evidence.reviews.push({ feature: feature.name, treeHash: checked.frozen.treeHash, model: verdict.reviewerModel, findings: verdict.findings });
      rd.reviewResult = verdict;
      const findings = verdict.findings;
      if (findings.length) {
        for (const task of featureTasks) {
          const mine = findings.filter(f => f.taskId === task.id);
          if (!mine.length) continue;
          const repaired = await attempt(task, candidate, mine);
          if (mine.some(f => !repaired.some(change => change.path === f.path))) throw Error('原线修复未改到审查指出的文件');
          changedLines.add(schedule.lines.find(line => line.taskIds.includes(task.id)).id);
          evidence.repairs.push({ feature: feature.name, taskId: task.id, paths: repaired.map(p => p.path) });
        }
        auditLines(candidate);
        checked = await inspect();
      }
      const { frozen, gate } = checked;
      if (rd.testResult.exitCode !== 0 || !rd.testResult.passed ||
        (rd.testResult.steps || []).some(step => /^(?:#|ℹ) (?:tests|pass) 0\s*$/m.test(step.rawStdout || step.stdout || ''))) {
        const reason = run.documentSpec && rd.testResult.steps.find(step => step.exitCode !== 0)?.stderr;
        const error = Error(reason || '功能测试未通过或没有实际用例，退出码 ' + rd.testResult.exitCode);
        if (reason) error.userFacing = reason;
        throw error;
      }
      if (!rd.diff.files.length) throw Error(feature.name + ' 没有可合并的文件改动');
      const expiresAt = now() + 10 * 60 * 1000;
      const detail = [feature.name + ' 合并申请', ...rd.diff.files.map(file => file.status + ' ' + file.path),
        '功能测试退出码 0。' + (findings.length ? '原线已修改并重新跑测，以下为首次审查问题：' + findings.map(f => f.severity + ' ' + f.detail).join('、') : '异厂审查通过。'),
        ...(gate.confirmationCard?.lines || [])].join('\n');
      await approval({ type: 'candidate_gate_approval', detail, expiresAt, candidateTreeHash: frozen.treeHash,
        files: rd.diff.files.map(file => file.path),
        baselineTreeHash: snapshot.treeHash, deletedFiles: gate.deletedFiles, sensitiveOperations: gate.sensitiveOperations,
        movedFiles: gate.movedFiles, confirmationCard: gate.confirmationCard, dependencyChanges: gate.dependencyChanges,
        executableConfigFiles: gate.executableConfigFiles });
      const ownerApproval = { approved: true, expiresAt, baselineTreeHash: snapshot.treeHash, candidateTreeHash: frozen.treeHash,
        approvedDeletes: (gate.sensitiveOperations || []).filter(op => op.type === 'delete'), approvedMoves: gate.movedFiles || [] };
      requireOk(publishFrozenToBinding({ binding: run.binding, baselineSnapshot: snapshot, frozen, gateResult: gate, ownerApproval, requireSensitiveApproval: true, now }));
      rd.gateResult = { published: true, ownerApproved: true, status: gate.status };
      rd.status = 'passed';
      evidence.merges.push({ feature: feature.name, treeHash: frozen.treeHash, files: rd.diff.files.map(f => f.path), exitCode: rd.testResult.exitCode });
      onUpdate();
    }
    evidence.spend = run.autonomyBudgetLedger?.getSnapshot().spendTotalsByUnit;
    return evidence;
  } finally {
    try { onFinished?.([...tasks.values()]); }
    finally { cleanupReadOnlyStagingDir(layout.appDataRoot); }
  }
}

module.exports = { executeFeaturePlan };
