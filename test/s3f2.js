// S3F2：S3F 之后真跑暴露的两个问题。
//  ① 开思考负责人的整体计时：32768 上限下 60 秒不够（00:17 TIMEOUT）；
//     复查 Muse 的放宽改动，补一层「卡住的流」空闲断流，并把时限算法拆成纯函数测住。
//  ② 负责人把示例里的 strength:'default' 照抄给 deepseek-v4-pro（只有 low/medium/high），
//     整单在 validateSelectionDeviation 处 UNSUPPORTED_STRENGTH 失败，已花的钱白花。
//     现在档位只纠正不拒绝：换成该模型默认档并记一笔；提示词与校验共用同一份 descriptor。
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const chatCompletions = require('../providers/chat-completions');
const deepseek = require('../providers/deepseek');
const outputLimits = require('../project/output-limits');
const { createProjectManager } = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry, listMemberModelDescriptors } = require('../workers');
const { freezeAutonomyCard, buildLeaderReferenceTable, validateSelectionDeviation } = require('../project/leader-budget');

const SPACE_ID = 'spc-s3f2';
const MODEL = 'deepseek-v4-pro';

function makeTempRoot(prefix = 's3f2-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sseFrame(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

// ── ① 整体计时与空闲断流 ──────────────────────────────────────────────
async function testTimeoutPolicy(test) {
  await test('S3F2-1 整体时限：按输出上限放宽，路由仍 5 秒，显式 timeoutMs 优先', async () => {
    assert.equal(chatCompletions.chatRequestTimeoutMs({}), 60_000);
    assert.equal(chatCompletions.chatRequestTimeoutMs({ maxTokens: 4096 }), 60_000);
    assert.equal(chatCompletions.chatRequestTimeoutMs({ maxTokens: outputLimits.DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS }), 60_000);
    // S3F 的负责人上限：32768 / 50 = 656 秒，不再是 60 秒（00:17 真跑 TIMEOUT 的直接原因）
    assert.equal(chatCompletions.chatRequestTimeoutMs({ maxTokens: outputLimits.THINKING_OUTPUT_TOKENS }), 656_000);
    assert.equal(chatCompletions.chatRequestTimeoutMs({ maxTokens: outputLimits.THINKING_RETRY_OUTPUT_TOKENS }), 1_311_000);
    // 分类请求永远短超时，不受大上限影响
    assert.equal(chatCompletions.chatRequestTimeoutMs({ mode: 'route', maxTokens: 32768 }), 5_000);
    // 调用方显式给的优先
    assert.equal(chatCompletions.chatRequestTimeoutMs({ maxTokens: 32768, timeoutMs: 30_000 }), 30_000);
    // 空闲断流默认 120 秒，可显式覆盖（0 = 关闭）
    assert.equal(chatCompletions.chatIdleTimeoutMs({}), 120_000);
    assert.equal(chatCompletions.chatIdleTimeoutMs({ idleTimeoutMs: 0 }), 0);
  });

  await test('S3F2-2 流卡住时按空闲断流中止，不必等满整体时限', async () => {
    let abortedByUs = false;
    const fetchFn = async (_url, init = {}) => {
      const signal = init.signal;
      const body = (async function* stalled() {
        yield Buffer.from(sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '思考中' }, finish_reason: null }] }), 'utf8');
        await new Promise((_resolve, reject) => {
          if (signal.aborted) { abortedByUs = true; reject(new Error('aborted')); return; }
          signal.addEventListener('abort', () => { abortedByUs = true; reject(new Error('aborted')); }, { once: true });
        });
      })();
      return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body };
    };
    const startedAt = Date.now();
    const res = await deepseek.projectChat([{ role: 'user', content: '登记表方案' }], {
      leaderMode: true,
      maxTokens: outputLimits.THINKING_OUTPUT_TOKENS,
      idleTimeoutMs: 60,
      fetchFn,
      hostConfig: { apiKey: 'sk-s3f2-stub', model: MODEL },
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error, 'TIMEOUT');
    assert.match(res.detail, /秒没有新数据/);
    assert.equal(abortedByUs, true, '空闲超时必须真的 abort 掉请求');
    assert.ok(elapsed < 5_000, `空闲断流不能让调用方等满整体时限（实际 ${elapsed}ms）`);
  });
}

// ── ② 档位：校验只纠正不拒绝 ──────────────────────────────────────────
function snapshotFor({ role = 'writer', taskType = 'work', paidGrants = null } = {}) {
  // role=writer 时 matchesPaidGrant 按 purpose 'work' 匹配，unit 取 descriptor.nativeUnit
  const grants = paidGrants || ['low', 'medium', 'high', 'default'].map(level => ({
    provider: 'deepseek', model: MODEL, family: 'deepseek', strength: level,
    purpose: 'work', unit: 'cny_fen', maxSpend: 200,
  })).concat(['default'].map(level => ({
    provider: 'openai', model: 'codex-cli', family: 'openai', strength: level,
    purpose: 'work', unit: 'calls', maxSpend: 0,
  })));
  const { snapshot } = buildLeaderReferenceTable({
    descriptors: listMemberModelDescriptors({ includeMultiModels: true }),
    role,
    taskType,
    paidGrants: grants,
    nowTs: Date.now(),
  });
  return snapshot;
}

async function testStrengthFallback(test) {
  await test('S3F2-3 档位校验：deepseek 写 default → 换成默认 high 并给出纠正记录', async () => {
    const snapshot = snapshotFor();
    const entry = snapshot.entries.find((e) => e.memberId === 'deepseek' && e.model === MODEL);
    assert.ok(entry, '参考表里必须有 deepseek-v4-pro');
    assert.deepEqual(entry.supportedStrengths, ['low', 'medium', 'high']);
    assert.equal(entry.defaultStrength, 'high');
    assert.equal(entry.supportedStrengths.includes('default'), false, '真跑失败的根因：这个模型没有 default 档');

    const res = validateSelectionDeviation({
      referenceSnapshot: snapshot,
      selected: { memberId: 'deepseek', model: MODEL, strength: 'default' },
      selectionReason: '负责人按示例写了 default',
      deviationReason: '测试只想验证档位纠正',
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.strength, 'high');
    assert.deepEqual(res.strengthAdjusted, { from: 'default', to: 'high', supported: ['low', 'medium', 'high'] });
  });

  await test('S3F2-4 档位校验：写了不在列表里的档位同样回落到默认档，不整单失败', async () => {
    const snapshot = snapshotFor();
    const openaiRow = snapshot.entries.find((e) => e.memberId === 'openai');
    assert.deepEqual(openaiRow.supportedStrengths, ['default']);
    const res = validateSelectionDeviation({
      referenceSnapshot: snapshot,
      selected: { memberId: 'openai', model: openaiRow.model, strength: 'high' },
      selectionReason: '负责人写了个不该有的档位',
      deviationReason: '测试只想验证档位纠正',
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.strength, 'default');
    assert.equal(res.strengthAdjusted.from, 'high');

    // 支持的档位原样保留，不许被改
    const keep = validateSelectionDeviation({
      referenceSnapshot: snapshot,
      selected: { memberId: 'deepseek', model: MODEL, strength: 'low' },
      selectionReason: '低档够用',
      deviationReason: '测试只想验证支持的档位不被改',
    });
    assert.equal(keep.ok, true);
    assert.equal(keep.strength, 'low');
    assert.equal(keep.strengthAdjusted, undefined);
  });
}

// ── ③ 端到端：桩复现「负责人写 default」，草稿不失败且提示词与校验同源 ──
function leaderPlan({ strength }) {
  return {
    goal: '校园迎新离线登记小工具',
    statusSummary: '还没有代码',
    acceptance: [{ id: 'A1', text: 'node --test 全绿' }],
    testCommand: 'node -e "process.exit(0)"',
    roundPlan: {
      title: '第 1 轮',
      tasks: [{
        id: 'T1',
        title: '写登记脚本',
        providerId: 'deepseek',
        model: MODEL,
        strength,
        selectionReason: '只有 DeepSeek 就绪',
        capability: 'text',
        writeScope: [],
        acceptanceIds: ['A1'],
        instruction: '目标：写一个离线登记脚本\n输出格式：单文件\n边界：只读输入',
        dependsOn: [],
      }],
    },
  };
}

function paidCard(pm) {
  const card = freezeAutonomyCard({
    cardId: `card-s3f2-${Date.now().toString(36)}`,
    cardVersion: 2,
    planRevision: 1,
    priorApprovalRef: null,
    source: 'leader',
    spaceId: SPACE_ID,
    bindingEpoch: pm.getMemberBindingEpoch(),
    modeRevision: 1,
    goal: 'S3F2 负责人档位纠正',
    acceptanceIds: ['A1'],
    testFingerprint: 'e'.repeat(64),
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
    referenceSnapshotRef: { kind: 'reference-snapshot', sha256: 'f'.repeat(64) },
    budget: {
      estimatedCalls: 2,
      estimatedSpend: [{ unit: 'cny_fen', amount: 200 }],
      maxCalls: 2,
      maxSpend: [{ unit: 'cny_fen', amount: 200 }],
      acceptanceReserve: { calls: 0, spend: [] },
      estimateRevision: 1,
      draftingUsed: { calls: 0, spend: [] },
    },
    paidGrants: ['drafting', 'planning'].map(purpose => ({
      provider: 'deepseek', model: MODEL, family: 'deepseek', strength: 'high',
      purpose, unit: 'cny_fen', maxSpend: 200,
    })),
    collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
    alternatives: null,
    assumptions: ['仅用于 S3F2 测试'],
    decompositionReason: '单步验证档位纠正',
    clarificationRef: null,
  }).card;
  return card;
}

async function testEndToEnd(test) {
  await test('S3F2-5 桩复现真跑：负责人写 strength:default，草稿不失败、档位纠正成 high 并留记录', async () => {
    const root = makeTempRoot();
    const folder = path.join(root, 'project');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({
      name: 's3f2-project', scripts: { test: 'node -e "process.exit(0)"' },
    }));
    const seen = { messages: [], maxTokens: [] };
    const provider = {
      id: 'deepseek',
      label: 'S3F2 桩（写 default 档）',
      family: 'deepseek',
      supportsToolCalls: false,
      DEFAULT_MODEL: MODEL,
      getProjectConfig: () => ({ key: 'sk-s3f2-stub', model: MODEL }),
      projectChat: async (messages, options = {}) => {
        seen.messages.push(messages);
        seen.maxTokens.push(options.maxTokens);
        return {
          ok: true,
          finishReason: 'stop',
          usage: { inputTokens: 3769, outputTokens: 640, totalTokens: 4409 },
          message: { role: 'assistant', content: JSON.stringify(leaderPlan({ strength: 'default' })) },
        };
      },
    };
    const getProvider = (id) => (id === 'deepseek' ? provider : null);
    const notices = [];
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
      appendLog: (entry) => { if (entry && entry.text) notices.push(entry.text); },
      onEvent: (ev) => {
        if (ev.type === 'project-paused') pm.resolveAction({ ...ev.action, decision: 'stop' });
      },
    });
    try {
      assert.equal(pm.bindFolder(folder).ok, true);
      const approval = pm.approveDraftingCard({ card: paidCard(pm) });
      assert.equal(approval.ok, true, JSON.stringify(approval));
      const res = await pm.proposeProject({
        text: '做一个校园迎新离线登记小工具',
        providerId: 'deepseek',
        model: MODEL,
        draftingApprovalRef: approval.approvalRef,
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.ok(res.draft, '必须真的交出草稿，不能因为档位整单失败');
      const task = res.draft.roundPlan.tasks.find((t) => t.id === 'T1');
      assert.equal(task.strength, 'high', '不支持的 default 必须被纠正成该模型默认档');
      // 记一笔：给老板看的 notice
      assert.ok(
        notices.some((t) => t.includes('推理档位已纠正') && t.includes(MODEL) && t.includes('default') && t.includes('high')),
        `必须留下档位纠正记录，实际：${JSON.stringify(notices)}`
      );
      // 提示词与校验同源：负责人看到的档位列表就是 descriptor 的 supportedStrengths
      const system = String(seen.messages[0]?.[0]?.content || '');
      assert.match(system, /deepseek-v4-pro/);
      const idx = system.indexOf('deepseek（');
      assert.ok(system.includes('档位：[low/medium/high]（默认 high）'),
        '就绪成员清单必须列出该模型的真实档位；实际片段：' + system.slice(Math.max(0, idx - 200), idx + 400));
      const wholeRequest = seen.messages[0].map((m) => String(m.content || '')).join('\n');
      assert.ok(wholeRequest.includes('没有 default'), '契约里要写明该模型没有 default 档，避免负责人照抄示例');
    } finally {
      pm.closeMemberStores?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

async function runS3f2Tests(test) {
  await testTimeoutPolicy(test);
  await testStrengthFallback(test);
  await testEndToEnd(test);
}

module.exports = { runS3f2Tests };

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  (async () => {
    await runS3f2Tests(async (name, fn) => {
      try {
        await fn();
        passed++;
        console.log('ok  ' + name);
      } catch (err) {
        failed++;
        console.error('FAIL  ' + name, err);
      }
    });
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  })();
}
