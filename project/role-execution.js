'use strict';

/**
 * R11-I4：分工执行编排器（宿主侧）。
 *
 * 到 I3 为止，波次调度（planExecutionWaves）、冻结后新边复算（checkPostFreezeNewEdges）、
 * 冻结范围复验（verifyFrozenCandidateScope）、同树发布证据（verifyReleaseEvidence）都只是
 * 「能单独调用的函数」——没有一条路径把它们按真实顺序串起来，于是「同批互斥」和「派发前复验」
 * 在运行期从来没有真正跑过。本模块就是那条路径：
 *
 *   1) 派发闸门：真实写手启动前先让控制器复验「已批卡 ↔ 认领 ↔ 绑定 ↔ 模式」；
 *   2) 排波：planExecutionWaves 给出每波可并行任务（互斥任务天然不同波）；
 *   3) 跑波：每波并发启动写手，波内任一失败即整轮中止并交出失败明细；
 *   4) 波后冻结复算：同波多任务时跑 checkPostFreezeNewEdges，检出新边就废弃并行差异、
 *      要求差额卡（DELTA_APPROVAL_REQUIRED），绝不「先跑完再说」；
 *   5) 冻结范围：verifyFrozenCandidateScope 逐项比对冻结点与候选树；
 *   6) 发布证据：步数以宿主核定为准（hostExpectedSteps），证据自报的 totalSteps 只能被核对。
 *
 * 本模块不做 IO、不自己 spawn 进程：写手/测试员/冻结都靠注入，方便在单测里真的把并发跑起来。
 */

const {
  planExecutionWaves,
  checkPostFreezeNewEdges,
  verifyFrozenCandidateScope,
  verifyReleaseEvidence,
  MAX_CONCURRENT_MODULE_WRITERS,
} = require('./role-run');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseTestCommand } = require('./test-runner');
const hostEvidence = require('./role-host-evidence');

const ROLE_EXECUTION_VERSION = 'r11-i5a2.1';
const DEFAULT_DIFF_IGNORE_DIRS = Object.freeze(['.git', 'node_modules', '.my-agent']);

function fail(code, detail, extra = {}) {
  return { ok: false, code, error: code, detail, ...extra };
}

// ---------------------------------------------------------------------------
// R11-I5A2：写手产出以**真实文件差异**为准（不信写手自报 edits）。
//
// 写手在 C2 私有副本里怎么改都行，宿主只认「私有副本 ↔ 它的基线副本」的内容差异：
// 改了什么、加了什么、删了什么、动了符号链接，全部由这里算出来。写手偷偷改批准写集
// 之外的文件，必然在这里现形。
// ---------------------------------------------------------------------------

function hashFile(absolute) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
  } catch (_) {
    return null;
  }
}

function scanTree(root, { ignoreDirs = DEFAULT_DIFF_IGNORE_DIRS } = {}) {
  const ignore = new Set(ignoreDirs || []);
  const files = new Map();
  const symlinks = [];
  const walk = (absolute, rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (ignore.has(entry.name)) continue;
      const childAbs = path.join(absolute, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        symlinks.push(childRel);
        continue;
      }
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      files.set(childRel, hashFile(childAbs));
    }
  };
  walk(root, '');
  return { files, symlinks };
}

/**
 * 基线副本 vs 写后副本的真实差异。
 * 返回 { ok, changed:[{path, kind}], added:[], modified:[], deleted:[], symlinks:[] }。
 * 只要一边读不了就整体失败（不许把「读不到」当成「没改」）。
 */
function diffTrees(baselineDir, candidateDir, options = {}) {
  if (typeof baselineDir !== 'string' || !baselineDir || typeof candidateDir !== 'string' || !candidateDir) {
    return fail('TREE_DIFF_INVALID', '差异比对需要基线目录与写后目录两个绝对路径。');
  }
  let baseStat = null;
  let candStat = null;
  try {
    baseStat = fs.statSync(baselineDir);
    candStat = fs.statSync(candidateDir);
  } catch (err) {
    return fail('TREE_DIFF_UNREADABLE', `目录不可读：${(err && err.message) || String(err)}`);
  }
  if (!baseStat.isDirectory() || !candStat.isDirectory()) {
    return fail('TREE_DIFF_INVALID', '差异比对的两个路径都必须是目录。');
  }
  const base = scanTree(baselineDir, options);
  const cand = scanTree(candidateDir, options);
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [rel, hash] of cand.files) {
    if (!base.files.has(rel)) {
      added.push(rel);
      continue;
    }
    if (base.files.get(rel) !== hash) modified.push(rel);
  }
  for (const rel of base.files.keys()) {
    if (!cand.files.has(rel)) deleted.push(rel);
  }
  added.sort();
  modified.sort();
  deleted.sort();
  const changed = [
    ...added.map((rel) => ({ path: rel, kind: 'added' })),
    ...modified.map((rel) => ({ path: rel, kind: 'modified' })),
    ...deleted.map((rel) => ({ path: rel, kind: 'deleted' })),
  ];
  return {
    ok: true,
    changed,
    changedPaths: changed.map((item) => item.path),
    added,
    modified,
    deleted,
    symlinks: [...base.symlinks, ...cand.symlinks],
  };
}

/**
 * 真实差异必须落在批准写集内：写手自报的 edits 不参与范围判定。
 * 符号链接一律算越界（沙盒里出现链接就是异常）。
 */
function assertWriterScope({
  changedPaths,
  allowedPaths,
  symlinks = [],
  allowedWrites = null,
  allowedDeletes = null,
  added = null,
  modified = null,
  deleted = null,
} = {}) {
  const norm = (item) => String(item).replace(/\\/g, '/').replace(/^\.\//, '');
  const allowed = new Set((Array.isArray(allowedPaths) ? allowedPaths : []).map(norm));
  const paths = Array.isArray(changedPaths) ? changedPaths.map(norm) : [];
  const outside = paths.filter((rel) => !allowed.has(rel));
  const links = (Array.isArray(symlinks) ? symlinks : []).filter((rel) => !allowed.has(norm(rel)));
  if (links.length > 0) {
    return fail('WRITE_NOT_APPROVED', `写后副本里出现符号链接：${links.slice(0, 5).join('、')}`, {
      paths: outside, symlinks: links,
    });
  }
  if (outside.length > 0) {
    return fail('WRITE_NOT_APPROVED', `写手改动了批准写集之外的文件（以真实差异为准）：${outside.slice(0, 5).join('、')}`, {
      paths: outside,
    });
  }
  // R11-I5A6（P2-2）：写后真实差异必须按操作类型（add/modify/delete）核对批准的 writes/deletes。
  // 普通 writes 授权下删除私有副本文件（即使路径在 writes 内）一律拒收，不许进入 writers-done 或冻结归属。
  const hasOpCheck = Array.isArray(allowedWrites) || Array.isArray(allowedDeletes);
  if (hasOpCheck) {
    const writeSet = new Set((Array.isArray(allowedWrites) ? allowedWrites : []).map(norm));
    const deleteSet = new Set((Array.isArray(allowedDeletes) ? allowedDeletes : []).map(norm));
    const deletedList = Array.isArray(deleted) ? deleted.map(norm) : [];
    const addedList = Array.isArray(added) ? added.map(norm) : [];
    const modifiedList = Array.isArray(modified) ? modified.map(norm) : [];
    const unauthorizedDeletes = deletedList.filter((rel) => !deleteSet.has(rel));
    if (unauthorizedDeletes.length > 0) {
      return fail(
        'OPERATION_NOT_APPROVED',
        `写手删除了未批准删除的文件（普通 writes 授权不允许删除）：${unauthorizedDeletes.slice(0, 5).join('、')}`,
        { reason: 'DELETE_NOT_APPROVED', paths: unauthorizedDeletes, operation: 'delete' }
      );
    }
    const unauthorizedWrites = [...addedList, ...modifiedList].filter((rel) => !writeSet.has(rel));
    if (unauthorizedWrites.length > 0) {
      return fail(
        'OPERATION_NOT_APPROVED',
        `写手写入了仅批准删除的文件：${unauthorizedWrites.slice(0, 5).join('、')}`,
        { reason: 'WRITE_OP_NOT_APPROVED', paths: unauthorizedWrites, operation: 'write' }
      );
    }
  }
  return { ok: true, paths, outside: [] };
}

function isPlainRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * 宿主核定测试步数。基线命令 + 老板批准的多余步数 → 一个整数。
 * 命令解析不出来时返回 null：调用方必须据此拒发布（MISSING_TEST_STEP_PLAN），
 * 而不是把步数留给证据自己填。
 */
function hostExpectedSteps({ baselineTestCommand = null, approvedExtraSteps = 0 } = {}) {
  if (typeof baselineTestCommand !== 'string' || !baselineTestCommand.trim()) return null;
  const parsed = parseTestCommand(baselineTestCommand);
  if (!parsed.ok || !Array.isArray(parsed.steps)) return null;
  const extra = Number.isInteger(approvedExtraSteps) ? Math.max(0, approvedExtraSteps) : 0;
  return parsed.steps.length + extra;
}

/**
 * 宿主传输凭证调用器。适配器 invoke 的返回值里，宿主**自己**看到的元数据（模型/工具/家族/
 * 适配器 id）才算数；写手正文里自称的 echo 不再作为回显证据。
 *
 * invoke(call) → { ok, response, meta } | { ok:false, code, detail }
 *   response: 适配器返回的正文/结构化结果（不可信数据）
 *   meta:     宿主从传输层读到的实际模型等（可信）
 */
function createExecutionEchoInvoker({ registry, invoke, adapterId = null, requireHostTransport = true } = {}) {
  if (!registry || typeof registry.get !== 'function' || typeof registry.record !== 'function') {
    return fail('INVALID_ARGUMENT', 'createExecutionEchoInvoker 需要宿主凭证台账。');
  }
  if (typeof invoke !== 'function') {
    return fail('INVALID_ARGUMENT', 'createExecutionEchoInvoker 需要适配器调用函数。');
  }
  return async function invokeWithEcho({ call, phase = 'writer', request = null } = {}) {
    if (!isPlainRecord(call) || typeof call.callId !== 'string' || !call.callId) {
      return fail('ECHO_CALL_INVALID', '调用缺少 callId，无法把回显绑到这次调用。', { reason: 'CALL_MISSING' });
    }
    const raw = await invoke({ call, phase, request });
    if (!raw || raw.ok !== true) {
      return fail(
        (raw && (raw.code || raw.error)) || 'ADAPTER_INVOKE_FAILED',
        (raw && raw.detail) || '适配器调用失败。',
        { callId: call.callId }
      );
    }
    const meta = isPlainRecord(raw.meta) ? raw.meta : null;
    if (!meta) {
      // 没有传输元数据就没有回显凭证：严格模式下这条调用不算证据。
      return fail('UNKNOWN_VENDOR', '适配器没有返回宿主可读的传输元数据，拿不到回显凭证。[' + JSON.stringify(Object.keys(raw || {})) + ']', {
        reason: 'ECHO_TRANSPORT_MISSING',
        callId: call.callId,
      });
    }
    const recorded = registry.record({
      callId: call.callId,
      sessionId: meta.sessionId || call.sessionId,
      stageId: meta.stageId || call.stageId,
      treeHash: meta.treeHash || call.treeHash,
      model: meta.model,
      toolId: meta.toolId || call.toolId || null,
      family: meta.family || null,
      adapterId: meta.adapterId || adapterId,
      recordedAt: meta.recordedAt,
    });
    if (!recorded.ok) return recorded;
    const callsUsed = Number.isSafeInteger(meta.calls) && meta.calls > 0 ? meta.calls : 1;
    return {
      ok: true,
      callId: call.callId,
      response: raw.response === undefined ? null : raw.response,
      // R11-HV2F2 ③：宿主自己读到的传输元数据要跟着结果回去，否则「请求值、未经回显」
      // 这类标记一出适配器就丢，分工状态与合并卡上永远看不到。
      meta: { ...meta },
      transport: recorded.transport,
      transportFingerprint: recorded.transportFingerprint,
      callsUsed,
      requireHostTransport,
    };
  };
}

/**
 * 分工执行主流程。每一步都返回可审计的 stage 结果，失败时带上阶段名，宿主据此决定
 * 「要不要差额卡 / 要不要重排 / 要不要交老板」。
 */
async function runRoleSplitExecution(options = {}) {
  const attribute = options && typeof options.attribute === 'function' ? options.attribute : null;
  const result = await executeRoleSplitRun(options);
  if (!result || result.ok !== false || !attribute) return result;
  // R11-I5A ⑤：任何阶段失败都要过 E 归因（同一份归因器，不分工位），归因结果随失败一起上报。
  let attribution = null;
  try {
    attribution = await attribute(result);
  } catch (err) {
    attribution = {
      ok: false,
      code: 'ATTRIBUTION_FAILED',
      detail: `归因器抛错：${(err && err.message) || String(err)}`,
    };
  }
  return { ...result, attribution };
}

async function executeRoleSplitRun({
  controller,
  planId,
  revision,
  claimId = null,
  tasks = [],
  waves = null,
  dependencyGraph = null,
  candidateGraph = null,
  beforeContracts = [],
  afterContracts = beforeContracts,
  maxConcurrent = MAX_CONCURRENT_MODULE_WRITERS,
  approvedPaths = [],
  approvedContracts = null,
  currentPlan = null,
  remainingCalls = 0,
  candidateActualPaths = null,
  candidateExtraCalls = 0,
  startWriter,
  freeze = null,
  release = null,
  onEvent = () => {},
  // R11-I5A8 ③：每波启动写手前检查剩余工作额度，为零或不够本波任务数即停在补额卡、本波写手零调用。
  beforeWave = null,
  // R11-I5A ③：每波结束（含单任务波）宿主用写后真实树复算 C1 新边的钩子。
  afterWave = null,
  // R11-I5A ④：冻结复算 C2 之后的 D 私有盲测。
  blindTest = null,
  // R11-I5A ③：检出新边时把差额卡暂存下来（返回 deltaCardId），再停下等老板。
  stageConflict = null,
  // R11-I5B2 ⑤：由批准契约推出来的任务依赖（只用于排波，不改任务对象本身）。
  taskDependencies = null,
} = {}) {
  const events = [];
  const emit = (event) => {
    events.push(event);
    try {
      onEvent(event);
    } catch (_) { /* 观察者异常不影响执行 */ }
  };

  if (!controller || typeof controller.markPlanDispatched !== 'function') {
    return fail('INVALID_ARGUMENT', 'runRoleSplitExecution 需要带 markPlanDispatched 的控制器。', { stage: 'dispatch' });
  }
  if (typeof startWriter !== 'function') {
    return fail('INVALID_ARGUMENT', 'runRoleSplitExecution 需要 startWriter 回调。', { stage: 'dispatch', events });
  }

  // 1) 派发闸门：这一单到底还算不算数，由控制器复验，编排器不许自己拍板。
  const dispatched = controller.markPlanDispatched({ planId, revision, claimId });
  if (!dispatched || dispatched.ok !== true) {
    return {
      ...(dispatched || fail('STALE_CONTEXT', '派发前复验未通过，拒绝启动写手。')),
      stage: 'dispatch',
      started: false,
      events,
    };
  }
  emit({ type: 'dispatched', planId, revision, claimId: dispatched.claimId });

  // 2) 排波：互斥任务不进同一波，同波只跑互不冲突的任务。
  let plannedWaves = waves;
  if (!plannedWaves) {
    // R11-I5B2 ⑤：依赖顺序只用于「排波」，不改任务本身；回填时换回原对象，
    // 好让后面的复算/差额判定仍按原任务的写集与验收口算（红线期望不动）。
    const depMap = new Map();
    for (const item of (Array.isArray(taskDependencies) ? taskDependencies : [])) {
      if (item && item.taskId && Array.isArray(item.dependsOn)) depMap.set(item.taskId, item.dependsOn);
    }
    const planTasks = tasks.map((t) => (t && t.taskId && depMap.has(t.taskId)
      ? { ...t, dependsOn: [...new Set([...(Array.isArray(t.dependsOn) ? t.dependsOn : []), ...depMap.get(t.taskId)])] }
      : t));
    const taskById = new Map(tasks.filter((t) => t && t.taskId).map((t) => [t.taskId, t]));
    const planned = planExecutionWaves({
      tasks: planTasks,
      dependencyGraph,
      candidateGraph,
      beforeContracts,
      afterContracts,
      maxConcurrent,
    });
    if (!planned.ok) return { ...planned, stage: 'plan', started: true, events };
    plannedWaves = planned.waves.map((wave) => (Array.isArray(wave)
      ? wave.map((t) => (t && t.taskId && taskById.has(t.taskId) ? taskById.get(t.taskId) : t))
      : wave));
  }
  if (!Array.isArray(plannedWaves) || plannedWaves.length === 0) {
    return fail('EMPTY_TASKS', '没有可执行的波次。', { stage: 'plan', started: true, events });
  }

  // 3) 跑波 + 波后冻结复算
  const writerResults = [];
  const blockedWaves = [];
  for (let waveIndex = 0; waveIndex < plannedWaves.length; waveIndex += 1) {
    const wave = plannedWaves[waveIndex];
    const waveTasks = wave.filter((task) => task && task.taskId);
    if (waveTasks.length === 0) continue;
    // R11-I5A8 ③：每波启动写手前先查剩余工作额度，为零或不够本波任务数就停在补额卡、本波写手零调用。
    if (typeof beforeWave === 'function') {
      const preCheck = await beforeWave({
        waveIndex,
        stage: 'pre-wave',
        tasks: waveTasks,
      });
      if (preCheck && preCheck.ok === false) {
        let deltaCard = preCheck.deltaCard || null;
        if (!deltaCard && preCheck.needsDeltaApproval && typeof stageConflict === 'function') {
          try {
            deltaCard = await stageConflict({
              waveIndex,
              conflicts: preCheck.conflicts || [],
              serialOrder: preCheck.serialOrder || waveTasks.map((t) => ({ taskId: t.taskId })),
              delta: preCheck.delta || null,
              actualPaths: [],
            });
          } catch (err) {
            deltaCard = { ok: false, detail: (err && err.message) || String(err) };
          }
        }
        emit({ type: 'pre-wave-blocked', waveIndex, code: preCheck.code || 'DELTA_APPROVAL_REQUIRED' });
        return {
          ok: false,
          code: preCheck.code || (preCheck.needsDeltaApproval ? 'DELTA_APPROVAL_REQUIRED' : 'BUDGET_EXHAUSTED'),
          error: preCheck.code || (preCheck.needsDeltaApproval ? 'DELTA_APPROVAL_REQUIRED' : 'BUDGET_EXHAUSTED'),
          detail: preCheck.detail || '波前剩余工作额度不足，本波写手零调用并停在补额卡。',
          stage: 'pre-wave',
          started: true,
          waveIndex,
          delta: preCheck.delta || null,
          deltaCard: deltaCard || null,
          writerResults,
          events,
        };
      }
    }
    emit({ type: 'wave-start', waveIndex, taskIds: waveTasks.map((t) => t.taskId) });

    const settled = await Promise.all(waveTasks.map(async (task) => {
      try {
        const res = await startWriter({ task, waveIndex, stage: 'writer' });
        if (!res || res.ok !== true) {
          return {
            ok: false,
            taskId: task.taskId,
            waveIndex,
            code: (res && (res.code || res.error)) || 'WRITER_FAILED',
            detail: (res && res.detail) || '写手没有成功完成。',
          };
        }
        return { ok: true, taskId: task.taskId, waveIndex, result: res };
      } catch (err) {
        return {
          ok: false,
          taskId: task.taskId,
          waveIndex,
          code: 'WRITER_THREW',
          detail: (err && err.message) || String(err),
        };
      }
    }));

    const failed = settled.filter((item) => item.ok !== true);
    // R11-I5A12：若某任务被自动重做，用最新一轮结果覆盖同 taskId 的旧记录，确保下游冻结与盲测看到最新产物。
    for (const item of settled) {
      const prevIdx = writerResults.findIndex((r) => r && r.taskId === item.taskId);
      if (prevIdx >= 0) writerResults[prevIdx] = item;
      else writerResults.push(item);
    }
    if (failed.length > 0) {
      emit({ type: 'wave-failed', waveIndex, failed: failed.map((f) => f.taskId) });
      // 写手失败的具体码（WRITE_NOT_APPROVED / TESTER_CHANNEL_MISSING / SCOPE_VIOLATION …）必须
      // 原样带到上层：整轮中止的结论不能盖掉「为什么停」。
      const firstCode = (failed[0] && (failed[0].code || failed[0].error)) || null;
      return {
        ok: false,
        code: firstCode && firstCode !== 'WRITER_FAILED' ? firstCode : 'WRITER_FAILED',
        error: firstCode || 'WRITER_FAILED',
        writerCode: firstCode,
        failedTaskId: (failed[0] && failed[0].taskId) || null,
        detail: `第 ${waveIndex} 波有写手失败，整轮中止（不冻结、不发布）。`,
        stage: 'writers',
        started: true,
        waveIndex,
        failed,
        writerResults,
        events,
      };
    }

    // 4) R11-I5A ③ + R11-I5A12：每一波（含单任务波）都按写手写后的真实文件复算。
    //    协调类差额（接口变化 / 新增内部依赖边）由宿主 afterWave 决定：无下游引用则放行，
    //    有下游引用则把受影响任务作为串行重做波插入后续队列（每任务最多 1 次，重做前必过 beforeWave 预算闸门）；
    //    红线或再次对不齐/超预算则停下弹差额卡。
    const waveActualPaths = settled.flatMap((item) => {
      const actual = item && item.result && item.result.actualPaths;
      return Array.isArray(actual) ? actual : [];
    });
    if (waveTasks.length > 0) {
      const edges = checkPostFreezeNewEdges({
        waveTasks,
        baselineGraph: dependencyGraph,
        candidateGraph,
        beforeContracts,
        afterContracts,
        approvedPaths,
        approvedContracts: approvedContracts || beforeContracts,
        currentPlan,
        remainingCalls,
        candidateActualPaths: waveActualPaths.length > 0 ? waveActualPaths : candidateActualPaths,
        candidateExtraCalls,
      });
      // R11-I5B ③：协调类差额（接口变化 / 新增内部依赖边）不在这里拍板，交给宿主 afterWave
      // 决定「放行 / 串行重做 / 差额卡」；红线类差额（批准外路径、外部依赖、预算）still 直接停。
      const coordinationClass = edges.ok !== true && edges.needsDeltaCard === true && edges.needsDeltaApproval !== true;
      if ((edges.ok || coordinationClass) && typeof afterWave === 'function') {
        const hostCheck = await afterWave({
          waveIndex,
          stage: 'freeze-conflict',
          tasks: waveTasks,
          results: settled,
          actualPaths: waveActualPaths,
        });
        if (hostCheck && hostCheck.ok === true && Array.isArray(hostCheck.autoRedoTasks) && hostCheck.autoRedoTasks.length > 0) {
          const redoIds = new Set(hostCheck.autoRedoTasks.map((t) => t && t.taskId).filter(Boolean));
          for (let futureIdx = waveIndex + 1; futureIdx < plannedWaves.length; futureIdx += 1) {
            plannedWaves[futureIdx] = (plannedWaves[futureIdx] || []).filter((t) => t && !redoIds.has(t.taskId));
          }
          const serialRedoWaves = hostCheck.autoRedoTasks
            .filter((t) => t && t.taskId)
            .map((t) => [t]);
          plannedWaves.splice(waveIndex + 1, 0, ...serialRedoWaves);
          emit({
            type: 'auto-redo-scheduled',
            waveIndex,
            taskIds: hostCheck.autoRedoTasks.map((t) => t.taskId),
            reason: hostCheck.reason || 'coordination-redo',
          });
        } else if (!hostCheck || hostCheck.ok !== true) {
          const failedWave = hostCheck || {};
          let deltaCard = null;
          if (failedWave.needsDeltaApproval && typeof stageConflict === 'function') {
            try {
              deltaCard = await stageConflict({
                waveIndex,
                conflicts: failedWave.conflicts || [],
                serialOrder: failedWave.serialOrder || [],
                delta: failedWave.delta || null,
                actualPaths: waveActualPaths,
                reason: failedWave.reason || null,
              });
            } catch (err) {
              deltaCard = { ok: false, detail: (err && err.message) || String(err) };
            }
          }
          emit({ type: 'freeze-conflict', waveIndex, conflicts: failedWave.conflicts || [] });
          blockedWaves.push({ waveIndex, conflicts: failedWave.conflicts || [] });
          return {
            ok: false,
            code: failedWave.code || (failedWave.needsDeltaApproval ? 'DELTA_APPROVAL_REQUIRED' : 'FREEZE_CONFLICT'),
            error: failedWave.code || (failedWave.needsDeltaApproval ? 'DELTA_APPROVAL_REQUIRED' : 'FREEZE_CONFLICT'),
            detail: failedWave.detail || '宿主写后复算拒绝这一波的实际差异，本轮中止（不冻结、不发布）。',
            stage: 'freeze-conflict',
            started: true,
            waveIndex,
            conflicts: failedWave.conflicts || [],
            serialOrder: failedWave.serialOrder || [],
            delta: failedWave.delta || null,
            deltaCard: deltaCard || null,
            discardParallelDiffs: failedWave.discardParallelDiffs === true,
            writerResults,
            events,
          };
        }
      }
      if (!edges.ok && !(coordinationClass && typeof afterWave === 'function')) {
        let deltaCard = null;
        if (edges.needsDeltaApproval && typeof stageConflict === 'function') {
          try {
            deltaCard = await stageConflict({
              waveIndex,
              conflicts: edges.conflicts || [],
              serialOrder: edges.serialOrder || [],
              delta: edges.delta || null,
              actualPaths: waveActualPaths,
            });
          } catch (err) {
            deltaCard = { ok: false, detail: (err && err.message) || String(err) };
          }
        }
        emit({ type: 'freeze-conflict', waveIndex, conflicts: edges.conflicts || [] });
        blockedWaves.push({ waveIndex, conflicts: edges.conflicts || [] });
        return {
          ok: false,
          code: edges.needsDeltaApproval ? 'DELTA_APPROVAL_REQUIRED' : 'FREEZE_CONFLICT',
          error: edges.needsDeltaApproval ? 'DELTA_APPROVAL_REQUIRED' : 'FREEZE_CONFLICT',
          detail: edges.needsDeltaApproval
            ? '冻结复算检出新边，必须先补差额卡批准再串行重做。'
            : '冻结复算检出新边，本轮并行差异作废。',
          stage: 'freeze-conflict',
          started: true,
          waveIndex,
          conflicts: edges.conflicts || [],
          serialOrder: edges.serialOrder || [],
          delta: edges.delta || null,
          deltaCard: deltaCard || null,
          discardParallelDiffs: edges.discardParallelDiffs === true,
          writerResults,
          events,
        };
      }
    }
    emit({ type: 'wave-done', waveIndex });
  }

  // 5) 冻结范围复验（可选：没给冻结材料就只跑到写手结束）
  let scope = null;
  if (freeze) {
    const frozen = await freeze({ waves: plannedWaves, writerResults });
    if (!frozen || frozen.ok !== true) {
      return {
        ...(frozen || fail('FREEZE_FAILED', '冻结失败。')),
        stage: 'freeze',
        started: true,
        writerResults,
        events,
      };
    }
    scope = verifyFrozenCandidateScope({
      baselineDir: frozen.baselineDir,
      candidateDir: frozen.candidateDir,
      table: frozen.table,
      stage: frozen.stage || null,
      protectedPaths: frozen.protectedPaths || [],
    });
    if (!scope.ok) {
      return {
        ok: false,
        code: scope.code || 'SCOPE_VIOLATION',
        error: scope.code || 'SCOPE_VIOLATION',
        detail: '冻结候选越出批准范围，本轮中止。',
        stage: 'scope',
        started: true,
        scope,
        writerResults,
        events,
      };
    }
  }

  // 5b) R11-I5A ④：冻结复算 C2 之后跑 D 私有盲测（只经 tester_text_channel 派）。
  let blind = null;
  if (typeof blindTest === 'function') {
    blind = await blindTest({ waves: plannedWaves, writerResults, scope });
    if (!blind || blind.ok !== true) {
      return {
        ok: false,
        code: (blind && (blind.code || blind.error)) || 'TESTER_CHANNEL_MISSING',
        error: (blind && (blind.code || blind.error)) || 'TESTER_CHANNEL_MISSING',
        detail: (blind && blind.detail) || 'D 私有盲测未通过，本轮中止。',
        stage: 'blind',
        started: true,
        blindTest: blind || null,
        ...(blind && blind.deltaCard ? { deltaCard: blind.deltaCard } : {}),
        ...(blind && blind.delta ? { delta: blind.delta } : {}),
        writerResults,
        events,
      };
    }
  }

  // 6) 发布证据：步数一律宿主核定。
  let releaseEvidence = null;
  let expectedSteps = null;
  if (release) {
    expectedSteps = hostExpectedSteps({
      baselineTestCommand: release.baselineTestCommand,
      approvedExtraSteps: release.approvedExtraSteps,
    });
    if (!Number.isInteger(expectedSteps)) {
      return {
        ok: false,
        code: 'MISSING_TEST_STEP_PLAN',
        error: 'MISSING_TEST_STEP_PLAN',
        detail: '宿主算不出测试步数（基线命令缺失或不可解析），拒绝进入发布判定。',
        stage: 'release',
        started: true,
        writerResults,
        events,
      };
    }
    releaseEvidence = verifyReleaseEvidence({ ...release, expectedSteps });
    if (!releaseEvidence.ok) {
      return {
        ok: false,
        code: (releaseEvidence.blockers && releaseEvidence.blockers[0] && releaseEvidence.blockers[0].code)
          || 'RELEASE_NOT_ALLOWED',
        error: 'RELEASE_NOT_ALLOWED',
        detail: '同树发布证据未通过。',
        stage: 'release',
        started: true,
        expectedSteps,
        releaseEvidence,
        writerResults,
        events,
      };
    }
  }

  emit({ type: 'done' });
  return {
    ok: true,
    version: ROLE_EXECUTION_VERSION,
    claimId: dispatched.claimId,
    claimKey: dispatched.claimKey || null,
    waves: plannedWaves.map((wave) => wave.map((task) => task.taskId)),
    writerResults,
    scope,
    blindTest: blind,
    expectedSteps,
    releaseEvidence,
    events,
  };
}


/**
 * R11-I5B ①：合成冻结树的扫描/散列/操作清单。口径与发布侧完全一致——
 * 树散列用「rel\\0size\\0sha\\n」排序后 sha256（launcher.verifyFrozenStaging 与
 * candidateGate.computeCandidateTreeHashFromEntries 都是这一套），否则合并卡上的
 * finalTreeHash 到锁内复验必然对不上。
 */
function scanTreeFiles(root, { ignoreDirs = DEFAULT_DIFF_IGNORE_DIRS, skipHostMeta = true } = {}) {
  if (typeof root !== 'string' || !root) return fail('TREE_SCAN_INVALID', '扫描需要目录绝对路径。');
  const ignore = new Set(ignoreDirs || []);
  const files = [];
  const walk = (absolute, rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch (err) {
      throw Object.assign(new Error(`目录不可读：${(err && err.message) || String(err)}`), { code: 'TREE_DIFF_UNREADABLE' });
    }
    for (const entry of entries) {
      if (ignore.has(entry.name)) continue;
      const childAbs = path.join(absolute, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw Object.assign(new Error(`目录里出现符号链接：${childRel}`), { code: 'TREE_DIFF_INVALID' });
      }
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (skipHostMeta && (entry.name === '.DS_Store' || entry.name === 'project.md')) continue;
      const buf = fs.readFileSync(childAbs);
      files.push({ relPath: childRel, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
    }
  };
  try {
    walk(root, '');
  } catch (err) {
    return fail(err.code || 'TREE_SCAN_FAILED', (err && err.message) || String(err));
  }
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { ok: true, files };
}

function treeHashFromFiles(files = []) {
  return crypto.createHash('sha256')
    .update(files.map((f) => `${f.relPath}\0${Number(f.size) || 0}\0${f.sha256}\n`).join(''))
    .digest('hex');
}

function entriesFromFiles(files = []) {
  const entries = {};
  for (const f of files) entries[f.relPath] = { size: Number(f.size) || 0, sha256: f.sha256 };
  return entries;
}

/**
 * 发布操作清单：只按「基线文件 → 合成树文件」的真实差异算，写手自报的 ops 不参与。
 */
function planPublishOps(baselineEntries = {}, finalFiles = []) {
  const base = baselineEntries instanceof Map ? baselineEntries : new Map(Object.entries(baselineEntries || {}));
  const finalMap = new Map((Array.isArray(finalFiles) ? finalFiles : []).map((f) => [f.relPath, f]));
  const ops = [];
  for (const [rel, meta] of finalMap) {
    const before = base.get(rel);
    if (!before) {
      ops.push({ type: 'write', path: rel, operation: 'add', sha256: meta.sha256, size: meta.size });
      continue;
    }
    const beforeHash = before.sha256 || before.hash || null;
    if (beforeHash !== meta.sha256) {
      ops.push({ type: 'write', path: rel, operation: 'modify', sha256: meta.sha256, size: meta.size, previousSha256: beforeHash });
    }
  }
  for (const [rel] of base) {
    if (!finalMap.has(rel)) ops.push({ type: 'delete', path: rel, operation: 'delete' });
  }
  ops.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, ops };
}

/**
 * 合成冻结树：基线（真实项目目录的只读拷贝）叠加每个写手的真实差异。
 * 只复制差异文件，不整树覆盖——写手沙盒里的旧文件不能把别人已落地的改动盖回去。
 */
function composeMergeTree({ baselineDir, sources = [], targetDir, ignoreDirs = DEFAULT_DIFF_IGNORE_DIRS } = {}) {
  if (typeof baselineDir !== 'string' || !baselineDir || typeof targetDir !== 'string' || !targetDir) {
    return fail('MERGE_TREE_INVALID', '合成冻结树需要基线目录与目标目录。');
  }
  const copied = [];
  const removed = [];
  try {
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    fs.cpSync(baselineDir, targetDir, {
      recursive: true,
      dereference: false,
      filter: (src) => {
        const base = path.basename(src);
        return !ignoreDirs.includes(base);
      },
    });
  } catch (err) {
    return fail('MERGE_TREE_FAILED', `复制基线失败：${(err && err.message) || String(err)}`);
  }
  for (const source of Array.isArray(sources) ? sources : []) {
    const dir = source && source.dir;
    if (typeof dir !== 'string' || !dir) continue;
    const changed = []
      .concat(Array.isArray(source.added) ? source.added : [])
      .concat(Array.isArray(source.modified) ? source.modified : []);
    const deleted = Array.isArray(source.deleted) ? source.deleted : [];
    for (const raw of changed) {
      const rel = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
      const from = path.join(dir, ...rel.split('/'));
      const to = path.join(targetDir, ...rel.split('/'));
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
        fs.copyFileSync(from, to);
        copied.push(rel);
      } catch (err) {
        return fail('MERGE_TREE_FAILED', `复制候选文件失败：${rel}（${(err && err.message) || String(err)}）`, { path: rel });
      }
    }
    for (const raw of deleted) {
      const rel = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
      const to = path.join(targetDir, ...rel.split('/'));
      try {
        fs.rmSync(to, { force: true });
        removed.push(rel);
      } catch (err) {
        return fail('MERGE_TREE_FAILED', `删除候选文件失败：${rel}（${(err && err.message) || String(err)}）`, { path: rel });
      }
    }
  }
  return { ok: true, copied: copied.sort(), removed: removed.sort() };
}

/** 冻结暂存：文件 0400、目录 0500（发布侧 verifyFrozenStaging 的硬要求）。 */
function sealFrozenTree(root) {
  const chmodFiles = (absolute, rel) => {
    const entries = fs.readdirSync(absolute, { withFileTypes: true });
    for (const entry of entries) {
      const childAbs = path.join(absolute, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw Object.assign(new Error(`冻结树里出现符号链接：${childRel}`), { code: 'TREE_DIFF_INVALID' });
      if (entry.isDirectory()) {
        // 目录也封成 0500：宿主发布前的 verifyFrozenStaging 认这个口径（否则 STAGING_ROOT_TAMPERED）。
        // 清理前用 unsealTree 放开即可，不能为了好清理把冻结语义放松。
        chmodFiles(childAbs, childRel);
        fs.chmodSync(childAbs, 0o500);
        continue;
      }
      if (!entry.isFile()) continue;
      fs.chmodSync(childAbs, 0o400);
    }
  };
  try {
    chmodFiles(root, '');
    fs.chmodSync(root, 0o500);
  } catch (err) {
    return fail(err.code || 'FREEZE_SEAL_FAILED', (err && err.message) || String(err));
  }
  return { ok: true };
}

/** 解封（拷贝到执行副本前必须能读；0500/0400 目录自身可读但不可写）。 */
function unsealTree(root) {
  const walk = (absolute) => {
    fs.chmodSync(absolute, 0o700);
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const childAbs = path.join(absolute, entry.name);
      if (entry.isDirectory()) walk(childAbs);
      else if (entry.isFile()) fs.chmodSync(childAbs, 0o600);
    }
  };
  try {
    walk(root);
  } catch (err) {
    return fail('FREEZE_UNSEAL_FAILED', (err && err.message) || String(err));
  }
  return { ok: true };
}

module.exports = {
  ROLE_EXECUTION_VERSION,
  diffTrees,
  assertWriterScope,
  scanTreeFiles,
  treeHashFromFiles,
  entriesFromFiles,
  planPublishOps,
  composeMergeTree,
  sealFrozenTree,
  unsealTree,
  hostExpectedSteps,
  createExecutionEchoInvoker,
  runRoleSplitExecution,
  // 透传：调用方不必再分别 require 两个模块
  planExecutionWaves,
  checkPostFreezeNewEdges,
  verifyReleaseEvidence,
  createHostTransportRegistry: hostEvidence.createHostTransportRegistry,
};
