'use strict';

const { runApiWriterLoop } = require('../workers/api-writer');
const { resolveModelVendorPolicy } = require('../workers');
const { findProjectMember } = require('./member-roster');
const { DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS: maxTokens, estimateCallCostBound } = require('./leader-budget');
const { invokeWriterCall } = require('./writer-resume');

// 跨三个及以上文件、或任务单写明是大改/重构，就走一次只读方案规划再动手。
// 规划只读项目、不改文件，预算另算，不占写手轮次。
const LARGE_CHANGE_RE = /大改|重构|整体改|跨文件|多个文件|多文件|批量改造/;
function isLargeChange(task) {
  if (task.planFirst === true) return true;
  const scope = Array.isArray(task.writeScope) ? task.writeScope.filter(Boolean) : [];
  if (scope.length >= 3) return true;
  return LARGE_CHANGE_RE.test(`${task.title || ''}\n${task.instruction || ''}`);
}

function parseReviewReceipt(raw, acceptance, tasks) {
  let receipt;
  try { receipt = JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '')); }
  catch { throw Error('回执必须为合法 JSON 对象'); }
  if (!Array.isArray(receipt?.checked)) throw Error('checked 必须是验收 ID 数组');
  const missing = acceptance.filter(a => !receipt.checked.includes(a.id));
  if (missing.length) throw Error('checked 缺少验收 ID ' + missing.map(a => a.id).join('、'));
  if (!Array.isArray(receipt.findings)) throw Error('findings 必须是数组');
  for (const [i, item] of receipt.findings.entries()) {
    const prefix = 'findings[' + i + '].';
    if (!['P1', 'P2'].includes(item?.severity)) throw Error(prefix + 'severity 需要 P1 或 P2');
    const task = tasks.find(t => t.id === item.taskId);
    if (!task) throw Error(prefix + 'taskId 需要本功能的任务 ID');
    if (!task.writeScope.includes(item.path)) throw Error(prefix + 'path 需要该任务的文件路径');
    if (typeof item.detail !== 'string' || !item.detail.trim()) throw Error(prefix + 'detail 缺少具体现象');
  }
  return receipt;
}

function createFeatureMembers({ getRoster, getProvider, getExecutor, config, invoke, run, reviewer, redact, mcp = null,
  pricingTable, writerCandidates = [], onWriterNotice = () => {}, onProgress = () => {}, onProgressSettled = () => {},
  onExternalFailure = () => {}, isExternalUnavailable = () => false, onWriterTakeover = () => {},
  onReviewStart = () => {}, onReviewFinished = () => {}, onReviewSettled = () => {},
  onReviewAuthFailure = () => {}, taskTimeoutMs }) {
  // 默认放行用户启用的 MCP（api-writer 自己读配置并只加载 enabled 的服务器）。
  // 宿主可显式传 mcp:{ enableMcp, configPath, servers } 覆盖。
  const mcpOptions = mcp && typeof mcp === 'object' ? {
    ...(Object.prototype.hasOwnProperty.call(mcp, 'enableMcp') ? { enableMcp: mcp.enableMcp } : {}),
    ...(typeof mcp.configPath === 'string' && mcp.configPath.trim() ? { mcpConfigPath: mcp.configPath.trim() } : {}),
    ...(Array.isArray(mcp.servers) ? { mcpServers: mcp.servers } : {}),
    ...(typeof mcp.connectTimeoutMs === 'number' ? { mcpConnectTimeoutMs: mcp.connectTimeoutMs } : {}),
    ...(typeof mcp.callTimeoutMs === 'number' ? { mcpCallTimeoutMs: mcp.callTimeoutMs } : {}),
  } : {};
  function pick(id, role, model) {
    const roster = getRoster();
    const member = findProjectMember(roster, id, role, model);
    if (!member) throw Error('成员名单中没有可用的' + role + ' ' + id);
    return member;
  }
  function verified(result, id, role, selected) {
    if (!result?.ok) throw Error(result?.detail || result?.error || '成员调用失败');
    const observedModel = result.observedModel || result.actualModel;
    const policy = resolveModelVendorPolicy(observedModel);
    if (!observedModel || !policy.vendorKnown || (role === 'reviewer' && !policy.reviewEligible)
      || policy.vendor !== resolveModelVendorPolicy(selected, id).vendor) throw Error('无法核实 ' + id + ' 的实际模型厂商');
    return { ...result, observedModel, family: policy.vendor };
  }
  function sendChat(member, task, role, callSlot = null) {
    const provider = member.provider || getProvider(member.id);
    return async (messages, opts = {}) => {
      const options = { ...opts, model: task.model, maxTokens, hostConfig: config[member.id], signal: run.signal };
      const useTaskCallSlot = role === 'writer' && callSlot;
      const countCall = useTaskCallSlot ? !callSlot.used : true;
      const selection = { provider: member.id, model: task.model, strength: task.strength || 'default',
        messages, maxOutputTokens: maxTokens, purpose: role === 'reviewer' ? 'review' : 'work', isAcceptance: role === 'reviewer',
        ...(countCall ? {} : { countCall: false }) };
      const send = () => {
        if (useTaskCallSlot) callSlot.used = true;
        return (provider.projectChat || provider.chat).call(provider, messages, options);
      };
      const budget = role === 'writer' && task.writerBudget;
      const result = budget ? await invokeWriterCall({ budget, selection, pricingTable, invoke, send })
        : await invoke(selection, send);
      run.featureEvidence.calls.push({ member: member.id, role, taskId: task.id, feature: task.feature, requestedModel: task.model, model: result?.observedModel || null, usage: result?.usage || null });
      return result;
    };
  }
  async function write(task, binding, findings, upstream, checkpoint = null) {
    const strengthFor = (id, model) => run.approvedAutonomyCard?.paidGrants?.find(g =>
      g.provider === id && g.model === model && g.purpose === 'work')?.strength;
    if (checkpoint) {
      const switched = checkpoint.providerId !== task.providerId || checkpoint.model !== task.model;
      const resumedMember = switched ? pick(checkpoint.providerId, 'writer', checkpoint.model) : null;
      task = { ...task, providerId: checkpoint.providerId, model: checkpoint.model,
        strength: switched
          ? (strengthFor(checkpoint.providerId, checkpoint.model) || resumedMember?.strength || task.strength)
          : (strengthFor(checkpoint.providerId, checkpoint.model) || task.strength),
        planFirst: false };
    }
    const member = pick(task.providerId, 'writer', task.model);
    const provider = member.provider || getProvider(member.id);
    const instruction = [task.instruction, upstream.length ? JSON.stringify(upstream) : '',
      findings?.length ? '按首次审查结果修复：' + JSON.stringify(findings) : ''].filter(Boolean).join('\n');
    let res;
    if (task.capability === 'text') {
      res = await sendChat(member, task, 'writer')([{ role: 'user', content: instruction }]);
      res = { ...res, text: res.message?.content || '' };
    } else if (provider?.supportsToolCalls && !member.subscription && member.source !== 'external') {
      // X7 ②：同一写手任务只占 1 个确认卡调用名额，后续工具轮（及续跑/备用切换轮）不单独占确认卡 maxCalls，仍严格受 ¥ 与打转检测约束。
      const callSlot = { used: Boolean(checkpoint) };
      const metered = { ...provider, projectChat: sendChat(member, task, 'writer', callSlot) };
      const fallbackModels = [];
      const roster = getRoster();
      const reviewSeat = run.initialRoundPlan?.reviewerPreference ||
        run.approvedAutonomyCard?.selections?.find(s => s.role === 'reviewer')?.selected;
      const reviewFamily = reviewSeat && resolveModelVendorPolicy(reviewSeat.model, reviewSeat.providerId || reviewSeat.memberId).vendor;
      for (const { memberId, model, defaultStrength } of writerCandidates) {
        if (model === task.model) continue;
        const next = findProjectMember(roster, memberId, 'writer', model);
        if (!next || next.subscription || next.source === 'external' || next.vendor === reviewFamily) continue;
        const api = next.provider || getProvider(next.id);
        const hostConfig = config[next.id];
        if (!api?.supportsToolCalls || !hostConfig || !(api.getProjectConfig ? api.getProjectConfig(hostConfig)?.key : hostConfig.apiKey)) continue;
        if (!estimateCallCostBound({ provider: memberId, model, pricingTable }).ok) continue;
        const selection = { ...task, model, strength: strengthFor(memberId, model) || defaultStrength };
        fallbackModels.push({ providerId: memberId, model, declaredFamily: next.vendor, hostConfig,
          provider: { ...api, projectChat: sendChat(next, selection, 'writer', callSlot) } });
      }
      res = await runApiWriterLoop({ providerId: member.id, provider: metered, hostConfig: config[member.id],
        mode: task.capability === 'projectWrite' ? 'workspace-write' : 'read-only', sandboxDir: binding.realPath,
        task: { ...task, instruction, testCommand: run.testCommand }, allowedPaths: task.writeScope, allowedDeletes: task.writeScope,
        declaredFamily: member.vendor || provider.family, requireModelEcho: true, enableWebTools: false,
        ...mcpOptions, ...(run.documentSpec ? { documentDelivery: true, enableMcp: false, mcpServers: [] } : {}),
        enableToolbox: run.desktopWork === true, toolboxHostConfig: {},
        ...(Number.isInteger(task.maxTurns) ? { maxTurns: task.maxTurns } : {}),
        ...(Number.isInteger(task.maxToolCalls) ? { maxToolCalls: task.maxToolCalls } : {}),
        resumeState: checkpoint?.resume, resumeFromDisk: false, fallbackModels,
        onEvent(ev) {
          if (ev.type === 'tool_start' || ev.type === 'tool_end') {
            const name = ev.path ? redact(ev.path) : '';
            const verbs = {
              list_files: ['正在查看文件列表', '已查看文件列表'], read_file: ['正在读', '已读'],
              grep_files: ['正在找文件', '已查找文件'], write_file: ['正在写', '已写入'],
              edit_file: ['正在改', '已修改'], hashline_edit: ['正在改', '已修改'],
              run_command: ['正在运行命令', '命令已结束'], create_pptx: ['正在制作演示文稿', '已制作演示文稿'],
              create_report: ['正在制作报告', '已制作报告'],
            }[ev.name];
            if (verbs && ev.type === 'tool_start') onProgress(ev.providerId || task.providerId, name ? verbs[0] + ' ' + name : verbs[0] + '…');
            if (verbs && ev.type === 'tool_end') {
              if (ev.ok) onProgress(ev.providerId || task.providerId, name ? verbs[1] + ' ' + name : verbs[1]);
              else onProgressSettled();
            }
          }
          if (ev.type === 'model_switched' && ev.toProviderId !== member.id) onWriterTakeover(ev.toProviderId, task);
          if (ev.type === 'retry' || ev.type === 'model_switched') {
            onWriterNotice(task, redact(ev.message || `${ev.model || ev.providerId} 暂时不可用，正在第 ${ev.attempt}/${ev.maxRetries} 次重试。`));
          }
        },
        allowSubtask: !run.documentSpec, planFirst: !run.documentSpec && !checkpoint && isLargeChange(task), signal: run.signal });
      if (res.resumable && res.resume) {
        // Global reservation/authorization failures require their existing project-level decisions.
        if (['WRITER_TASK_BUDGET', 'BUDGET_EXCEEDED', 'MAX_TURNS_EXCEEDED', 'MAX_TOOL_CALLS_EXCEEDED',
          'WRITER_SPIN_DETECTED', 'QUOTA', 'RATE_LIMIT', 'OVERLOADED', 'NETWORK', 'TIMEOUT',
          'TOOL_FORMAT_RETRIES_EXCEEDED'].includes(res.code)) {
          const prior = checkpoint?.resume;
          const files = [...new Set([...(prior?.filesChanged || []), ...res.resume.filesChanged,
            ...res.confirmedWrites.filter(p => typeof p === 'string')])];
          const done = [...new Set([...(prior?.done || []), ...res.resume.done, ...files.map(p => '已改文件：' + p)])];
          const remaining = [...new Set([...(prior?.remaining || []), ...res.resume.remaining])].filter(item =>
            !done.includes(item.replace(/^待办：(\(进行中\) )?/, '完成待办：')));
          res.resume = JSON.parse(JSON.stringify({ ...res.resume, filesChanged: files, done, remaining },
            (_, value) => typeof value === 'string' ? redact(value) : value));
          return res;
        }
      }
      return verified(res, res.activeProviderId || member.id, 'writer', res.activeModel || task.model);
    } else {
      // Only an executor registered with the product's sandbox can write. A B6 toggle alone is insufficient.
      const executor = member.executor || getExecutor(member.id);
      if (!executor || !member.subscription) throw Error('写手缺少已登记的沙盒执行器或逐次计费接口：' + member.id);
      let started = false;
      const unavailable = run.desktopWork && isExternalUnavailable(member.id);
      try {
        res = unavailable ? { ok: false, error: 'CLI_UNAVAILABLE' } : await invoke({ provider: member.billingProvider || member.id, model: task.model,
          strength: task.strength, promptText: instruction, purpose: 'work' }, async () => {
          started = true;
          const handle = executor.start({ ...task, instruction: run.documentSpec
            ? instruction + '\n仅交付安排的文档文件。宿主负责验证，不要写或跑测试脚本。' : instruction, mode: task.capability === 'projectWrite' ? 'workspace-write' : 'read-only' },
            binding, { signal: run.signal, timeoutMs: taskTimeoutMs });
          const progress = ev => {
            if (ev.type === 'changed') onProgress(member.id, '已写入 ' + redact(ev.path));
            if (ev.type === 'tool_start') onProgress(member.id, ev.label);
            if (ev.type === 'tool_end') onProgressSettled();
          };
          handle.events?.on?.(progress);
          try { return await handle.result; }
          finally { handle.events?.off?.(progress); }
        });
      } catch (error) {
        if (!started || !run.desktopWork) throw error;
        res = { ok: false, error: 'CLI_FAILED', detail: error.message };
      }
      if (run.desktopWork && (started || unavailable) && !res?.ok && !run.signal.aborted && res?.error !== 'CANCELLED') {
        if (started) onExternalFailure(member.id, res?.error, res?.detail);
        const fallback = (run.desktopFallbacks || []).find(candidate => {
          const next = findProjectMember(getRoster(), candidate.memberId, 'writer', candidate.model);
          return next && (next.provider || getProvider(next.id))?.supportsToolCalls;
        });
        if (fallback) {
          const why = res?.error === 'TIMEOUT' ? '超时' : !unavailable ? '执行失败' : '';
          const label = member.label || (member.id === 'openai' ? 'GPT（Codex CLI）' : member.id);
          onWriterTakeover(fallback.memberId, task);
          onProgress(fallback.memberId, '已接手（' + (why ? label + ' ' + why + '，暂不可用' : label + ' 暂不可用') + '）');
          // Keep the same isolated working copy and take only changes within the already approved task scope.
          const resumedTask = { ...task, providerId: fallback.memberId, model: fallback.model,
            strength: fallback.defaultStrength, planFirst: false,
            instruction: instruction + '\n外部写手已中止。先检查当前文件，保留有效修改，再完成任务。' };
          const result = await write(resumedTask, binding, [], []);
          return { ...result, activeProviderId: result.activeProviderId || fallback.memberId,
            activeModel: result.activeModel || fallback.model };
        }
      }
      run.featureEvidence.calls.push({ member: member.id, role: 'writer', taskId: task.id, feature: task.feature, requestedModel: task.model, model: res?.actualModel || res?.observedModel || null, usage: res?.usage || null });
    }
    if (res?.ok && member.subscription && member.pinnedFamily && !res.actualModel && !res.observedModel) {
      return { ...res, observedModel: null, family: member.pinnedFamily };
    }
    return verified(res, member.id, 'writer', task.model);
  }
  async function review({ feature, tasks, acceptance, diff, test }) {
    const selection = reviewer(tasks);
    if (!selection) throw Error('没有可用于该功能的已授权异厂复核员');
    const writers = new Set(tasks.map(t => t.writerFamily));
    for (const call of run.featureEvidence.calls) {
      if (call.role === 'writer' && call.model && tasks.some(t => t.id === call.taskId)) {
        writers.add(resolveModelVendorPolicy(call.model, call.member).vendor);
      }
    }
    const messages = [
      { role: 'system', content: '对照验收条目、实际测试退出码及完整改动，审查整个功能一次。只报 P1（不可用或回归）和 P2（用户实际会遇到的问题）。每项定位到负责的 taskId 与该任务文件 path。返回 JSON {"findings":[{"severity":"P1","taskId":"T1","path":"a.js","detail":"具体现象"}],"checked":["验收项ID"]}。无问题则 findings 为空。' },
      { role: 'user', content: redact(JSON.stringify({ feature, tasks: tasks.map(({ id, instruction, writeScope, acceptanceIds }) => ({ id, instruction, writeScope, acceptanceIds })),
        acceptance, testCommand: run.testCommand, exitCode: test.exitCode,
        steps: (test.steps || []).map(s => ({ exitCode: s.exitCode, stdout: s.stdout, stderr: s.stderr })),
        files: diff.files.map(({ path, status, diffText }) => ({ path, status, diffText })) })) },
    ];
    const receipts = run.featureEvidence.reviewReceipts ||= [];
    const candidates = [selection, ...(run.desktopReviewers || [])].filter(candidate =>
      !writers.has(resolveModelVendorPolicy(candidate.model, candidate.providerId).vendor));
    if (!candidates.length) throw Error('没有可用的异厂评审专家');
    const first = candidates[0];
    const firstVendor = resolveModelVendorPolicy(first.model, first.providerId).vendor;
    const fallback = candidates.find(candidate => candidate.providerId !== first.providerId &&
      resolveModelVendorPolicy(candidate.model, candidate.providerId).vendor !== firstVendor);
    let authFailure;
    for (const candidate of [first, fallback].filter(Boolean)) {
      const member = pick(candidate.providerId, 'reviewer', candidate.model);
      const send = sendChat(member, { ...candidate, feature: feature.name }, 'reviewer');
      const input = messages.slice();
      onReviewStart(member.id, feature);
      onProgress(member.id, '正在检查交付…');
      try {
        for (let attempt = 1; attempt <= 2; attempt++) {
          const result = await send(input);
          if (run.desktopWork && !result?.ok && (['AUTH', 'NO_KEY'].includes(result?.error) ||
            result?.status === 401 || /Invalid Authentication/i.test(result?.detail || ''))) {
            authFailure = { member, detail: redact(result.detail || result.error),
              fallbackId: candidate === first ? fallback?.providerId : undefined };
            break;
          }
          const res = verified(result, member.id, 'reviewer', candidate.model);
          if (writers.has(res.family)) throw Error('复核员实际回显与功能写手同厂');
          const raw = redact(String(res.message?.content || ''));
          const record = { feature: feature.name, model: res.observedModel, attempt, raw };
          receipts.push(record);
          let parsed;
          try { parsed = parseReviewReceipt(raw, acceptance, tasks); }
          catch (err) {
            record.error = err.message;
            if (attempt === 2) throw Error('功能审查回执重答失败：' + err.message);
            input.push({ role: 'assistant', content: raw }, { role: 'user', content: JSON.stringify({
              validationError: err.message, request: '根据同一批证据，重新提交完整 JSON 回执。' }) });
            continue;
          }
          onReviewSettled();
          onReviewFinished(member.id, feature, parsed.findings.length);
          return { ok: true, reviewerProviderId: member.id, reviewerFamily: res.family, reviewerModel: res.observedModel,
            calls: attempt, verdict: parsed.findings.length ? 'fail' : 'pass', findings: parsed.findings,
            unmetAcceptanceIds: [], summary: parsed.findings.map(f => f.detail).join('、') };
        }
      } catch (error) {
        if (!authFailure || run.signal.aborted) throw error;
        authFailure.detail += '；备用评审：' + redact(error.message);
        break;
      } finally {
        onReviewSettled();
      }
      onReviewAuthFailure(authFailure.member.id, authFailure.fallbackId);
    }
    if (run.signal.aborted) throw Error('项目已停止');
    throw Object.assign(Error(authFailure.detail), { code: 'REVIEW_AUTH',
      userFacing: (authFailure.member.label || getProvider(authFailure.member.id)?.label || authFailure.member.id) +
        ' 的 key 无效，去设置里重贴，或换一位评审专家' });
  }
  return { write, review };
}

module.exports = { createFeatureMembers };
