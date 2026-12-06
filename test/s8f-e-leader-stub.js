'use strict';

// S8F-E：对指定包根跑一次「负责人出草稿」，证明 skills/leader/SKILL.md 与
// skills/library/*/SKILL.md 在打包产物里真的可读，而不是只验证进程能启动。
//
// 用法：node test/s8f-e-leader-stub.js [--root <包根>] [--json]
// 默认 root 为仓库根；解包 asar / 临时安装 CLI 后可指向对应根目录。

if (require.main === module) require('./_isolate-env');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function noDotEnv(root) {
  // 负责人草稿用桩 provider，不需要任何密钥；先把包内 env 模块的读取口封住，
  // 避免为了证明「能出草稿」反而去读真实 .env。
  try {
    const env = require(path.join(root, 'providers', 'env.js'));
    env.get = () => '';
    env.hasKey = () => false;
  } catch (_) {}
}

async function main() {
  const root = fs.realpathSync(path.resolve(argValue('--root', path.join(__dirname, '..'))));
  const json = process.argv.includes('--json');
  noDotEnv(root);

  const { loadLeaderSkill, createProjectManager } = require(path.join(root, 'project', 'run.js'));
  const { listSkillsInLibrary, loadSkillFromLibrary } = require(path.join(root, 'workers', 'harness-tools.js'));
  const { createWorkerRegistry } = require(path.join(root, 'workers'));
  let createGroupChat = null;
  try { ({ createGroupChat } = require(path.join(root, 'group-chat.js'))); } catch (_) {}
  const { parseTestCommand } = require(path.join(root, 'project', 'test-runner.js'));

  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    try { fn(); passed++; if (!json) console.log('ok', name); }
    catch (error) { failed++; console.error(json ? `FAIL ${name}: ${error.message}` : name, json ? '' : error); }
  };

  const skillPath = path.join(root, 'skills', 'leader', 'SKILL.md');
  const leader = loadLeaderSkill(skillPath);
  check('负责人 SKILL.md 可读且非空', () => {
    if (!leader.ok) throw new Error(`${leader.error}: ${leader.detail || ''}`);
    if (!leader.content || leader.content.length < 100) throw new Error('SKILL 内容过短');
    if (!/负责人/.test(leader.content)) throw new Error('SKILL 内容不像负责人说明书');
  });

  const libraryRoot = path.join(root, 'skills', 'library');
  const listed = listSkillsInLibrary(libraryRoot);
  check('技能库列出 6 本 SKILL', () => {
    if (!listed.ok) throw new Error('listSkillsInLibrary 失败');
    const names = listed.skills.map((s) => s.name).sort();
    const expected = ['code', 'permission', 'ppt', 'report', 'review', 'ui-design'];
    if (JSON.stringify(names) !== JSON.stringify(expected)) {
      throw new Error(`技能库清单不符：${JSON.stringify(names)}`);
    }
  });
  const oneSkill = loadSkillFromLibrary({ name: 'ui-design', libraryRoot });
  check('单本技能 SKILL.md 可读', () => {
    if (!oneSkill.ok) throw new Error(`${oneSkill.error}: ${oneSkill.detail || ''}`);
    if (!oneSkill.content || oneSkill.content.length < 100) throw new Error('技能内容过短');
  });

  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's8fe-draft-')));
  const folder = path.join(tempRoot, 'demo');
  fs.mkdirSync(folder);
  const events = [];
  const calls = [];
  const plan = {
    goal: 'S8F-E 打包冒烟：负责人出草稿',
    statusSummary: '空目录，验证负责人规划链',
    acceptance: [{ id: 'A1', text: '草稿结构完整且测试命令可解析' }],
    testCommand: 'node --test',
    roundPlan: {
      title: '打包冒烟草稿',
      tasks: [{
        id: 'T1',
        title: '写一个最小可验证文件',
        providerId: 'deepseek',
        model: 'deepseek-v4-pro',
        selectionReason: '桩 provider 验证负责人草稿链路',
        quotaSource: 'DeepSeek API 按量',
        capability: 'projectWrite',
        writeScope: ['index.html'],
        acceptanceIds: ['A1'],
        instruction: '交付一个最小 index.html 并让 node --test 通过',
        dependsOn: [],
      }],
    },
  };
  const provider = {
    id: 'deepseek',
    projectChat: async (request) => {
      calls.push(request);
      return { ok: true, message: { role: 'assistant', content: JSON.stringify(plan) } };
    },
  };
  const manager = createProjectManager({
    spaceId: 'spc-s8fe-draft',
    memberDataDir: tempRoot,
    autonomyDataDir: tempRoot,
    autonomyEventsV2: true,
    lockDir: path.join(tempRoot, 'locks'),
    backupBaseDir: path.join(tempRoot, 'backups'),
    groupChat: createGroupChat ? createGroupChat({ spaceId: 'spc-s8fe-draft', getProvider: () => null, availabilityOf: async () => false }) : null,
    getProvider: (id) => (id === 'deepseek' ? provider : null),
    projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' }),
    onEvent: (event) => events.push(event.type),
    workerRegistry: createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
  });

  try {
    const bound = manager.bindFolder(folder);
    check('绑定临时项目目录', () => {
      if (!bound.ok) throw new Error(JSON.stringify(bound));
    });
    let proposed = await manager.proposeProject({
      folderId: bound.folder.folderId,
      text: '做一个显示今天日期的网页',
      skipClarification: true,
      providerId: 'deepseek',
      prePlanWebSearch: false,
    });
    if (!proposed.ok && proposed.error === 'PAID_DRAFTING_UNAUTHORIZED' && proposed.draftingCard) {
      const card = proposed.draftingCard;
      const decided = manager.decidePendingDraftingCard({
        cardId: card.cardId,
        decision: 'approve',
        expectedModeRevision: card.modeRevision,
      });
      if (!decided.ok) throw new Error(`草稿授权失败：${JSON.stringify(decided)}`);
      proposed = await manager.proposeProject({
        folderId: bound.folder.folderId,
        text: '做一个显示今天日期的网页',
        skipClarification: true,
        providerId: 'deepseek',
        prePlanWebSearch: false,
        draftingCardId: card.cardId,
        draftingApprovalRef: decided.approvalRef,
      });
    }
    check('负责人出草稿成功', () => {
      if (!proposed.ok) throw new Error(JSON.stringify(proposed));
      const draft = proposed.draft;
      if (!draft) throw new Error('缺少 draft');
      if (!draft.dispatchable) throw new Error('draft.dispatchable 为 false');
      if (draft.goal !== plan.goal) throw new Error(`草稿目标不符：${draft.goal}`);
      if (!parseTestCommand(draft.testCommand).ok) throw new Error(`测试命令不可解析：${draft.testCommand}`);
      if (!draft.roundPlan || !draft.roundPlan.tasks || draft.roundPlan.tasks[0].providerId !== 'deepseek') throw new Error('草稿任务缺少 deepseek');
    });
    check('负责人确实调用了模型（非模板假草稿）', () => {
      if (calls.length < 1) throw new Error('provider.projectChat 未被调用');
    });
    check('发出 project-draft-ready 事件', () => {
      if (!events.includes('project-draft-ready')) throw new Error(`事件缺失：${events.join(',')}`);
    });
  } finally {
    manager.closeMemberStores();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  if (json) console.log(JSON.stringify({ root, passed, failed, leaderPath: leader.path, library: listed.skills.map((s) => s.name) }));
  else console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
