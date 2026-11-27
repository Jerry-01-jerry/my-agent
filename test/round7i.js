// 第七轮 C 步（R7C-I）：修 R7C-H O-C 智谱 429 重试时序 + O-A 已完成项目提示。
// 先复现（/tmp 假 fetch 脚本证实：429+1305 被归 OVERLOADED → run.js 瞬时重试零等待连发 3 次、
// quota.js 对 OVERLOADED 不记冷却）后修，每条 bug 一条回归：
//   I1 429+1305 归 RATE_LIMIT（503+1305 仍 OVERLOADED）
//   I2 429/1302/1305 后绝不立即重发，只走 quota.js 一套退避（30s 短退避），池空按 paused_quota 暂停
//   I3 Retry-After 有就按它（45s/300s）；瞬时错误带 Retry-After 也不立即重发
//   I4 单次复核对智谱最多 2 发（含重试与多分块），仍失败换下一家
//   I5 冷却期内瞬时错误绝不重发（退避唯一权威是 quota.js）
//   I6 超时不算成功也不误标耗尽
//   I7 O-A：已完成项目再发同目标、负责人返回 0 子任务 → 专门提示
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ID: ZHIPU_ID, classifyZhipuError, createZhipuReviewer } = require('../providers/zhipu');
const { createQuotaService } = require('../providers/quota');
const { createWorkerRegistry } = require('../workers');
const { runIndependentReview, createProjectManager, renderProjectMdManagedSection } = require('../project/run');
const { createProjectLockManager } = require('../project/files');
const { createGroupChat } = require('../group-chat');

const FAKE_KEY = 'zhipuid12345678.FakeZhipuSecret9999';
const PASS_JSON = JSON.stringify({
  verdict: 'pass',
  unmetAcceptanceIds: [],
  evidence: [{ acceptanceId: 'A1', file: 'a.js', summary: 'ok' }],
  summary: '智谱复核通过',
});

function mkTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeJsonResponse(status, bodyObj, headersMap = {}) {
  const text = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    type: 'basic',
    headers: {
      get: (k) => {
        const lk = String(k || '').toLowerCase();
        for (const [hk, hv] of Object.entries(headersMap)) {
          if (hk.toLowerCase() === lk) return hv;
        }
        return null;
      },
    },
    text: async () => text,
  };
}

function zhipuOnlyReviewOpts(qs, reviewer, extra = {}) {
  return {
    writerProviderId: 'openai',
    diff: { files: [{ path: 'a.js', status: 'M', diffText: '+1' }] },
    acceptance: [{ id: 'A1', text: 'ok' }],
    testResult: { ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [] },
    workerRegistry: createWorkerRegistry(),
    quotaService: qs,
    hostConfigMap: { zhipu: { apiKey: FAKE_KEY } },
    getProvider: () => null,
    getReviewerProvider: (id) => (id === 'zhipu' ? reviewer : null),
    availabilityFn: async (id) => ({ available: id === 'zhipu' }),
    ...extra,
  };
}

async function runRound7iTests(test) {
  console.log('\n— 第七轮 C 步（R7C-I）：智谱 429 退避时序修复 + O-A 已完成项目提示 —');

  await test('R7C-I1 分类回归：429+1305 归 RATE_LIMIT 走退避，503+1305 仍 OVERLOADED，1302/1113 口径不变', async () => {
    const r1305 = classifyZhipuError(429, { error: { code: '1305', message: '该模型当前访问量过大，请您稍后再试' } });
    assert.strictEqual(r1305.error, 'RATE_LIMIT', '429+1305 是并发限流，必须进 quota.js 退避而非可立即重试的 OVERLOADED');
    assert.ok(/rate_limit|并发|速率限制/i.test(r1305.detail), 'detail 须含限速提示以触发 quota.js 短退避');
    assert.strictEqual(
      classifyZhipuError(503, { error: { code: '1305', message: '该模型当前访问量过大，请您稍后再试' } }).error,
      'OVERLOADED',
      '503+1305 仍是瞬时过载（R5 口径：503 不标耗尽）'
    );
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1302', message: '您的账户已达到速率限制，请您控制请求频率' } }).error, 'RATE_LIMIT');
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1113', message: '您的账户已欠费，请充值后重试' } }).error, 'QUOTA');
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1316', message: '已达到 5 小时使用上限' } }).error, 'QUOTA');
    assert.strictEqual(classifyZhipuError(429, null, 'Too Many Requests').error, 'RATE_LIMIT');
  });

  await test('R7C-I2 时序回归：429(1305/1302) 后零立即重发，只走 quota.js 30s 短退避，池空按 paused_quota 暂停', async () => {
    for (const bizCode of ['1305', '1302']) {
      const tmp = mkTmpDir('my-agent-r7ci-timing-');
      try {
        const now = 1_700_000_000_000;
        const qs = createQuotaService({ storePath: path.join(tmp, 'quota.json'), clock: () => now });
        const sends = [];
        const rev = createZhipuReviewer({
          fetchFn: async () => {
            sends.push(Date.now());
            return makeJsonResponse(429, { error: { code: bizCode, message: '该模型当前访问量过大，请您稍后再试' } });
          },
        });
        const res = await runIndependentReview(zhipuOnlyReviewOpts(qs, rev));
        assert.strictEqual(sends.length, 1, `429+${bizCode} 后绝不立即重发（修复前连发 3 次、间隔约 0ms）`);
        const cd = qs.getCooldownState(ZHIPU_ID, ZHIPU_ID, now);
        assert.strictEqual(cd.blocked, true, '429 必须记入冷却（修复前 OVERLOADED 被 quota.js 忽略、零冷却）');
        assert.strictEqual(cd.status, 'rate_limited');
        assert.strictEqual(cd.retryAt - now, 30_000, '首次短退避应为 quota.js 的 30s');
        assert.strictEqual(res.ok, false);
        assert.strictEqual(res.pauseType, 'paused_quota', '池空且有限流失败时按额度暂停而非通用暂停');
        assert.strictEqual(res.quotaExhausted, true);
        assert.strictEqual(res.totalSpentCalls, 1);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  await test('R7C-I3 Retry-After 有就按它：45s/300s 原样生效；瞬时错误带 Retry-After 也不立即重发', async () => {
    // 1) 429+1302 + Retry-After: 45 → 冷却 45s（短退避取 max(Retry-After, 30s)）
    const tmp = mkTmpDir('my-agent-r7ci-ra-');
    try {
      const now = 1_700_000_000_000;
      const qs = createQuotaService({ storePath: path.join(tmp, 'quota.json'), clock: () => now });
      let sends = 0;
      const rev45 = createZhipuReviewer({
        fetchFn: async () => {
          sends++;
          return makeJsonResponse(429, { error: { code: '1302', message: '请求频率已受到限制' } }, { 'Retry-After': '45' });
        },
      });
      const r45 = await runIndependentReview(zhipuOnlyReviewOpts(qs, rev45));
      assert.strictEqual(sends, 1);
      assert.strictEqual(r45.ok, false);
      assert.strictEqual(qs.getCooldownState(ZHIPU_ID, ZHIPU_ID, now).retryAt - now, 45_000, 'Retry-After=45s 必须按它');

      // 2) Retry-After: 300（>120s）→ 长限流冷却原样 300s（独立 quota 实例，避免上一例冷却门禁拦截）
      // 注：适配器解析 Retry-After 的 resetAtMs 用真实 Date.now()，故此例 quota 时钟也用真实时间
      const qs300 = createQuotaService({ storePath: path.join(tmp, 'quota300.json'), clock: () => Date.now() });
      const rev300 = createZhipuReviewer({
        fetchFn: async () => makeJsonResponse(429, { error: { code: '1302', message: '请求频率已受到限制' } }, { 'Retry-After': '300' }),
      });
      const r300 = await runIndependentReview(zhipuOnlyReviewOpts(qs300, rev300));
      assert.strictEqual(r300.ok, false);
      const delta300 = qs300.getCooldownState(ZHIPU_ID, ZHIPU_ID).retryAt - Date.now();
      assert.ok(delta300 > 298_000 && delta300 <= 300_000, `Retry-After=300s 必须按它（实际 ${delta300}ms）`);

      // 3) 503 瞬时过载但带 Retry-After: 10 → 也不立即重发（修复前会零等待重试）
      const qs2 = createQuotaService({ storePath: path.join(tmp, 'quota2.json'), clock: () => now });
      let sends503 = 0;
      const rev503 = createZhipuReviewer({
        fetchFn: async () => {
          sends503++;
          return makeJsonResponse(503, { error: { code: '1305', message: '服务过载' } }, { 'Retry-After': '10' });
        },
      });
      const r503 = await runIndependentReview(zhipuOnlyReviewOpts(qs2, rev503));
      assert.strictEqual(sends503, 1, '带 Retry-After 的瞬时错误绝不立即重发');
      assert.strictEqual(r503.ok, false);
      assert.strictEqual(qs2.getCooldownState(ZHIPU_ID, ZHIPU_ID, now).blocked, false, '503 不标耗尽（R5 口径不变）');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-I4 单次复核对智谱最多 2 发（含重试与多分块），仍失败换下一家', async () => {
    const tmp = mkTmpDir('my-agent-r7ci-cap-');
    try {
      const now = 1_700_000_000_000;
      // 1) 持续 503：修复前 3 发，修复后最多 2 发
      const qs = createQuotaService({ storePath: path.join(tmp, 'quota.json'), clock: () => now });
      let sends = 0;
      const rev503 = createZhipuReviewer({
        fetchFn: async () => {
          sends++;
          return makeJsonResponse(503, { error: { code: '1305', message: '服务过载' } });
        },
      });
      const r = await runIndependentReview(zhipuOnlyReviewOpts(qs, rev503));
      assert.strictEqual(sends, 2, '智谱单次复核最多 2 发');
      assert.strictEqual(r.ok, false);
      const zhipuAttempt = r.attempts.find((a) => a.providerId === 'zhipu');
      assert.strictEqual(zhipuAttempt.calls, 2);

      // 2) 多分块：第 1 块成功（1 发）+ 第 2 块持续 503 → 合计仍只 2 发，随后换 Kiro 从第 0 块重审
      const qs2 = createQuotaService({ storePath: path.join(tmp, 'quota2.json'), clock: () => now });
      const calls = [];
      let n = 0;
      const revMixed = createZhipuReviewer({
        fetchFn: async () => {
          n++;
          calls.push('zhipu');
          if (n === 1) {
            return makeJsonResponse(200, { model: 'glm-4.7-flash', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: PASS_JSON } }] });
          }
          return makeJsonResponse(503, { error: { code: '1305', message: '服务过载' } });
        },
      });
      const kiro = {
        projectChat: async () => {
          calls.push('kiro');
          return { ok: true, message: { role: 'assistant', content: PASS_JSON }, actualModel: 'claude-sonnet-4.5', actualVendor: 'anthropic' };
        },
      };
      const r2 = await runIndependentReview({
        ...zhipuOnlyReviewOpts(qs2, revMixed),
        diff: {
          files: [
            { path: 'a.js', status: 'M', diffText: '+111111111111111111111111111111' },
            { path: 'b.js', status: 'M', diffText: '+222222222222222222222222222222' },
          ],
        },
        maxChunkChars: 20,
        getReviewerProvider: (id) => (id === 'zhipu' ? revMixed : id === 'kiro' ? kiro : null),
        availabilityFn: async (id) => ({ available: id === 'zhipu' || id === 'kiro' }),
      });
      assert.strictEqual(calls.filter((c) => c === 'zhipu').length, 2, '多分块合计也不得超过 2 发');
      assert.strictEqual(r2.ok, true);
      assert.strictEqual(r2.reviewerProviderId, 'kiro', '智谱达上限仍失败必须换下一家');
      assert.strictEqual(r2.chunksReviewed, 2, '换家后从第 0 块完整重审');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-I5 冷却期内瞬时错误绝不重发：退避唯一权威是 quota.js', async () => {
    const tmp = mkTmpDir('my-agent-r7ci-cd-');
    try {
      const now = 1_700_000_000_000;
      const qs = createQuotaService({ storePath: path.join(tmp, 'quota.json'), clock: () => now });
      let calls = 0;
      const fakeZhipu = {
        projectChat: async () => {
          calls++;
          // 模拟请求期间观察者记入限流冷却（真实链路由 notifyInferenceEnd/recordInferenceOutcome 完成）
          const s = qs.recordInferenceStart({ providerId: ZHIPU_ID, channel: ZHIPU_ID });
          qs.recordInferenceOutcome({
            providerId: ZHIPU_ID,
            channel: ZHIPU_ID,
            ok: false,
            errorCode: 'RATE_LIMIT',
            status: 429,
            detail: '[1302] 您的账户已达到速率限制，请您控制请求频率',
            startedAt: s,
          });
          return { ok: false, error: 'TIMEOUT', status: 0, detail: '智谱复核超时（60s）' };
        },
      };
      const res = await runIndependentReview(zhipuOnlyReviewOpts(qs, fakeZhipu));
      assert.strictEqual(calls, 1, '冷却期内即使瞬时错误（TIMEOUT）也绝不立即重发（修复前会连发 3 次）');
      assert.strictEqual(res.ok, false);
      assert.strictEqual(qs.getCooldownState(ZHIPU_ID, ZHIPU_ID, now).blocked, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-I6 超时不算成功也不误标耗尽：TIMEOUT 零冷却、复核失败且不标 quotaExhausted', async () => {
    const tmp = mkTmpDir('my-agent-r7ci-timeout-');
    try {
      const now = 1_700_000_000_000;
      const qs = createQuotaService({ storePath: path.join(tmp, 'quota.json'), clock: () => now });
      const s = qs.recordInferenceStart({ providerId: ZHIPU_ID, channel: ZHIPU_ID });
      qs.recordInferenceOutcome({
        providerId: ZHIPU_ID,
        channel: ZHIPU_ID,
        ok: false,
        errorCode: 'TIMEOUT',
        status: 0,
        detail: '智谱复核超时（60s）',
        startedAt: s,
      });
      const cd = qs.getCooldownState(ZHIPU_ID, ZHIPU_ID, now);
      assert.strictEqual(cd.status, 'ok');
      assert.strictEqual(cd.blocked, false, '超时不得误标耗尽/限流');

      let calls = 0;
      const fakeZhipu = {
        projectChat: async () => {
          calls++;
          return { ok: false, error: 'TIMEOUT', status: 0, detail: '智谱复核超时（60s）' };
        },
      };
      const res = await runIndependentReview(zhipuOnlyReviewOpts(qs, fakeZhipu));
      assert.strictEqual(res.ok, false, '超时不算成功');
      assert.strictEqual(calls, 2, '超时重试受智谱 2 发上限约束');
      assert.strictEqual(res.quotaExhausted, undefined);
      assert.strictEqual(res.pauseType, 'no_independent_reviewer', '纯超时池空走通用暂停而非额度暂停');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R7C-I7 O-A：已完成项目再发同目标且负责人返回 0 子任务 → 专门提示；未完成/正常计划不误报', async () => {
    const tmp = mkTmpDir('my-agent-r7ci-oa-');
    const proj = path.join(tmp, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'a.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(proj, 'test.js'), 'console.log("ok");\n');

    const managedCompleted = renderProjectMdManagedSection({
      draft: { displayPath: proj, goal: '修好 add', testCommand: 'node test.js', maxRounds: 2, writeInterceptionMode: 'post_snapshot', acceptance: [{ id: 'A1', text: 'add 正确' }] },
      run: { status: 'completed', round: 1, maxRounds: 2, rounds: [] },
    });
    const pmPath = path.join(proj, 'PROJECT.md');
    const writePm = (managed) =>
      fs.writeFileSync(pmPath, `# 手写备注\n\n<!-- MY-AGENT:PROJECT:START -->\n${managed}\n<!-- MY-AGENT:PROJECT:END -->\n`);
    writePm(managedCompleted);

    let leaderPlanMode = 'zero';
    let writeCalls = 0;
    const base = createWorkerRegistry();
    const registry = {
      ...base,
      getExecutor(id) {
        if (id !== 'openai') return base.getExecutor(id);
        return {
          start(task) {
            if (task.mode === 'read-only') {
              const payload = {
                goal: '修好 add',
                statusSummary: '已完成',
                acceptance: [{ id: 'A1', text: 'add 正确' }],
                testCommand: 'node test.js',
                roundPlan:
                  leaderPlanMode === 'zero'
                    ? { title: '第 1 轮', tasks: [] }
                    : {
                        title: '第 1 轮',
                        tasks: [
                          { id: 'T1', title: '改 a', providerId: 'openai', model: 'codex-cli', selectionReason: '写', quotaSource: 'sub', capability: 'projectWrite', writeScope: ['a.js'], acceptanceIds: ['A1'], instruction: '改 a.js', dependsOn: [] },
                        ],
                      },
              };
              const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 5, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            }
            writeCalls++;
            const ev = { type: 'exit', ok: true, code: 0, text: '已修改', usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 5, changedHints: [] };
            return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
          },
        };
      },
    };

    const pm = createProjectManager({
      groupChat: createGroupChat({ getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
      lockManager: createProjectLockManager({ lockDir: path.join(tmp, 'locks') }),
      backupBaseDir: path.join(tmp, 'backups'),
      lockDir: path.join(tmp, 'locks'),
      workerRegistry: registry,
      projectAvailabilityOf: async (id) => ({ available: id === 'openai' }),
      getProvider: () => null,
      runProjectTests: async () => ({ ok: true, ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [] }),
      onEvent: () => {},
    });
    const bound = pm.bindFolder(proj);
    assert.strictEqual(bound.ok, true, JSON.stringify(bound));

    // 1) 已完成 + 0 子任务 → 专门提示（确认前零写手调用）
    const r1 = await pm.proposeProject({ folderId: bound.folder.folderId, text: '修好 add', maxRounds: 2 });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.error, 'PROJECT_GOAL_ALREADY_COMPLETED');
    assert.strictEqual(r1.detail, '该项目目标已完成，如需继续请写新目标或新建会话。');
    assert.strictEqual(writeCalls, 0);

    // 2) 未完成（running）+ 0 子任务 → 仍是通用校验错误，不误报已完成
    writePm(managedCompleted.replace('**状态**：completed', '**状态**：running'));
    const r2 = await pm.proposeProject({ folderId: bound.folder.folderId, text: '修好 add', maxRounds: 2 });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.error, 'INVALID_TASK_COUNT');

    // 3) 已完成但负责人给出正常计划 → 不误报，正常出草稿
    writePm(managedCompleted);
    leaderPlanMode = 'normal';
    const r3 = await pm.proposeProject({ folderId: bound.folder.folderId, text: '再加一个 subtract', maxRounds: 2 });
    assert.strictEqual(r3.ok, true, JSON.stringify(r3));
    assert.strictEqual(writeCalls, 0, '确认前零写手调用');

    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

module.exports = { runRound7iTests };
if (require.main === module) {
  const { test } = require('node:test');
  runRound7iTests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
