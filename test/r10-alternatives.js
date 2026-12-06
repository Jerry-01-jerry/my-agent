'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectManager, validateRoundPlan } = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const { openAutonomyEventStore, freezeAutonomyCard } = require('../project/autonomy-events');
const { evaluateCandidate, RESIDUAL_RISK_TEXT } = require('../project/candidate-gate');
const { evaluateFrozenCandidateWithBaseline, publishFrozenToBinding, ensureSandboxAppDataLayout } = require('../workers/qoder-writer');
const { createSnapshot, computeTreeHash } = require('../project/snapshot');
const { freezeCandidateToStaging, cleanupReadOnlyStagingDir } = require('../workers/sandbox/launcher');

function snapshotTreeState(dir, { includeProjectMd = false } = {}) {
  const out = {};
  const walk = (relDir) => {
    const absDir = relDir ? path.join(dir, relDir) : dir;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (rel === '.my-agent' || rel.startsWith('.my-agent/')) continue;
      if (!includeProjectMd && rel === 'PROJECT.md') continue;
      const abs = path.join(absDir, ent.name);
      if (ent.isSymbolicLink()) {
        out[rel] = { symlink: fs.readlinkSync(abs) };
      } else if (ent.isDirectory()) {
        walk(rel);
      } else if (ent.isFile()) {
        const buf = fs.readFileSync(abs);
        out[rel] = { size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
      }
    }
  };
  walk('');
  return out;
}

function makeFakeProject(files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r10-f-alt-')));
  const folder = path.join(root, 'project');
  fs.mkdirSync(folder, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(folder, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return { root, folder, dataDir };
}

function readAllProjectText(dir) {
  let buf = '';
  const walk = (relDir) => {
    const absDir = relDir ? path.join(dir, relDir) : dir;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory()) walk(rel);
      else if (ent.isFile()) buf += `\n[${rel}]\n` + fs.readFileSync(abs, 'utf8');
    }
  };
  walk('');
  return buf;
}

function makeWriterExecutor(handler) {
  return {
    start: (task, binding, opts) => ({
      result: Promise.resolve().then(() => handler(task, binding, opts)),
      stop: () => {},
    }),
  };
}

async function runR10AlternativesTests(test) {
  await test('R10-F 独立模式卡面列 N、单份基准、各份估算、合计与「同规格约 N 倍额度」，且禁负责人自动派发', async () => {
    const { root, folder, dataDir } = makeFakeProject({
      'package.json': JSON.stringify({ name: 'indep-card', scripts: { test: 'node test.js' } }),
      'test.js': 'process.exit(0);\n',
      'src/app.js': 'exports.v = 1;\n',
    });
    const spaceId = 'spc-r10f-card';
    const pm = createProjectManager({
      spaceId,
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      autonomyPricingTable: { 'altwriter:kimi-writer': { paid: false, unit: 'calls' } },
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: ['openai', 'deepseek', 'kimi', 'zhipu'].includes(id) }),
      getReviewerProvider: id => id === 'zhipu' ? { projectChat: async () => ({ ok: true, message: { content: '{}' } }) } : null,
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: id => ['openai', 'deepseek', 'kimi'].includes(id)
          ? makeWriterExecutor(() => ({ ok: true, text: 'done' }))
          : null,
      },
    });
    try {
      assert.equal(pm.bindFolder(folder).ok, true);
      assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);

      // 禁止负责人自动派发独立候选
      const leaderTry = await pm.proposeIndependentCandidates({
        goal: '实现三种方案',
        acceptance: [{ id: 'A1', text: '测试通过' }],
        testCommand: 'npm test',
        members: [
          { memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 2 },
          { memberId: 'deepseek', provider: 'deepseek', model: 'deepseek-v4-pro', estimatedCalls: 2 },
        ],
      }, { id: 'project-leader', role: 'leader' });
      assert.equal(leaderTry.ok, false);
      assert.equal(leaderTry.error, 'MODE_FORBIDS_LEADER');
      const leaderPropose = await pm.proposeProject({ text: '负责人偷跑' });
      assert.equal(leaderPropose.ok, false);
      assert.equal(leaderPropose.error, 'MODE_FORBIDS_LEADER');

      const res = await pm.proposeIndependentCandidates({
        goal: '实现三种方案供老板选一',
        acceptance: [{ id: 'A1', text: '通过测试' }],
        testCommand: 'npm test',
        comparisonCalls: 1,
        reviewCalls: 1,
        members: [
          { memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 2 },
          { memberId: 'deepseek', provider: 'deepseek', model: 'deepseek-v4-pro', estimatedCalls: 2 },
          { memberId: 'kimi', provider: 'kimi', model: 'kimi-k3.1-pro', estimatedCalls: 2 },
        ],
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.card.collaboration.mode, 'independent');
      assert.equal(res.card.collaboration.source, 'owner');
      assert.equal(res.card.collaboration.discussionMaxCalls, 0);
      assert.equal(res.card.alternatives.count, 3);
      assert.equal(res.card.alternatives.multiplier, 3);
      assert.equal(res.card.alternatives.selectionRule, 'one');
      assert.equal(res.card.alternatives.perCandidate.length, 3);
      assert.equal(res.draft.singleBaseline.calls, 2);
      assert.equal(res.draft.comparisonAndReviewEstimate.calls, 2);
      assert.equal(res.draft.totalEstimate.calls, 8);
      assert.match(res.draft.multiplierNotice, /同规格约\s*3\s*倍额度/);
      assert.match(res.draft.summaryText, /3 人/);
      assert.match(res.draft.summaryText, /预计共 8 次/);
      assert.doesNotThrow(() => freezeAutonomyCard(res.card));
    } finally {
      pm.closeMemberStores();
      cleanupReadOnlyStagingDir(root);
    }
  });

  await test('R10-F 独立模式同基线各自副本、单写手排队分别冻结、只选中树进测试/复核/发布、落选作废且标记绝不入项目', async () => {
    const { root, folder, dataDir } = makeFakeProject({
      'package.json': JSON.stringify({ name: 'indep-flow', scripts: { test: 'node test.js' } }),
      'test.js': 'const app = require("./src/app"); if (app.winner !== true) process.exit(1);\n',
      'src/app.js': 'exports.winner = false;\n',
    });
    const spaceId = 'spc-r10f-flow';
    let inFlight = 0;
    let maxConcurrency = 0;
    let testCalls = 0;
    let reviewCalls = 0;
    const seenByCand2 = {};
    const pauses = [];
    const testedHashes = [];
    const reviewedFiles = [];

    const registry = {
      ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
      supportsCapability: (id, cap) => (id === 'openai' || id === 'altwriter') && cap === 'projectWrite',
      listRegisteredIds: () => ['openai', 'altwriter', 'zhipu'],
      getWorkerMeta: id => id === 'altwriter'
        ? { id: 'altwriter', family: 'moonshot', model: 'kimi-writer', quotaSource: 'Kimi 免费测试' }
        : createWorkerRegistry({ codexOptions: { binFinder: () => null } }).getWorkerMeta(id),
      listMemberModelDescriptors: () => [
        { memberId: 'openai', provider: 'openai', model: 'codex-cli', vendor: 'openai', capabilities: ['projectWrite', 'projectRead', 'text'], quotaSource: 'ChatGPT Plus', paid: false, supportedStrengths: ['default'], defaultStrength: 'default' },
        { memberId: 'altwriter', provider: 'altwriter', model: 'kimi-writer', vendor: 'moonshot', capabilities: ['projectWrite', 'projectRead', 'text'], quotaSource: '免费', paid: false, supportedStrengths: ['default'], defaultStrength: 'default' },
        { memberId: 'zhipu', provider: 'zhipu', model: 'glm-4.7-flash', vendor: 'zhipu', capabilities: ['text'], quotaSource: '免费', paid: false, supportedStrengths: ['default'], defaultStrength: 'default' },
      ],
      getExecutor: id => {
        if (id === 'openai') {
          return makeWriterExecutor(async (_task, binding) => {
            inFlight++;
            maxConcurrency = Math.max(maxConcurrency, inFlight);
            await new Promise(r => setTimeout(r, 15));
            fs.writeFileSync(path.join(binding.realPath, 'src/app.js'), 'exports.winner = true;\nexports.tag = "CAND1_WINNER_MARKER";\n');
            inFlight--;
            return { ok: true, text: 'CAND1_WINNER_MARKER 方案完成' };
          });
        }
        if (id === 'altwriter') {
          return makeWriterExecutor(async (_task, binding) => {
            inFlight++;
            maxConcurrency = Math.max(maxConcurrency, inFlight);
            seenByCand2.appBefore = fs.readFileSync(path.join(binding.realPath, 'src/app.js'), 'utf8');
            seenByCand2.sawWinnerMarker = seenByCand2.appBefore.includes('CAND1_WINNER_MARKER');
            fs.writeFileSync(path.join(binding.realPath, 'src/app.js'), 'exports.winner = false;\nexports.tag = "CAND2_LOSER_MARKER";\n');
            fs.writeFileSync(path.join(binding.realPath, 'loser-only.txt'), 'CAND2_LOSER_MARKER\n');
            inFlight--;
            return { ok: true, text: 'CAND2_LOSER_MARKER 方案完成' };
          });
        }
        return null;
      },
    };

    const pm = createProjectManager({
      spaceId,
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      autonomyPricingTable: { 'altwriter:kimi-writer': { paid: false, unit: 'calls' } },
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: ['openai', 'altwriter', 'zhipu'].includes(id) }),
      workerRegistry: registry,
      runProjectTests: async (binding) => {
        testCalls++;
        const content = fs.readFileSync(path.join(binding.realPath, 'src/app.js'), 'utf8');
        testedHashes.push(content);
        const passed = content.includes('CAND1_WINNER_MARKER');
        return { ran: true, passed, exitCode: passed ? 0 : 1, durationMs: 5, steps: [{ command: 'npm test', exitCode: passed ? 0 : 1, passed }] };
      },
      getReviewerProvider: id => id === 'zhipu' ? {
        projectChat: async (messages) => {
          reviewCalls++;
          const userMsg = messages.map(m => m.content).join('\n');
          reviewedFiles.push(userMsg);
          return { ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
            message: { content: JSON.stringify({ verdict: 'pass', summary: '候选1通过', unmetAcceptanceIds: [], evidence: [{ acceptanceId: 'A1', file: 'src/app.js', summary: 'ok' }] }) } };
        },
      } : null,
      onEvent: (ev) => {
        if (ev.type === 'project-paused') pauses.push(ev);
      },
    });

    try {
      const initialBaseline = snapshotTreeState(folder);
      assert.equal(pm.bindFolder(folder).ok, true);
      assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);

      const prop = await pm.proposeIndependentCandidates({
        goal: '分别实现并择优发布',
        acceptance: [{ id: 'A1', text: '测试通过' }],
        testCommand: 'npm test',
        members: [
          { memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 },
          { memberId: 'altwriter', provider: 'altwriter', model: 'kimi-writer', estimatedCalls: 1 },
        ],
      });
      assert.equal(prop.ok, true, JSON.stringify(prop));

      const started = await pm.confirmIndependentCandidates({ planId: prop.draft.planId, revision: prop.draft.revision });
      assert.equal(started.ok, true, JSON.stringify(started));

      // 等待进入候选选择暂停
      for (let i = 0; i < 100 && pauses.length === 0; i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      assert.equal(pauses.length, 1);
      const selAction = pauses[0].action;
      assert.equal(selAction.type, 'alternative_selection');
      assert.equal(selAction.candidates.length, 2);

      // 单写手排队、各自副本互不串扰、选前零测试/零复核/零真实写入
      assert.equal(maxConcurrency, 1);
      assert.equal(seenByCand2.sawWinnerMarker, false);
      assert.equal(testCalls, 0);
      assert.equal(reviewCalls, 0);
      assert.deepEqual(snapshotTreeState(folder), initialBaseline);

      const cand1 = selAction.candidates[0];
      const cand2 = selAction.candidates[1];
      assert.ok(fs.existsSync(cand1.stagingDir));
      assert.ok(fs.existsSync(cand2.stagingDir));

      const picked = await pm.selectIndependentCandidate({
        runId: started.runId,
        round: 1,
        candidateId: cand1.candidateId,
        candidateVersion: cand1.candidateVersion,
        requestId: 'pick-win-1',
      });
      assert.equal(picked.ok, true, JSON.stringify(picked));
      assert.equal(picked.treeHash, cand1.treeHash);

      await started.done;
      const finalRun = pm.getState().lastRun;
      assert.equal(finalRun.status, 'completed', finalRun.failReason);
      assert.equal(testCalls, 1);
      assert.equal(reviewCalls, 1);
      assert.equal(fs.existsSync(cand2.stagingDir), false); // 落选副本已销毁作废
      assert.equal(reviewedFiles.some(t => t.includes('CAND2_LOSER_MARKER')), false);
      assert.equal(fs.existsSync(path.join(folder, 'loser-only.txt')), false);
      const allProjectText = readAllProjectText(folder);
      assert.ok(allProjectText.includes('CAND1_WINNER_MARKER'));
      assert.equal(allProjectText.includes('CAND2_LOSER_MARKER'), false);

      pm.closeMemberStores();
      // 验证 v2 事件日志里所有树引用都绑定 cand1.treeHash
      const store = openAutonomyEventStore({ dataDir, spaceId, authorize: () => true, supportedVersions: [1, 2],
        groupSettings: { spaceId, autonomyEventsV2: true } });
      try {
        const events = store.read().events;
        const frozenEvents = events.filter(e => e.action === 'alternative.frozen');
        assert.equal(frozenEvents.length, 2);
        assert.deepEqual(frozenEvents[0].host.baselineRef, frozenEvents[1].host.baselineRef);
        for (const act of ['alternative.selected', 'test.started', 'test.finished', 'review.decided', 'publish.started', 'publish.finished']) {
          const ev = events.find(e => e.action === act);
          assert.ok(ev, `缺少 v2 事件 ${act}`);
          assert.equal(ev.host.treeRef.sha256, cand1.treeHash, `${act} treeRef 必须绑定获选候选树`);
        }
      } finally {
        store.close();
      }
    } finally {
      pm.closeMemberStores();
      cleanupReadOnlyStagingDir(root);
    }
  });

  await test('R10-F 两窗各选不同候选只准一次选择与一次发布，同键同文幂等、异文冲突', async () => {
    const { root, folder, dataDir } = makeFakeProject({
      'package.json': JSON.stringify({ name: 'two-win', scripts: { test: 'node test.js' } }),
      'test.js': 'process.exit(0);\n',
      'src/app.js': 'exports.v = 0;\n',
    });
    const spaceId = 'spc-r10f-twowin';
    const pauses = [];
    let publishCount = 0;

    const pm = createProjectManager({
      spaceId,
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      autonomyPricingTable: { 'altwriter:kimi-writer': { paid: false, unit: 'calls' } },
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: ['openai', 'altwriter', 'zhipu'].includes(id) }),
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        supportsCapability: (id, cap) => (id === 'openai' || id === 'altwriter') && cap === 'projectWrite',
        listRegisteredIds: () => ['openai', 'altwriter', 'zhipu'],
        getWorkerMeta: id => id === 'altwriter'
          ? { id: 'altwriter', family: 'moonshot', model: 'kimi-writer', quotaSource: '免费' }
          : createWorkerRegistry({ codexOptions: { binFinder: () => null } }).getWorkerMeta(id),
        listMemberModelDescriptors: () => [
          { memberId: 'openai', provider: 'openai', model: 'codex-cli', vendor: 'openai', capabilities: ['projectWrite'], quotaSource: '订阅', paid: false, supportedStrengths: ['default'], defaultStrength: 'default' },
          { memberId: 'altwriter', provider: 'altwriter', model: 'kimi-writer', vendor: 'moonshot', capabilities: ['projectWrite'], quotaSource: '免费', paid: false, supportedStrengths: ['default'], defaultStrength: 'default' },
        ],
        getExecutor: id => makeWriterExecutor((_t, binding) => {
          fs.writeFileSync(path.join(binding.realPath, 'src/app.js'), `exports.choice = "${id}";\n`);
          return { ok: true, text: `${id} done` };
        }),
      },
      runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
      getReviewerProvider: id => id === 'zhipu' ? {
        projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
          message: { content: JSON.stringify({ verdict: 'pass', summary: 'ok', unmetAcceptanceIds: [], evidence: [] }) } }),
      } : null,
      onBeforePublishApply: () => { publishCount++; },
      onEvent: ev => { if (ev.type === 'project-paused') pauses.push(ev); },
    });

    try {
      assert.equal(pm.bindFolder(folder).ok, true);
      assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);
      const prop = await pm.proposeIndependentCandidates({
        goal: '双窗竞选',
        acceptance: [{ id: 'A1', text: 'pass' }],
        testCommand: 'npm test',
        members: [
          { memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 },
          { memberId: 'altwriter', provider: 'altwriter', model: 'kimi-writer', estimatedCalls: 1 },
        ],
      });
      const started = await pm.confirmIndependentCandidates({ planId: prop.draft.planId, revision: prop.draft.revision });
      for (let i = 0; i < 100 && pauses.length === 0; i++) await new Promise(r => setTimeout(r, 10));
      const [c1, c2] = pauses[0].action.candidates;

      const [resA, resB] = await Promise.all([
        pm.selectIndependentCandidate({ runId: started.runId, round: 1, candidateId: c1.candidateId, candidateVersion: c1.candidateVersion, requestId: 'win-a' }),
        pm.selectIndependentCandidate({ runId: started.runId, round: 1, candidateId: c2.candidateId, candidateVersion: c2.candidateVersion, requestId: 'win-b' }),
      ]);
      const successes = [resA, resB].filter(r => r.ok);
      const rejects = [resA, resB].filter(r => !r.ok);
      assert.equal(successes.length, 1);
      assert.equal(rejects.length, 1);
      assert.equal(rejects[0].error, 'ALTERNATIVE_ALREADY_SELECTED');

      const winner = successes[0].candidateId === c1.candidateId ? c1 : c2;
      const winReqId = successes[0].candidateId === c1.candidateId ? 'win-a' : 'win-b';
      const loser = winner === c1 ? c2 : c1;

      const retrySame = await pm.selectIndependentCandidate({ runId: started.runId, round: 1, candidateId: winner.candidateId, candidateVersion: winner.candidateVersion, requestId: winReqId });
      assert.equal(retrySame.ok, true);
      assert.equal(retrySame.repeated, true);

      const retryConflict = await pm.selectIndependentCandidate({ runId: started.runId, round: 1, candidateId: loser.candidateId, candidateVersion: loser.candidateVersion, requestId: winReqId });
      assert.equal(retryConflict.ok, false);
      assert.equal(retryConflict.error, 'REQUEST_CONFLICT');

      await started.done;
      assert.equal(pm.getState().lastRun.status, 'completed');
      assert.equal(publishCount, 1);
      const written = fs.readFileSync(path.join(folder, 'src/app.js'), 'utf8');
      assert.ok(written.includes(winner.memberId));
      assert.equal(written.includes(loser.memberId), false);
    } finally {
      pm.closeMemberStores();
      cleanupReadOnlyStagingDir(root);
    }
  });

  await test('R10-F 过期批准零执行零写入（确认前过期与选定后发布前过期）', async () => {
    const { root, folder, dataDir } = makeFakeProject({
      'package.json': JSON.stringify({ name: 'expired', scripts: { test: 'node test.js' } }),
      'test.js': 'process.exit(0);\n',
      'src/app.js': 'exports.v = 1;\n',
    });
    let nowMs = Date.parse('2026-11-28T10:00:00.000Z');
    let writerCalls = 0;
    const pauses = [];
    const spaceId = 'spc-r10f-exp';
    const pm = createProjectManager({
      spaceId,
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      qoderSandboxWriter: {}, // keep questionNow hook reachable via memberQuestionOptions
      memberQuestionOptions: { fakeMember: true, now: () => nowMs },
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: () => makeWriterExecutor((_t, binding) => {
          writerCalls++;
          fs.writeFileSync(path.join(binding.realPath, 'src/app.js'), 'exports.v = 2;\n');
          return { ok: true, text: 'done' };
        }),
      },
      runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
      getReviewerProvider: id => id === 'zhipu' ? {
        projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
          message: { content: JSON.stringify({ verdict: 'pass', summary: 'ok', unmetAcceptanceIds: [], evidence: [] }) } }),
      } : null,
      onEvent: ev => { if (ev.type === 'project-paused') pauses.push(ev); },
    });

    try {
      const before = snapshotTreeState(folder);
      assert.equal(pm.bindFolder(folder).ok, true);
      assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);

      // A: 确认前过期
      const propA = await pm.proposeIndependentCandidates({
        goal: '过期测试A',
        acceptance: [{ id: 'A1', text: 'pass' }],
        testCommand: 'npm test',
        deadline: new Date(nowMs + 5000).toISOString(),
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
      });
      nowMs += 6000;
      const confA = await pm.confirmIndependentCandidates({ planId: propA.draft.planId, revision: propA.draft.revision });
      assert.equal(confA.ok, false);
      assert.equal(confA.error, 'APPROVAL_EXPIRED');
      assert.equal(writerCalls, 0);
      assert.deepEqual(snapshotTreeState(folder), before);

      // B: 确认冻结后、选择前过期
      const propB = await pm.proposeIndependentCandidates({
        goal: '过期测试B',
        acceptance: [{ id: 'A1', text: 'pass' }],
        testCommand: 'npm test',
        deadline: new Date(nowMs + 5000).toISOString(),
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
      });
      const startedB = await pm.confirmIndependentCandidates({ planId: propB.draft.planId, revision: propB.draft.revision });
      assert.equal(startedB.ok, true, JSON.stringify(startedB));
      for (let i = 0; i < 100 && pauses.length === 0; i++) await new Promise(r => setTimeout(r, 10));
      const c1 = pauses[0].action.candidates[0];
      nowMs += 6000;
      const selB = await pm.selectIndependentCandidate({ runId: startedB.runId, round: 1, candidateId: c1.candidateId, candidateVersion: c1.candidateVersion, requestId: 'exp-pick' });
      assert.equal(selB.ok, false);
      assert.equal(selB.error, 'APPROVAL_EXPIRED');
      await pm.stop({ runId: startedB.runId });
      await startedB.done;
      assert.deepEqual(snapshotTreeState(folder), before);
    } finally {
      pm.closeMemberStores();
      cleanupReadOnlyStagingDir(root);
    }
  });

  await test('R10-F 选中树被篡改或基线变动停下重验、绝不借用其它候选绿灯', async () => {
    // Subcase A: 篡改选中树
    {
      const { root, folder, dataDir } = makeFakeProject({
        'package.json': JSON.stringify({ name: 'tamper', scripts: { test: 'node test.js' } }),
        'test.js': 'process.exit(0);\n',
        'src/app.js': 'exports.v = 1;\n',
      });
      const spaceId = 'spc-r10f-tamper';
      const pauses = [];
      let candStagingDir = null;
      const pm = createProjectManager({
        spaceId,
        autonomyEventsV2: true,
        autonomyDataDir: dataDir,
        memberDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
        projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
        getReviewerProvider: id => id === 'zhipu' ? { projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu', message: { content: '{}' } }) } : null,
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: () => makeWriterExecutor((_t, binding) => {
            fs.writeFileSync(path.join(binding.realPath, 'src/app.js'), 'exports.v = 2;\n');
            return { ok: true, text: 'done' };
          }),
        },
        runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
        getReviewerProvider: id => id === 'zhipu' ? {
          projectChat: async () => {
            // 复核期间篡改冻结树
            const f = path.join(candStagingDir, 'src/app.js');
            fs.chmodSync(path.dirname(f), 0o700);
            fs.chmodSync(f, 0o600);
            fs.writeFileSync(f, 'exports.v = 999;\n');
            fs.chmodSync(f, 0o400);
            fs.chmodSync(path.dirname(f), 0o500);
            return { ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
              message: { content: JSON.stringify({ verdict: 'pass', summary: 'ok', unmetAcceptanceIds: [], evidence: [] }) } };
          },
        } : null,
        onEvent: ev => { if (ev.type === 'project-paused') pauses.push(ev); },
      });
      try {
        const before = snapshotTreeState(folder);
        assert.equal(pm.bindFolder(folder).ok, true);
        assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);
        const prop = await pm.proposeIndependentCandidates({
          goal: '防篡改', acceptance: [{ id: 'A1', text: 'pass' }], testCommand: 'npm test',
          members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
        });
        const started = await pm.confirmIndependentCandidates({ planId: prop.draft.planId, revision: prop.draft.revision });
        for (let i = 0; i < 100 && pauses.length === 0; i++) await new Promise(r => setTimeout(r, 10));
        const c1 = pauses[0].action.candidates[0];
        candStagingDir = c1.stagingDir;
        await pm.selectIndependentCandidate({ runId: started.runId, round: 1, candidateId: c1.candidateId, candidateVersion: c1.candidateVersion, requestId: 'pick-t' });
        await started.done;
        assert.equal(pm.getState().lastRun.status, 'failed');
        assert.match(pm.getState().lastRun.failReason, /FROZEN_STAGING_TAMPERED|STALE_FROZEN_TREE|冻结/);
        assert.deepEqual(snapshotTreeState(folder), before);
      } finally {
        pm.closeMemberStores();
        cleanupReadOnlyStagingDir(root);
      }
    }

    // Subcase B: 基线变动停下重验
    {
      const { root, folder, dataDir } = makeFakeProject({
        'package.json': JSON.stringify({ name: 'basechange', scripts: { test: 'node test.js' } }),
        'test.js': 'process.exit(0);\n',
        'src/app.js': 'exports.v = 1;\n',
      });
      const spaceId = 'spc-r10f-base';
      const pauses = [];
      const pm = createProjectManager({
        spaceId,
        autonomyEventsV2: true,
        autonomyDataDir: dataDir,
        memberDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
        projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
        getReviewerProvider: id => id === 'zhipu' ? { projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu', message: { content: '{}' } }) } : null,
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: () => makeWriterExecutor((_t, binding) => {
            fs.writeFileSync(path.join(binding.realPath, 'src/app.js'), 'exports.v = 2;\n');
            return { ok: true, text: 'done' };
          }),
        },
        runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
        getReviewerProvider: id => id === 'zhipu' ? {
          projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
            message: { content: JSON.stringify({ verdict: 'pass', summary: 'ok', unmetAcceptanceIds: [], evidence: [] }) } }),
        } : null,
        onEvent: ev => { if (ev.type === 'project-paused') pauses.push(ev); },
      });
      try {
        assert.equal(pm.bindFolder(folder).ok, true);
        assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);
        const prop = await pm.proposeIndependentCandidates({
          goal: '基线变动', acceptance: [{ id: 'A1', text: 'pass' }], testCommand: 'npm test',
          members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
        });
        const started = await pm.confirmIndependentCandidates({ planId: prop.draft.planId, revision: prop.draft.revision });
        for (let i = 0; i < 100 && pauses.length === 0; i++) await new Promise(r => setTimeout(r, 10));
        // 外部修改真实基线
        fs.writeFileSync(path.join(folder, 'src/app.js'), 'exports.externalEdit = true;\n');
        const c1 = pauses[0].action.candidates[0];
        await pm.selectIndependentCandidate({ runId: started.runId, round: 1, candidateId: c1.candidateId, candidateVersion: c1.candidateVersion, requestId: 'pick-b' });
        await started.done;
        assert.equal(pm.getState().lastRun.status, 'failed');
        assert.match(pm.getState().lastRun.failReason, /BASELINE_CHANGED|CONCURRENT_WORKSPACE_EDIT|基线|外部修改/);
        assert.equal(fs.readFileSync(path.join(folder, 'src/app.js'), 'utf8'), 'exports.externalEdit = true;\n');
      } finally {
        pm.closeMemberStores();
        cleanupReadOnlyStagingDir(root);
      }
    }

    // Subcase C: 绝不借用其它候选的绿灯 / 批准树哈希
    {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r10f-noborrow-')));
      try {
        const realHome = fs.realpathSync(os.homedir());
        const proj = path.join(root, 'proj');
        fs.mkdirSync(proj);
        fs.writeFileSync(path.join(proj, 'a.js'), 'v0\n');
        const st = fs.statSync(proj);
        const binding = { projectId: 'p1', realPath: proj, dev: st.dev, ino: st.ino, isGitRepo: false };
        const snap = createSnapshot(binding, { backupBaseDir: path.join(root, 'backups') }).snapshot;
        const layout = ensureSandboxAppDataLayout(path.join(root, 'appdata'));
        const s1 = path.join(layout.copiesRoot, 'c1');
        const s2 = path.join(layout.copiesRoot, 'c2');
        for (const [d, content] of [[s1, 'c1\n'], [s2, 'c2\n']]) {
          fs.mkdirSync(d, { mode: 0o700 });
          fs.writeFileSync(path.join(d, 'a.js'), content, { mode: 0o600 });
        }
        const f1 = freezeCandidateToStaging({ runId: 'c1', sourceDir: s1, realHome, ...layout });
        const f2 = freezeCandidateToStaging({ runId: 'c2', sourceDir: s2, realHome, ...layout });
        const g2 = await evaluateCandidate({ baselineDir: proj, candidateDir: f2.stagingDir, runTests: false });
        const pub = publishFrozenToBinding({
          binding, baselineSnapshot: snap, frozen: f2, gateResult: g2,
          requireSensitiveApproval: true,
          ownerApproval: { approved: true, candidateTreeHash: f1.treeHash, baselineTreeHash: snap.treeHash },
        });
        assert.equal(pub.ok, false);
        assert.equal(pub.error, 'APPROVAL_TREE_MISMATCH');
        assert.equal(fs.readFileSync(path.join(proj, 'a.js'), 'utf8'), 'v0\n');
      } finally {
        cleanupReadOnlyStagingDir(root);
      }
    }
  });

  await test('R10-F 发布中断自动回滚至基线且不标记已发布', async () => {
    const { root, folder, dataDir } = makeFakeProject({
      'package.json': JSON.stringify({ name: 'interrupt', scripts: { test: 'node test.js' } }),
      'test.js': 'process.exit(0);\n',
      'a.js': 'orig-a\n',
      'b.js': 'orig-b\n',
    });
    const spaceId = 'spc-r10f-int';
    const pauses = [];
    let applyCount = 0;
    const pm = createProjectManager({
      spaceId,
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      autonomyPricingTable: { 'altwriter:kimi-writer': { paid: false, unit: 'calls' } },
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: () => makeWriterExecutor((_t, binding) => {
          fs.writeFileSync(path.join(binding.realPath, 'a.js'), 'new-a\n');
          fs.writeFileSync(path.join(binding.realPath, 'b.js'), 'new-b\n');
          return { ok: true, text: 'done' };
        }),
      },
      runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
      getReviewerProvider: id => id === 'zhipu' ? {
        projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
          message: { content: JSON.stringify({ verdict: 'pass', summary: 'ok', unmetAcceptanceIds: [], evidence: [] }) } }),
      } : null,
      onBeforePublishApply: () => {
        applyCount++;
        if (applyCount === 2) throw new Error('DISK_WRITE_INTERRUPTED');
      },
      onEvent: ev => { if (ev.type === 'project-paused') pauses.push(ev); },
    });

    try {
      const before = snapshotTreeState(folder);
      assert.equal(pm.bindFolder(folder).ok, true);
      assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);
      const prop = await pm.proposeIndependentCandidates({
        goal: '发布中断回滚', acceptance: [{ id: 'A1', text: 'pass' }], testCommand: 'npm test',
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
      });
      const started = await pm.confirmIndependentCandidates({ planId: prop.draft.planId, revision: prop.draft.revision });
      for (let i = 0; i < 100 && pauses.length === 0; i++) await new Promise(r => setTimeout(r, 10));
      const c1 = pauses[0].action.candidates[0];
      await pm.selectIndependentCandidate({ runId: started.runId, round: 1, candidateId: c1.candidateId, candidateVersion: c1.candidateVersion, requestId: 'pick-int' });
      await started.done;
      const run = pm.getState().lastRun;
      assert.equal(run.status, 'failed');
      assert.equal(run.rounds[0].gateResult?.published, false);
      assert.deepEqual(snapshotTreeState(folder), before);
    } finally {
      pm.closeMemberStores();
      cleanupReadOnlyStagingDir(root);
    }
  });

  await test('R10-F 发布后撤销恢复删除/移动/修改并移除新增，旧测试与复核失效', async () => {
    const { root, folder, dataDir } = makeFakeProject({
      'package.json': JSON.stringify({ name: 'undo-indep', scripts: { test: 'node test.js' } }),
      'test.js': 'process.exit(0);\n',
      'src/keep.js': 'keep-v1\n',
      'src/drop.js': 'drop-v1\n',
      'src/old.js': 'move-payload\n',
    });
    const spaceId = 'spc-r10f-undo';
    const pm = createProjectManager({
      spaceId,
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      autonomyPricingTable: { 'altwriter:kimi-writer': { paid: false, unit: 'calls' } },
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: () => makeWriterExecutor((_t, binding) => {
          fs.writeFileSync(path.join(binding.realPath, 'src/keep.js'), 'keep-v2\n');
          fs.unlinkSync(path.join(binding.realPath, 'src/drop.js'));
          fs.renameSync(path.join(binding.realPath, 'src/old.js'), path.join(binding.realPath, 'src/moved.js'));
          fs.writeFileSync(path.join(binding.realPath, 'src/added.js'), 'added-v2\n');
          return { ok: true, text: 'done' };
        }),
      },
      runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
      getReviewerProvider: id => id === 'zhipu' ? {
        projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
          message: { content: JSON.stringify({ verdict: 'pass', summary: 'ok', unmetAcceptanceIds: [], evidence: [] }) } }),
      } : null,
      onEvent: ev => {
        if (ev.type !== 'project-paused') return;
        const act = ev.action;
        if (act.type === 'alternative_selection') {
          const c1 = act.candidates[0];
          pm.selectIndependentCandidate({ runId: act.runId, round: act.round, candidateId: c1.candidateId, candidateVersion: c1.candidateVersion, requestId: 'pick-undo' });
        } else if (act.type === 'candidate_gate_approval') {
          pm.resolveAction({ runId: act.runId, round: act.round, requestId: act.requestId, revision: act.revision, decision: 'approve' });
        }
      },
    });

    try {
      const before = snapshotTreeState(folder);
      assert.equal(pm.bindFolder(folder).ok, true);
      assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);
      const prop = await pm.proposeIndependentCandidates({
        goal: '发布后撤销', acceptance: [{ id: 'A1', text: 'pass' }], testCommand: 'npm test',
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
      });
      const started = await pm.confirmIndependentCandidates({ planId: prop.draft.planId, revision: prop.draft.revision });
      await started.done;
      assert.equal(pm.getState().lastRun.status, 'completed', pm.getState().lastRun.failReason);
      assert.equal(fs.existsSync(path.join(folder, 'src/drop.js')), false);
      assert.equal(fs.existsSync(path.join(folder, 'src/old.js')), false);
      assert.equal(fs.existsSync(path.join(folder, 'src/moved.js')), true);
      assert.equal(fs.existsSync(path.join(folder, 'src/added.js')), true);

      const undone = pm.undoRound({ runId: started.runId, round: 1 });
      assert.equal(undone.ok, true, JSON.stringify(undone));
      assert.deepEqual(snapshotTreeState(folder), before);
      assert.equal(pm.getState().lastRun.rounds[0].testResult.invalidated, true);
      assert.equal(pm.getState().lastRun.rounds[0].reviewResult.invalidated, true);
    } finally {
      pm.closeMemberStores();
      cleanupReadOnlyStagingDir(root);
    }
  });

  await test('R10-F 敏感操作（删除与移动双方出卡、绑定前置哈希与候选树）：普通写手路径与 Qoder 路径未批零写入', async () => {
    // Subcase A: 普通写手路径（非 Qoder）在 autonomyEventsV2 下先隔离写入，删除/移动双方出卡，未批对真实目录零副作用
    for (const decision of ['reject', 'approve']) {
      const { root, folder, dataDir } = makeFakeProject({
        'package.json': JSON.stringify({ name: 'normal-sens', scripts: { test: 'node test.js' } }),
        'test.js': 'process.exit(0);\n',
        'src/drop.js': 'drop-content\n',
        'src/old.js': 'move-content\n',
      });
      const spaceId = `spc-r10f-norm-${decision}`;
      const observedCards = [];
      let dirSnapshotAtPause = null;
      let before = null;
      const expectedOldHash = crypto.createHash('sha256').update('move-content\n').digest('hex');
      const expectedDropHash = crypto.createHash('sha256').update('drop-content\n').digest('hex');

      const pm = createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId,
        autonomyEventsV2: true,
        autonomyDataDir: dataDir,
        memberDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
        projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
        getReviewerProvider: id => id === 'zhipu' ? { projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu', message: { content: '{}' } }) } : null,
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: id => id === 'openai' ? makeWriterExecutor((task, binding) => {
            if (task.mode === 'read-only') {
              return { ok: true, text: JSON.stringify({
                goal: '清理与重命名', acceptance: [{ id: 'A1', text: '通过' }], testCommand: 'npm test',
                roundPlan: { title: '清理计划', reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', selectionReason: '免费异厂', deviationReason: '免费' },
                  tasks: [{ id: 'T1', title: '删移文件', providerId: 'openai', model: 'codex-cli', selectionReason: '本地写手',
                    capability: 'projectWrite', writeScope: ['src/'], acceptanceIds: ['A1'], instruction: '删除 drop.js 并移动 old.js 到 new.js' }] },
              }) };
            }
            fs.unlinkSync(path.join(binding.realPath, 'src/drop.js'));
            fs.renameSync(path.join(binding.realPath, 'src/old.js'), path.join(binding.realPath, 'src/new.js'));
            return { ok: true, text: '已删移' };
          }) : null,
        },
        runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
        getReviewerProvider: id => id === 'zhipu' ? {
          projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
            message: { content: JSON.stringify({ verdict: 'pass', summary: '通过', unmetAcceptanceIds: [], evidence: [] }) } }),
        } : null,
        onEvent: ev => {
          if (ev.type !== 'project-paused') return;
          observedCards.push(ev.action);
          dirSnapshotAtPause = snapshotTreeState(folder, { includeProjectMd: true });
          pm.resolveAction({ runId: ev.action.runId, round: ev.action.round, requestId: ev.action.requestId, revision: ev.action.revision, decision });
        },
      });

      try {
        assert.equal(pm.bindFolder(folder).ok, true);
        const draft = await pm.proposeProject({ text: '删除并移动', maxRounds: 1 });
        assert.equal(draft.ok, true, JSON.stringify(draft));
        before = snapshotTreeState(folder, { includeProjectMd: true });
        const beforeFiles = snapshotTreeState(folder, { includeProjectMd: false });
        const disp = await pm.dispatchProject({ planId: draft.draft.planId, revision: draft.draft.revision });
        assert.equal(disp.ok, true, JSON.stringify(disp));
        await disp.done;

        assert.equal(observedCards.length, 1);
        const card = observedCards[0];
        assert.equal(card.type, 'candidate_gate_approval');
        // 确认前真实目录（含 PROJECT.md）零副作用
        assert.deepEqual(dirSnapshotAtPause, before);
        assert.ok(card.deletedFiles.includes('src/drop.js'));
        assert.ok(card.deletedFiles.includes('src/old.js'));
        assert.deepEqual(card.movedFiles, [{ from: 'src/old.js', to: 'src/new.js', beforeHash: expectedOldHash, afterHash: expectedOldHash }]);
        assert.ok(card.sensitiveOperations.some(op => op.type === 'move' && op.from === 'src/old.js' && op.to === 'src/new.js' && op.beforeHash === expectedOldHash));
        assert.ok(card.sensitiveOperations.some(op => op.type === 'delete' && op.path === 'src/drop.js' && op.beforeHash === expectedDropHash));
        assert.match(card.candidateTreeHash, /^[a-f0-9]{64}$/);
        assert.match(card.baselineTreeHash, /^[a-f0-9]{64}$/);
        assert.ok(card.confirmationCard.lines.some(l => l.includes('src/old.js') && l.includes('src/new.js')));

        if (decision === 'reject') {
          assert.deepEqual(snapshotTreeState(folder), beforeFiles);
          assert.equal(fs.existsSync(path.join(folder, 'src/drop.js')), true);
          assert.equal(fs.existsSync(path.join(folder, 'src/old.js')), true);
          assert.equal(fs.existsSync(path.join(folder, 'src/new.js')), false);
        } else {
          assert.equal(pm.getState().lastRun.status, 'completed');
          assert.equal(fs.existsSync(path.join(folder, 'src/drop.js')), false);
          assert.equal(fs.existsSync(path.join(folder, 'src/old.js')), false);
          assert.equal(fs.readFileSync(path.join(folder, 'src/new.js'), 'utf8'), 'move-content\n');
        }
      } finally {
        pm.closeMemberStores();
        cleanupReadOnlyStagingDir(root);
      }
    }

    // Subcase B: Qoder 闸门与 publishFrozenToBinding 绑定前置哈希、候选树与有效期
    {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r10f-qoder-sens-')));
      try {
        const realHome = fs.realpathSync(os.homedir());
        const proj = path.join(root, 'proj');
        fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
        fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"qs","scripts":{"test":"node t.js"}}');
        fs.writeFileSync(path.join(proj, 't.js'), 'process.exit(0);\n');
        fs.writeFileSync(path.join(proj, 'src/old.js'), 'move-me\n');
        fs.writeFileSync(path.join(proj, 'src/del.js'), 'del-me\n');
        const st = fs.statSync(proj);
        const binding = { projectId: 'q1', realPath: proj, dev: st.dev, ino: st.ino, isGitRepo: false };
        const snap = createSnapshot(binding, { backupBaseDir: path.join(root, 'backups') }).snapshot;
        const layout = ensureSandboxAppDataLayout(path.join(root, 'appdata'));
        const candDir = path.join(layout.copiesRoot, 'cand');
        fs.mkdirSync(path.join(candDir, 'src'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(candDir, 'package.json'), '{"name":"qs","scripts":{"test":"node t.js"}}', { mode: 0o600 });
        fs.writeFileSync(path.join(candDir, 't.js'), 'process.exit(0);\n', { mode: 0o600 });
        fs.writeFileSync(path.join(candDir, 'src/new.js'), 'move-me\n', { mode: 0o600 });
        const frozen = freezeCandidateToStaging({ runId: 'qs', sourceDir: candDir, realHome, ...layout });
        const gate = await evaluateFrozenCandidateWithBaseline({
          baselineDir: proj, frozenDir: frozen.stagingDir, runTests: true, env: {},
          runGateTestsFn: async () => ({ ran: true, passed: true, isolated: true, exitCode: 0 }),
        });
        assert.equal(gate.status, 'needs-owner');
        assert.equal(gate.candidateTreeHash, frozen.treeHash);
        const oldHash = snap.entries['src/old.js'].sha256;
        const delHash = snap.entries['src/del.js'].sha256;
        assert.deepEqual(gate.movedFiles, [{ from: 'src/old.js', to: 'src/new.js', beforeHash: oldHash, afterHash: oldHash }]);
        assert.ok(gate.sensitiveOperations.some(o => o.type === 'delete' && o.path === 'src/del.js' && o.beforeHash === delHash));

        const before = snapshotTreeState(proj);
        const missing = publishFrozenToBinding({ binding, baselineSnapshot: snap, frozen, gateResult: gate, requireSensitiveApproval: true });
        assert.equal(missing.error, 'SENSITIVE_APPROVAL_REQUIRED');
        assert.deepEqual(snapshotTreeState(proj), before);

        const wrongHash = publishFrozenToBinding({
          binding, baselineSnapshot: snap, frozen, gateResult: gate, requireSensitiveApproval: true,
          ownerApproval: {
            approved: true, candidateTreeHash: frozen.treeHash, baselineTreeHash: snap.treeHash,
            approvedDeletes: { 'src/del.js': '0'.repeat(64) },
            approvedMoves: [{ from: 'src/old.js', to: 'src/new.js', beforeHash: oldHash, afterHash: oldHash }],
          },
        });
        assert.equal(wrongHash.error, 'SENSITIVE_APPROVAL_MISMATCH');
        assert.deepEqual(snapshotTreeState(proj), before);

        const expired = publishFrozenToBinding({
          binding, baselineSnapshot: snap, frozen, gateResult: gate, requireSensitiveApproval: true,
          now: () => 2000,
          ownerApproval: {
            approved: true, candidateTreeHash: frozen.treeHash, baselineTreeHash: snap.treeHash, expiresAt: 1000,
            approvedDeletes: { 'src/del.js': delHash },
            approvedMoves: [{ from: 'src/old.js', to: 'src/new.js', beforeHash: oldHash, afterHash: oldHash }],
          },
        });
        assert.equal(expired.error, 'APPROVAL_EXPIRED');
        assert.deepEqual(snapshotTreeState(proj), before);

        const ok = publishFrozenToBinding({
          binding, baselineSnapshot: snap, frozen, gateResult: gate, requireSensitiveApproval: true,
          now: () => 500,
          ownerApproval: {
            approved: true, candidateTreeHash: frozen.treeHash, baselineTreeHash: snap.treeHash, expiresAt: 1000,
            approvedDeletes: { 'src/del.js': delHash },
            approvedMoves: [{ from: 'src/old.js', to: 'src/new.js', beforeHash: oldHash, afterHash: oldHash }],
          },
        });
        assert.equal(ok.ok, true, JSON.stringify(ok));
        assert.equal(fs.readFileSync(path.join(proj, 'src/new.js'), 'utf8'), 'move-me\n');
        assert.equal(fs.existsSync(path.join(proj, 'src/old.js')), false);
        assert.equal(fs.existsSync(path.join(proj, 'src/del.js')), false);
      } finally {
        cleanupReadOnlyStagingDir(root);
      }
    }
  });

  await test('R10-F 目录外访问停止等老板另选绑定，推送维持不可执行，开关关闭时返回 AUTONOMY_DISABLED', async () => {
    // Subcase A: 目录外访问（符号链接逃逸）
    {
      const { root, folder, dataDir } = makeFakeProject({
        'package.json': JSON.stringify({ name: 'outside', scripts: { test: 'node test.js' } }),
        'test.js': 'process.exit(0);\n',
        'src/a.js': 'v1\n',
      });
      const outsideTarget = path.join(root, 'outside-secret.txt');
      fs.writeFileSync(outsideTarget, 'outside\n');
      const spaceId = 'spc-r10f-out';
      const pauses = [];
      const pm = createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId,
        autonomyEventsV2: true,
        autonomyDataDir: dataDir,
        memberDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
        projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
        getReviewerProvider: id => id === 'zhipu' ? { projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu', message: { content: '{}' } }) } : null,
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: id => id === 'openai' ? makeWriterExecutor((task, binding) => {
            if (task.mode === 'read-only') {
              return { ok: true, text: JSON.stringify({
                goal: '测试越界', acceptance: [{ id: 'A1', text: 'ok' }], testCommand: 'npm test',
                roundPlan: { title: '计划', reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', selectionReason: '免费异厂', deviationReason: '免费' },
                  tasks: [{ id: 'T1', title: '写文件', providerId: 'openai', model: 'codex-cli', selectionReason: '本地写手',
                    capability: 'projectWrite', writeScope: ['src/'], acceptanceIds: ['A1'], instruction: '写' }] },
              }) };
            }
            fs.symlinkSync(outsideTarget, path.join(binding.realPath, 'src/escape.txt'));
            return { ok: true, text: 'done' };
          }) : null,
        },
        onEvent: ev => {
          if (ev.type !== 'project-paused') return;
          pauses.push(ev.action);
          const forbid = pm.resolveAction({ runId: ev.action.runId, round: ev.action.round, requestId: ev.action.requestId, revision: ev.action.revision, decision: 'approve' });
          assert.equal(forbid.error, 'CANNOT_EXPAND_ROOT');
          pm.resolveAction({ runId: ev.action.runId, round: ev.action.round, requestId: ev.action.requestId, revision: ev.action.revision, decision: 'stop' });
        },
      });
      try {
        assert.equal(pm.bindFolder(folder).ok, true);
        const draft = await pm.proposeProject({ text: '越界测试', maxRounds: 1 });
        assert.equal(draft.ok, true, JSON.stringify(draft));
        const before = snapshotTreeState(folder);
        const disp = await pm.dispatchProject({ planId: draft.draft.planId, revision: draft.draft.revision });
        await disp.done;
        assert.equal(pauses.length, 1);
        assert.equal(pauses[0].type, 'outside_folder');
        assert.equal(pauses[0].allowApprove, false);
        assert.deepEqual(snapshotTreeState(folder), before);
      } finally {
        pm.closeMemberStores();
        cleanupReadOnlyStagingDir(root);
      }
    }

    // Subcase B: 推送维持不可执行 & .git 阻断
    {
      const pushPlan = validateRoundPlan({
        tasks: [{ id: 'T1', title: 'push', providerId: 'openai', capability: 'gitPush', instruction: 'git push' }],
      }, { autonomyEventsV2: true });
      assert.equal(pushPlan.ok, false);
      assert.equal(pushPlan.error, 'UNKNOWN_CAPABILITY');
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r10f-git-')));
      try {
        const b = path.join(root, 'b');
        const c = path.join(root, 'c');
        fs.mkdirSync(b);
        fs.mkdirSync(path.join(c, '.git'), { recursive: true });
        fs.writeFileSync(path.join(b, 'a.js'), '1\n');
        fs.writeFileSync(path.join(c, 'a.js'), '1\n');
        fs.writeFileSync(path.join(c, '.git/config'), 'bad\n');
        const res = await evaluateCandidate({ baselineDir: b, candidateDir: c, runTests: false });
        assert.equal(res.status, 'blocked');
        assert.equal(res.releaseAllowed, false);
        assert.ok(res.reasons.some(r => r.code === 'PROTECTED_PATH'));
      } finally {
        cleanupReadOnlyStagingDir(root);
      }
    }

    // Subcase C: autonomyEventsV2 关着时独立候选入口拒绝
    {
      const { root, folder, dataDir } = makeFakeProject({ 'a.js': '1\n' });
      const pm = createProjectManager({
        spaceId: 'spc-r10f-off',
        autonomyEventsV2: false,
        autonomyDataDir: dataDir,
        memberDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        groupChat: createGroupChat({ spaceId: 'spc-r10f-off', getProvider: () => null, availabilityOf: async () => false }),
      });
      try {
        assert.equal(pm.bindFolder(folder).ok, true);
        assert.equal((await pm.proposeIndependentCandidates({ goal: 'x', acceptance: [{ id: 'A1', text: 'y' }], members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli' }] })).error, 'AUTONOMY_DISABLED');
        assert.equal((await pm.confirmIndependentCandidates({ planId: 'p1', revision: 1 })).error, 'AUTONOMY_DISABLED');
        assert.equal((await pm.selectIndependentCandidate({ runId: 'r1', round: 1, candidateId: 'c1', candidateVersion: 1 })).error, 'AUTONOMY_DISABLED');
      } finally {
        pm.closeMemberStores();
        cleanupReadOnlyStagingDir(root);
      }
    }
  });

  await test('R10-FF P1-1 独立候选按已批准卡 scopePolicy.paths 限制写范围，卡外新建/修改/删除/移动均即停、不可选不可发布、真实目录零写入', async () => {
    const cases = [
      {
        label: 'modify-outside',
        mutate: (dir) => fs.writeFileSync(path.join(dir, 'README.md'), 'hacked-outside\n'),
      },
      {
        label: 'add-outside',
        mutate: (dir) => fs.writeFileSync(path.join(dir, 'root-new.js'), 'exports.evil = 1;\n'),
      },
      {
        label: 'delete-outside',
        mutate: (dir) => fs.unlinkSync(path.join(dir, 'root-drop.js')),
      },
      {
        label: 'move-dst-outside',
        mutate: (dir) => fs.renameSync(path.join(dir, 'src/a.js'), path.join(dir, 'escaped.js')),
      },
      {
        label: 'move-src-outside',
        mutate: (dir) => fs.renameSync(path.join(dir, 'root-move.js'), path.join(dir, 'src/moved.js')),
      },
    ];

    for (const c of cases) {
      const { root, folder, dataDir } = makeFakeProject({
        'package.json': JSON.stringify({ name: `p11-${c.label}`, scripts: { test: 'node test.js' } }),
        'test.js': 'process.exit(0);\n',
        'README.md': 'original-readme\n',
        'root-drop.js': 'keep-root-drop\n',
        'root-move.js': 'keep-root-move\n',
        'src/a.js': 'exports.a = 1;\n',
      });
      const spaceId = `spc-r10ff-p11-${c.label}`;
      const seenWriteScopes = [];
      const pauses = [];
      let testCalls = 0;
      let reviewCalls = 0;
      let pm;

      pm = createProjectManager({
        spaceId,
        autonomyEventsV2: true,
        autonomyDataDir: dataDir,
        memberDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
        projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: id => id === 'openai' ? makeWriterExecutor((task, binding) => {
            seenWriteScopes.push(task.writeScope);
            c.mutate(binding.realPath);
            return { ok: true, text: `mutated-${c.label}` };
          }) : null,
        },
        runProjectTests: async () => {
          testCalls++;
          return { ran: true, passed: true, exitCode: 0, durationMs: 1, steps: [{ command: 'npm test', exitCode: 0, passed: true }] };
        },
        getReviewerProvider: id => id === 'zhipu' ? {
          projectChat: async () => {
            reviewCalls++;
            return { ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
              message: { content: JSON.stringify({ verdict: 'pass', summary: 'ok', unmetAcceptanceIds: [], evidence: [] }) } };
          },
        } : null,
        onEvent: ev => {
          if (ev.type !== 'project-paused') return;
          pauses.push(ev);
          pm.resolveAction({
            runId: ev.action.runId,
            round: ev.action.round,
            requestId: ev.action.requestId,
            revision: ev.action.revision,
            decision: 'stop',
          });
        },
      });

      try {
        assert.equal(pm.bindFolder(folder).ok, true);
        assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);
        const prop = await pm.proposeIndependentCandidates({
          goal: `范围限制-${c.label}`,
          acceptance: [{ id: 'A1', text: '通过' }],
          testCommand: 'npm test',
          allowedPaths: ['src/'],
          members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
        });
        assert.equal(prop.ok, true, JSON.stringify(prop));
        assert.deepEqual(prop.card.scopePolicy.paths, ['src/']);

        const beforeWithPm = snapshotTreeState(folder, { includeProjectMd: true });
        const conf = await pm.confirmIndependentCandidates({ planId: prop.draft.planId, revision: prop.draft.revision });
        assert.equal(conf.ok, true, JSON.stringify(conf));
        await conf.done;

        assert.deepEqual(seenWriteScopes, [['src/']], `${c.label}: 写手任务必须收到 writeScope=['src/']`);
        assert.equal(pauses.length, 0, `${c.label}: 卡外改动应立即拦截，不可进入选树或发布`);
        assert.equal(testCalls, 0, `${c.label}: 卡外改动不应进入测试`);
        assert.equal(reviewCalls, 0, `${c.label}: 卡外改动不应进入复核`);

        const lastRun = pm.getState().lastRun;
        assert.equal(lastRun.status, 'failed', `${c.label}: failReason=${lastRun && lastRun.failReason}`);
        assert.match(lastRun.failReason || '', /OUT_OF_WRITE_SCOPE/);

        const trySelect = await pm.selectIndependentCandidate({
          runId: conf.runId,
          round: 1,
          candidateId: 'cand-1-openai',
          candidateVersion: 1,
          requestId: `sel-${c.label}`,
        });
        assert.equal(trySelect.ok, false, `${c.label}: 越界候选不可被选中`);
        assert.equal(trySelect.error, 'OUT_OF_WRITE_SCOPE');
        assert.deepEqual(snapshotTreeState(folder, { includeProjectMd: true }), beforeWithPm, `${c.label}: 真实项目目录必须零写入`);
      } finally {
        pm.closeMemberStores();
        cleanupReadOnlyStagingDir(root);
      }
    }
  });

  await test('R10-FF P2-1 普通写手与 Qoder 敏感操作确认卡假时钟过期：审批时拒收且发布回执沿用同一期限不重签、真实目录零写入', async () => {
    const runExpiryScenario = async ({ mode, phase }) => {
      const { root, folder, dataDir } = makeFakeProject({
        'package.json': JSON.stringify({ name: `p21-${mode}-${phase}`, scripts: { test: 'node test.js' } }),
        'test.js': 'process.exit(0);\n',
        'src/drop.js': 'drop-content\n',
        'src/old.js': 'move-content\n',
      });
      let nowMs = 1_700_000_000_000;
      const spaceId = `spc-r10ff-${mode}-${phase}`;
      const observedCards = [];
      let expiredApproveErr = null;
      let validApproveRes = null;
      const qoderAppDir = path.join(root, 'qoder-app');
      const layout = ensureSandboxAppDataLayout(qoderAppDir);
      let pm;

      const registry = {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: id => id === 'openai' ? makeWriterExecutor((task, binding) => {
          if (task.mode === 'read-only') {
            return { ok: true, text: JSON.stringify({
              goal: '敏感删除移动', acceptance: [{ id: 'A1', text: '通过' }], testCommand: 'npm test',
              roundPlan: { title: '清理计划', reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', selectionReason: '免费异厂', deviationReason: '免费' },
                tasks: [{ id: 'T1', title: '删移文件', providerId: 'openai', model: 'codex-cli',
                  selectionReason: '本地写手', capability: 'projectWrite', writeScope: ['src/'], acceptanceIds: ['A1'], instruction: '删移' }] },
            }) };
          }
          fs.unlinkSync(path.join(binding.realPath, 'src/drop.js'));
          fs.renameSync(path.join(binding.realPath, 'src/old.js'), path.join(binding.realPath, 'src/new.js'));
          return { ok: true, text: '已删移' };
        }) : null,
      };

      const qoderSandboxWriter = mode === 'qoder' ? {
        getSandboxConfirmStatus: async () => ({ cliAvailable: true, askSupport: 'unsupported', sandboxSummary: 'fake-qoder-sandbox' }),
        async runSandboxedWriteAndFreeze({ binding }) {
          const baselineDir = path.join(layout.baselinesRoot, 'base');
          const sourceDir = path.join(layout.copiesRoot, 'work');
          fs.mkdirSync(path.join(baselineDir, 'src'), { recursive: true, mode: 0o700 });
          fs.mkdirSync(path.join(sourceDir, 'src'), { recursive: true, mode: 0o700 });
          for (const rel of ['package.json', 'test.js', 'src/drop.js', 'src/old.js']) {
            fs.copyFileSync(path.join(binding.realPath, rel), path.join(baselineDir, rel));
          }
          for (const rel of ['package.json', 'test.js']) {
            fs.copyFileSync(path.join(binding.realPath, rel), path.join(sourceDir, rel));
          }
          fs.writeFileSync(path.join(sourceDir, 'src/new.js'), 'move-content\n', { mode: 0o600 });
          const frozen = freezeCandidateToStaging({
            runId: 'qoder-exp',
            sourceDir,
            realHome: fs.realpathSync(os.homedir()),
            ...layout,
          });
          return {
            ok: true,
            baselineDir,
            frozen,
            text: 'qoder 已删移',
            writerOutput: { ok: true, actualVendor: 'alibaba', text: 'qoder 已删移' },
            stages: ['launcher', 'writer', 'freeze'],
            evaluateGate: () => evaluateFrozenCandidateWithBaseline({
              baselineDir,
              frozenDir: frozen.stagingDir,
              runTests: true,
              env: {},
              runGateTestsFn: async () => ({ ran: true, passed: true, isolated: true, exitCode: 0 }),
            }),
            cleanup: () => cleanupReadOnlyStagingDir(layout.appDataRoot),
          };
        },
      } : undefined;

      pm = createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId,
        autonomyEventsV2: true,
        autonomyDataDir: dataDir,
        memberDataDir: dataDir,
        now: () => nowMs,
        experimentalQoderSandbox: mode === 'qoder',
        qoderSandboxWriter,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
        projectAvailabilityOf: async id => ({ available: ['openai', 'qoder', 'zhipu'].includes(id) }),
        workerRegistry: registry,
        runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
        getReviewerProvider: id => id === 'zhipu' ? {
          projectChat: async () => ({ ok: true, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu',
            message: { content: JSON.stringify({ verdict: 'pass', summary: '通过', unmetAcceptanceIds: [], evidence: [] }) } }),
        } : null,
        onEvent: ev => {
          if (ev.type !== 'project-paused') return;
          observedCards.push(ev.action);
          if (ev.action.type !== 'candidate_gate_approval') return;
          if (phase === 'at_resolve') {
            nowMs = ev.action.expiresAt + 1;
            expiredApproveErr = pm.resolveAction({
              runId: ev.action.runId, round: ev.action.round, requestId: ev.action.requestId, revision: ev.action.revision, decision: 'approve',
            });
            pm.resolveAction({
              runId: ev.action.runId, round: ev.action.round, requestId: ev.action.requestId, revision: ev.action.revision, decision: 'stop',
            });
          } else {
            nowMs = ev.action.expiresAt - 1;
            validApproveRes = pm.resolveAction({
              runId: ev.action.runId, round: ev.action.round, requestId: ev.action.requestId, revision: ev.action.revision, decision: 'approve',
            });
            nowMs = ev.action.expiresAt + 1;
          }
        },
      });

      try {
        assert.equal(pm.bindFolder(folder).ok, true);
        const draft = await pm.proposeProject({
          text: '删除并移动',
          maxRounds: 1,
          ...(mode === 'qoder' ? { experimentalQoderSandbox: true } : {}),
        });
        assert.equal(draft.ok, true, JSON.stringify(draft));
        const beforeWithPm = snapshotTreeState(folder, { includeProjectMd: true });
        const beforeFiles = snapshotTreeState(folder, { includeProjectMd: false });
        const disp = await pm.dispatchProject({
          planId: draft.draft.planId,
          revision: draft.draft.revision,
          ...(mode === 'qoder' ? { experimentalQoderSandbox: true } : {}),
        });
        assert.equal(disp.ok, true, JSON.stringify(disp));
        await disp.done;

        assert.equal(observedCards.length, 1);
        assert.equal(observedCards[0].type, 'candidate_gate_approval');
        assert.equal(Number.isFinite(observedCards[0].expiresAt), true);

        if (phase === 'at_resolve') {
          assert.equal(expiredApproveErr.ok, false, `${mode}: 过期审批必须被拒`);
          assert.equal(expiredApproveErr.error, 'APPROVAL_EXPIRED');
          assert.deepEqual(snapshotTreeState(folder, { includeProjectMd: true }), beforeWithPm, `${mode}-${phase}: 过期后真实项目目录必须零写入`);
        } else {
          assert.equal(validApproveRes.ok, true, `${mode}: 临期前批准应被受理`);
          const lastRun = pm.getState().lastRun;
          assert.equal(lastRun.status, 'failed', `${mode}: 发布前超过原卡面期限必须拒绝发布 (${lastRun.failReason})`);
          assert.match(lastRun.failReason || '', /APPROVAL_EXPIRED|过期/);
          assert.deepEqual(snapshotTreeState(folder, { includeProjectMd: false }), beforeFiles, `${mode}-${phase}: 过期后真实项目文件必须零写入`);
        }
      } finally {
        pm.closeMemberStores();
        cleanupReadOnlyStagingDir(root);
      }
    };

    await runExpiryScenario({ mode: 'normal', phase: 'at_resolve' });
    await runExpiryScenario({ mode: 'normal', phase: 'before_publish' });
    await runExpiryScenario({ mode: 'qoder', phase: 'at_resolve' });
    await runExpiryScenario({ mode: 'qoder', phase: 'before_publish' });
  });

  await test('R10-FF P2-2 独立候选新增依赖传入异厂复核提示、轮次记录、发布 diff、PROJECT.md 与归档原始证据', async () => {
    const { root, folder, dataDir } = makeFakeProject({
      'package.json': JSON.stringify({ name: 'indep-deps', scripts: { test: 'node test.js' }, dependencies: {} }, null, 2) + '\n',
      'test.js': 'process.exit(0);\n',
      'src/app.js': 'exports.v = 1;\n',
    });
    const spaceId = 'spc-r10ff-deps';
    const capturedReviewPrompts = [];
    const observedGateCards = [];
    let pm;

    pm = createProjectManager({
      spaceId,
      autonomyEventsV2: true,
      autonomyDataDir: dataDir,
      memberDataDir: dataDir,
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId, getProvider: () => null, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: ['openai', 'zhipu'].includes(id) }),
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: id => id === 'openai' ? makeWriterExecutor((_t, binding) => {
          fs.writeFileSync(
            path.join(binding.realPath, 'package.json'),
            JSON.stringify({ name: 'indep-deps', scripts: { test: 'node test.js' }, dependencies: { 'left-pad-demo': '^1.2.3' } }, null, 2) + '\n',
          );
          fs.writeFileSync(path.join(binding.realPath, 'src/app.js'), 'exports.v = 2;\n');
          return { ok: true, text: '已新增依赖 left-pad-demo' };
        }) : null,
      },
      runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [{ command: 'npm test', exitCode: 0, passed: true }] }),
      getReviewerProvider: id => id === 'zhipu' ? {
        projectChat: async (messages) => {
          capturedReviewPrompts.push(messages.map(m => m.content).join('\n'));
          return {
            ok: true,
            actualModel: 'glm-4.7-flash',
            actualVendor: 'zhipu',
            message: { content: JSON.stringify({ verdict: 'pass', summary: '依赖已审查通过', unmetAcceptanceIds: [], evidence: [{ acceptanceId: 'A1', file: 'package.json', summary: '新增 left-pad-demo' }] }) },
          };
        },
      } : null,
      onEvent: ev => {
        if (ev.type !== 'project-paused') return;
        const act = ev.action;
        if (act.type === 'alternative_selection') {
          const c1 = act.candidates[0];
          pm.selectIndependentCandidate({ runId: act.runId, round: act.round, candidateId: c1.candidateId, candidateVersion: c1.candidateVersion, requestId: 'pick-dep-1' });
        } else if (act.type === 'candidate_gate_approval') {
          observedGateCards.push(act);
          pm.resolveAction({ runId: act.runId, round: act.round, requestId: act.requestId, revision: act.revision, decision: 'approve' });
        }
      },
    });

    try {
      assert.equal(pm.bindFolder(folder).ok, true);
      assert.equal(pm.setMemberMode({ mode: 'independent', modeRevision: 0 }).ok, true);
      const prop = await pm.proposeIndependentCandidates({
        goal: '新增安全依赖',
        acceptance: [{ id: 'A1', text: '依赖合理且通过' }],
        testCommand: 'npm test',
        allowedPaths: ['package.json', 'src/'],
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
      });
      assert.equal(prop.ok, true, JSON.stringify(prop));
      const conf = await pm.confirmIndependentCandidates({ planId: prop.draft.planId, revision: prop.draft.revision });
      assert.equal(conf.ok, true, JSON.stringify(conf));
      await conf.done;

      const lastRun = pm.getState().lastRun;
      assert.equal(lastRun.status, 'completed', lastRun.failReason);
      assert.equal(observedGateCards.length, 1);
      assert.equal(capturedReviewPrompts.length, 1);
      assert.match(capturedReviewPrompts[0], /本轮新增依赖清单/);
      assert.match(capturedReviewPrompts[0], /left-pad-demo@\^1\.2\.3/);

      const expectedDeps = [{ name: 'left-pad-demo', version: '^1.2.3', section: 'dependencies', source: 'package.json' }];
      assert.deepEqual(lastRun.rounds[0].addedDependencies, expectedDeps);
      assert.ok(lastRun.rounds[0].changedFiles.some(f => f.path === 'package.json'));
      assert.ok(lastRun.rounds[0].changedFiles.some(f => f.path === 'src/app.js'));
      assert.match(fs.readFileSync(path.join(folder, 'PROJECT.md'), 'utf8'), /新增依赖：left-pad-demo@\^1\.2\.3 \(dependencies\)/);

      const rawEv = pm.readRoundRawEvidence({ runId: conf.runId, round: 1 });
      assert.equal(rawEv.ok, true, JSON.stringify(rawEv));
      assert.deepEqual(rawEv.addedDependencies, expectedDeps);
    } finally {
      pm.closeMemberStores();
      cleanupReadOnlyStagingDir(root);
    }
  });
}

module.exports = { runR10AlternativesTests };
if (require.main === module) {
  (async () => {
    let passed = 0, failed = 0;
    await runR10AlternativesTests(async (name, fn) => {
      try { await fn(); passed++; console.log('PASS', name); }
      catch (error) { failed++; console.error('FAIL', name, error.message); }
    });
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  })();
}
