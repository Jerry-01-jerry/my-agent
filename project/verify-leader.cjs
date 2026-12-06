'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectManager } = require('./run');
const { createGroupChat } = require('../group-chat');
const providers = require('../providers');
const { createWorkerRegistry } = require('../workers');

const request = '帮我给「AI码池」做一个宣传网页，网址 https://ai-code-pool.netlify.app，给想找 AI 邀请码的人看的，要好看';

async function verifyLeader({ id, config, getProvider, availability, requestPageResponse, listProjectMembers, stub = false }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kal-draft-')));
  const folder = path.join(root, 'demo');
  fs.mkdirSync(folder);
  const spaceId = 'spc-kal-demo';
  const observations = [];
  const provider = getProvider(id);
  const observe = async (messages, options) => {
    const response = await provider.projectChat(messages, options);
    observations.push({ requested: options.model, observed: response.observedModel || null,
      usage: response.usage || null, error: response.error || null });
    return response;
  };
  const manager = createProjectManager({
    spaceId, memberDataDir: root, autonomyDataDir: root, autonomyEventsV2: true,
    lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
    groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
    workerRegistry: createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
    projectAvailabilityOf: availability, getHostConfigMap: () => config, requestPageResponse, listProjectMembers,
    getProvider: memberId => memberId === id ? { ...provider, projectChat: observe } : getProvider(memberId),
  });
  try {
    const bound = manager.bindFolder(folder);
    if (!bound.ok) throw Error(bound.error);
    const payload = { text: request, providerId: id };
    let res = await manager.proposeProject(payload);
    if (res.draftingCard) {
      const granted = manager.decidePendingDraftingCard({ cardId: res.draftingCard.cardId, decision: 'approve' });
      if (!granted.ok) throw Error(granted.error);
      payload.draftingApprovalRef = granted.approvalRef;
      res = await manager.proposeProject(payload);
    }
    const questions = res.clarification;
    if (res.needsClarification) {
      if (id === 'kimi' && !stub) await new Promise(resolve => setTimeout(resolve, 25000));
      res = await manager.proposeProject({ ...payload, requirementId: res.requirementId, skipClarification: true });
    }
    if (!res.ok || !res.draft) throw Error([res.error, res.detail].filter(Boolean).join(' '));
    const { goal, testCommand, roundPlan, collapsibleDetails, dispatchable } = res.draft;
    return { stub, request, folder, observations, questions, goal, testCommand, roundPlan, collapsibleDetails, dispatchable,
      generatedFiles: fs.readdirSync(folder), executionRounds: 0, testExitCode: null, spend: res.draft.draftingUsed || null };
  } finally { manager.closeMemberStores(); }
}

if (require.main === module) {
  const id = process.argv[2] || 'kimi';
  const logPath = path.join(__dirname, '../docs/real-run-k-al.log');
  async function main() {
    if (!['kimi', 'doubao'].includes(id)) throw Error('请选择 kimi 或 doubao');
    const config = providers.loadHostReviewerConfig();
    if (!config[id]?.apiKey) throw Error('宿主未配置所选模型');
    return verifyLeader({ id, config, getProvider: providers.getProvider,
      availability: memberId => providers.projectAvailabilityOf(memberId, config) });
  }
  main().then(result => {
    fs.writeFileSync(logPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
    console.log(logPath, result.observations.map(item => item.observed), result.dispatchable);
  }, error => {
    // The product sanitizes provider errors. Keep unknown external details out of the persistent log.
    const detail = require('../providers/chat-completions').sanitizeErrorDetail(String(error.message));
    fs.writeFileSync(logPath, JSON.stringify({ id, error: detail }) + '\n', { mode: 0o600 });
    console.error(detail);
    process.exitCode = 1;
  });
}
module.exports = { verifyLeader };
