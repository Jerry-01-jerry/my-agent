'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createProjectManager } = require('./run');
const { createWorkerRegistry } = require('../workers');
const { createGroupChat } = require('../group-chat');
const { sanitizeErrorDetail } = require('../providers/chat-completions');

const goal = '为校园迎新服务设计离线登记、恢复联网后合并和人工纠错三个环节。重复姓名能否用于合并？多人同时修改时以谁为准？请负责人召集圆桌比较两种拆法，独立核对一项结论，最后出可执行的任务单。只出计划。';

async function verifyDraft({ text = goal, config, getProvider, getReviewerProvider, availability, confirm, settings = {}, onProgress = () => {}, inspect }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-')));
  const folder = path.join(root, 'demo');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'smoke.test.js'), [
    "const fs = require('node:fs');",
    "require('node:test').test('项目计划已落盘', () => {",
    "  require('node:assert/strict').match(fs.readFileSync('PROJECT.md', 'utf8'), /登记|任务/);",
    "});",
  ].join('\n'));
  const evidence = { goal: text, folder, events: [], calls: [], approvals: [], notices: [], executionRounds: 0, testExitCode: null };
  const spaceId = 'spc-collaboration-demo';
  const manager = createProjectManager({ spaceId, autonomyEventsV2: true, memberDataDir: root, autonomyDataDir: root,
    lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'), getHostConfigMap: () => config,
    getCollaborationSettings: () => ({ tier: 'balanced', roundtableMaxRounds: 1, ...settings }),
    workerRegistry: createWorkerRegistry(), projectAvailabilityOf: availability, getReviewerProvider,
    groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
    getProvider: id => {
      const provider = getProvider(id);
      if (!provider?.projectChat) return null;
      return { ...provider, async projectChat(messages, options) {
        const result = await provider.projectChat(messages, options);
        evidence.calls.push({ provider: id, model: result.observedModel || null, usage: result.usage || null, error: result.error || null });
        return result;
      } };
    },
    onEvent: event => { if (event.type.startsWith('roundtable:')) evidence.events.push(event); },
    appendLog: entry => { if (entry.kind === 'notice') evidence.notices.push(sanitizeErrorDetail(entry.text)); },
  });
  try {
    if (!manager.bindFolder(folder).ok) throw Error('临时项目绑定失败');
    const payload = { text, providerId: 'deepseek', prePlanWebSearch: false };
    let result = await manager.proposeProject(payload);
    for (let i = 0; result.draftingCard && i < 3; i++) {
      const card = result.draftingCard;
      if (!await confirm(card)) throw Error('未同意调用预算');
      const approved = manager.decidePendingDraftingCard({ cardId: card.cardId, decision: 'approve' });
      if (!approved.ok) throw Error(approved.detail || approved.error);
      evidence.approvals.push({ members: card.quotaSource, budget: card.budget });
      payload.draftingApprovalRef = approved.approvalRef;
      result = await manager.proposeProject(payload);
    }
    if (result.needsClarification) {
      result = await manager.proposeProject({ ...payload, requirementId: result.requirementId, skipClarification: true });
    }
    if (!result.draft) throw Error(result.detail || result.error || '没有计划');
    evidence.draft = result.draft;
    evidence.roleCards = manager.getState().roleCards;
    if (inspect) await inspect(evidence, manager, root);
    const test = require('node:child_process').spawnSync(process.execPath, ['--test'], { cwd: folder });
    evidence.testExitCode = test.status;
    if (test.status !== 0) throw Error('落盘计划测试未通过，退出码 ' + test.status);
    evidence.status = 'completed';
    return evidence;
  } catch (err) {
    evidence.status = 'failed';
    evidence.error = sanitizeErrorDetail(err.message);
    throw err;
  } finally {
    evidence.files = fs.readdirSync(folder);
    manager.closeMemberStores();
    onProgress(evidence);
  }
}

async function runProof(name, opts) {
  const providers = require('../providers');
  const rl = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stdout });
  const config = providers.loadHostReviewerConfig();
  try {
    await verifyDraft({ ...opts, config, getProvider: providers.getProvider,
      availability: async id => ['deepseek', 'doubao', 'kimi', 'zhipu', 'gemini'].includes(id)
        ? providers.projectAvailabilityOf(id, config) : { available: false },
      confirm: async card => (await rl.question(card.quotaSource + '，调用和花费上限 ' + JSON.stringify(card.budget) + '。同意？[y/N] ')).trim().toLowerCase() === 'y',
      onProgress: evidence => {
        const file = path.join(__dirname, '../docs/real-run-' + name + '.log');
        fs.writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
        console.log(evidence.status, file);
      } });
  } finally { rl.close(); }
}
function checkS3(evidence) {
  if (!evidence.draft.collapsibleDetails?.roundtable || !evidence.events.some(e => e.status === 'verified')
    || !Object.keys(evidence.roleCards || {}).length) throw Error('缺少已复现的圆桌决定或角色卡');
}
if (require.main === module) runProof('s3', { inspect: checkS3 }).catch(err => {
  console.error(sanitizeErrorDetail(err.message)); process.exitCode = 1;
});
module.exports = { verifyDraft, runProof, checkS3 };
