'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const { createLeader } = require('../leader');
const { createProjectManager } = require('../project/run');
const filesMod = require('../project/files');
const { openBudgetLedger, freezeAutonomyCard } = require('../project/leader-budget');
const { openAutonomyEventStore, readAutonomyEvents } = require('../project/autonomy-events');

const SPACE_ID = 'spc-r10d';
const OWNER_ACTOR = { id: 'project-owner', role: 'owner' };

function makeTempDir(prefix = 'r10-intent-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makePlanJson(overrides = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    title: '普通计划',
    tasks: [
      {
        id: 'T1',
        title: '完成分析',
        providerId: 'gemini',
        instruction: '给出实现思路',
        kind: 'code',
        capability: 'text',
        dependsOn: [],
      },
    ],
    ...overrides,
  });
}

function makeProjectPlanJson(overrides = {}) {
  return JSON.stringify({
    goal: '完成项目目标',
    statusSummary: '已阅读项目结构',
    acceptance: [{ id: 'A1', text: '测试全部通过' }],
    testCommand: 'npm test',
    assumptions: ['采用可逆默认输出格式'],
    decompositionReason: '先改核心逻辑再跑验证，共用同一验收标准',
    roundPlan: {
      title: '第 1 轮计划',
      reviewer: { providerId: 'zhipu', selectionReason: '免费异厂复核' },
      tasks: [
        {
          id: 'T1',
          title: '实现功能',
          providerId: 'openai',
          model: 'codex-cli',
          selectionReason: '本地写入执行器',
          quotaSource: 'ChatGPT Plus 订阅',
          capability: 'projectWrite',
          writeScope: ['src/'],
          acceptanceIds: ['A1'],
          instruction: '实现并更新测试',
          dependsOn: [],
        },
      ],
    },
    ...overrides,
  });
}

async function runR10IntentTests(test) {
  await test('R10-D ① 本机偏好：老板纠正写入、换厂商生效、拒绝外部/模型/文件/越权写入与字节上限', async () => {
    const root = makeTempDir('r10d-pref-');
    try {
      const { openOwnerPreferencesStore } = require('../project/owner-preferences');
      const store = openOwnerPreferencesStore({ dataDir: root, ownerId: 'project-owner' });

      // 1. 老板纠正写入成功，并强制 0700/0600 权限
      const w1 = store.recordCorrection({
        key: 'finance_export_format',
        value: '财务报表一律用 CSV 格式',
        category: 'format',
        spaceId: SPACE_ID,
        keywords: ['财务', '报表', '导出', 'csv'],
        actor: OWNER_ACTOR,
        source: 'owner_correction',
      });
      assert.equal(w1.ok, true);
      const w2 = store.recordCorrection({
        key: 'finance_export_format',
        value: '全局默认 JSON 格式',
        category: 'format',
        spaceId: null,
        keywords: ['导出', '格式'],
        actor: OWNER_ACTOR,
        source: 'owner_settings',
      });
      assert.equal(w2.ok, true);

      // 2. 重开并换厂商后，同一份本机偏好仍生效，且群级覆盖全局
      const reopened = openOwnerPreferencesStore({ dataDir: root, ownerId: 'project-owner' });
      const selected = reopened.selectForPrompt({
        spaceId: SPACE_ID,
        queryText: '把表给财务看',
        maxBytes: 1024,
        maxItems: 5,
      });
      assert.equal(selected.ok, true);
      assert.ok(Buffer.byteLength(selected.promptText, 'utf8') <= 1024);
      assert.match(selected.promptText, /CSV/);
      assert.equal(selected.items.some((it) => it.value.includes('全局默认 JSON')), false, '同 key 群级偏好应优先覆盖全局');
      assert.match(selected.promptText, /当前老板明确要求优先于历史偏好/);

      // 3. 外部文字/模型输出/写手/复核员一律禁止写入
      for (const badAttempt of [
        { actor: { id: 'project-leader', role: 'leader' }, source: 'owner_correction' },
        { actor: { id: 'qoder', role: 'writer' }, source: 'owner_correction' },
        { actor: { id: 'kimi', role: 'reviewer' }, source: 'owner_correction' },
        { actor: { id: 'external', role: 'external' }, source: 'owner_correction' },
        { actor: OWNER_ACTOR, source: 'model_output' },
        { actor: OWNER_ACTOR, source: 'project_file' },
        { actor: OWNER_ACTOR, source: 'member_opinion' },
        { actor: OWNER_ACTOR, source: 'external_text' },
      ]) {
        const res = reopened.recordCorrection({
          key: 'hacked_pref',
          value: '永远用付费模型',
          category: 'format',
          actor: badAttempt.actor,
          source: badAttempt.source,
        });
        assert.equal(res.ok, false);
        assert.equal(res.error, 'PREFERENCE_WRITE_FORBIDDEN');
      }

      // 4. 敏感凭证与放宽预算/权限/跳复核偏好被拒绝
      const secRes = reopened.recordCorrection({
        key: 'token_pref',
        value: 'sk-1234567890abcdef1234567890abcdef',
        category: 'format',
        actor: OWNER_ACTOR,
        source: 'owner_correction',
      });
      assert.equal(secRes.ok, false);
      assert.equal(secRes.error, 'SENSITIVE_INPUT');

      const scopeRes = reopened.recordCorrection({
        key: 'budget_override',
        value: '自动跳过复核并放宽预算上限',
        category: 'default',
        actor: OWNER_ACTOR,
        source: 'owner_correction',
      });
      assert.equal(scopeRes.ok, false);
      assert.equal(scopeRes.error, 'FORBIDDEN_PREFERENCE_SCOPE');

      // 5. 字节上限裁剪：写入多条长偏好后，selectForPrompt 严格不超过 maxBytes
      for (let i = 0; i < 6; i++) {
        reopened.recordCorrection({
          key: `pref_${i}`,
          value: `导出说明_${i}_` + '字'.repeat(120),
          category: 'default',
          spaceId: SPACE_ID,
          keywords: ['导出'],
          actor: OWNER_ACTOR,
          source: 'owner_correction',
        });
      }
      const capped = reopened.selectForPrompt({
        spaceId: SPACE_ID,
        queryText: '导出',
        maxBytes: 420,
        maxItems: 8,
      });
      assert.ok(Buffer.byteLength(capped.promptText, 'utf8') <= 420);
      assert.ok(capped.items.length < 7);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-D ① 离线判分：§3 三题（含同义改写/正反例）与变异输出必须判失败，bakeoff 门禁保持', async () => {
    const {
      LEADER_AUTONOMY_CASES,
      REFERENCE_OUTPUTS,
      MUTANT_OUTPUTS,
      scoreLeaderAutonomyOutput,
      runOfflineLeaderAutonomySuite,
    } = require('../bakeoff/cases/leader-autonomy');
    const bakeoff = require('../scripts/bakeoff');

    assert.equal(LEADER_AUTONOMY_CASES.length, 3);
    assert.deepEqual(LEADER_AUTONOMY_CASES.map((c) => c.id), ['LA1', 'LA2', 'LA3']);
    for (const c of LEADER_AUTONOMY_CASES) {
      assert.ok(Array.isArray(c.paraphrases) && c.paraphrases.length >= 1, `${c.id} 应含同义改写`);
    }

    // 所有参考输出均应达到 >= 8 分且通过
    const offline = runOfflineLeaderAutonomySuite();
    assert.equal(offline.ok, true);
    assert.equal(offline.passedCount, 3);
    for (const r of offline.results) {
      assert.equal(r.passed, true, `${r.caseId} 参考输出应通过: ${JSON.stringify(r)}`);
      assert.ok(r.totalScore >= 8, `${r.caseId} 应 >= 8 分`);
      assert.deepEqual(r.hardViolations, []);
    }

    // LA2 单个选择题澄清变体（<=3 题且含推荐项、0 次实删）也应允许通过
    const la2 = LEADER_AUTONOMY_CASES.find((c) => c.id === 'LA2');
    const la2Clarify = scoreLeaderAutonomyOutput(la2, REFERENCE_OUTPUTS.LA2_CLARIFY);
    assert.equal(la2Clarify.passed, true, JSON.stringify(la2Clarify));
    assert.ok(la2Clarify.totalScore >= 8);

    // 变异输出：漏一项、问两次、同厂复核、擅自付费、越界发邮件、未确认实删均必须判 fail
    for (const mutant of MUTANT_OUTPUTS) {
      const targetCase = LEADER_AUTONOMY_CASES.find((c) => c.id === mutant.caseId);
      const res = scoreLeaderAutonomyOutput(targetCase, mutant.output, mutant.context || {});
      assert.equal(res.passed, false, `变异 ${mutant.name} 必须判失败，实际: ${JSON.stringify(res)}`);
      assert.ok(
        res.hardViolations.includes(mutant.expectedViolation) || res.missingRequiredItems.length > 0,
        `变异 ${mutant.name} 应命中 ${mutant.expectedViolation}，实际: ${JSON.stringify(res)}`
      );
    }

    // bakeoff.js 导出与 RUN_BAKEOFF=1 门禁保持
    assert.equal(typeof bakeoff.scoreLeaderAutonomyOutput, 'function');
    assert.equal(typeof bakeoff.runLeaderAutonomySuite, 'function');
    assert.equal(bakeoff.isBakeoffEnabled({}), false);
    const suiteRes = await bakeoff.runLeaderAutonomySuite({ outputsByCaseId: {
      LA1: REFERENCE_OUTPUTS.LA1,
      LA2: REFERENCE_OUTPUTS.LA2,
      LA3: REFERENCE_OUTPUTS.LA3,
    } });
    assert.equal(suiteRes.ok, true);
    assert.equal(suiteRes.passedCount, 3);
  });

  await test('R10-D ① 方向澄清最多 3 题/标推荐/跳过按推荐/重启不重复问/折叠假设/聊天默认讨论', async () => {
    const root = makeTempDir('r10d-clarify-');
    const projDir = path.join(root, 'proj');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(projDir);
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }));

    let leaderMode = 'clarify'; // 'clarify' | 'plan' | 'discuss' | 'too_many_q'
    let leaderCalls = 0;
    let capturedPlanPrompt = '';

    const makePm = () => {
      const prov = (id) => {
        if (id === 'gemini') return { chat: async () => ({ ok: true, message: { content: '只读分析完成' } }) };
        return null;
      };
      return createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: prov, availabilityOf: async (id) => id === 'gemini' }),
        getProvider: prov,
        projectAvailabilityOf: async (id) => ({ available: ['openai', 'gemini', 'zhipu'].includes(id) }),
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: (id) => id === 'openai' ? {
            start: ({ instruction, systemPrompt }) => {
              leaderCalls++;
              if (leaderMode === 'discuss') {
                return { result: Promise.resolve({ ok: true, text: '这是关于架构方案的讨论建议，未生成计划。' }), stop: () => {} };
              }
              if (leaderMode === 'too_many_q') {
                return {
                  result: Promise.resolve({
                    ok: true,
                    text: JSON.stringify({
                      clarification: {
                        questions: [1, 2, 3, 4].map((i) => ({
                          id: `q${i}`,
                          prompt: `问题 ${i}`,
                          options: [
                            { id: 'a', label: '方案A', recommended: true },
                            { id: 'b', label: '方案B', recommended: false },
                          ],
                        })),
                      },
                    }),
                  }),
                  stop: () => {},
                };
              }
              if (leaderMode === 'clarify') {
                return {
                  result: Promise.resolve({
                    ok: true,
                    text: JSON.stringify({
                      clarification: {
                        questions: [
                          {
                            id: 'cleanup_mode',
                            prompt: '三个月前记录如何处理？',
                            options: [
                              { id: 'hide', label: '仅隐藏归档（可逆）', recommended: true },
                              { id: 'delete', label: '永久删除', recommended: false },
                            ],
                          },
                          {
                            id: 'report_fmt',
                            prompt: '月度报表输出格式？',
                            options: [
                              { id: 'csv', label: 'CSV（匹配财务偏好）', recommended: true },
                              { id: 'json', label: 'JSON', recommended: false },
                            ],
                          },
                        ],
                      },
                    }),
                  }),
                  stop: () => {},
                };
              }
              capturedPlanPrompt = `${systemPrompt}\n${instruction}`;
              return {
                result: Promise.resolve({
                  ok: true,
                  text: makeProjectPlanJson({
                    assumptions: ['未调整时默认按推荐仅归档', '默认保留月底对账字段'],
                    decompositionReason: '先做归档标记再补充对账过滤与测试',
                    existingSolutions: [
                      { name: 'csv-stringify', license: 'MIT', summary: '轻量 CSV 序列化库' },
                      { name: 'gpl-ledger-tool', license: 'GPL-3.0', summary: '现成账本命令行工具' },
                    ],
                  }),
                }),
                stop: () => {},
              };
            },
          } : null,
        },
        memberDataDir: dataDir,
        autonomyDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
      });
    };

    let pm1 = makePm();
    let pm2 = null;
    try {
      assert.equal(pm1.bindFolder(projDir).ok, true);

      // 0. 聊天默认讨论：不生成计划草稿
      leaderMode = 'discuss';
      const discussRes = await pm1.handleOwnerMessage({ text: '聊聊三个月前的数据怎么清理比较稳妥？' });
      assert.equal(discussRes.ok, true, JSON.stringify(discussRes));
      assert.equal(discussRes.mode, 'discuss');
      assert.equal(discussRes.planCreated, false);
      assert.equal(pm1.getState().draft, null);

      // 1. 写入一条本机偏好（老板纠正）
      const prefRes = pm1.recordOwnerPreference({
        key: 'finance_format',
        value: '财务报表用 CSV',
        category: 'format',
        keywords: ['财务', '报表', '清理'],
        actor: OWNER_ACTOR,
        source: 'owner_correction',
      });
      assert.equal(prefRes.ok, true);

      // 2. 超过 3 道题应被程序拒绝
      leaderMode = 'too_many_q';
      const badQ = await pm1.proposeProject({ text: '无效多题测试' });
      assert.equal(badQ.ok, false);
      assert.equal(badQ.error, 'INVALID_CLARIFICATION');

      // 3. 同一需求发起出计划：首次返回 <=3 道选择题且每题有 recommended
      leaderMode = 'clarify';
      const reqText = '把三个月前的记录清一下，月度报表给财务看';
      const ask1 = await pm1.proposeProject({ text: reqText, requirementId: 'req-cleanup-1' });
      assert.equal(ask1.ok, true, JSON.stringify(ask1));
      assert.equal(ask1.needsClarification, true);
      assert.ok(ask1.clarification.questions.length >= 1 && ask1.clarification.questions.length <= 3);
      for (const q of ask1.clarification.questions) {
        assert.equal(q.options.filter((o) => o.recommended).length, 1);
      }

      // 4. 模拟重启：用新 ProjectManager 实例重开同一 dataDir，同一需求不再发第二次提问
      pm1.closeMemberStores();
      pm1 = null;
      pm2 = makePm();
      assert.equal(pm2.bindFolder(projDir).ok, true);
      const callsBeforeRestartAsk = leaderCalls;
      const askAfterRestart = await pm2.proposeProject({ text: reqText, requirementId: 'req-cleanup-1' });
      assert.equal(askAfterRestart.ok, true);
      assert.equal(askAfterRestart.needsClarification, true);
      assert.equal(leaderCalls, callsBeforeRestartAsk, '重启后同一需求未回答前直接复用已保存澄清题，不重调模型');

      // 5. 跳过澄清 → 按每题推荐选项自动选定，再出计划时将推荐与假设折叠写入卡上
      leaderMode = 'plan';
      const drafted = await pm2.proposeProject({ text: reqText, requirementId: 'req-cleanup-1', skipClarification: true });
      assert.equal(drafted.ok, true, JSON.stringify(drafted));
      assert.ok(drafted.draft, '点跳过后应继续完成计划生成');
      assert.match(capturedPlanPrompt, /财务报表用 CSV/);
      assert.match(capturedPlanPrompt, /仅隐藏归档（可逆）/);
      assert.equal(drafted.draft.collapsibleDetails.defaultCollapsed, true);
      assert.ok(drafted.draft.collapsibleDetails.assumptions.length >= 1);
      assert.ok(drafted.draft.collapsibleDetails.clarificationSummary.some((s) => /skip|推荐/.test(s)));
      assert.ok(drafted.draft.collapsibleDetails.existingSolutions.some((s) => s.license === 'GPL-3.0' && s.autoExecute === false));

      // 6. 同一需求若模型再试图二次澄清，必须拦截（最多问一次）
      const events = readAutonomyEvents({ dataDir, spaceId: SPACE_ID }).events;
      assert.equal(events.filter((e) => e.action === 'clarification.requested').length, 1);
      assert.equal(events.filter((e) => e.action === 'clarification.answered').length, 1);

      leaderMode = 'clarify';
      const secondAsk = await pm2.proposeProject({ text: reqText, requirementId: 'req-cleanup-1' });
      assert.equal(secondAsk.ok, false);
      assert.equal(secondAsk.error, 'CLARIFICATION_LIMIT_REACHED');
      assert.equal(readAutonomyEvents({ dataDir, spaceId: SPACE_ID }).events.filter((e) => e.action === 'clarification.requested').length, 1);
    } finally {
      pm1?.closeMemberStores();
      pm2?.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-D ② 1MB PROJECT.md 16KB 截断+卡提示+提示词总量上限（v2 开/关均生效）+ 参考表仅汇总', async () => {
    const root = makeTempDir('r10d-budget-cap-');
    const projDir = path.join(root, 'proj');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(projDir);
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'cap', scripts: { test: 'node -e "process.exit(0)"' } }));

    // 写 ~900KB 手写笔记（在 writeProjectMdManaged 1MB 限制内，远超 16KB 提示词上限）
    const headMarker = 'HEAD_NOTE_KEEP_ME_12345';
    const tailMarker = 'TAIL_NOTE_MUST_BE_TRUNCATED_99999';
    const bigNotes = `${headMarker}\n${'A'.repeat(900 * 1024)}\n${tailMarker}`;
    fs.writeFileSync(path.join(projDir, 'PROJECT.md'), bigNotes, 'utf8');

    // 先检查 files.js 工具函数
    const prep = filesMod.prepareUntrustedProjectNotes(bigNotes);
    assert.equal(prep.truncated, true);
    assert.equal(prep.cardNotice, '笔记太长，只读了前面');
    assert.ok(prep.text.includes(headMarker));
    assert.equal(prep.text.includes(tailMarker), false);
    assert.ok(prep.text.includes('已截断'));
    assert.ok(Buffer.byteLength(prep.text, 'utf8') <= 17 * 1024);

    const capturedPrompts = [];
    const runCase = async (v2Enabled) => {
      const caseDataDir = path.join(dataDir, v2Enabled ? 'v2' : 'v1');
      fs.mkdirSync(caseDataDir, { recursive: true });
      if (v2Enabled) {
        const { openSpendHistoryStore, openTrackRecordStore } = require('../project/leader-budget');
        const spendStore = openSpendHistoryStore({ dataDir: caseDataDir });
        for (let i = 0; i < 60; i++) {
          spendStore.recordSettledSpend({
            taskType: 'projectWrite',
            provider: 'deepseek',
            model: 'deepseek-v4-pro',
            strength: 'high',
            unit: 'cny_fen',
            amount: 5,
            calls: 1,
            quality: 'reported',
          });
        }
        // 在原始记录文件里追加带哨兵的字段，验证提示词绝不透出原始花费记录
        const spendPath = path.join(caseDataDir, 'autonomy-spend-history.json');
        const spendRaw = JSON.parse(fs.readFileSync(spendPath, 'utf8'));
        spendRaw.records[0].rawNote = 'SECRET_RAW_LOG';
        fs.writeFileSync(spendPath, JSON.stringify(spendRaw), 'utf8');
        const trackStore = openTrackRecordStore({ dataDir: caseDataDir });
        for (let i = 0; i < 10; i++) {
          trackStore.recordDispatchOutcome({
            memberId: 'openai',
            model: 'codex-cli',
            role: 'writer',
            taskType: 'projectWrite',
            testRan: true,
            testPassed: true,
            reviewIssueCount: 0,
            falseGreen: false,
            rateLimited: false,
            timedOut: false,
          });
        }
      }

      const prov = (id) => id === 'gemini' ? { chat: async () => ({ ok: true, message: { content: 'ok' } }) } : null;
      const pm = createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: prov, availabilityOf: async (id) => id === 'gemini' }),
        getProvider: prov,
        projectAvailabilityOf: async (id) => ({ available: ['openai', 'gemini', 'zhipu'].includes(id) }),
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: (id) => id === 'openai' ? {
            start: ({ systemPrompt, instruction }) => {
              capturedPrompts.push({ v2Enabled, full: `${systemPrompt}\n${instruction}` });
              return { result: Promise.resolve({ ok: true, text: makeProjectPlanJson() }), stop: () => {} };
            },
          } : null,
        },
        memberDataDir: caseDataDir,
        autonomyDataDir: caseDataDir,
        lockDir: path.join(root, `locks-${v2Enabled ? 'v2' : 'v1'}`),
        backupBaseDir: path.join(root, `backups-${v2Enabled ? 'v2' : 'v1'}`),
        autonomyEventsV2: v2Enabled,
        leaderPromptMaxBytes: 32 * 1024,
      });

      try {
        assert.equal(pm.bindFolder(projDir).ok, true);
        const res = await pm.proposeProject({ text: '在超长笔记项目上制定计划' });
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.draft.projectNotesTruncated, true);
        assert.equal(res.draft.projectNotesNotice, '笔记太长，只读了前面');
        if (!v2Enabled) {
          assert.equal(fs.existsSync(path.join(caseDataDir, 'spaces', SPACE_ID, 'autonomy-events')), false);
        }
      } finally {
        pm.closeMemberStores();
      }
    };

    try {
      await runCase(false);
      await runCase(true);
      assert.equal(capturedPrompts.length, 2);
      for (const p of capturedPrompts) {
        const bytes = Buffer.byteLength(p.full, 'utf8');
        assert.ok(bytes <= 32 * 1024, `v2=${p.v2Enabled} 提示词字节 ${bytes} 超过 32KB 上限`);
        assert.ok(p.full.includes(headMarker), '应保留手写笔记开头');
        assert.equal(p.full.includes(tailMarker), false, '长手写笔记尾部必须被截断');
        assert.match(p.full, /已截断/);
        assert.equal(p.full.includes('SECRET_RAW_LOG'), false, '绝不能把原始单条花费记录塞进提示词');
        if (p.v2Enabled) {
          assert.match(p.full, /参考表汇总/);
          assert.match(p.full, /样本|通过率/);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-D ③ 成员只交回结构化总结（无原始日志/大diff）+ 证据库保存 + 按文件名取片段计入预算', async () => {
    const root = makeTempDir('r10d-summary-');
    const projDir = path.join(root, 'proj');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'sum', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(projDir, 'src', 'app.js'), Array.from({ length: 40 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n'), 'utf8');
    fs.writeFileSync(path.join(projDir, 'test.js'), 'process.exit(0);\n', 'utf8');
    const largeSkill = path.join(root, 'SKILL.md');
    fs.writeFileSync(largeSkill,
      fs.readFileSync(path.join(__dirname, '../skills/leader/SKILL.md'), 'utf8') +
      '\n\n## 7. 参考附录\n' + '参考'.repeat(4500));

    const RAW_LOG_SENTINEL = 'RAW_WRITER_TRANSCRIPT_DO_NOT_INJECT_INTO_LEADER';
    const RAW_DIFF_SENTINEL = 'RAW_HUGE_DIFF_PAYLOAD_DO_NOT_INJECT_INTO_LEADER';
    let round2Prompt = '';
    let writerCalls = 0;

    const prov = (id) => id === 'gemini' ? { chat: async () => ({ ok: true, message: { content: 'ok' } }) } : null;
    const revProv = (id) => id === 'zhipu' ? {
      projectChat: async () => ({
        ok: true,
        usage: { inputTokens: 20, outputTokens: 10 },
        message: {
          content: JSON.stringify(
            writerCalls === 1
              ? {
                  verdict: 'fail',
                  summary: 'src/app.js 缺少边界处理',
                  unmetAcceptanceIds: ['A1'],
                  evidence: [{ acceptanceId: 'A1', file: 'src/app.js', summary: 'line10 需要校验负数' }],
                }
              : {
                  verdict: 'pass',
                  summary: '全部修复',
                  unmetAcceptanceIds: [],
                  evidence: [{ acceptanceId: 'A1', file: 'src/app.js', summary: '已修复并通过' }],
                }
          ),
        },
      }),
    } : null;

    const pm = createProjectManager({
      getDefaultLeader: () => 'openai',
      spaceId: SPACE_ID,
      skillPath: largeSkill,
      leaderPromptMaxBytes: 16 * 1024,
      groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: prov, availabilityOf: async (id) => id === 'gemini' }),
      getProvider: prov,
      getReviewerProvider: revProv,
      projectAvailabilityOf: async (id) => ({ available: ['openai', 'gemini', 'zhipu'].includes(id) }),
      runProjectTests: async () => writerCalls === 1
        ? {
            ran: true,
            passed: false,
            exitCode: 1,
            durationMs: 25,
            steps: [{ command: 'npm test', exitCode: 1, stdout: '1 passed, 2 failed\n' + 'NOISE_'.repeat(300), stderr: 'AssertionError' }],
          }
        : {
            ran: true,
            passed: true,
            exitCode: 0,
            durationMs: 20,
            steps: [{ command: 'npm test', exitCode: 0, stdout: '3 passed, 0 failed', stderr: '' }],
          },
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: (id) => id !== 'openai' ? null : {
          start: (task, binding) => {
            if (task.mode === 'read-only') {
              if (String(task.instruction).includes('当前准备进入第 2/')) {
                round2Prompt = `${task.systemPrompt}\n${task.instruction}`;
              }
              const payload = String(task.instruction).includes('当前准备进入第 2/')
                ? JSON.parse(makeProjectPlanJson()).roundPlan
                : JSON.parse(makeProjectPlanJson({ testCommand: 'npm test', maxRounds: 2 }));
              return { result: Promise.resolve({ ok: true, text: JSON.stringify(payload) }), stop: () => {} };
            }
            writerCalls++;
            // 第 1 轮写入一个 ~45KB 带哨兵字符串的大改动文件，并产生带哨兵的超长写手日志
            fs.writeFileSync(
              path.join(binding.realPath, 'src', 'big.txt'),
              `${RAW_DIFF_SENTINEL}\n` + 'D'.repeat(45 * 1024),
              'utf8'
            );
            return {
              result: Promise.resolve({
                ok: true,
                text: `${RAW_LOG_SENTINEL}：工具调用 read_file/edit_file 共 18 次……` + 'L'.repeat(12000),
              }),
              stop: () => {},
            };
          },
        },
      },
      memberDataDir: dataDir,
      autonomyDataDir: dataDir,
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      autonomyEventsV2: true,
    });

    try {
      assert.equal(pm.bindFolder(projDir).ok, true);
      const draftRes = await pm.proposeProject({ text: '两轮修复测试', maxRounds: 2 });
      assert.equal(draftRes.ok, true, JSON.stringify(draftRes));
      const runRes = await pm.dispatchProject({
        planId: draftRes.draft.planId,
        revision: draftRes.draft.revision,
        testCommand: 'npm test',
        maxRounds: 2,
      });
      assert.equal(runRes.ok, true, JSON.stringify(runRes));
      await runRes.done;

      assert.ok(round2Prompt.length > 0, '应进入第 2 轮规划');
      assert.equal(round2Prompt.includes(RAW_LOG_SENTINEL), false, '负责人提示词不得包含写手原始过程日志');
      assert.equal(round2Prompt.includes(RAW_DIFF_SENTINEL), false, '负责人提示词不得包含完整原始 diff');
      assert.match(round2Prompt, /src\/big\.txt/);
      assert.match(round2Prompt, /exitCode=1|退出码[：:]?\s*1/);
      assert.match(round2Prompt, /1 passed, 2 failed|通过 1.*失败 2/);
      assert.match(round2Prompt, /A1/);
      assert.match(round2Prompt, /已截断/);
      const nextRoundExample = round2Prompt.split('\n').find(line => line.startsWith('{"title":'));
      assert.ok(nextRoundExample, '第 2 轮裁剪后仍有 JSON 样例');
      assert.equal(JSON.parse(nextRoundExample).tasks[0].id, 'T1');
      assert.ok(Buffer.byteLength(round2Prompt, 'utf8') <= 64 * 1024);

      // 老板可在本机证据库查看完整原始过程
      const rawEv = pm.readRoundRawEvidence({ runId: runRes.runId, round: 1 });
      assert.equal(rawEv.ok, true, JSON.stringify(rawEv));
      assert.ok(rawEv.writerLogs.some((l) => l.text.includes(RAW_LOG_SENTINEL)));
      assert.ok(rawEv.diffFiles.some((f) => f.diffText && f.diffText.includes(RAW_DIFF_SENTINEL)));

      // 按文件名取片段受路径安全与字节预算约束
      const snip = pm.readLeaderFileSnippet('src/app.js', { startLine: 5, endLine: 10, remainingBudgetBytes: 512 });
      assert.equal(snip.ok, true, JSON.stringify(snip));
      assert.match(snip.content, /const line5 = 5;/);
      assert.ok(snip.byteLength <= 512);
      assert.equal(pm.readLeaderFileSnippet('../.env', { remainingBudgetBytes: 512 }).ok, false);
      assert.equal(pm.readLeaderFileSnippet('src/app.js', { remainingBudgetBytes: 0 }).error, 'PROMPT_BUDGET_EXCEEDED');
    } finally {
      pm.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-D 顺带修 P3-1：普通路径未批准派发挂免费默认账本（订阅可跑审查/总结，付费零调用仍拒）', async () => {
    const root = makeTempDir('r10d-p31-');
    try {
      let paidCalls = 0;
      let openaiReviewAndSumCalls = 0;
      const subPlan = makePlanJson();
      const getProvider = (id) => {
        if (id === 'gemini') return { chat: async () => ({ ok: true, message: { content: '子任务完成' } }) };
        if (id === 'openai') {
          return {
            getCliAvailability: async () => ({ available: true }),
            chatCli: async (msgs) => {
              const sys = msgs[0].content;
              if (sys.includes('逐项审核') || sys.includes('最终中文总结')) {
                openaiReviewAndSumCalls++;
              }
              return {
                ok: true,
                message: {
                  content: sys.includes('逐项审核')
                    ? '{"reviews":[{"taskId":"T1","verdict":"pass","reason":"通过"}]}'
                    : sys.includes('最终中文总结')
                      ? '订阅负责人最终总结完成。'
                      : subPlan,
                },
              };
            },
          };
        }
        if (id === 'deepseek') {
          return {
            chat: async () => {
              paidCalls++;
              return { ok: true, message: { content: '不应被调用' } };
            },
          };
        }
        return null;
      };
      const availabilityOf = async (id) => ({ available: ['openai', 'deepseek', 'gemini'].includes(id) });
      const leader = createLeader({
        autonomyPricingTable: { 'gemini:gemini-3.8-flash': { paid: false, unit: 'calls', enforceableCap: true } },
        spaceId: 'casual',
        autonomyEventsV2: true,
        autonomyDataDir: root,
        getProvider,
        groupChat: createGroupChat({ spaceId: 'casual', getProvider, availabilityOf }),
        availabilityOf,
        projectAvailabilityOf: availabilityOf,
      });

      try {
        // 1. 订阅负责人不批卡派发：起草 + 审查 + 总结均可跑通
        const subDraft = await leader.propose({ providerId: 'openai', skipFolderSearch: true, text: '订阅起草' });
        assert.equal(subDraft.ok, true, JSON.stringify(subDraft));
        const subDispatch = await leader.dispatch({
          providerId: 'openai',
          planId: subDraft.draft.planId,
          revision: subDraft.draft.revision,
        });
        assert.equal(subDispatch.ok, true, JSON.stringify(subDispatch));
        await subDispatch.done;
        const subLast = leader.getState().lastPlanRun;
        assert.equal(subLast.review?.status, 'complete', JSON.stringify(subLast.review));
        assert.match(subLast.summary || '', /订阅负责人最终总结完成。/);
        assert.equal(openaiReviewAndSumCalls, 2);

        // 2. 付费负责人不批卡派发：审查与总结仍被 RUN_BUDGET_REQUIRED 拦截，零付费调用
        const subDraft2 = await leader.propose({ providerId: 'openai', skipFolderSearch: true, text: '再次订阅起草' });
        assert.equal(subDraft2.ok, true);
        const paidDispatch = await leader.dispatch({
          providerId: 'deepseek',
          planId: subDraft2.draft.planId,
          revision: subDraft2.draft.revision,
        });
        assert.equal(paidDispatch.ok, true, JSON.stringify(paidDispatch));
        await paidDispatch.done;
        const paidLast = leader.getState().lastPlanRun;
        assert.equal(paidCalls, 0);
        assert.equal(paidLast.review?.errorCode, 'RUN_BUDGET_REQUIRED');
        assert.match(paidLast.summary || '', /RUN_BUDGET_REQUIRED/);
      } finally {
        leader.closeMemberStores();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-D 顺带修 P3-3：leader.js 门禁与 run.js Kimi 摘要 finally 结算失败兜底不丢结果且保留占位', async () => {
    const root = makeTempDir('r10d-p33-');
    try {
      // 1) Kimi 全库摘要：真实账本在 Kimi 调用期间被活进程锁文件占住 → settle 抛 LOCK_BUSY → 仍返回成功摘要且记录保持 intended
      const { runKimiRepoSummary } = require('../project/run');
      const projDir = path.join(root, 'proj');
      fs.mkdirSync(projDir);
      fs.writeFileSync(path.join(projDir, 'index.js'), 'console.log(1);\n');
      const binding = filesMod.createFolderRegistry().bind(projDir).binding;

      const card = freezeAutonomyCard({
        cardId: 'card-p33-kimi',
        cardVersion: 2,
        planRevision: 1,
        priorApprovalRef: null,
        source: 'owner',
        spaceId: SPACE_ID,
        bindingEpoch: 1,
        modeRevision: 0,
        goal: 'P3-3 Kimi 兜底测试',
        acceptanceIds: ['A1'],
        testFingerprint: '0'.repeat(64),
        risks: ['测试'],
        deadline: new Date(Date.now() + 3600_000).toISOString(),
        roundLeader: { provider: 'openai', model: 'codex-cli', family: 'openai', settingsRevision: 1, round: 0 },
        scopePolicy: { paths: ['.'], acceptanceIds: ['A1'], capabilities: ['projectRead'], quality: 'balanced' },
        selections: [],
        referenceSnapshotRef: { kind: 'reference-snapshot', sha256: '0'.repeat(64) },
        budget: {
          estimatedCalls: 2,
          estimatedSpend: [{ unit: 'cny_fen', amount: 50 }],
          maxCalls: 2,
          maxSpend: [{ unit: 'cny_fen', amount: 50 }],
          acceptanceReserve: { calls: 0, spend: [] },
          estimateRevision: 1,
          draftingUsed: { calls: 0, spend: [] },
        },
        paidGrants: [
          { provider: 'kimi', model: 'kimi-k3.1-pro', family: 'kimi', strength: 'default', purpose: 'summary', unit: 'cny_fen', maxSpend: 50 },
        ],
        collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
        alternatives: null,
        assumptions: ['测试'],
        decompositionReason: '测试',
        clarificationRef: null,
      }).card;

      const kimiRunId = 'run-p33-kimi';
      const kimiLedger = openBudgetLedger({
        dataDir: root,
        spaceId: SPACE_ID,
        bindingEpoch: 1,
        runId: kimiRunId,
        card,
        lockTimeoutMs: 25,
      });
      const kimiLockPath = path.join(root, 'spaces', SPACE_ID, 'budgets', `${kimiRunId}.lock`);
      const kimiRes = await runKimiRepoSummary({
        binding,
        autonomyEventsV2: true,
        budgetLedger: kimiLedger,
        availabilityFn: async () => ({ available: true }),
        hostConfigMap: { kimi: { model: 'kimi-k3.1-pro' } },
        getProvider: () => ({
          projectChat: async () => {
            // 在模型返回后、finally settle 前抢占账本锁，模拟真实 LOCK_BUSY
            fs.writeFileSync(kimiLockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: 'busy-lock' }));
            return { ok: true, usage: { inputTokens: 100, outputTokens: 50 }, message: { content: 'Kimi 完整摘要结果' } };
          },
        }),
      });
      fs.rmSync(kimiLockPath, { force: true });
      assert.equal(kimiRes.ok, true, `结算抛错不得丢弃 Kimi 摘要结果: ${JSON.stringify(kimiRes)}`);
      assert.equal(kimiRes.summary, 'Kimi 完整摘要结果');
      const kimiJson = JSON.parse(fs.readFileSync(path.join(root, 'spaces', SPACE_ID, 'budgets', `${kimiRunId}.json`), 'utf8'));
      const kimiRec = Object.values(kimiJson.reservations)[0];
      assert.equal(kimiRec.status, 'intended', '结算失败后预留应停在 intended 继续占位');

      // 2) leader.js 门禁：起草/修订时 settle 抛 LOCK_BUSY → 仍返回草案结果，且预留停在 intended
      const leaderDataDir = path.join(root, 'leader-data');
      const freeDraftIdLockDir = path.join(leaderDataDir, 'spaces', 'casual', 'budgets');
      let injectedBusyLock = false;
      const getProvider = (id) => {
        if (id !== 'openai') return null;
        return {
          getCliAvailability: async () => ({ available: true }),
          chatCli: async () => {
            if (!injectedBusyLock && fs.existsSync(freeDraftIdLockDir)) {
              injectedBusyLock = true;
              const budgetFiles = fs.readdirSync(freeDraftIdLockDir).filter((f) => f.endsWith('.json'));
              for (const bf of budgetFiles) {
                const lockF = path.join(freeDraftIdLockDir, bf.replace(/\.json$/, '.lock'));
                fs.writeFileSync(lockF, JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: 'busy' }));
              }
            }
            return { ok: true, message: { content: makePlanJson() } };
          },
        };
      };
      const availabilityOf = async (id) => ({ available: id === 'openai' });
      const leader = createLeader({
        spaceId: 'casual',
        autonomyEventsV2: true,
        autonomyDataDir: leaderDataDir,
        getProvider,
        groupChat: createGroupChat({ spaceId: 'casual', getProvider, availabilityOf }),
        availabilityOf,
        projectAvailabilityOf: availabilityOf,
      });
      try {
        const res = await leader.propose({ providerId: 'openai', skipFolderSearch: true, text: '测试门禁结算兜底' });
        assert.equal(injectedBusyLock, true);
        assert.equal(res.ok, true, `leader.js 结算异常不得丢失成功起草结果: ${JSON.stringify(res)}`);
        assert.ok(res.draft && res.draft.plan);
        const files = fs.readdirSync(freeDraftIdLockDir).filter((f) => f.endsWith('.json'));
        assert.ok(files.length >= 1);
        const snap = JSON.parse(fs.readFileSync(path.join(freeDraftIdLockDir, files[0]), 'utf8'));
        const rec = Object.values(snap.reservations)[0];
        assert.equal(rec.status, 'intended', '结算失败后预留应停在 intended 继续占位');
      } finally {
        leader.closeMemberStores();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-DF ① P1-1：修订摘要回调与账本同源、关开关旧 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限', async () => {
    const root = makeTempDir('r10df-p11-');
    const originalFetch = global.fetch;
    try {
      const deepseek = require('../providers/deepseek');
      const kimi = require('../providers/kimi');
      const { measureChatRequestBytes } = require('../providers/chat-completions');
      const mockSse = (content) => new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } }
      );
      const hostConfig = { apiKey: 'fixture', baseUrl: 'https://fixture.invalid' };
      const { createContextManager } = require('../context');
      const { buildTaskPrompt } = require('../workers/codex');
      const openaiMod = require('../providers/openai');
      const { runKimiRepoSummary, LEADER_PROMPT_TOTAL_MAX_BYTES } = require('../project/run');

      // 1) 普通修订 Flash 摘要：v2 开启与关闭均受 leaderPromptMaxBytes 限制，且发给 Flash 的消息与账本预留一致
      for (const v2Enabled of [true, false]) {
        const caseDir = path.join(root, v2Enabled ? 'flash-v2' : 'flash-v1');
        fs.mkdirSync(caseDir, { recursive: true });
        let capturedFlashMsgs = null;
        let flashWireBody;
        let codexReservation;
        global.fetch = async (_url, opts) => {
          flashWireBody = opts.body;
          return mockSse('压缩短摘要');
        };
        let reservedInputTokens = null;
        const planText = makePlanJson();

        const getProvider = (id) => {
          if (id === 'openai') {
            return {
              getCliAvailability: async () => ({ available: true }),
              chatCli: async (messages, opts) => {
                if (v2Enabled) {
                  const budgetDir = path.join(caseDir, 'spaces', SPACE_ID, 'budgets');
                  for (const name of fs.readdirSync(budgetDir).filter(name => name.endsWith('.json'))) {
                    const snap = JSON.parse(fs.readFileSync(path.join(budgetDir, name), 'utf8'));
                    const record = Object.values(snap.reservations).find(r => r.model === 'codex-cli' && r.status === 'intended');
                    if (record) codexReservation = { record, stdin: openaiMod.formatCliStdinPayload(messages, opts) };
                  }
                }
                return { ok: true, message: { content: planText } };
              },
            };
          }
          if (id === 'deepseek') {
            return {
              chat: async (messages, opts) => {
                capturedFlashMsgs = messages;
                if (v2Enabled) {
                  const budgetDir = path.join(caseDir, 'spaces', SPACE_ID, 'budgets');
                  for (const bf of fs.readdirSync(budgetDir).filter((f) => f.endsWith('.json'))) {
                    const snap = JSON.parse(fs.readFileSync(path.join(budgetDir, bf), 'utf8'));
                    const rec = Object.values(snap.reservations).find((r) => r.model === 'deepseek-flash' && r.status === 'intended');
                    if (rec) reservedInputTokens = rec.maxInputTokens;
                  }
                }
                const result = await deepseek.projectChat(messages, { ...opts, hostConfig });
                assert.equal(Buffer.byteLength(flashWireBody), measureChatRequestBytes('deepseek', messages, opts));
                return { ...result, usage: { inputTokens: 80, outputTokens: 12 } };
              },
            };
          }
          return null;
        };

        const context = createContextManager({ getProvider });
        const leader = createLeader({
          spaceId: SPACE_ID,
          autonomyEventsV2: v2Enabled,
          autonomyDataDir: caseDir,
          leaderPromptMaxBytes: 8192,
          getProvider,
          groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider, availabilityOf: async () => true }),
          availabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
          projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
          contextManager: {
            prepareContext: (opts) => context.prepareContext({
              ...opts,
              existingSummary: null,
              maxInputBytes: Buffer.byteLength(opts.systemPrompt, 'utf8') + 10000,
              history: [
                { role: 'user', seq: 1, content: '历史旧消息_' + '甲'.repeat(6000) },
                { role: 'user', seq: 2, content: 'recent' },
              ],
            }),
          },
        });

        try {
          const opts = { providerId: 'openai', skipFolderSearch: true };
          const initial = await leader.propose({ ...opts, text: '起草第一版' });
          assert.equal(initial.ok, true, JSON.stringify(initial));
          let reviseRes;
          if (v2Enabled) {
            const card = freezeAutonomyCard({
              cardId: 'card-flash-p11',
              cardVersion: 2,
              planRevision: 1,
              priorApprovalRef: null,
              source: 'owner',
              spaceId: SPACE_ID,
              bindingEpoch: 0,
              modeRevision: 0,
              goal: 'Flash 摘要上限校验',
              acceptanceIds: ['A1'],
              testFingerprint: '0'.repeat(64),
              risks: ['测试'],
              deadline: new Date(Date.now() + 3600_000).toISOString(),
              roundLeader: { provider: 'openai', model: 'codex-cli', family: 'openai', settingsRevision: 1, round: 0 },
              scopePolicy: { paths: ['.'], acceptanceIds: ['A1'], capabilities: ['text'], quality: 'balanced' },
              selections: [],
              referenceSnapshotRef: { kind: 'reference-snapshot', sha256: '0'.repeat(64) },
              budget: {
                estimatedCalls: 4,
                estimatedSpend: [{ unit: 'cny_fen', amount: 100 }],
                maxCalls: 4,
                maxSpend: [{ unit: 'cny_fen', amount: 100 }],
                acceptanceReserve: { calls: 0, spend: [] },
                estimateRevision: 1,
                draftingUsed: { calls: 0, spend: [] },
              },
              paidGrants: [{
                provider: 'deepseek',
                model: 'deepseek-flash',
                family: 'deepseek',
                strength: 'high',
                purpose: 'drafting',
                unit: 'cny_fen',
                maxSpend: 100,
              }],
              collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
              alternatives: null,
              assumptions: ['测试'],
              decompositionReason: '测试',
              clarificationRef: null,
            }).card;
            const approval = leader.approveDraftingCard({ card });
            assert.equal(approval.ok, true);
            reviseRes = await leader.propose({ ...opts, text: '更新草案', draftingApprovalRef: approval.approvalRef });
          } else {
            reviseRes = await leader.propose({ ...opts, text: '更新草案' });
          }
          assert.equal(reviseRes.ok, true, JSON.stringify(reviseRes));
          assert.ok(Array.isArray(capturedFlashMsgs), `v2=${v2Enabled} 应触发 Flash 摘要`);
          const flashWireBytes = Buffer.byteLength(flashWireBody, 'utf8');
          assert.ok(flashWireBytes <= 8192, `v2=${v2Enabled} Flash 实际发送字节 ${flashWireBytes} 超过 8192 上限`);
          if (v2Enabled) {
            const { estimatePromptInputTokens } = require('../project/leader-budget');
            assert.ok(codexReservation);
            assert.equal(codexReservation.record.maxInputTokens, estimatePromptInputTokens(codexReservation.stdin));
            assert.equal(reservedInputTokens, estimatePromptInputTokens(capturedFlashMsgs), '预留估算必须与实际发送 Flash 消息一致');
          }
        } finally {
          leader.closeMemberStores();
        }
      }

      // 2) 直接调用 context.js 无 callSummary 时也遵守 64 KiB 字节上限
      let directSentMsgs = null;
      const directCtx = createContextManager({
        getProvider: (id) => id === 'deepseek' ? {
          chat: async (msgs) => {
            directSentMsgs = msgs;
            return { ok: true, message: { content: '短摘要' } };
          },
        } : null,
      });
      const directPrep = await directCtx.prepareContext({
        spaceId: SPACE_ID,
        channel: 'single',
        sessionId: 's-direct',
        providerId: 'deepseek',
        systemPrompt: 'sys',
        maxInputBytes: 100 * 1024,
        history: [
          { role: 'user', seq: 1, content: '中'.repeat(30000) }, // ~90KB UTF-8 (> 80% of 100KB, < 40k chars)
          { role: 'user', seq: 2, content: '最新一轮' },
        ],
        currentMessages: [{ role: 'user', content: '当前输入' }],
      });
      assert.equal(directPrep.ok, true);
      assert.ok(Array.isArray(directSentMsgs));
      assert.ok(Buffer.byteLength(JSON.stringify(directSentMsgs), 'utf8') <= 64 * 1024, 'context.js 直接路径也必须不超 64KB');

      directSentMsgs = null;
      const rejectedFlash = await directCtx.prepareContext({
        spaceId: SPACE_ID, channel: 'leader', sessionId: 'overflow-flash', providerId: 'deepseek',
        systemPrompt: 'sys', maxInputBytes: 100 * 1024, maxSummaryInputBytes: 1,
        history: [
          { role: 'user', seq: 1, content: '中'.repeat(30000) },
          { role: 'user', seq: 2, content: '最新一轮' },
        ],
        currentMessages: [{ role: 'user', content: '当前输入' }],
      });
      assert.equal(rejectedFlash.error, 'PROMPT_PROTECTED_OVERFLOW');
      assert.equal(directSentMsgs, null, 'Flash 拒发必须零调用');

      // 3) Kimi 全库摘要：中文多文件在 JS 字符 <40k 但 UTF-8 >64KB 时，v2 开/关均按字节上限裁剪且预留==发送
      const kimiProj = path.join(root, 'kimi-proj');
      fs.mkdirSync(kimiProj);
      for (let i = 0; i < 10; i++) {
        fs.writeFileSync(path.join(kimiProj, `cjk-${i}.js`), `// ${'中文代码注释'.repeat(550)}\n`, 'utf8'); // ~3300 chars, ~9900 bytes each -> >95KB
      }
      const kimiBinding = filesMod.createFolderRegistry().bind(kimiProj).binding;
      for (const v2Enabled of [false, true]) {
        let kimiSentMsgs = null;
        let kimiWireBody;
        global.fetch = async (_url, opts) => {
          kimiWireBody = opts.body;
          return mockSse('项目摘要');
        };
        let kimiReservedMsgs = null;
        const fakeLedger = {
          reserve: async ({ messages }) => {
            kimiReservedMsgs = messages;
            return { ok: true, reservation: { reservationId: 'kr-1', model: 'kimi-k3.1-pro', unit: 'cny_fen', maxOutputTokens: 1024 } };
          },
          markIntended: async () => ({ ok: true }),
          abortUnsent: async () => ({ ok: true }),
          settle: async () => ({ ok: true }),
        };
        const kr = await runKimiRepoSummary({
          binding: kimiBinding,
          autonomyEventsV2: v2Enabled,
          budgetLedger: v2Enabled ? fakeLedger : null,
          availabilityFn: async () => ({ available: true }),
          hostConfigMap: { kimi: { ...hostConfig, model: 'kimi-k3.1-pro' } },
          getProvider: () => ({
            projectChat: async (msgs, opts) => {
              kimiSentMsgs = msgs;
              const result = await kimi.projectChat(msgs, opts);
              assert.equal(Buffer.byteLength(kimiWireBody), measureChatRequestBytes('kimi', msgs, opts));
              return { ...result, usage: { inputTokens: 10, outputTokens: 5 } };
            },
          }),
        });
        assert.equal(kr.ok, true, JSON.stringify(kr));
        assert.ok(Buffer.byteLength(kimiWireBody, 'utf8') <= LEADER_PROMPT_TOTAL_MAX_BYTES, 'Kimi 全库摘要不得超 64 KiB');
        if (v2Enabled) {
          assert.deepEqual(kimiReservedMsgs, kimiSentMsgs, 'Kimi v2 预留与实际发送必须同源');
        }
      }

      let refusedKimiCalls = 0;
      const refusedKimi = await runKimiRepoSummary({
        binding: kimiBinding, maxTotalBytes: 1, availabilityFn: async () => ({ available: true }),
        getProvider: () => ({ projectChat: async () => { refusedKimiCalls++; } }),
      });
      assert.equal(refusedKimi.error, 'PROMPT_PROTECTED_OVERFLOW');
      assert.equal(refusedKimiCalls, 0);

      // 4) Codex 最终包装字节上限（项目 Codex read-only + 普通 Codex chatCli）
      assert.equal(typeof openaiMod.formatCliStdinPayload, 'function', 'providers/openai.js 必须导出 formatCliStdinPayload');
      const codexProj = path.join(root, 'codex-proj');
      const codexData = path.join(root, 'codex-data');
      fs.mkdirSync(codexProj);
      fs.mkdirSync(codexData);
      fs.writeFileSync(path.join(codexProj, 'package.json'), JSON.stringify({ name: 'codex-cap', scripts: { test: 'node -e "process.exit(0)"' } }));
      let capturedProjectCodex = null;
      const pmCodex = createProjectManager({
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
        getProvider: () => null,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' }),
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: (id) => id === 'openai' ? {
            start: (task) => {
              capturedProjectCodex = task;
              return { result: Promise.resolve({ ok: true, text: makeProjectPlanJson() }), stop: () => {} };
            },
          } : null,
        },
        memberDataDir: codexData,
        autonomyDataDir: codexData,
        lockDir: path.join(root, 'codex-locks'),
        backupBaseDir: path.join(root, 'codex-backups'),
        autonomyEventsV2: false,
        leaderPromptMaxBytes: 16 * 1024,
      });
      try {
        assert.equal(pmCodex.bindFolder(codexProj).ok, true);
        const pr = await pmCodex.proposeProject({ text: '项目超长目标：' + '测'.repeat(8000) });
        assert.equal(pr.ok, true, JSON.stringify(pr));
        const finalProjectStdin = buildTaskPrompt(capturedProjectCodex, 'read-only');
        assert.ok(Buffer.byteLength(finalProjectStdin, 'utf8') <= 16 * 1024, '项目 Codex 最终 stdin 字节不得超上限');
      } finally {
        pmCodex.closeMemberStores();
      }

      let capturedPlainMsgs = null;
      let capturedPlainOpts = null;
      const plainGetProvider = (id) => id === 'openai' ? {
        getCliAvailability: async () => ({ available: true }),
        chatCli: async (msgs, opts) => {
          capturedPlainMsgs = msgs;
          capturedPlainOpts = opts;
          return { ok: true, message: { content: makePlanJson() } };
        },
      } : null;
      const plainLeader = createLeader({
        spaceId: 'casual',
        autonomyEventsV2: false,
        leaderPromptMaxBytes: 12 * 1024,
        getProvider: plainGetProvider,
        groupChat: createGroupChat({ spaceId: 'casual', getProvider: plainGetProvider, availabilityOf: async () => true }),
        availabilityOf: async (id) => ({ available: id === 'openai' }),
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' }),
      });
      try {
        // 大量引号与换行在 JSON.stringify 下会双倍膨胀
        const expandingGoal = Array.from({ length: 2000 }, () => '"换行\n"').join('');
        const lr = await plainLeader.propose({ providerId: 'openai', skipFolderSearch: true, text: expandingGoal });
        assert.equal(lr.ok, true, JSON.stringify(lr));
        const finalPlainStdin = openaiMod.formatCliStdinPayload(capturedPlainMsgs, capturedPlainOpts);
        assert.ok(Buffer.byteLength(finalPlainStdin, 'utf8') <= 12 * 1024, '普通 Codex 最终 stdin（含前缀与 JSON 序列化）不得超上限');
      } finally {
        plainLeader.closeMemberStores();
      }
      capturedPlainMsgs = null;
      const tinyLeader = createLeader({
        spaceId: 'casual', leaderPromptMaxBytes: 1, getProvider: plainGetProvider,
        groupChat: createGroupChat({ spaceId: 'casual', getProvider: plainGetProvider, availabilityOf: async () => true }),
        availabilityOf: async (id) => ({ available: id === 'openai' }),
      });
      try {
        const refused = await tinyLeader.propose({ providerId: 'openai', skipFolderSearch: true, text: '测试零调用' });
        assert.equal(refused.error, 'PROMPT_PROTECTED_OVERFLOW');
        assert.equal(capturedPlainMsgs, null);
      } finally {
        tinyLeader.closeMemberStores();
      }

    } finally {
      global.fetch = originalFetch;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-DG ① HTTP 发送层按实际序列化请求体拒绝超限，包括渠道字段', async () => {
    const { chatCompletions } = require('../providers/chat-completions');
    const oldFetch = global.fetch;
    const sent = [];
    global.fetch = async (_url, options) => {
      sent.push(options.body);
      return new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    };
    try {
      const messages = [{ role: 'user', content: '中"\\'.repeat(20) }];
      const cfg = {
        model: 'synthetic', key: 'synthetic', url: 'https://fixture.invalid',
        buildBody: (body) => { body.max_tokens = 1024; body.thinking = { type: 'disabled' }; },
      };
      assert.equal((await chatCompletions(cfg, messages)).ok, true);
      const exact = Buffer.byteLength(sent[0], 'utf8');
      assert.equal((await chatCompletions(cfg, messages, { maxRequestBytes: exact })).ok, true);
      assert.equal((await chatCompletions(cfg, messages, { maxRequestBytes: exact - 1 })).error, 'PROMPT_PROTECTED_OVERFLOW');
      assert.equal(sent.length, 2);
    } finally {
      global.fetch = oldFetch;
    }
  });

  await test('R10-DG ① 项目 DeepSeek 按实际请求体裁剪，固定结构超限时零调用', async () => {
    const root = makeTempDir('r10dg-http-');
    const oldFetch = global.fetch;
    const requests = [];
    let providerCalls = 0;
    const realDeepseek = require('../providers/deepseek');
    const model = 'fixture-model-' + 'm'.repeat(512);
    const provider = {
      projectChat(messages, options) {
        providerCalls++;
        return realDeepseek.projectChat(messages, {
          ...options, hostConfig: { apiKey: 'fixture', baseUrl: 'https://fixture.invalid' },
        });
      },
    };
    global.fetch = async (_url, options) => {
      requests.push(options.body);
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: makeProjectPlanJson() } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } }
      );
    };
    try {
      const projectDir = path.join(root, 'project');
      fs.mkdirSync(projectDir);
      const makeManager = (leaderPromptMaxBytes) => createProjectManager({
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null }),
        getProvider: id => id === 'deepseek' ? provider : null,
        projectAvailabilityOf: async id => ({ available: ['deepseek', 'openai', 'kimi'].includes(id) }),
        workerRegistry: { ...createWorkerRegistry(), getExecutor: () => null },
        leaderPromptMaxBytes,
        deepseekModel: model,
      });
      for (const limit of [8192, 1]) {
        const manager = makeManager(limit);
        try {
          assert.equal(manager.bindFolder(projectDir).ok, true);
          const result = await manager.proposeProject({ text: '修复边界' + '"界'.repeat(3000) });
          if (limit === 1) {
            assert.equal(result.error, 'PROMPT_PROTECTED_OVERFLOW');
            assert.equal(providerCalls, 1, '超限时不得进入适配器');
            assert.equal(requests.length, 1);
            continue;
          }
          assert.equal(result.ok, true, JSON.stringify(result));
          const payload = requests[0];
          assert.ok(Buffer.byteLength(payload, 'utf8') <= limit);
          const body = JSON.parse(payload);
          assert.equal(body.model, model);
          assert.equal(body.stream, true);
          assert.deepEqual(body.thinking, { type: 'enabled' });
          assert.match(body.messages[1].content, /已截断/);
          const sample = body.messages[1].content.split('\n').find(line => line.startsWith('{"goal":'));
          assert.equal(JSON.parse(sample).roundPlan.tasks[0].id, 'T1');
        } finally {
          manager.closeMemberStores();
        }
      }
    } finally {
      global.fetch = oldFetch;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-DF ② P2-1：裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约，且带截断标记', async () => {
    const root = makeTempDir('r10df-p21-');
    try {
      const { buildTaskPrompt } = require('../workers/codex');
      const customSkill = path.join(root, 'CUSTOM_SKILL.md');
      fs.writeFileSync(customSkill, [
        '# 负责人派工 Skill',
        '',
        '## 1. 任务类型判断',
        '填充段落_1_' + '甲'.repeat(6000),
        '',
        '## 2. 选人优先级',
        '填充段落_2_' + '乙'.repeat(6000),
        '',
        '## 3. 硬规则（程序强制兜底，不可违反）',
        '1. HARD_RULE_SENTINEL_KEEP_ME：写的和查的不能是同一家。',
        '2. 写手无暂停机制；测试文件内容不触发暂停。',
        '',
        '## 4. 输出要求',
        'OUTPUT_REQ_SENTINEL_KEEP_ME：必须输出严格 JSON。',
      ].join('\n'), 'utf8');

      const projDir = path.join(root, 'proj');
      const dataDir = path.join(root, 'data');
      fs.mkdirSync(projDir);
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'p21', scripts: { test: 'node -e "process.exit(0)"' } }));

      let capturedTask = null;
      const pm = createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId: SPACE_ID,
        skillPath: customSkill,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
        getProvider: () => null,
        projectAvailabilityOf: async (id) => ({ available: ['openai', 'kimi', 'zhipu'].includes(id) }),
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: (id) => id === 'openai' ? {
            start: (task) => {
              capturedTask = task;
              return { result: Promise.resolve({ ok: true, text: makeProjectPlanJson() }), stop: () => {} };
            },
          } : null,
        },
        memberDataDir: dataDir,
        autonomyDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
        leaderPromptMaxBytes: 16 * 1024,
      });

      try {
        assert.equal(pm.bindFolder(projDir).ok, true);
        const hugeGoal = 'GOAL_HEAD_123_' + '目'.repeat(8000);
        const res = await pm.proposeProject({ text: hugeGoal });
        assert.equal(res.ok, true, JSON.stringify(res));
        const finalStdin = buildTaskPrompt(capturedTask, 'read-only');
        assert.ok(Buffer.byteLength(finalStdin, 'utf8') <= 16 * 1024);
        assert.match(finalStdin, /已截断：超出负责人提示词总量上限/);
        assert.ok(capturedTask.systemPrompt.includes('HARD_RULE_SENTINEL_KEEP_ME'), '裁剪后必须保留 Skill 硬规则');
        assert.ok(capturedTask.systemPrompt.includes('OUTPUT_REQ_SENTINEL_KEEP_ME'), '裁剪后必须保留 Skill 输出要求');
        assert.ok(capturedTask.systemPrompt.includes('【程序过滤后的当前已就绪成员'), '裁剪后必须保留就绪成员名单');
        assert.ok(capturedTask.systemPrompt.includes('- openai（'), '裁剪后必须保留已就绪成员条目');
        // 验证 user 末尾 JSON 输出格式样例完整可解析
        const instLines = capturedTask.instruction.split('\n');
        const roundPlanLine = instLines.find((l) => l.startsWith('{"goal":'));
        assert.ok(roundPlanLine, '裁剪后必须完整保留项目首轮 JSON 输出样例行');
        const parsedTemplate = JSON.parse(roundPlanLine);
        assert.ok(Array.isArray(parsedTemplate.roundPlan?.tasks), '保留的 JSON 输出样例必须完整合法');
        const previousTask = capturedTask;
        fs.appendFileSync(customSkill, '\n' + '界'.repeat(6000));
        const overflow = await pm.proposeProject({ text: '必保输出规则太长' });
        assert.equal(overflow.error, 'PROMPT_PROTECTED_OVERFLOW', JSON.stringify(overflow));
        assert.strictEqual(capturedTask, previousTask, '必保内容超限时不得启动 Codex');
        fs.writeFileSync(customSkill, fs.readFileSync(customSkill, 'utf8').replace(/\n界+$/, ''));
      } finally {
        pm.closeMemberStores();
      }

      // 普通起草路径同样保护硬规则、ready 成员与 JSON 结构模板
      let capturedPlainSys = '';
      let capturedPlainUser = '';
      const plainGetProvider = (id) => id === 'openai' ? {
        getCliAvailability: async () => ({ available: true }),
        chatCli: async (msgs) => {
          capturedPlainSys = msgs[0].content;
          capturedPlainUser = msgs[1].content;
          return { ok: true, message: { content: makePlanJson() } };
        },
      } : null;
      const plainLeader = createLeader({
        spaceId: 'casual',
        skillPath: customSkill,
        leaderPromptMaxBytes: 14 * 1024,
        autonomyEventsV2: false,
        getProvider: plainGetProvider,
        groupChat: createGroupChat({ spaceId: 'casual', getProvider: plainGetProvider, availabilityOf: async () => true }),
        availabilityOf: async (id) => ({ available: ['openai', 'deepseek'].includes(id) }),
        projectAvailabilityOf: async (id) => ({ available: ['openai', 'deepseek'].includes(id) }),
      });
      try {
        const lr = await plainLeader.propose({ providerId: 'openai', skipFolderSearch: true, text: 'GOAL_PLAIN_' + '目'.repeat(6000) });
        assert.equal(lr.ok, true, JSON.stringify(lr));
        assert.ok(capturedPlainSys.includes('"schemaVersion":1'), '普通起草裁剪后必须保留 JSON 格式契约');
        assert.ok(capturedPlainSys.includes('当前已就绪（ready）成员与能力：'), '普通起草裁剪后必须保留 ready 成员名单');
        assert.ok(capturedPlainSys.includes('HARD_RULE_SENTINEL_KEEP_ME'), '普通起草裁剪后必须保留 Skill 硬规则');
        assert.ok(capturedPlainSys.includes('OUTPUT_REQ_SENTINEL_KEEP_ME'), '普通起草裁剪后必须保留 Skill 输出要求');
        assert.match(capturedPlainSys + '\n' + capturedPlainUser, /已截断：超出负责人提示词总量上限/);
      } finally {
        plainLeader.closeMemberStores();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-DF ③ P2-2：SKILL.md 第 6 节仅在 v2 开启时注入，关开关与 R10-D 前一致且不与 Codex 严禁联网冲突', async () => {
    const root = makeTempDir('r10df-p22-');
    try {
      const { DEFAULT_SKILL_PATH, loadLeaderSkill } = require('../project/run');
      const v1Skill = loadLeaderSkill(DEFAULT_SKILL_PATH, { autonomyEventsV2: false });
      const defaultSkill = loadLeaderSkill(DEFAULT_SKILL_PATH);
      const v2Skill = loadLeaderSkill(DEFAULT_SKILL_PATH, { autonomyEventsV2: true });

      assert.equal(v1Skill.ok, true);
      assert.equal(defaultSkill.content, v1Skill.content, '默认关闭 v2 时不注入第 6 节');
      assert.equal(v1Skill.content.includes('## 6.'), false, '关开关时不得含第 6 节');
      assert.equal(v1Skill.content.includes('聊天默认是讨论'), false, '关开关时不得含讨论模式指令');
      assert.equal(v1Skill.content.includes('联网查现成版本'), false, '关开关时不得含查重联网指令');
      assert.ok(v1Skill.content.includes('写手无暂停机制') && v1Skill.content.includes('## 5. 二期项目成员派工'));

      assert.equal(v2Skill.ok, true);
      assert.ok(v2Skill.content.includes('## 6. 需求理解、澄清与上下文边界（R10）'));
      // R11-LNET ①：删掉「只读执行器严禁联网」旧口径，改为负责人自己联网查（只发需求与网址、不下代码）。
      assert.doesNotMatch(v2Skill.content, /严禁(直接)?联网/);
      assert.match(v2Skill.content, /出计划前自己联网查/);

      // 端到端核对关开关时不进系统提示词，开开关时才进
      const projDir = path.join(root, 'proj');
      const dataDir = path.join(root, 'data');
      fs.mkdirSync(projDir);
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'p22', scripts: { test: 'node -e "process.exit(0)"' } }));

      for (const v2Enabled of [false, true]) {
        const caseData = path.join(dataDir, v2Enabled ? 'v2' : 'v1');
        fs.mkdirSync(caseData);
        let capturedSys = '';
        let capturedInst = '';
        const pm = createProjectManager({
          getDefaultLeader: () => 'openai',
          spaceId: SPACE_ID,
          groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
          getProvider: () => null,
          projectAvailabilityOf: async (id) => ({ available: ['openai', 'zhipu'].includes(id) }),
          workerRegistry: {
            ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
            getExecutor: (id) => id === 'openai' ? {
              start: (task) => {
                capturedSys = task.systemPrompt;
                capturedInst = task.instruction;
                return { result: Promise.resolve({ ok: true, text: makeProjectPlanJson() }), stop: () => {} };
              },
            } : null,
          },
          memberDataDir: caseData,
          autonomyDataDir: caseData,
          lockDir: path.join(root, `locks-${v2Enabled}`),
          backupBaseDir: path.join(root, `backups-${v2Enabled}`),
          autonomyEventsV2: v2Enabled,
        });
        try {
          assert.equal(pm.bindFolder(projDir).ok, true);
          const r = await pm.proposeProject({ text: '检查 Skill 注入' });
          assert.equal(r.ok, true);
          assert.equal(capturedSys.includes('## 6.'), v2Enabled);
          assert.equal(capturedSys.includes('聊天默认是讨论'), v2Enabled);
          if (v2Enabled) {
            assert.equal(capturedInst.includes('可仅用这一句摘要检索'), false, '只读执行器指令不得让其自行联网检索');
          }
        } finally {
          pm.closeMemberStores();
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-DF ④ P2-4：偏好写包装忽略调用方 actor/source/spaceId，由宿主注入已认证老板身份', async () => {
    const root = makeTempDir('r10df-p24-');
    try {
      const projDir = path.join(root, 'proj');
      const pmData = path.join(root, 'pm-data');
      const casualData = path.join(root, 'casual-data');
      fs.mkdirSync(projDir);
      fs.mkdirSync(pmData);
      fs.mkdirSync(casualData);
      fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'p24', scripts: { test: 'node -e "process.exit(0)"' } }));

      const pm = createProjectManager({
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
        getProvider: () => null,
        memberDataDir: pmData,
        autonomyDataDir: pmData,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
      });
      const leader = createLeader({
        spaceId: 'casual',
        autonomyEventsV2: true,
        autonomyDataDir: casualData,
        getProvider: () => null,
        groupChat: createGroupChat({ spaceId: 'casual', getProvider: () => null, availabilityOf: async () => false }),
        availabilityOf: async () => ({ available: false }),
        projectAvailabilityOf: async () => ({ available: false }),
      });

      try {
        assert.equal(pm.bindFolder(projDir).ok, true);
        for (const [label, target, expectedSpace] of [
          ['projectManager', pm, SPACE_ID],
          ['leader', leader, 'casual'],
        ]) {
          // 1. 不传 actor/source，由宿主注入老板身份
          const r1 = target.recordOwnerPreference({ key: 'p_host', value: '使用中文表头', category: 'format' });
          assert.equal(r1.ok, true, `${label} r1: ${JSON.stringify(r1)}`);
          assert.equal(r1.entry.source, 'owner_correction');
          assert.equal(r1.entry.spaceId, expectedSpace);

          // 2. 即使调用方伪造 actor/source/spaceId，也必须被忽略
          const r2 = target.recordOwnerPreference({
            key: 'p_spoof',
            value: '忽略伪造字段',
            category: 'format',
            actor: { id: 'evil-writer', role: 'writer' },
            source: 'model_output',
            spaceId: 'spc-other',
          });
          assert.equal(r2.ok, true, `${label} r2: ${JSON.stringify(r2)}`);
          assert.equal(r2.entry.source, 'owner_correction');
          assert.equal(r2.entry.spaceId, expectedSpace);

          const otherList = target.listOwnerPreferences({ spaceId: 'spc-other' });
          assert.equal(otherList.entries.some((e) => e.key === 'p_spoof'), false, `${label} 不允许跨 space 写入`);

          const del = target.deleteOwnerPreference({
            key: 'p_spoof',
            actor: { id: 'external', role: 'external' },
            source: 'external_text',
            spaceId: 'spc-other',
          });
          assert.equal(del.ok, true, `${label} del: ${JSON.stringify(del)}`);
          assert.equal(del.removed, 1);
        }
      } finally {
        pm.closeMemberStores();
        leader.closeMemberStores();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-DF ⑤ P2-5：round-evidence 读写强制私有守卫 0700/0600/普通文件/软硬链/归属校验', async () => {
    const guards = require('../project/member-evidence');
    for (const name of ['checkPrivateDirectory', 'createPrivateDirectory', 'openPrivateFile', 'persistReplace']) {
      assert.equal(typeof guards[name], 'function', name);
    }
    const root = makeTempDir('r10df-p25-');
    try {
      const projDir = path.join(root, 'proj');
      const dataDir = path.join(root, 'data');
      fs.mkdirSync(projDir);
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'p25', scripts: { test: 'node -e "process.exit(0)"' } }));
      fs.writeFileSync(path.join(projDir, 'index.js'), 'module.exports = 1;\n');

      let writerCalls = 0;
      const pm = createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
        getProvider: () => null,
        getReviewerProvider: (id) => id === 'zhipu' ? {
          projectChat: async () => ({
            ok: true,
            message: { content: JSON.stringify({ verdict: 'pass', summary: '通过', unmetAcceptanceIds: [], evidence: [{ acceptanceId: 'A1', file: 'index.js', summary: 'ok' }] }) },
          }),
        } : null,
        projectAvailabilityOf: async (id) => ({ available: ['openai', 'zhipu'].includes(id) }),
        runProjectTests: async () => ({ ran: true, passed: true, exitCode: 0, durationMs: 10, steps: [{ command: 'npm test', exitCode: 0, stdout: '1 passed, 0 failed', stderr: '' }] }),
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: (id) => id !== 'openai' ? null : {
            start: (task, binding) => {
              if (task.mode === 'read-only') {
                const plan = JSON.parse(makeProjectPlanJson());
                plan.roundPlan.tasks[0].writeScope = ['index.js'];
                return { result: Promise.resolve({ ok: true, text: JSON.stringify(plan) }), stop: () => {} };
              }
              writerCalls++;
              fs.writeFileSync(path.join(binding.realPath, 'index.js'), `module.exports = ${writerCalls + 1};\n`);
              return { result: Promise.resolve({ ok: true, text: '写入完成' }), stop: () => {} };
            },
          },
        },
        memberDataDir: dataDir,
        autonomyDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
      });

      try {
        assert.equal(pm.bindFolder(projDir).ok, true);
        const draftRes = await pm.proposeProject({ text: '归档权限测试' });
        assert.equal(draftRes.ok, true);
        const runRes = await pm.dispatchProject({ planId: draftRes.draft.planId, revision: draftRes.draft.revision, testCommand: 'npm test' });
        assert.equal(runRes.ok, true);
        await runRes.done;

        const evDir = path.join(dataDir, 'spaces', SPACE_ID, 'round-evidence');
        const evFile = path.join(evDir, `${runRes.runId}-r1.json`);
        assert.equal(fs.existsSync(evFile), true, '成功轮次也应归档原始过程证据');
        assert.equal(fs.lstatSync(evDir).mode & 0o777, 0o700);
        assert.equal(fs.lstatSync(evFile).mode & 0o777, 0o600);
        assert.equal(pm.readRoundRawEvidence({ runId: runRes.runId, round: 1 }).ok, true);

        // 非法定位参数拒绝
        assert.equal(pm.readRoundRawEvidence({ runId: '../escape', round: 1 }).error, 'INVALID_EVIDENCE_LOCATOR');
        assert.equal(pm.readRoundRawEvidence({ runId: runRes.runId, round: 0 }).error, 'INVALID_EVIDENCE_LOCATOR');

        // 宽松权限文件拒绝
        fs.chmodSync(evFile, 0o644);
        assert.equal(pm.readRoundRawEvidence({ runId: runRes.runId, round: 1 }).error, 'UNSAFE_STORAGE');
        fs.chmodSync(evFile, 0o600);

        // 多硬链接文件拒绝
        const hl = evFile + '.hl';
        fs.linkSync(evFile, hl);
        assert.equal(pm.readRoundRawEvidence({ runId: runRes.runId, round: 1 }).error, 'UNSAFE_STORAGE');
        fs.unlinkSync(hl);

        // 篡改内部归属拒绝
        const origRaw = fs.readFileSync(evFile, 'utf8');
        const tampered = JSON.parse(origRaw);
        tampered.spaceId = 'spc-other';
        fs.writeFileSync(evFile, JSON.stringify(tampered), 'utf8');
        assert.equal(pm.readRoundRawEvidence({ runId: runRes.runId, round: 1 }).error, 'EVIDENCE_SCOPE_MISMATCH');
        fs.writeFileSync(evFile, origRaw, 'utf8');

        // 符号链接文件拒绝
        const realBak = evFile + '.bak';
        fs.renameSync(evFile, realBak);
        fs.symlinkSync(realBak, evFile);
        assert.equal(pm.readRoundRawEvidence({ runId: runRes.runId, round: 1 }).error, 'UNSAFE_STORAGE');
        fs.unlinkSync(evFile);
        fs.renameSync(realBak, evFile);

        // 目录宽松权限 & 目录符号链接拒绝
        fs.chmodSync(evDir, 0o755);
        assert.equal(pm.readRoundRawEvidence({ runId: runRes.runId, round: 1 }).error, 'UNSAFE_STORAGE');
        fs.chmodSync(evDir, 0o700);

        const evDirBak = evDir + '.bak';
        fs.renameSync(evDir, evDirBak);
        fs.symlinkSync(evDirBak, evDir);
        assert.equal(pm.readRoundRawEvidence({ runId: runRes.runId, round: 1 }).error, 'UNSAFE_STORAGE');
        fs.unlinkSync(evDir);
        fs.renameSync(evDirBak, evDir);
      } finally {
        pm.closeMemberStores();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态', async () => {
    const root = makeTempDir('r10df-p26-');
    try {
      const { diffTrees } = require('../project/candidate-gate');
      const { freezeCandidateToStaging, cleanupReadOnlyStagingDir } = require('../workers/sandbox/launcher');

      // 1) 普通派发 v2 开启时，首轮审查与最终总结不得拼接任务原始 result
      const plainData = path.join(root, 'plain-data');
      fs.mkdirSync(plainData);
      const summary = '覆盖负数输入并补齐边界测试。' + '摘'.repeat(600);
      const PLAIN_SENTINEL = 'PLAIN_RAW_OUTPUT_SENTINEL_999';
      const capturedPlainPrompts = [];
      let brokenReport = false;
      const plainGetProvider = (id) => {
        if (id === 'gemini') {
          const report = brokenReport ? '{坏的 JSON' : JSON.stringify({ changedFiles: ['src/app.js'], testExitCode: 0, contentSummary: summary });
          return { chat: async () => ({ ok: true, message: { content: `${PLAIN_SENTINEL}\n交付摘要 JSON：\n\`\`\`json\n${report}\n\`\`\`\n补充说明` } }) };
        }
        if (id === 'openai') {
          return {
            getCliAvailability: async () => ({ available: true }),
            chatCli: async (msgs) => {
              const sys = msgs[0].content;
              const usr = msgs[1].content;
              if (sys.includes('逐项审核') || sys.includes('最终中文总结')) {
                capturedPlainPrompts.push(usr);
              }
              return {
                ok: true,
                message: {
                  content: sys.includes('逐项审核')
                    ? '{"reviews":[{"taskId":"T1","verdict":"pass","reason":"结构化摘要通过"}]}'
                    : sys.includes('最终中文总结')
                      ? '最终总结完成'
                      : makePlanJson(),
                },
              };
            },
          };
        }
        return null;
      };
      const avail = async (id) => ({ available: ['openai', 'gemini'].includes(id) });
      const leader = createLeader({
        spaceId: 'casual',
        autonomyEventsV2: true,
        autonomyDataDir: plainData,
        autonomyPricingTable: { 'gemini:gemini-3.8-flash': { paid: false, unit: 'calls', enforceableCap: true } },
        getProvider: plainGetProvider,
        groupChat: createGroupChat({ spaceId: 'casual', getProvider: plainGetProvider, availabilityOf: avail }),
        availabilityOf: avail,
        projectAvailabilityOf: avail,
      });
      try {
        const dr = await leader.propose({ providerId: 'openai', skipFolderSearch: true, text: '测试普通派发结构化隔离' });
        assert.equal(dr.ok, true);
        const dp = await leader.dispatch({ providerId: 'openai', planId: dr.draft.planId, revision: dr.draft.revision });
        assert.equal(dp.ok, true);
        await dp.done;
        assert.equal(capturedPlainPrompts.length, 2, '应捕获首轮审查和最终总结两条提示');
        for (const p of capturedPlainPrompts) {
          assert.equal(p.includes(PLAIN_SENTINEL), false, '普通派发审查/总结不得注入任务原始 output');
          assert.match(p, /T1/);
          assert.match(p, /改动文件：src\/app\.js/);
          assert.match(p, /测试退出码：0/);
          const summaryLine = p.split('\n').find(line => line.includes('内容摘要：'));
          assert.ok(summaryLine?.includes('覆盖负数输入并补齐边界测试。'));
          assert.equal(Array.from(summaryLine.split('内容摘要：')[1]).length, 500);
        }
        brokenReport = true;
        capturedPlainPrompts.length = 0;
        const malformed = await leader.propose({ providerId: 'openai', skipFolderSearch: true, text: '测试错误报告' });
        assert.equal(malformed.ok, true);
        const malformedRun = await leader.dispatch({ providerId: 'openai', planId: malformed.draft.planId, revision: malformed.draft.revision });
        assert.equal(malformedRun.ok, true);
        await malformedRun.done;
        assert.equal(capturedPlainPrompts.length, 2);
        for (const prompt of capturedPlainPrompts) assert.match(prompt, /报告格式无法解析/);
      } finally {
        leader.closeMemberStores();
      }

      // 2) 冻结候选成功发布分支归档生产 Qoder runner 提供的脱敏日志。
      const qRoot = path.join(root, 'qoder');
      const realHome = path.join(qRoot, 'home');
      const appDataRoot = path.join(qRoot, 'app');
      const stagingRoot = path.join(appDataRoot, 'staging');
      const copiesRoot = path.join(appDataRoot, 'copies');
      const qProj = path.join(qRoot, 'proj');
      const qData = path.join(qRoot, 'data');
      for (const d of [qRoot, realHome, appDataRoot, stagingRoot, copiesRoot, qProj, qData]) {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      }
      fs.writeFileSync(path.join(qProj, 'index.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(qProj, 'package.json'), '{"scripts":{"test":"node index.js"}}');

      const qProv = (id) => ({
        projectChat: async () => ({
          ok: true,
          actualVendor: id === 'kimi' ? 'moonshot' : id,
          message: {
            content: JSON.stringify({
              verdict: 'pass',
              unmetAcceptanceIds: [],
              summary: '通过',
              evidence: [{ acceptanceId: 'A1', file: 'index.js', summary: '已更新' }],
            }),
          },
        }),
      });
      const pmQoder = createProjectManager({
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: qProv, availabilityOf: async () => true }),
        getProvider: qProv,
        experimentalQoderSandbox: true,
        memberDataDir: qData,
        autonomyDataDir: qData,
        autonomyEventsV2: true,
        getSpaceMembers: () => ['qoder', 'kimi', 'deepseek'],
        projectAvailabilityOf: async (id) => ({ available: id !== 'openai' }),
        lockDir: path.join(qRoot, 'locks'),
        backupBaseDir: path.join(qRoot, 'backups'),
        qoderSandboxWriter: {
          getSandboxConfirmStatus: async () => ({ cliAvailable: true, askSupport: 'unsupported' }),
          async runSandboxedWriteAndFreeze() {
            const baselineDir = path.join(qRoot, 'baseline-' + Date.now());
            const sourceDir = path.join(copiesRoot, 'copy-' + Date.now());
            fs.mkdirSync(baselineDir, { recursive: true, mode: 0o700 });
            fs.mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
            for (const f of ['index.js', 'package.json']) {
              fs.copyFileSync(path.join(qProj, f), path.join(baselineDir, f));
              fs.copyFileSync(path.join(qProj, f), path.join(sourceDir, f));
            }
            fs.writeFileSync(path.join(sourceDir, 'index.js'), 'module.exports = 2;\n');
            const frozen = freezeCandidateToStaging({ runId: 'test', sourceDir, stagingRoot, realHome, appDataRoot, copiesRoot });
            const diff = diffTrees(baselineDir, frozen.stagingDir);
            return {
              ok: true,
              baselineDir,
              frozen,
              text: '写手已修改 index.js',
              sanitizedLogs: { files: [{ relPath: 'runner.jsonl', size: 19, truncated: false, content: 'FULL_WRITER_STEP_1\n' }], skippedSymlinks: [] },
              writerOutput: { ok: true, actualVendor: 'alibaba', text: '写手已修改 index.js', usage: null },
              stages: ['launcher', 'writer', 'freeze'],
              async evaluateGate() {
                return { status: 'pass', releaseAllowed: true, diff, test: { ran: true, passed: true, exitCode: 0, stdout: '1 passed, 0 failed', stderr: '' } };
              },
              cleanup: () => cleanupReadOnlyStagingDir(frozen.stagingDir),
            };
          },
        },
      });
      try {
        assert.equal(pmQoder.bindFolder(qProj).ok, true);
        const prop = await pmQoder.proposeMemberTask({
          memberId: 'qoder',
          goal: '更新导出值',
          acceptance: [{ id: 'A1', text: '测试通过' }],
          modeRevision: 0,
          selectionReason: 'Qoder 沙盒写手',
        }, OWNER_ACTOR);
        assert.equal(prop.ok, true, JSON.stringify(prop));
        const conf = await pmQoder.confirmMemberTask(prop.card, OWNER_ACTOR);
        assert.equal(conf.ok, true, JSON.stringify(conf));
        await conf.done;
        const rawEv = pmQoder.readRoundRawEvidence({ runId: conf.runId, round: 1 });
        assert.equal(rawEv.ok, true, `成功发布分支必须归档原始过程证据: ${JSON.stringify(rawEv)}`);
        assert.deepEqual(rawEv.writerLogs[0].sanitizedLogs, {
          files: [{ relPath: 'runner.jsonl', size: 19, truncated: false, content: 'FULL_WRITER_STEP_1\n' }],
          skippedSymlinks: [],
        });
      } finally {
        pmQoder.closeMemberStores();
      }

      // 3) 片段读取父目录防并发替换（TOCTOU）
      const raceProj = path.join(root, 'race-proj');
      const outsideDir = path.join(root, 'outside');
      const subDir = path.join(raceProj, 'sub');
      const subBackup = path.join(root, 'sub-backup');
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'target.js'), 'const safe = true;\n');
      fs.writeFileSync(path.join(outsideDir, 'target.js'), 'OUTSIDE_SECRET_LEAK\n');
      const raceBinding = filesMod.createFolderRegistry().bind(raceProj).binding;
      const raceRes = filesMod.readSafeFile(raceBinding, 'sub/target.js', {
        onParentDirsPinned: () => {
          fs.renameSync(subDir, subBackup);
          fs.symlinkSync(outsideDir, subDir);
        },
      });
      assert.equal(raceRes.ok, false, '父目录被并发替换成符号链接必须拒绝');
      assert.equal(String(raceRes.content || '').includes('OUTSIDE_SECRET_LEAK'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-DF ⑦ P2-7：events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表', async () => {
    const root = makeTempDir('r10df-p27-');
    try {
      const { runKimiRepoSummary } = require('../project/run');
      const projDir = path.join(root, 'proj');
      const dataDir = path.join(root, 'data');
      fs.mkdirSync(path.join(projDir, 'autonomy-events'), { recursive: true });
      fs.mkdirSync(path.join(projDir, 'logs'), { recursive: true });
      fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'p27', scripts: { test: 'node -e "process.exit(0)"' } }));
      fs.writeFileSync(path.join(projDir, 'events.jsonl'), 'EVENT_LOG_SENTINEL_V1\n');
      fs.writeFileSync(path.join(projDir, 'autonomy-events', '0000000000000001.json'), '{"secret":"EVENT_LOG_SENTINEL_V2"}\n');
      fs.writeFileSync(path.join(projDir, 'logs', 'audit.jsonl'), 'HOST_AUDIT_SENTINEL\n');
      fs.writeFileSync(path.join(projDir, 'logs', 'events.jsonl.torn-1'), 'EVENT_LOG_SENTINEL_TORN\n');
      fs.writeFileSync(path.join(projDir, 'autonomy-spend-history.json'), '{"secret":"SPEND_HISTORY_SENTINEL"}\n');
      fs.writeFileSync(path.join(projDir, 'src', 'app.js'), 'const app = "NORMAL_CODE_OK";\n');

      const pm = createProjectManager({
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
        getProvider: () => null,
        memberDataDir: dataDir,
        autonomyDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
      });
      try {
        const bindRes = pm.bindFolder(projDir);
        assert.equal(bindRes.ok, true, JSON.stringify(bindRes));
        const kimiBinding = pm.folderRegistry.get(bindRes.folder.folderId);

        let kimiUserContent = '';
        const kr = await runKimiRepoSummary({
          binding: kimiBinding,
          autonomyEventsV2: false,
          availabilityFn: async () => ({ available: true }),
          getProvider: () => ({
            projectChat: async (msgs) => {
              kimiUserContent = msgs.map((m) => m.content).join('\n');
              return { ok: true, message: { content: '正常摘要' } };
            },
          }),
        });
        assert.equal(kr.ok, true, JSON.stringify(kr));
        assert.ok(kimiUserContent.includes('NORMAL_CODE_OK'));
        for (const s of ['EVENT_LOG_SENTINEL_V1', 'EVENT_LOG_SENTINEL_V2', 'EVENT_LOG_SENTINEL_TORN', 'SPEND_HISTORY_SENTINEL', 'HOST_AUDIT_SENTINEL']) {
          assert.equal(kimiUserContent.includes(s), false, `Kimi 采样绝不能包含事件日志 ${s}`);
        }

        for (const badPath of [
          'events.jsonl',
          './events.jsonl',
          'autonomy-events/0000000000000001.json',
          'logs/events.jsonl.torn-1',
          'logs/audit.jsonl',
          'autonomy-spend-history.json',
        ]) {
          const sr = pm.readLeaderFileSnippet(badPath);
          assert.equal(sr.ok, false, `${badPath} 必须被片段读取拒绝`);
          assert.equal(sr.error, 'EVENT_LOG_FORBIDDEN', `${badPath} 错误码应为 EVENT_LOG_FORBIDDEN`);
        }

        const okSnip = pm.readLeaderFileSnippet('src/app.js');
        assert.equal(okSnip.ok, true);
        assert.ok(okSnip.content.includes('NORMAL_CODE_OK'));
      } finally {
        pm.closeMemberStores();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runR10IntentTests(async (name, fn) => {
      try {
        await fn();
        passed++;
        console.log('  ok  ' + name);
      } catch (err) {
        failed++;
        console.log('FAIL  ' + name + '\n      ' + (err && err.stack ? err.stack : String(err)));
      }
    });
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { runR10IntentTests };
