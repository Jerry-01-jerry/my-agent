'use strict';

if (require.main === module) require('./_isolate-env');

/**
 * S3F 专项测试：开思考负责人「4096 全被思考吃光」的复现与修复
 *  1) 输出上限策略：开思考（deepseek leaderMode / kimi 常开）不再是 4096；
 *  2) 适配器把 finish_reason 交回来（没有它就无法区分「被截断」和「真没写」）；
 *  3) 桩复现真跑现场：首调上限被思考吃光（空正文 + length）→ 自动放大上限重试 1 次并成功；
 *  4) 两次都被吃光 → 给人话错误（负责人想太久没写完），不是「模型输出为空。」；
 *  5) 空正文但 finish_reason=stop（json_object 把非 JSON 换成空格）不浪费重试；
 *  6) 确认卡的估算跟着新上限走，且刚好够「一次正常 + 一次重试」。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const outputLimits = require('../project/output-limits');
const { createProjectManager } = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const { freezeAutonomyCard } = require('../project/leader-budget');
const deepseek = require('../providers/deepseek');

const SPACE_ID = 'spc-s3f1';
const MODEL = 'deepseek-v4-pro';

function makeTempRoot(prefix = 's3f-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sseFrame(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

// ── 桩：完全按真跑现场行为——思考把 max_tokens 吃光，正文空、finish_reason=length ──
function makeThinkingStub({ plan = 'clarify' } = {}) {
  const calls = [];
  const state = { mode: 'truncate', threshold: 65536, plan };
  const clarifyBody = JSON.stringify({
    clarification: {
      questions: [{
        id: 'q1',
        prompt: '登记表想做成哪种交互？',
        options: [
          { id: 'a', label: '离线批量登记，冲突自动合并', recommended: true },
          { id: 'b', label: '在线逐条录入并校验', recommended: false },
        ],
      }],
    },
  });
  const provider = {
    id: 'deepseek',
    label: 'S3F 桩（思考吃上限）',
    family: 'deepseek',
    supportsToolCalls: false,
    DEFAULT_MODEL: MODEL,
    getProjectConfig: () => ({ key: 'sk-s3f-stub', model: MODEL }),
    projectChat: async (_messages, options = {}) => {
      const maxTokens = Number(options.maxTokens) || 0;
      calls.push({ maxTokens, leaderMode: options.leaderMode === true, thinking: options.thinking });
      const truncated = state.mode === 'always-truncate'
        || (state.mode === 'truncate' && maxTokens < state.threshold);
      if (truncated) {
        // 真跑：outputTokens 恰好等于上限、content 为空、finish_reason=length
        return {
          ok: true,
          finishReason: 'length',
          usage: { inputTokens: 3769, outputTokens: maxTokens, totalTokens: 3769 + maxTokens },
          message: { role: 'assistant', content: '' },
        };
      }
      return {
        ok: true,
        finishReason: 'stop',
        usage: { inputTokens: 3769, outputTokens: 320, totalTokens: 4089 },
        message: { role: 'assistant', content: state.mode === 'space' ? '   ' : clarifyBody },
      };
    },
  };
  return { provider, calls, state };
}

function paidDraftingCard(pm, { maxCalls = 4, amount = 200 } = {}) {
  const card = freezeAutonomyCard({
    cardId: `card-s3f-${Date.now().toString(36)}`,
    cardVersion: 2,
    planRevision: 1,
    priorApprovalRef: null,
    source: 'leader',
    spaceId: SPACE_ID,
    bindingEpoch: pm.getMemberBindingEpoch(),
    modeRevision: 1,
    goal: 'S3F 开思考负责人的输出上限',
    acceptanceIds: ['A1'],
    testFingerprint: 'c'.repeat(64),
    risks: ['产生按量 API 费用'],
    deadline: new Date(Date.now() + 3600_000).toISOString(),
    roundLeader: { provider: 'deepseek', model: MODEL, family: 'deepseek', settingsRevision: 1, round: 0 },
    scopePolicy: { paths: ['.'], acceptanceIds: ['A1'], capabilities: ['projectRead'], quality: 'balanced' },
    selections: [{
      role: 'leader',
      selected: {
        memberId: 'deepseek', provider: 'deepseek', model: MODEL, family: 'deepseek',
        strength: 'high', quotaSource: '按量 API 余额', paid: true,
      },
      alternatives: [],
      selectionReason: '老板确认授权付费负责人',
      deviationReason: null,
    }],
    referenceSnapshotRef: { kind: 'reference-snapshot', sha256: 'd'.repeat(64) },
    budget: {
      estimatedCalls: maxCalls,
      estimatedSpend: [{ unit: 'cny_fen', amount }],
      maxCalls,
      maxSpend: [{ unit: 'cny_fen', amount }],
      acceptanceReserve: { calls: 0, spend: [] },
      estimateRevision: 1,
      draftingUsed: { calls: 0, spend: [] },
    },
    paidGrants: ['drafting', 'planning'].map(purpose => ({
      provider: 'deepseek', model: MODEL, family: 'deepseek', strength: 'high',
      purpose, unit: 'cny_fen', maxSpend: amount,
    })),
    collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
    alternatives: null,
    assumptions: ['仅用于 S3F 测试'],
    decompositionReason: '单步验证输出上限',
    clarificationRef: null,
  });
  // freezeAutonomyCard 返回 {card, cardRef}（校验不过会直接抛 INVALID_CARD）
  return card.card;
}

async function withFixture(stub, exercise) {
  const root = makeTempRoot();
  const folder = path.join(root, 'project');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({
    name: 's3f-project', scripts: { test: 'node -e "process.exit(0)"' },
  }));
  const getProvider = (id) => (id === 'deepseek' ? stub.provider : null);
  const pm = createProjectManager({
    spaceId: SPACE_ID,
    groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider, availabilityOf: async () => true }),
    getProvider,
    projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' }),
    memberDataDir: path.join(root, 'pm-data'),
    lockDir: path.join(root, 'locks'),
    backupBaseDir: path.join(root, 'backups'),
    autonomyEventsV2: true,
    workerRegistry: createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
    appendLog: () => {},
    onEvent: (ev) => {
      if (ev.type === 'project-paused') pm.resolveAction({ ...ev.action, decision: 'stop' });
    },
  });
  assert.equal(pm.bindFolder(folder).ok, true);
  try {
    await exercise({ pm, root, folder });
  } finally {
    pm.closeMemberStores?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runS3fTests(test) {
  await test('S3F-1 输出上限策略：开思考不再给 4096', async () => {
    // 负责人：deepseek leaderMode 开思考 → 32768；不开思考的普通调用仍是 4096。
    assert.equal(outputLimits.leaderOutputTokens({ providerId: 'deepseek' }), 32768);
    assert.equal(outputLimits.leaderOutputTokens({ providerId: 'deepseek', options: { thinking: { type: 'disabled' } } }), 4096);
    // kimi 常开思考：官方下限 16000，统一给 32768。
    assert.equal(outputLimits.leaderOutputTokens({ providerId: 'kimi' }), 32768);
    assert.ok(outputLimits.leaderOutputTokens({ providerId: 'kimi' }) >= outputLimits.KIMI_MIN_OUTPUT_TOKENS);
    // minimax 也常开思考。
    assert.equal(outputLimits.isThinkingCall('minimax', {}), true);
    // 圆桌短回执：kimi 不能再用 900。
    assert.equal(outputLimits.discussionOutputTokens('kimi'), outputLimits.DISCUSSION_THINKING_OUTPUT_TOKENS);
    assert.equal(outputLimits.discussionOutputTokens('zhipu'), 900);
    // 复核：deepseek 复核不开思考（保持 4096），kimi 复核永远思考。
    assert.equal(outputLimits.reviewOutputTokens('deepseek'), 4096);
    assert.equal(outputLimits.reviewOutputTokens('kimi'), 32768);
    // 全库摘要：kimi 至少 16000。
    assert.ok(outputLimits.summaryOutputTokens('kimi') >= 16000);
    // 重试上限：翻倍并受硬上限约束。
    assert.equal(outputLimits.retryOutputTokens(4096), 8192);
    assert.equal(outputLimits.retryOutputTokens(32768), 65536);
    assert.equal(outputLimits.retryOutputTokens(393216), 393216);
    // 只有「空正文 + length」才算被思考吃光。
    assert.equal(outputLimits.isEmptyTruncated({ ok: true, finishReason: 'length', message: { content: '' } }), true);
    assert.equal(outputLimits.isEmptyTruncated({ ok: true, finishReason: 'length', message: { content: '{}' } }), false);
    assert.equal(outputLimits.isEmptyTruncated({ ok: true, finishReason: 'stop', message: { content: '  ' } }), false);
    assert.equal(outputLimits.isEmptyTruncated({ ok: false, finishReason: 'length', message: { content: '' } }), false);
  });

  await test('S3F-2 适配器把 finish_reason 带回来（截断/未截断可区分）', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        seen.push(body);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sseFrame({ model: MODEL, choices: [{ index: 0, delta: { role: 'assistant' } }] }));
        // 思考 4096，正文 0：真跑现场
        res.write(sseFrame({ model: MODEL, choices: [{ index: 0, delta: { reasoning_content: '先想登记表结构'.repeat(50) } }] }));
        res.write(sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
          usage: { prompt_tokens: 3769, completion_tokens: 4096 } }));
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const res = await deepseek.projectChat([{ role: 'user', content: '登记表方案' }], {
        hostConfig: { apiKey: 'sk-s3f-stub', baseUrl: `http://127.0.0.1:${port}/chat/completions`, model: MODEL },
        leaderMode: true,
        maxTokens: 4096,
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.finishReason, 'length');
      assert.equal(String(res.message.content || '').trim(), '');
      assert.equal(seen.length, 1);
      // 思考必须显式开，上限必须真的发出去
      assert.deepEqual(seen[0].thinking, { type: 'enabled' });
      assert.equal(seen[0].max_tokens, 4096);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await test('S3F-3 桩复现「4096 全是思考」：首调放大上限、被吃光后自动重试成功', async () => {
    const stub = makeThinkingStub();
    await withFixture(stub, async ({ pm }) => {
      const card = paidDraftingCard(pm);
      const approved = pm.approveDraftingCard({ card });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const res = await pm.proposeProject({
        text: '做一个校园迎新离线登记小工具，能合并冲突并纠错',
        providerId: 'deepseek',
        model: MODEL,
        draftingApprovalRef: approved.approvalRef,
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      // 首调 32768（不再是被思考吃光的 4096），第二调放大到 65536
      assert.deepEqual(stub.calls.map(c => c.maxTokens), [32768, 65536]);
      assert.ok(stub.calls.every(c => c.leaderMode === true), '负责人必须显式开思考');
      assert.equal(res.needsClarification, true, JSON.stringify(res));
    });
  });

  await test('S3F-4 两次都被思考吃光 → 报人话，不再说「模型输出为空」', async () => {
    const stub = makeThinkingStub();
    stub.state.mode = 'always-truncate';
    await withFixture(stub, async ({ pm }) => {
      const card = paidDraftingCard(pm);
      const approved = pm.approveDraftingCard({ card });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const res = await pm.proposeProject({
        text: '做一个校园迎新离线登记小工具',
        providerId: 'deepseek',
        model: MODEL,
        draftingApprovalRef: approved.approvalRef,
      });
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.error, outputLimits.TRUNCATED_EMPTY_ERROR);
      assert.match(res.detail, /想太久没写完（思考用完了输出上限）/);
      assert.match(res.detail, /32768 → 65536/);
      // 只烧两次调用，不无限重试
      assert.deepEqual(stub.calls.map(c => c.maxTokens), [32768, 65536]);
    });
  });

  await test('S3F-5 空正文但没被截断（json_object 换成空格）不加长重试', async () => {
    const stub = makeThinkingStub();
    stub.state.mode = 'space';
    await withFixture(stub, async ({ pm }) => {
      const card = paidDraftingCard(pm);
      const approved = pm.approveDraftingCard({ card });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const res = await pm.proposeProject({
        text: '做一个校园迎新离线登记小工具',
        providerId: 'deepseek',
        model: MODEL,
        draftingApprovalRef: approved.approvalRef,
      });
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.error, 'INVALID_JSON');
      // 上限没有被放大过：两次请求都是同一个上限（第二次是原有的「重答一次」）
      const limits = new Set(stub.calls.map(c => c.maxTokens));
      assert.deepEqual([...limits], [32768]);
    });
  });

  await test('S3F-6 确认卡估算跟着上限走，够一次正常 + 一次重试', async () => {
    const stub = makeThinkingStub();
    await withFixture(stub, async ({ pm }) => {
      // 未授权的付费负责人 → 先发卡，看估算
      const first = await pm.proposeProject({ text: '做一个校园迎新离线登记小工具', providerId: 'deepseek', model: MODEL });
      assert.equal(first.error, 'PAID_DRAFTING_UNAUTHORIZED', JSON.stringify(first));
      const card = first.draftingCard;
      assert.ok(card, '必须给出起草确认卡');
      const amount = card.budget.maxSpend.find(x => x.unit === 'cny_fen').amount;
      // 单次 32768：ceil((16384*200 + 32768*800)/1e6) = 30 分；重试 65536：56 分
      // 5 次 × 30 + 重试余量 26 = 176 分（旧值 35 分一跑就撞硬上限）
      assert.equal(amount, 176, '卡片估算=' + amount);
      assert.ok(amount > 35, '旧的 35 分估算必须被抬高');

      // 用这张卡重跑：一次截断 + 一次重试都在预算内，不能被 SPEND_BUDGET_EXCEEDED 挡死
      const decided = pm.decidePendingDraftingCard({
        cardId: card.cardId, decision: 'approve', expectedModeRevision: card.modeRevision,
      });
      assert.equal(decided.ok, true, JSON.stringify(decided));
      const res = await pm.proposeProject({
        text: '做一个校园迎新离线登记小工具', providerId: 'deepseek', model: MODEL,
        draftingCardId: card.cardId, draftingApprovalRef: decided.approvalRef,
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      // 两次调用（32768 被吃光 + 65536 成功）都真实发生，且都在 176 分卡里过账，
      // 说明「估算 = 真实调用」这条链没有断（否则第二调会被 SPEND_BUDGET_EXCEEDED 拦下）。
      assert.deepEqual(stub.calls.map(c => c.maxTokens), [32768, 65536]);
    });
  });
}

// 单跑：node test/s3f.js（BOARD 规则 9：必须打印 N passed, M failed）
async function direct(runTests) {
  let passed = 0;
  let failed = 0;
  await runTests(async (name, fn) => {
    try {
      await fn();
      passed += 1;
      console.log('ok', name);
    } catch (error) {
      failed += 1;
      console.error(name, error && error.stack ? error.stack : error);
    }
  });
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
}

if (require.main === module) direct(runS3fTests);
module.exports = { runS3fTests, direct };
