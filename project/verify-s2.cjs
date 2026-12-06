'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectManager } = require('./run');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const { freezeAutonomyCard } = require('./leader-budget');
const { computeTestConfigFingerprint, parseTestCommand } = require('./test-runner');
const { createFolderRegistry } = require('./files');

const goal = '给候车厅交付一组中英文欢迎词，分别新建 zh.txt 和 en.txt，内容为“欢迎”和“Welcome”，作为同一个功能交付，两个独立文件同时做；使用现有测试。';
const testCommand = 'node --test';
const spaceId = 'spc-feature-proof';
const ids = ['kimi', 'doubao'];

async function verifyS2({ getProvider, config, confirm, onProgress = () => {}, onProjectUpdate, keep = true, verifyTier = false }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's2-feature-')));
  const folder = path.join(root, 'welcome');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'welcome.test.js'), [
    "const { test } = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    ...[['zh.txt', '欢迎'], ['en.txt', 'Welcome']].map(([file, value]) =>
      'test(' + JSON.stringify(file) + ', () => assert.equal(fs.readFileSync(' + JSON.stringify(file) + ', "utf8").trim(), ' + JSON.stringify(value) + '));'),
  ].join('\n'));
  const models = Object.fromEntries(ids.map(id => [id, config[id]?.model || getProvider(id).DEFAULT_MODEL]));
  const record = { request: goal, folder, approvals: [], leader: [], files: [], rounds: 0 };
  const observed = id => {
    const provider = getProvider(id);
    return provider && { ...provider, async projectChat(messages, opts) {
      const result = await provider.projectChat(messages, opts);
      if (id === 'doubao' && messages[0].content.includes('审查计划')) {
        record.planReviewCall = { id, observed: result.observedModel, usage: result.usage };
      }
      if (id === 'kimi' && messages[0].content.includes('负责人说明书')) record.leader.push({ observed: result.observedModel, usage: result.usage });
      return result;
    } };
  };
  const pm = createProjectManager({ spaceId, autonomyEventsV2: true, memberDataDir: root, autonomyDataDir: root,
    lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
    groupChat: createGroupChat({ spaceId, getProvider: observed, availabilityOf: async () => false }),
    workerRegistry: createWorkerRegistry({ apiWriterOptions: { getHostConfig: id => config[id] || {} } }),
    getHostConfigMap: () => config, getProvider: observed,
    getCollaborationSettings: () => ({ tier: verifyTier ? 'best' : 'balanced', defaultMode: 'auto' }),
    projectAvailabilityOf: async id => ({ available: ids.includes(id) }),
    onEvent: event => {
      if (event.type === 'project-update') onProjectUpdate?.(event, pm);
      if (event.type !== 'project-paused') return;
      const action = event.action;
      Promise.resolve().then(() => confirm(action.detail)).then(yes => {
        record.approvals.push({ type: action.type, decision: yes, realFilesBeforeApproval: fs.readdirSync(folder) });
        pm.resolveAction({ ...action, decision: yes ? 'approve' : 'reject' });
      }, () => pm.resolveAction({ ...action, decision: 'stop' }));
    },
  });
  try {
    const bound = pm.bindFolder(folder);
    if (!bound.ok) throw Error(bound.error);
    // Muse 12-04 23:40：写手每轮工具调用都算一次调用，12-04 23:35 均衡档豆包两个写手用了 15 次就撞 16 次上限；钱上限仍是 3 元。
    const maxCalls = verifyTier ? 24 : 24;
    const budget = { estimatedCalls: verifyTier ? 8 : 7, maxCalls, estimatedSpend: [], maxSpend: [{ unit: 'cny_fen', amount: 300 }],
      acceptanceReserve: { calls: 1, spend: [] }, estimateRevision: 1, draftingUsed: { calls: 0, spend: [] } };
    const planReview = verifyTier ? '豆包先审 Kimi 的计划' : '均衡档触发计划审查时由豆包审 Kimi 的计划';
    if (!await confirm('允许在临时项目使用 Kimi 起草与成品审查、豆包写两个文件，' + planReview + '，总上限 3 元、' + maxCalls + ' 次调用？')) throw Error('用户取消授权');
    const snapshot = pm.getAutonomyReferenceTable({ includeMultiModels: true });
    const binding = createFolderRegistry().bind(folder).binding;
    const fingerprint = computeTestConfigFingerprint(binding, parseTestCommand(testCommand).steps);
    if (!fingerprint.ok) throw Error(fingerprint.error);
    const roles = [['leader','kimi','drafting'],['writer','doubao','work'],['reviewer','kimi','review']];
    const grant = (id, purpose) => ({ provider: id, model: models[id], family: id,
      strength: id === 'kimi' ? 'low' : 'default', purpose, unit: 'cny_fen', maxSpend: 300 });
    const frozen = freezeAutonomyCard({ cardId: 'card-s2-proof', cardVersion: 2, planRevision: 1, priorApprovalRef: null,
      source: 'leader', spaceId, bindingEpoch: pm.getMemberBindingEpoch(), modeRevision: pm.getMemberMode().modeRevision,
      goal, acceptanceIds: ['A1'], testFingerprint: fingerprint.hash, risks: [], deadline: new Date(Date.now() + 1200000).toISOString(),
      roundLeader: { provider: 'kimi', model: models.kimi, family: 'kimi', round: 1, settingsRevision: 1 },
      scopePolicy: { paths: ['zh.txt','en.txt'], acceptanceIds: ['A1'], capabilities: ['projectWrite'], quality: verifyTier ? 'best' : 'balanced' },
      selections: roles.map(([role, id, purpose]) => ({ role, selected: { memberId: id, provider: id, family: id,
        model: models[id], strength: grant(id,purpose).strength, quotaSource: 'API key', paid: true }, alternatives: [],
        selectionReason: '按演示授权', deviationReason: null })),
      referenceSnapshotRef: snapshot.referenceSnapshotRef, budget,
      paidGrants: [...roles.map(([,id,purpose]) => grant(id,purpose)), grant('doubao', 'plan_review')],
      collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
      alternatives: null, assumptions: [], decompositionReason: '两份文件分别实施，一起验收', clarificationRef: null });
    if (!frozen.card) throw Error(JSON.stringify(frozen));
    const approved = pm.approveDraftingCard({ card: frozen.card });
    if (!approved.ok) throw Error(approved.detail || approved.error);
    const payload = { providerId: 'kimi', draftingApprovalRef: approved.approvalRef, testCommand,
      text: goal + ' 本次授权豆包 ' + models.doubao + ' default 负责两项写作，Kimi ' + models.kimi + ' low 复核；验收项 A1 覆盖两份文件，功能名为欢迎词，请直接出计划。' };
    const proposed = await pm.proposeProject(payload);
    if (!proposed.draft) {
      if (proposed.reviewReasons?.length) {
        record.planReviewReasons = proposed.reviewReasons.map(require('../providers/chat-completions').sanitizeErrorDetail);
      }
      throw Error(proposed.detail || proposed.error || '负责人未交出计划');
    }
    const d = proposed.draft;
    record.plan = d.featurePlan;
    if (d.collapsibleDetails?.planReview) record.planReview = d.collapsibleDetails.planReview;
    if (verifyTier) {
      record.settings = pm.getCollaborationSettings();
      if (!record.planReview?.pass || record.planReview.providerId !== 'doubao' || !record.planReviewCall?.observed
        || d.featurePlan?.limit !== 5) throw Error('缺少最好档异厂审计划回执或并发配置');
    }
    record.draftingSpend = d.draftingUsed;
    if (d.featurePlan?.lines.length < 2 || d.featurePlan?.features.length !== 1
      || d.roundPlan.tasks.some(t => t.providerId !== 'doubao' || t.writeScope.some(p => !['zh.txt','en.txt'].includes(p)))) throw Error('负责人计划未拆成获准的两线、一个功能');
    if (!await confirm(d.statusSummary + '\n确认派发？')) throw Error('用户取消派发');
    const dispatch = await pm.dispatchProject({ planId: d.planId, revision: d.revision });
    if (!dispatch.ok) throw Error(dispatch.detail || dispatch.error);
    await dispatch.done;
    const result = pm.getState().lastRun;
    record.rounds = result.round;
    record.evidence = result.featureEvidence;
    record.files = fs.readdirSync(folder);
    record.status = result.status;
    if (result.status !== 'completed') throw Error(result.failReason || result.status);
    if (record.evidence.peakWriters < 2 || record.evidence.reviews.length !== 1 || record.evidence.merges.length !== 1
      || !record.files.includes('en.txt') || !record.files.includes('zh.txt')) throw Error('并发、审查或合并证据不完整');
    if (verifyTier) {
      const history = JSON.parse(fs.readFileSync(path.join(root, 'member-history.json'), 'utf8'));
      record.history = history.records.filter(r => r.runId === result.runId);
      if (record.history.filter(r => r.role === 'writer' && r.outcome === 'pass').length !== 2
        || !record.history.some(r => r.role === 'reviewer')) throw Error('缺少按任务落盘的成员履历');
    }
    return record;
  } catch (error) {
    record.error = record.planReviewReasons?.length === 2
      ? '计划初审：' + record.planReviewReasons[0] + '\n计划重审：' + record.planReviewReasons[1]
      : require('../providers/chat-completions').sanitizeErrorDetail(error.message);
    throw Object.assign(new Error(record.error), { record });
  } finally {
    pm.closeMemberStores();
    if (!keep) fs.rmSync(root, { recursive: true, force: true });
    onProgress(record);
  }
}

if (require.main === module) {
  const providers = require('../providers');
  const readline = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stdout });
  const log = path.join(__dirname, '../docs/real-run-s2.log');
  verifyS2({ config: providers.loadHostReviewerConfig(), getProvider: providers.getProvider,
    confirm: async msg => (await readline.question(msg + ' [y/N] ')).trim().toLowerCase() === 'y',
    onProgress: record => { fs.writeFileSync(log, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 }); console.log(log); },
  }).catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => readline.close());
}
module.exports = { verifyS2 };
