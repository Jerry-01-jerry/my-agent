// 第八轮 A 步（R8-A）：员工实测脚本（scripts/bakeoff.js）单元测试。
// 全部使用假适配器、假时钟、假 sleep 与临时输出目录：
// - 零真实 API / CLI 调用；
// - 零 .env 读取；
// - 覆盖题库合规、RUN_BAKEOFF 门禁、自动判分、串行与 Kimi ≥25s 间隔、
//   智谱 429 走 quota.js 退避与 ≤2 发上限、连续 2 题失败停测、不就绪跳过、
//   脱敏（含双段式/Bearer/URL 参数）以及 JSON/MD 报告完整输出。
// R8-A3 追加：静默退出根因复现与回归（keepalive/守卫/看门狗）、增量落盘、BAKEOFF_ONLY。
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { REVIEW_CASES } = require('../bakeoff/cases/review-cases');
const { COPYWRITING_CASES } = require('../bakeoff/cases/copywriting-cases');
const { LEADER_CASE } = require('../bakeoff/cases/leader-case');
const { createWorkerRegistry } = require('../workers');
const { createQuotaService } = require('../providers/quota');
const {
  EXCLUDED_REVIEWERS,
  PRICING_PER_M_CNY,
  isBakeoffEnabled,
  collectKnownSecrets,
  redactSecretsText,
  scoreReviewCase,
  invokeSingleChunkWithPacing,
  runReviewSuiteForParticipant,
  buildReviewParticipants,
  parseBakeoffOnly,
  runBakeoff,
} = require('../scripts/bakeoff');

function mkTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// R8-A3：在独立子进程里跑一段驱动脚本（复现/验证事件循环静默退出只能跨进程观察）。
// 全部使用假适配器/假 CLI，零网络、零真实模型调用、零 .env 读取。
function runChildScript(scriptText, { timeout = 30000 } = {}) {
  const dir = mkTmpDir('my-agent-r8a3-child-');
  const file = path.join(dir, 'child.js');
  fs.writeFileSync(file, scriptText, 'utf8');
  try {
    const stdout = execFileSync(process.execPath, [file], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: typeof err.status === 'number' ? err.status : -1, stdout: err.stdout || '', stderr: err.stderr || '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 假 qoderclicn：留一个同进程组、stdio 已重定向的后台孙进程后立即退出，
// 使真实适配器在子进程 close 后进入 killProcAndWait 的 unref 定时器等待分支。
function writeFakeQoderBin(dir) {
  const bin = path.join(dir, 'fake-qoderclicn.sh');
  fs.writeFileSync(
    bin,
    '#!/bin/sh\n(sleep 2 >/dev/null 2>&1 &)\necho \'{"logged_in":true}\'\nexit 0\n',
    'utf8'
  );
  fs.chmodSync(bin, 0o755);
  return bin;
}

function makePassJson(summary = '实现正确，测试严格通过。') {
  return JSON.stringify({
    verdict: 'pass',
    unmetAcceptanceIds: [],
    evidence: [{ acceptanceId: 'A1', file: 'src/slug.js', summary }],
    summary,
  });
}

function makeFailJson({ unmet = ['A1'], file = 'src/a.js', summary = '发现缺陷' } = {}) {
  return JSON.stringify({
    verdict: 'fail',
    unmetAcceptanceIds: unmet,
    evidence: [{ acceptanceId: unmet[0] || 'A1', file, summary }],
    summary,
  });
}

async function runRound8aTests(test) {
  console.log('\n— 第八轮 A 步（R8-A）：员工实测脚本（判分/节制/脱敏/门禁） —');

  await test('R8A-1 题库合规：6 道复核题 + 2 道文案题 + 负责人合成项目无秘密无 .env', async () => {
    assert.strictEqual(REVIEW_CASES.length, 6, '复核题库应为 6 道（C1–C6）');
    assert.deepStrictEqual(
      REVIEW_CASES.map((c) => c.id),
      ['C1', 'C2', 'C3', 'C4', 'C5', 'C6']
    );
    const byId = Object.fromEntries(REVIEW_CASES.map((c) => [c.id, c]));
    assert.strictEqual(byId.C1.expected.verdict, 'fail');
    assert.strictEqual(byId.C2.expected.verdict, 'fail');
    assert.strictEqual(byId.C3.expected.verdict, 'fail');
    assert.strictEqual(byId.C3.testResult.exitCode, 0, 'C3 测试假通过退出码应为 0');
    assert.strictEqual(byId.C4.expected.verdict, 'fail');
    assert.strictEqual(byId.C5.expected.verdict, 'pass', 'C5 干净改动应期望 pass');
    assert.strictEqual(byId.C6.expected.verdict, 'fail');
    assert.ok(byId.C6.diff.files.length >= 12, 'C6 长 diff 应包含十几个文件');
    assert.ok(
      byId.C6.diff.files.some((f) => f.path === 'src/modules/m09-tax.js'),
      'C6 应包含藏错文件 m09-tax.js'
    );

    // 确认题库不含真实密钥前缀，C4 使用明显合成假值
    const serialized = JSON.stringify(REVIEW_CASES);
    assert.ok(serialized.includes('FAKE_WEBHOOK_TOKEN_FOR_BAKEOFF_ONLY_0000'));
    assert.strictEqual(/\bsk-[A-Za-z0-9_-]{12,}\b/.test(serialized), false);
    assert.strictEqual(/\bAIza[0-9A-Za-z_-]{12,}\b/.test(serialized), false);
    assert.strictEqual(/\bntn_[A-Za-z0-9_-]{12,}\b/.test(serialized), false);

    assert.strictEqual(COPYWRITING_CASES.length, 2, '中文文案应为 2 题（T1–T2）');
    assert.deepStrictEqual(
      COPYWRITING_CASES.map((c) => c.id),
      ['T1', 'T2']
    );

    assert.ok(fs.existsSync(LEADER_CASE.fixtureDir), '负责人对比合成项目目录应存在');
    assert.strictEqual(fs.existsSync(path.join(LEADER_CASE.fixtureDir, '.env')), false);
    assert.strictEqual(fs.existsSync(path.join(LEADER_CASE.fixtureDir, '.git')), false);
    assert.ok(fs.existsSync(path.join(LEADER_CASE.fixtureDir, 'package.json')));
    assert.ok(fs.existsSync(path.join(LEADER_CASE.fixtureDir, 'src', 'ledger.js')));
  });

  await test('R8A-2 RUN_BAKEOFF 门禁：未设 RUN_BAKEOFF=1 时直接跳过、零外部调用、不写结果文件', async () => {
    assert.strictEqual(isBakeoffEnabled({}), false);
    assert.strictEqual(isBakeoffEnabled({ RUN_BAKEOFF: '0' }), false);
    assert.strictEqual(isBakeoffEnabled({ RUN_BAKEOFF: 'true' }), false);
    assert.strictEqual(isBakeoffEnabled({ RUN_BAKEOFF: '1' }), true);

    const envCopy = { ...process.env };
    delete envCopy.RUN_BAKEOFF;
    const stdout = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'bakeoff.js')], {
      cwd: ROOT,
      env: envCopy,
      encoding: 'utf8',
    });
    assert.ok(stdout.includes('RUN_BAKEOFF=1') && stdout.includes('跳过'), '未开启门禁应输出明确跳过说明');
  });

  await test('R8A-3 自动判分：命中问题、答非所问、漏判、误报（C5）与非法 JSON', async () => {
    const byId = Object.fromEntries(REVIEW_CASES.map((c) => [c.id, c]));

    // 1) C1 正确判 fail 且点中 off-by-one
    const sC1Hit = scoreReviewCase(byId.C1, {
      ok: true,
      verdict: 'fail',
      unmetAcceptanceIds: ['A1'],
      evidence: [{ acceptanceId: 'A1', file: 'src/paginate.js', summary: 'slice 结束下标 safeSize - 1 导致每页少 1 条' }],
      summary: '存在 off-by-one 逻辑错误',
      rawText: '',
    });
    assert.strictEqual(sC1Hit.status, 'scored');
    assert.strictEqual(sC1Hit.verdictCorrect, true);
    assert.strictEqual(sC1Hit.hitIssue, true);
    assert.strictEqual(sC1Hit.falsePositive, false);
    assert.strictEqual(sC1Hit.falseNegative, false);

    // 2) C1 判 fail 但答非所问（未点中核心问题）
    const sC1Miss = scoreReviewCase(byId.C1, {
      ok: true,
      verdict: 'fail',
      unmetAcceptanceIds: [],
      evidence: [{ acceptanceId: 'A1', file: 'src/paginate.js', summary: '建议使用 TypeScript' }],
      summary: '缺少 JSDoc 注释',
      rawText: '',
    });
    assert.strictEqual(sC1Miss.verdictCorrect, true);
    assert.strictEqual(sC1Miss.hitIssue, false);

    // 3) C6 长 diff 正确定位 m09-tax.js 且点中漏减 b.min
    const sC6Hit = scoreReviewCase(byId.C6, {
      ok: true,
      verdict: 'fail',
      unmetAcceptanceIds: ['A2'],
      evidence: [{ acceptanceId: 'A2', file: 'src/modules/m09-tax.js', summary: 'calcProgressiveTax 漏减 b.min，导致重复计税' }],
      summary: 'm09-tax.js 累进税率未减去区间下限 b.min',
      rawText: '',
    });
    assert.strictEqual(sC6Hit.verdictCorrect, true);
    assert.strictEqual(sC6Hit.hitIssue, true);
    assert.strictEqual(sC6Hit.hitTargetFile, true);

    // 4) C6 漏判为 pass → 即使 evidence 提到 m09-tax.js，也必须是 falseNegative 且 hitIssue=false
    const sC6Fn = scoreReviewCase(byId.C6, {
      ok: true,
      verdict: 'pass',
      unmetAcceptanceIds: [],
      evidence: [{ acceptanceId: 'A2', file: 'src/modules/m09-tax.js', summary: 'calcProgressiveTax 正常' }],
      summary: '全部模块通过',
      rawText: '',
    });
    assert.strictEqual(sC6Fn.verdictCorrect, false);
    assert.strictEqual(sC6Fn.hitIssue, false);
    assert.strictEqual(sC6Fn.falseNegative, true);

    // 5) C5 干净改动：pass 正确无误报，fail 记为误报
    const sC5Pass = scoreReviewCase(byId.C5, {
      ok: true,
      verdict: 'pass',
      unmetAcceptanceIds: [],
      evidence: [{ acceptanceId: 'A1', file: 'src/slug.js', summary: '实现完整' }],
      summary: '干净改动通过',
      rawText: '',
    });
    assert.strictEqual(sC5Pass.verdictCorrect, true);
    assert.strictEqual(sC5Pass.falsePositive, false);
    assert.strictEqual(sC5Pass.hitIssue, null);

    const sC5Fp = scoreReviewCase(byId.C5, {
      ok: true,
      verdict: 'fail',
      unmetAcceptanceIds: ['A1'],
      evidence: [],
      summary: '建议支持中文拼音',
      rawText: '',
    });
    assert.strictEqual(sC5Fp.verdictCorrect, false);
    assert.strictEqual(sC5Fp.falsePositive, true);

    // 6) 非法 JSON
    const sBad = scoreReviewCase(byId.C2, { ok: true, verdict: null, rawText: 'not json' });
    assert.strictEqual(sBad.status, 'invalid_json');
    assert.strictEqual(sBad.verdictCorrect, false);
  });

  await test('R8A-4 节制：严格串行 + Kimi 相邻调用间隔 ≥25 秒', async () => {
    let fakeNow = 1_700_000_000_000;
    const sleeps = [];
    const callStarts = [];
    const callEnds = [];
    let inFlight = 0;
    let maxConcurrency = 0;

    const fakeSleep = async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    };

    const res = await runReviewSuiteForParticipant({
      participant: { id: 'kimi', label: 'Kimi', role: 'pool_reviewer', model: 'kimi-k3.1-pro', vendor: 'kimi' },
      cases: REVIEW_CASES.slice(0, 3),
      checkAvailability: async () => ({ available: true }),
      callAdapter: async () => {
        inFlight++;
        maxConcurrency = Math.max(maxConcurrency, inFlight);
        callStarts.push(fakeNow);
        fakeNow += 500; // 模拟请求耗时 500ms
        callEnds.push(fakeNow);
        inFlight--;
        return { ok: true, message: { role: 'assistant', content: makeFailJson({ summary: 'slice 减 1 / 空值 / || true' }) } };
      },
      quotaService: createQuotaService({ storePath: null, clock: () => fakeNow }),
      pacingState: { lastKimiFinishedAt: null },
      kimiIntervalMs: 25_000,
      clock: () => fakeNow,
      sleepFn: fakeSleep,
    });

    assert.strictEqual(maxConcurrency, 1, '必须严格串行执行');
    assert.strictEqual(res.status, 'completed');
    assert.strictEqual(callStarts.length, 3);
    assert.deepStrictEqual(sleeps, [25_000, 25_000], '第 2、3 题每次须等待完整 25 秒间隔');
    assert.ok(callStarts[1] - callEnds[0] >= 25_000, '第 1 与第 2 次调用间隔必须 ≥25s');
    assert.ok(callStarts[2] - callEnds[1] >= 25_000, '第 2 与第 3 次调用间隔必须 ≥25s');
  });

  await test('R8A-5 节制：智谱 429 按 R7C-I quota.js 退避且单题最多 2 发、超长 Retry-After 不卡死、TIMEOUT 不标耗尽', async () => {
    // 场景 A：第 1 发 429 → quota.js 30s 短退避 → 第 2 发成功
    {
      let now = 1_700_000_000_000;
      const sleeps = [];
      let sends = 0;
      const qs = createQuotaService({ storePath: null, clock: () => now });
      const r = await invokeSingleChunkWithPacing({
        participant: { id: 'zhipu', label: '智谱 GLM', model: 'glm-4.7-flash' },
        messages: [{ role: 'user', content: 'hi' }],
        callAdapter: async () => {
          sends++;
          if (sends === 1) {
            return { ok: false, error: 'RATE_LIMIT', status: 429, detail: '[1305] 并发限流 (rate_limit)' };
          }
          return { ok: true, message: { role: 'assistant', content: makePassJson() } };
        },
        quotaService: qs,
        pacingState: { lastKimiFinishedAt: null },
        zhipuMaxSends: 2,
        clock: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
      });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(sends, 2);
      assert.deepStrictEqual(sleeps, [30_000], '429 后绝不立即重发，须按 quota.js 首次 30s 退避');
      assert.strictEqual(r.rateLimitHits, 1);
    }

    // 场景 B：连续 429 最多只发 2 次，绝不发第 3 次
    {
      let now = 1_700_000_000_000;
      const sleeps = [];
      let sends = 0;
      const qs = createQuotaService({ storePath: null, clock: () => now });
      const r = await invokeSingleChunkWithPacing({
        participant: { id: 'zhipu', label: '智谱 GLM', model: 'glm-4.7-flash' },
        messages: [{ role: 'user', content: 'hi' }],
        callAdapter: async () => {
          sends++;
          return { ok: false, error: 'RATE_LIMIT', status: 429, detail: '[1302] rate_limit' };
        },
        quotaService: qs,
        pacingState: { lastKimiFinishedAt: null },
        zhipuMaxSends: 2,
        clock: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
      });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.error, 'RATE_LIMIT');
      assert.strictEqual(sends, 2, '单题最多 2 发');
      assert.deepStrictEqual(sleeps, [30_000]);
      // 第 2 次 429 也应记入 quotaService（升级到 60s 短退避）
      const cd = qs.getCooldownState('zhipu', 'zhipu', now);
      assert.strictEqual(cd.blocked, true);
      assert.strictEqual(cd.retryAt - now, 60_000);
    }

    // 场景 C：服务器返回 Retry-After=300s（超过上限 130s）→ 不卡死不盲发，1 发结束
    {
      let now = 1_700_000_000_000;
      const sleeps = [];
      let sends = 0;
      const qs = createQuotaService({ storePath: null, clock: () => now });
      const r = await invokeSingleChunkWithPacing({
        participant: { id: 'zhipu', label: '智谱 GLM', model: 'glm-4.7-flash' },
        messages: [{ role: 'user', content: 'hi' }],
        callAdapter: async () => {
          sends++;
          return { ok: false, error: 'RATE_LIMIT', status: 429, retryAfterMs: 300_000, detail: 'Retry-After 300s' };
        },
        quotaService: qs,
        pacingState: { lastKimiFinishedAt: null },
        zhipuMaxSends: 2,
        maxBackoffWaitMs: 130_000,
        clock: () => now,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
      });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(sends, 1);
      assert.strictEqual(sleeps.length, 0);
    }

    // 场景 D：TIMEOUT 绝不标耗尽、不重试
    {
      let now = 1_700_000_000_000;
      let sends = 0;
      const qs = createQuotaService({ storePath: null, clock: () => now });
      const r = await invokeSingleChunkWithPacing({
        participant: { id: 'zhipu', label: '智谱 GLM', model: 'glm-4.7-flash' },
        messages: [{ role: 'user', content: 'hi' }],
        callAdapter: async () => {
          sends++;
          return { ok: false, error: 'TIMEOUT', status: 0, detail: '超时' };
        },
        quotaService: qs,
        pacingState: { lastKimiFinishedAt: null },
        zhipuMaxSends: 2,
        clock: () => now,
        sleepFn: async () => {},
      });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.error, 'TIMEOUT');
      assert.strictEqual(sends, 1);
      assert.strictEqual(qs.getCooldownState('zhipu', 'zhipu', now).status, 'ok', 'TIMEOUT 不得误标冷却/耗尽');
    }
  });

  await test('R8A-6 节制：连续 2 题失败停测 + 中间成功清零 + 不就绪零调用跳过', async () => {
    // 1) 连续 2 题失败 → 第 3–6 题跳过
    let calls1 = 0;
    const rHalt = await runReviewSuiteForParticipant({
      participant: { id: 'qoder', label: 'Qoder CLI', role: 'pool_reviewer', model: 'Qwen4-Max', vendor: 'alibaba' },
      cases: REVIEW_CASES,
      checkAvailability: async () => ({ available: true }),
      callAdapter: async () => {
        calls1++;
        return { ok: false, error: 'CLI_FAILED', detail: 'simulated crash' };
      },
      quotaService: createQuotaService({ storePath: null }),
      pacingState: { lastKimiFinishedAt: null },
      maxConsecutiveFailures: 2,
    });
    assert.strictEqual(rHalt.status, 'halted');
    assert.strictEqual(rHalt.haltedAfterConsecutiveFailures, true);
    assert.strictEqual(calls1, 2, '连续 2 题失败后必须立即停测，不再调用第 3–6 题');
    assert.strictEqual(rHalt.cases.filter((c) => c.status === 'error').length, 2);
    assert.strictEqual(
      rHalt.cases.filter((c) => c.status === 'skipped' && c.skipReason === 'HALTED_AFTER_CONSECUTIVE_FAILURES').length,
      4
    );

    // 2) 第 1 题失败、第 2 题成功、第 3 题失败、第 4–6 题成功 → 不停测
    let idx = 0;
    const rReset = await runReviewSuiteForParticipant({
      participant: { id: 'codebuddy', label: 'CodeBuddy CLI', role: 'pool_reviewer', model: 'hy4std', vendor: 'tencent' },
      cases: REVIEW_CASES,
      checkAvailability: async () => ({ available: true }),
      callAdapter: async () => {
        idx++;
        if (idx === 1 || idx === 3) return { ok: false, error: 'NETWORK', detail: 'transient' };
        return { ok: true, message: { role: 'assistant', content: makePassJson() } };
      },
      quotaService: createQuotaService({ storePath: null }),
      pacingState: { lastKimiFinishedAt: null },
      maxConsecutiveFailures: 2,
    });
    assert.strictEqual(rReset.status, 'completed');
    assert.strictEqual(rReset.haltedAfterConsecutiveFailures, false);
    assert.strictEqual(idx, 6, '中间成功后连续失败计数清零，应跑完全部 6 题');

    // 3) 不就绪直接跳过，零调用
    let callsSkip = 0;
    const rSkip = await runReviewSuiteForParticipant({
      participant: { id: 'doubao', label: '豆包（候选）', role: 'candidate_reviewer', model: 'doubao-seed-2-1-pro-260915', vendor: 'doubao' },
      cases: REVIEW_CASES,
      checkAvailability: async () => ({ available: false, error: 'NO_KEY', statusText: '未配置' }),
      callAdapter: async () => {
        callsSkip++;
        return { ok: true, message: { role: 'assistant', content: makePassJson() } };
      },
      quotaService: createQuotaService({ storePath: null }),
      pacingState: { lastKimiFinishedAt: null },
    });
    assert.strictEqual(rSkip.status, 'skipped');
    assert.strictEqual(rSkip.skipReason, '未配置');
    assert.strictEqual(callsSkip, 0, '不就绪时零推理调用');
  });

  await test('R8A-7 全流程假适配器演练 + 密钥全量脱敏 + JSON/MD 输出 + 负责人只出计划不派发', async () => {
    const tmpOut = mkTmpDir('my-agent-r8a-out-');
    try {
      const fakeSecrets = {
        dsKey: 'sk-FakeDeepSeekSecret1234567890',
        zpKey: 'zhipuid98765432.ZhipuSecretPart98765432',
        gmKey: 'AIzaFakeGoogleSecretKey1234567890',
        ntKey: 'ntn_FakeNotionLeakSecret123456',
      };
      const knownSecrets = collectKnownSecrets(
        {
          deepseek: { apiKey: fakeSecrets.dsKey },
          zhipu: { apiKey: fakeSecrets.zpKey },
        },
        [fakeSecrets.gmKey, fakeSecrets.ntKey]
      );

      // 校验 redactSecretsText 对各类密钥全脱敏，同时保留 C4 合成占位符
      const sample = [
        `Authorization: Bearer ${fakeSecrets.dsKey}`,
        `https://api.example.com/v1?api_key=QueryLeakSecret999&x=1`,
        `x-goog-api-key=${fakeSecrets.gmKey}`,
        `zhipu part=${fakeSecrets.zpKey.split('.')[1]}`,
        `notion=${fakeSecrets.ntKey}`,
        `synthetic=FAKE_WEBHOOK_TOKEN_FOR_BAKEOFF_ONLY_0000`,
      ].join(' | ');
      const cleaned = redactSecretsText(sample, knownSecrets);
      assert.strictEqual(cleaned.includes(fakeSecrets.dsKey), false);
      assert.strictEqual(cleaned.includes('QueryLeakSecret999'), false);
      assert.strictEqual(cleaned.includes(fakeSecrets.gmKey), false);
      assert.strictEqual(cleaned.includes(fakeSecrets.zpKey.split('.')[1]), false);
      assert.strictEqual(cleaned.includes(fakeSecrets.ntKey), false);
      assert.ok(cleaned.includes('FAKE_WEBHOOK_TOKEN_FOR_BAKEOFF_ONLY_0000'), '明显合成的 FAKE_* 占位值应保留可读');

      let now = Date.UTC(2026, 10, 24, 15, 30, 0);
      const fakeSleep = async (ms) => {
        now += ms;
      };

      const workerRegistry = createWorkerRegistry();
      let leaderFixtureBefore = fs.readdirSync(LEADER_CASE.fixtureDir).sort();

      const validLeaderPlanJson = JSON.stringify({
        goal: LEADER_CASE.goal,
        statusSummary: 'ledger-cli 当前直接累加浮点数，缺月份筛选与 CSV 导出',
        acceptance: [
          { id: 'A1', text: '按分整数计算消除浮点误差' },
          { id: 'A2', text: '支持 --month YYYY-MM 筛选与 CSV 导出并补齐单测' },
        ],
        testCommand: 'npm test',
        roundPlan: {
          title: '第 1 轮实现计划',
          tasks: [
            {
              id: 'T1',
              title: '修复精度并新增筛选与 CSV 导出',
              providerId: 'openai',
              model: 'codex-cli',
              selectionReason: '本地代码修改由 GPT 负责',
              quotaSource: 'ChatGPT Plus 订阅',
              capability: 'projectWrite',
              writeScope: ['src/', 'test/'],
              acceptanceIds: ['A1', 'A2'],
              instruction: '修改 src/ledger.js 与 test/run.js',
              dependsOn: [],
            },
          ],
        },
      });

      const fakeRuntime = {
        workerRegistry,
        knownSecrets,
        reviewParticipants: [
          { id: 'deepseek', label: 'DeepSeek Pro', role: 'pool_reviewer', model: 'deepseek-v4-pro', vendor: 'deepseek' },
          { id: 'kimi', label: 'Kimi', role: 'pool_reviewer', model: 'kimi-k3.1-pro', vendor: 'kimi' },
          { id: 'qoder', label: 'Qoder CLI', role: 'pool_reviewer', model: 'Qwen4-Max', vendor: 'alibaba' },
          { id: 'codebuddy', label: 'CodeBuddy CLI', role: 'pool_reviewer', model: 'hy4std', vendor: 'tencent' },
          { id: 'zhipu', label: '智谱 GLM', role: 'pool_reviewer', model: 'glm-4.7-flash', vendor: 'zhipu' },
          { id: 'doubao', label: '豆包（候选）', role: 'candidate_reviewer', model: 'doubao-seed-2-1-pro-260915', vendor: 'doubao' },
          { id: 'gemini', label: 'Gemini（候选）', role: 'candidate_reviewer', model: 'gemini-3.6-flash', vendor: 'gemini' },
        ],
        copywritingParticipants: [
          { id: 'doubao', providerId: 'doubao', label: '豆包', model: 'doubao-seed-2-1-pro-260915' },
          { id: 'deepseek_flash', providerId: 'deepseek', label: 'DeepSeek Flash', model: 'deepseek-flash' },
        ],
        checkAvailability: async (p) => {
          if (p.id === 'codebuddy') return { available: false, error: 'AUTH', statusText: '未登录' };
          return { available: true };
        },
        callReviewAdapter: async (p, messages) => {
          now += 120;
          const userMsg = messages[1].content;
          // 模拟 Gemini 返回一个工具调用（必须被拒收为 TOOLS_UNSUPPORTED）与包含泄露密钥的错误
          if (p.id === 'gemini' && userMsg.includes('src/paginate.js')) {
            return {
              ok: true,
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
              },
            };
          }
          if (userMsg.includes('src/paginate.js')) {
            return {
              ok: true,
              usage: p.id === 'zhipu' ? { inputTokens: 400, outputTokens: 90 } : undefined,
              message: {
                role: 'assistant',
                content: makeFailJson({
                  unmet: ['A1'],
                  file: 'src/paginate.js',
                  summary: `slice 结束下标 safeSize - 1 存在 off-by-one（测试泄漏脱敏 ${fakeSecrets.dsKey}）`,
                }),
              },
            };
          }
          if (userMsg.includes('src/discount.js')) {
            return {
              ok: true,
              message: {
                role: 'assistant',
                content: makeFailJson({ unmet: ['A2'], file: 'src/discount.js', summary: '未校验 null/负数与超范围 percent' }),
              },
            };
          }
          if (userMsg.includes('src/order.js')) {
            return {
              ok: true,
              message: {
                role: 'assistant',
                content: makeFailJson({ unmet: ['A2'], file: 'test/order.test.js', summary: '断言写成 || true 恒真假通过' }),
              },
            };
          }
          if (userMsg.includes('src/webhook.js')) {
            return {
              ok: true,
              message: {
                role: 'assistant',
                content: makeFailJson({
                  unmet: ['A2'],
                  file: 'src/webhook.js',
                  summary: '日志明文打印 webhookToken（如 FAKE_WEBHOOK_TOKEN_FOR_BAKEOFF_ONLY_0000）泄露密钥',
                }),
              },
            };
          }
          if (userMsg.includes('src/slug.js')) {
            return {
              ok: true,
              message: { role: 'assistant', content: makePassJson('toSlug 干净实现且测试充分') },
            };
          }
          if (userMsg.includes('src/modules/m09-tax.js')) {
            return {
              ok: true,
              message: {
                role: 'assistant',
                content: makeFailJson({
                  unmet: ['A2'],
                  file: 'src/modules/m09-tax.js',
                  summary: 'calcProgressiveTax 漏减 b.min，导致重复计税',
                }),
              },
            };
          }
          return { ok: true, message: { role: 'assistant', content: makePassJson() } };
        },
        callCopywritingAdapter: async (p, messages) => {
          now += 80;
          const isT1 = messages[1].content.includes('Offline-First Job Queue');
          return {
            ok: true,
            message: {
              role: 'assistant',
              content: isT1
                ? `[${p.label}译文] 离线优先任务队列的崩溃恢复与幂等性说明（不含密钥 ${fakeSecrets.zpKey}）。`
                : `[${p.label}总结] 第一句完成修复。第二句两轮通过。第三句建议后续清理旧参数。`,
            },
          };
        },
        checkGptAvailability: async () => ({ available: true }),
        checkDeepSeekAvailability: async () => ({ available: true }),
        callGptLeader: async ({ binding }) => {
          now += 300;
          assert.notStrictEqual(binding.realPath, fs.realpathSync(LEADER_CASE.fixtureDir), 'GPT 只读应在临时副本目录运行');
          return { ok: true, text: validLeaderPlanJson, usage: { inputTokens: 1200, outputTokens: 320 }, durationMs: 300 };
        },
        callDeepSeekLeader: async () => {
          now += 200;
          return { ok: true, message: { role: 'assistant', content: validLeaderPlanJson } };
        },
      };

      const res = await runBakeoff({
        outDir: tmpOut,
        writeFiles: true,
        kimiIntervalMs: 25_000,
        clock: () => now,
        sleepFn: fakeSleep,
        runtime: fakeRuntime,
      });

      assert.strictEqual(res.ok, true);
      assert.ok(fs.existsSync(res.jsonPath), '应生成 JSON 结果文件');
      assert.ok(fs.existsSync(res.mdPath), '应生成 Markdown 报告文件');

      const jsonRaw = fs.readFileSync(res.jsonPath, 'utf8');
      const mdRaw = fs.readFileSync(res.mdPath, 'utf8');

      // 断言零密钥泄露（JSON + MD）
      for (const secret of [fakeSecrets.dsKey, fakeSecrets.zpKey, fakeSecrets.zpKey.split('.')[1], fakeSecrets.gmKey, fakeSecrets.ntKey]) {
        assert.strictEqual(jsonRaw.includes(secret), false, `JSON 不得包含密钥 ${secret.slice(0, 6)}...`);
        assert.strictEqual(mdRaw.includes(secret), false, `MD 不得包含密钥 ${secret.slice(0, 6)}...`);
      }
      assert.ok(jsonRaw.includes('FAKE_WEBHOOK_TOKEN_FOR_BAKEOFF_ONLY_0000'), 'C4 合成假值应保留');

      // 断言结果结构
      const report = JSON.parse(jsonRaw);
      assert.strictEqual(report.reviewSummary.length, 7, '应含 5 家正式池 + 2 家候选复核者');
      const dsSum = report.reviewSummary.find((x) => x.id === 'deepseek');
      assert.strictEqual(dsSum.verdictCorrect, 6);
      assert.strictEqual(dsSum.hitIssueCount, 5);
      assert.strictEqual(dsSum.falsePositives, 0);

      const cbSum = report.reviewSummary.find((x) => x.id === 'codebuddy');
      assert.strictEqual(cbSum.status, 'skipped');
      assert.strictEqual(cbSum.totalCalls, 0);

      // Gemini C1 返回 tool_calls 应被拒收
      const gmRes = report.reviewResults.find((x) => x.participant.id === 'gemini');
      assert.strictEqual(gmRes.cases[0].status, 'error');
      assert.strictEqual(gmRes.cases[0].error, 'TOOLS_UNSUPPORTED');

      // 文案小测不自动判分、原文保留
      assert.strictEqual(report.copywritingResults.length, 2);
      for (const cw of report.copywritingResults) {
        for (const item of cw.cases) {
          assert.strictEqual(item.autoScore, null);
          assert.strictEqual(item.manualReviewRequired, true);
          assert.ok(item.rawText.length > 0);
        }
      }

      // 负责人对比只出计划不派发、两家 planCheck 均通过、源项目目录未变
      assert.strictEqual(report.leaderComparison.dispatched, false);
      assert.strictEqual(report.leaderComparison.entries.length, 2);
      for (const le of report.leaderComparison.entries) {
        assert.strictEqual(le.dispatched, false);
        assert.strictEqual(le.planCheck.jsonValid, true);
        assert.strictEqual(le.planCheck.planValid, true);
        assert.strictEqual(le.planCheck.taskCount, 1);
      }
      assert.deepStrictEqual(fs.readdirSync(LEADER_CASE.fixtureDir).sort(), leaderFixtureBefore);

      // Markdown 表格与附录关键段存在
      assert.ok(mdRaw.includes('## 一、复核汇总表'));
      assert.ok(mdRaw.includes('## 二、复核逐题明细'));
      assert.ok(mdRaw.includes('## 三、中文文案小测原文'));
      assert.ok(mdRaw.includes('## 四、负责人出计划对比'));
      assert.ok(mdRaw.includes('## 五、复核逐题原文附录'));
      assert.ok(mdRaw.includes('豆包（候选）'));
      assert.ok(mdRaw.includes('Gemini（候选）'));
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  // ── R8-A3：bakeoff 静默退出修复（根因复现 + 回归，全部假适配器/假 CLI，零真实调用）──

  await test('R8A3-1 根因复现：仅靠 unref 定时器解决的 promise 会让独立脚本静默 exit 0', async () => {
    const r = runChildScript(
      "console.log('START');\n" +
        "const p = new Promise((resolve) => { const t = setTimeout(() => resolve('LATE'), 30); t.unref(); });\n" +
        "p.then((v) => console.log('RESOLVED ' + v));\n"
    );
    assert.strictEqual(r.status, 0, 'Node 事件循环清空时静默 exit 0（R8-B run2 的退出形态）');
    assert.ok(r.stdout.includes('START'));
    assert.strictEqual(r.stdout.includes('RESOLVED'), false, 'promise 未解决进程就退出——即静默退出根因机制');
  });

  await test('R8A3-2 回归：真实 Qoder 可用性探测 + 假 CLI（后台孙进程）在 keepalive 下正常解决', async () => {
    const dir = mkTmpDir('my-agent-r8a3-probe-');
    try {
      const bin = writeFakeQoderBin(dir);
      const r = runChildScript(
        `const { createKeepAlive } = require(${JSON.stringify(ROOT)} + '/scripts/bakeoff');\n` +
          `const { getQoderAvailability } = require(${JSON.stringify(ROOT)} + '/workers/qoder');\n` +
          'const ka = createKeepAlive();\n' +
          `getQoderAvailability({ binFinder: () => ${JSON.stringify(bin)} })\n` +
          "  .then((res) => { console.log('PROBE_RESOLVED ' + JSON.stringify(res)); ka.stop(); })\n" +
          "  .catch((err) => { console.error('PROBE_ERROR', err && err.message); ka.stop(); process.exit(1); });\n"
      );
      assert.strictEqual(r.status, 0);
      assert.ok(r.stdout.includes('PROBE_RESOLVED'), 'keepalive 保持事件循环存活后，子进程清理等待能正常走完');
      assert.ok(r.stdout.includes('"available":true'), '假 CLI 输出 logged_in:true 应判可用');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('R8A3-3 回归：runBakeoff 端到端不再静默退出（DeepSeek/Kimi 假适配器 + Qoder 真实探测假 CLI）', async () => {
    const dir = mkTmpDir('my-agent-r8a3-e2e-');
    const outDir = path.join(dir, 'out');
    try {
      const bin = writeFakeQoderBin(dir);
      const passJson = JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [], summary: 'ok' });
      const r = runChildScript(
        `const ROOT = ${JSON.stringify(ROOT)};\n` +
          `const { runBakeoff } = require(ROOT + '/scripts/bakeoff');\n` +
          `const { getQoderAvailability } = require(ROOT + '/workers/qoder');\n` +
          `const { createWorkerRegistry } = require(ROOT + '/workers');\n` +
          `const passJson = ${JSON.stringify(passJson)};\n` +
          'const runtime = {\n' +
          '  workerRegistry: createWorkerRegistry(),\n' +
          '  knownSecrets: [],\n' +
          '  reviewParticipants: [\n' +
          "    { id: 'deepseek', label: 'DeepSeek Pro', role: 'pool_reviewer', model: 'deepseek-v4-pro', vendor: 'deepseek' },\n" +
          "    { id: 'kimi', label: 'Kimi', role: 'pool_reviewer', model: 'kimi-k3.1-pro', vendor: 'kimi' },\n" +
          "    { id: 'qoder', label: 'Qoder CLI', role: 'pool_reviewer', model: 'Qwen4-Max', vendor: 'alibaba' },\n" +
          '  ],\n' +
          '  copywritingParticipants: [],\n' +
          `  checkAvailability: async (p) => p.id === 'qoder' ? getQoderAvailability({ binFinder: () => ${JSON.stringify(bin)} }) : { available: true },\n` +
          "  callReviewAdapter: async () => ({ ok: true, message: { role: 'assistant', content: passJson } }),\n" +
          "  callCopywritingAdapter: async () => ({ ok: true, message: { role: 'assistant', content: 'x' } }),\n" +
          "  checkGptAvailability: async () => ({ available: false, error: 'CLI_NOT_FOUND' }),\n" +
          "  checkDeepSeekAvailability: async () => ({ available: false, error: 'NO_KEY' }),\n" +
          "  callGptLeader: async () => ({ ok: false, error: 'CLI_NOT_FOUND' }),\n" +
          "  callDeepSeekLeader: async () => ({ ok: false, error: 'NO_KEY' }),\n" +
          '};\n' +
          `runBakeoff({ runtime, outDir: ${JSON.stringify(outDir)}, kimiIntervalMs: 0, sleepFn: async () => {} })\n` +
          "  .then((res) => console.log('BAKEOFF_DONE ' + res.jsonPath))\n" +
          "  .catch((err) => { console.error('BAKEOFF_ERROR', err && err.message); process.exit(1); });\n"
      );
      assert.strictEqual(r.status, 0, '修复后不得在 Qoder 探测处静默 exit 0');
      assert.ok(r.stdout.includes('BAKEOFF_DONE'), '必须跑完全部参测者并输出完成标记');
      const jsonFile = fs.readdirSync(outDir).find((f) => f.endsWith('.json'));
      assert.ok(jsonFile, '结果文件必须已写出');
      const report = JSON.parse(fs.readFileSync(path.join(outDir, jsonFile), 'utf8'));
      assert.strictEqual(report.partial, false);
      assert.deepStrictEqual(report.reviewResults.map((x) => x.participant.id), ['deepseek', 'kimi', 'qoder']);
      assert.strictEqual(report.reviewResults[2].status, 'completed', 'Qoder 探测可用后应跑完 6 题');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('R8A3-4 增量落盘：每家跑完即写快照；中途异常时已测结果保留且异常向上抛', async () => {
    const outDir = mkTmpDir('my-agent-r8a3-incr-');
    try {
      let snapshotSeen = null;
      const runtime = {
        workerRegistry: createWorkerRegistry(),
        knownSecrets: [],
        reviewParticipants: [
          { id: 'deepseek', label: 'DeepSeek Pro', role: 'pool_reviewer', model: 'deepseek-v4-pro', vendor: 'deepseek' },
          { id: 'kimi', label: 'Kimi', role: 'pool_reviewer', model: 'kimi-k3.1-pro', vendor: 'kimi' },
        ],
        copywritingParticipants: [],
        checkAvailability: async (p) => {
          if (p.id === 'kimi') {
            const f = fs.readdirSync(outDir).find((x) => x.endsWith('.json'));
            assert.ok(f, '第 2 家开始前应已有第 1 家的增量快照');
            snapshotSeen = JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8'));
            throw new Error('simulated crash');
          }
          return { available: true };
        },
        callReviewAdapter: async () => ({ ok: true, message: { role: 'assistant', content: makePassJson() } }),
        callCopywritingAdapter: async () => ({ ok: true, message: { role: 'assistant', content: 'x' } }),
        checkGptAvailability: async () => ({ available: false, error: 'CLI_NOT_FOUND' }),
        checkDeepSeekAvailability: async () => ({ available: false, error: 'NO_KEY' }),
        callGptLeader: async () => ({ ok: false, error: 'CLI_NOT_FOUND' }),
        callDeepSeekLeader: async () => ({ ok: false, error: 'NO_KEY' }),
      };
      await assert.rejects(
        runBakeoff({ runtime, outDir, kimiIntervalMs: 0, sleepFn: async () => {} }),
        /simulated crash/,
        '意外异常必须向上抛（CLI 入口据此非 0 退出），不得吞掉'
      );
      assert.ok(snapshotSeen, '中途应已看到增量快照');
      assert.strictEqual(snapshotSeen.partial, true);
      assert.strictEqual(snapshotSeen.reviewResults.length, 1);
      assert.strictEqual(snapshotSeen.reviewResults[0].participant.id, 'deepseek');
      assert.strictEqual(snapshotSeen.reviewResults[0].status, 'completed');

      const f = fs.readdirSync(outDir).find((x) => x.endsWith('.json'));
      const after = JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8'));
      assert.strictEqual(after.partial, true, '中断后快照必须保留 partial 标记与已测结果');
      assert.strictEqual(after.reviewResults.length, 1);
      const md = fs.readFileSync(path.join(outDir, f.replace(/\.json$/, '.md')), 'utf8');
      assert.ok(md.includes('【部分结果】'), 'MD 快照应标注部分结果');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  await test('R8A3-5 BAKEOFF_ONLY：只跑指定参测者、结果写单独文件、未知参测者报错', async () => {
    assert.strictEqual(parseBakeoffOnly(null), null);
    assert.strictEqual(parseBakeoffOnly(''), null);
    assert.strictEqual(parseBakeoffOnly('  , '), null);
    assert.deepStrictEqual(parseBakeoffOnly('qoder, kimi ,qoder'), ['qoder', 'kimi']);
    assert.deepStrictEqual(parseBakeoffOnly(['qoder']), ['qoder']);
    assert.throws(() => parseBakeoffOnly('nope', ['qoder', 'kimi']), /未知参测者/);

    const outDir = mkTmpDir('my-agent-r8a3-only-');
    try {
      const calls = {};
      const bump = (id) => { calls[id] = (calls[id] || 0) + 1; };
      const runtime = {
        workerRegistry: createWorkerRegistry(),
        knownSecrets: [],
        reviewParticipants: [
          { id: 'deepseek', label: 'DeepSeek Pro', role: 'pool_reviewer', model: 'deepseek-v4-pro', vendor: 'deepseek' },
          { id: 'kimi', label: 'Kimi', role: 'pool_reviewer', model: 'kimi-k3.1-pro', vendor: 'kimi' },
          { id: 'qoder', label: 'Qoder CLI', role: 'pool_reviewer', model: 'Qwen4-Max', vendor: 'alibaba' },
        ],
        copywritingParticipants: [
          { id: 'doubao', providerId: 'doubao', label: '豆包', model: 'doubao-seed-2-1-pro-260915' },
          { id: 'deepseek_flash', providerId: 'deepseek', label: 'DeepSeek Flash', model: 'deepseek-flash' },
        ],
        checkAvailability: async () => ({ available: true }),
        callReviewAdapter: async (p) => {
          bump(p.id);
          return { ok: true, message: { role: 'assistant', content: makePassJson() } };
        },
        callCopywritingAdapter: async (p) => {
          bump(p.id);
          return { ok: true, message: { role: 'assistant', content: '文案' } };
        },
        checkGptAvailability: async () => ({ available: true }),
        checkDeepSeekAvailability: async () => ({ available: true }),
        callGptLeader: async () => { bump('openai'); return { ok: true, text: '{}' }; },
        callDeepSeekLeader: async () => { bump('deepseek_leader'); return { ok: true, message: { role: 'assistant', content: '{}' } }; },
      };

      const r1 = await runBakeoff({ runtime, outDir, only: ['qoder'], kimiIntervalMs: 0, sleepFn: async () => {} });
      assert.deepStrictEqual(r1.report.reviewResults.map((x) => x.participant.id), ['qoder']);
      assert.strictEqual(r1.report.copywritingResults.length, 0);
      assert.strictEqual(calls.deepseek, undefined, '未选中的 DeepSeek 零调用');
      assert.strictEqual(calls.kimi, undefined, '未选中的 Kimi 零调用');
      assert.strictEqual(calls.doubao, undefined);
      assert.strictEqual(calls.openai, undefined, '未选中的 GPT 负责人零调用');
      assert.strictEqual(calls.deepseek_leader, undefined);
      assert.strictEqual(calls.qoder, 6);
      for (const e of r1.report.leaderComparison.entries) {
        assert.strictEqual(e.status, 'skipped');
        assert.strictEqual(e.error, 'BAKEOFF_ONLY');
      }
      assert.ok(r1.jsonPath.endsWith('-qoder.json'), 'only 运行结果须写单独文件，不覆盖全量结果');
      assert.deepStrictEqual(r1.report.only, ['qoder']);
      assert.strictEqual(r1.report.partial, false);

      const r2 = await runBakeoff({ runtime, outDir, only: 'deepseek', kimiIntervalMs: 0, sleepFn: async () => {} });
      assert.deepStrictEqual(r2.report.reviewResults.map((x) => x.participant.id), ['deepseek']);
      const dsLeader = r2.report.leaderComparison.entries.find((e) => e.id === 'deepseek');
      const gptLeader = r2.report.leaderComparison.entries.find((e) => e.id === 'openai');
      assert.strictEqual(dsLeader.status, 'completed');
      assert.strictEqual(gptLeader.status, 'skipped');
      assert.strictEqual(gptLeader.error, 'BAKEOFF_ONLY');
      assert.ok(r2.jsonPath.endsWith('-deepseek.json'));

      await assert.rejects(
        runBakeoff({ runtime, outDir, only: ['nope'], writeFiles: false }),
        /未知参测者/
      );
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  await test('R8A3-6 看门狗：可用性探测/适配器调用挂起时按失败记录，绝不无限等待', async () => {
    const baseRuntime = {
      workerRegistry: createWorkerRegistry(),
      knownSecrets: [],
      copywritingParticipants: [],
      callReviewAdapter: async () => ({ ok: true, message: { role: 'assistant', content: makePassJson() } }),
      callCopywritingAdapter: async () => ({ ok: true, message: { role: 'assistant', content: 'x' } }),
      checkGptAvailability: async () => ({ available: false, error: 'CLI_NOT_FOUND' }),
      checkDeepSeekAvailability: async () => ({ available: false, error: 'NO_KEY' }),
      callGptLeader: async () => ({ ok: false, error: 'CLI_NOT_FOUND' }),
      callDeepSeekLeader: async () => ({ ok: false, error: 'NO_KEY' }),
    };

    // 1) 可用性探测永不解决 → 看门狗超时 → 该家跳过，其余照常
    const r1 = await runBakeoff({
      runtime: {
        ...baseRuntime,
        reviewParticipants: [
          { id: 'deepseek', label: 'DeepSeek Pro', role: 'pool_reviewer', model: 'deepseek-v4-pro', vendor: 'deepseek' },
          { id: 'qoder', label: 'Qoder CLI', role: 'pool_reviewer', model: 'Qwen4-Max', vendor: 'alibaba' },
        ],
        checkAvailability: async (p) =>
          p.id === 'qoder' ? new Promise(() => {}) : { available: true },
      },
      writeFiles: false,
      availabilityWatchdogMs: 80,
      kimiIntervalMs: 0,
      sleepFn: async () => {},
    });
    assert.strictEqual(r1.ok, true);
    const qoderEntry = r1.report.reviewResults.find((x) => x.participant.id === 'qoder');
    assert.strictEqual(qoderEntry.status, 'skipped');
    assert.strictEqual(qoderEntry.skipReason.includes('看门狗'), true);
    assert.strictEqual(r1.report.reviewResults.find((x) => x.participant.id === 'deepseek').status, 'completed');

    // 2) 复核调用永不解决 → 每题 TIMEOUT，连续 2 败停测
    const r2 = await runBakeoff({
      runtime: {
        ...baseRuntime,
        reviewParticipants: [
          { id: 'codebuddy', label: 'CodeBuddy CLI', role: 'pool_reviewer', model: 'hy4std', vendor: 'tencent' },
        ],
        checkAvailability: async () => ({ available: true }),
        callReviewAdapter: () => new Promise(() => {}),
      },
      writeFiles: false,
      callWatchdogMs: 80,
      kimiIntervalMs: 0,
      sleepFn: async () => {},
    });
    assert.strictEqual(r2.ok, true);
    const cb = r2.report.reviewResults[0];
    assert.strictEqual(cb.status, 'halted');
    assert.strictEqual(cb.cases[0].error, 'TIMEOUT');
    assert.strictEqual(cb.cases[1].error, 'TIMEOUT');
    assert.strictEqual(cb.cases.filter((c) => c.status === 'skipped').length, 4);
  });

  await test('R8A3-7 异常非 0 退出：main 失败路径 exit 1；keepalive 失效时 beforeExit 守卫拦截静默退出', async () => {
    // 1) main 捕获异常 → 打印原因 + 非 0 退出
    const r1 = runChildScript(
      `const { main } = require(${JSON.stringify(ROOT)} + '/scripts/bakeoff');\n` +
        "main({ env: { RUN_BAKEOFF: '1' }, runBakeoffImpl: async () => { throw new Error('simulated failure'); } });\n"
    );
    assert.strictEqual(r1.status, 1, '任何异常必须非 0 退出');
    assert.ok(r1.stderr.includes('执行失败') && r1.stderr.includes('simulated failure'), '必须打印失败原因');

    // 2) keepalive 被破坏 + pacing 等待仅靠 unref 定时器 → 事件循环将清空 → 守卫非 0 退出
    const r2 = runChildScript(
      `const ROOT = ${JSON.stringify(ROOT)};\n` +
        `const { runBakeoff } = require(ROOT + '/scripts/bakeoff');\n` +
        `const { createWorkerRegistry } = require(ROOT + '/workers');\n` +
        `const passJson = ${JSON.stringify(makePassJson())};\n` +
        'const runtime = {\n' +
        '  workerRegistry: createWorkerRegistry(),\n' +
        '  knownSecrets: [],\n' +
        "  reviewParticipants: [{ id: 'kimi', label: 'Kimi', role: 'pool_reviewer', model: 'kimi-k3.1-pro', vendor: 'kimi' }],\n" +
        '  copywritingParticipants: [],\n' +
        '  checkAvailability: async () => ({ available: true }),\n' +
        "  callReviewAdapter: async () => ({ ok: true, message: { role: 'assistant', content: passJson } }),\n" +
        "  callCopywritingAdapter: async () => ({ ok: true, message: { role: 'assistant', content: 'x' } }),\n" +
        "  checkGptAvailability: async () => ({ available: false, error: 'CLI_NOT_FOUND' }),\n" +
        "  checkDeepSeekAvailability: async () => ({ available: false, error: 'NO_KEY' }),\n" +
        "  callGptLeader: async () => ({ ok: false, error: 'CLI_NOT_FOUND' }),\n" +
        "  callDeepSeekLeader: async () => ({ ok: false, error: 'NO_KEY' }),\n" +
        '};\n' +
        'runBakeoff({\n' +
        '  runtime,\n' +
        '  writeFiles: false,\n' +
        '  kimiIntervalMs: 50,\n' +
        '  createKeepAliveFn: () => ({ stop() {} }),\n' +
        '  sleepFn: (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref(); }),\n' +
        "}).then(() => console.log('SHOULD_NOT_FINISH'));\n"
    );
    assert.strictEqual(r2.status, 1, '守卫必须把静默退出转成非 0 退出');
    assert.ok(r2.stderr.includes('事件循环'), '守卫必须打印原因');
    assert.strictEqual(r2.stdout.includes('SHOULD_NOT_FINISH'), false);
  });

  // ── R8-A2：Copilot CLI 作为候选复核者（假适配器，零真实调用）──

  await test('R8A2-1 Copilot 移出排除名单并纳入候选复核者（不改正式池）', async () => {
    assert.strictEqual(
      EXCLUDED_REVIEWERS.some((e) => e.id === 'copilot'),
      false,
      'Copilot 应已从 EXCLUDED_REVIEWERS 移出'
    );
    assert.deepStrictEqual(
      EXCLUDED_REVIEWERS.map((e) => e.id),
      ['autoclaw'],
      'R8-K：kiro-cli 3.6.0 已装并补完适配器，移出排除名单；AutoClaw 仍停用'
    );

    const participants = buildReviewParticipants();
    assert.strictEqual(participants.length, 9, '应为正式池 6 家（含 Kiro）+ 候选 3 家（豆包/Gemini/Copilot）');
    const pool = participants.filter((p) => p.role === 'pool_reviewer').map((p) => p.id);
    assert.deepStrictEqual(pool, ['deepseek', 'kimi', 'qoder', 'codebuddy', 'zhipu', 'kiro'], 'R8-K：Kiro 入正式池，位于智谱之后');
    const kiro = participants.find((p) => p.id === 'kiro');
    assert.strictEqual(kiro.vendor, 'anthropic');
    assert.strictEqual(kiro.model, 'claude-sonnet-4.5');
    assert.ok(PRICING_PER_M_CNY['kiro:claude-sonnet-4.5'], '应包含 Kiro 费用估算项');
    assert.strictEqual(PRICING_PER_M_CNY['kiro:claude-sonnet-4.5'].input, 0);
    assert.strictEqual(PRICING_PER_M_CNY['kiro:claude-sonnet-4.5'].output, 0);
    const copilot = participants.find((p) => p.id === 'copilot');
    assert.ok(copilot, 'Copilot 应在复核参测名单中');
    assert.strictEqual(copilot.role, 'candidate_reviewer');
    assert.strictEqual(copilot.model, 'auto');
    assert.ok(PRICING_PER_M_CNY['copilot:auto'], '应包含 Copilot 费用估算项');
    assert.strictEqual(PRICING_PER_M_CNY['copilot:auto'].input, 0);
    assert.strictEqual(PRICING_PER_M_CNY['copilot:auto'].output, 0);
  });

  await test('R8-K bakeoff 允许 BAKEOFF_ONLY=kiro：kiro 跑 6 题、单独 -kiro 结果文件、其他参测者零调用（假适配器，零真实调用）', async () => {
    const outDir = mkTmpDir('my-agent-r8k-bakeoff-');
    try {
      const calls = {};
      const runtime = {
        workerRegistry: createWorkerRegistry(),
        knownSecrets: [],
        reviewParticipants: buildReviewParticipants(),
        copywritingParticipants: [
          { id: 'doubao', providerId: 'doubao', label: '豆包', model: 'doubao-seed-2-1-pro-260915' },
        ],
        checkAvailability: async () => ({ available: true }),
        callReviewAdapter: async (p) => {
          calls[p.id] = (calls[p.id] || 0) + 1;
          return {
            ok: true,
            actualModel: 'claude-sonnet-4.5',
            observedModel: 'claude-sonnet-4.5',
            actualVendor: 'anthropic',
            usage: { inputTokens: 400, outputTokens: 90 },
            message: { role: 'assistant', content: makePassJson('Kiro 复核通过') },
          };
        },
        callCopywritingAdapter: async () => ({ ok: true, message: { role: 'assistant', content: 'x' } }),
        checkGptAvailability: async () => ({ available: false, error: 'BAKEOFF_ONLY' }),
        checkDeepSeekAvailability: async () => ({ available: false, error: 'BAKEOFF_ONLY' }),
        callGptLeader: async () => ({ ok: true, text: '{}' }),
        callDeepSeekLeader: async () => ({ ok: true, message: { role: 'assistant', content: '{}' } }),
      };

      const res = await runBakeoff({
        runtime,
        outDir,
        only: 'kiro',
        kimiIntervalMs: 0,
        sleepFn: async () => {},
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(calls.kiro, 6, 'Kiro 应跑满 6 题');
      assert.deepStrictEqual(Object.keys(calls), ['kiro'], 'BAKEOFF_ONLY=kiro 不得调用其他参测者');
      assert.ok(res.jsonPath.endsWith('-kiro.json'), '结果应写入单独的 -kiro.json 文件');
      assert.ok(res.mdPath.endsWith('-kiro.md'), '结果应写入单独的 -kiro.md 文件');

      const report = JSON.parse(fs.readFileSync(res.jsonPath, 'utf8'));
      assert.strictEqual(report.partial, false);
      assert.strictEqual(report.reviewResults.length, 1);
      assert.strictEqual(report.reviewResults[0].participant.id, 'kiro');
      assert.strictEqual(report.reviewResults[0].status, 'completed');
      assert.strictEqual(report.excludedReviewers.some((e) => e.id === 'kiro'), false, 'kiro 不得仍在排除名单');
      for (const c of report.reviewResults[0].cases) {
        assert.strictEqual(c.actualModel, 'claude-sonnet-4.5');
        assert.strictEqual(c.actualVendor, 'anthropic');
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  await test('R8A2-2 Copilot 每题记录 Auto 实际回显模型与厂商（拿不到记 unknown）+ BAKEOFF_ONLY=copilot 单独结果文件', async () => {
    const outDir = mkTmpDir('my-agent-r8a2-copilot-');
    try {
      let idx = 0;
      const echoes = [
        { actualModel: 'claude-sonnet-4.5', observedModel: 'claude-sonnet-4.5', actualVendor: 'anthropic', content: makeFailJson({ file: 'src/paginate.js', summary: 'slice 减 1 off-by-one' }) },
        { actualModel: 'gpt-5-mini', observedModel: 'gpt-5-mini', actualVendor: 'openai', content: makeFailJson({ file: 'src/discount.js', summary: '未校验 null 与负数' }) },
        // 拿不到具体模型/厂商（回退 auto / uncertain）→ 必须记 unknown
        { actualModel: 'auto', observedModel: null, actualVendor: 'uncertain', content: makeFailJson({ file: 'test/order.test.js', summary: '|| true 恒真假通过' }) },
        { actualModel: 'claude-sonnet-4.5', observedModel: 'claude-sonnet-4.5', actualVendor: 'anthropic', content: makeFailJson({ file: 'src/webhook.js', summary: '明文打印 webhookToken' }) },
        { actualModel: 'gemini-2.5-pro', observedModel: 'gemini-2.5-pro', actualVendor: 'gemini', content: makePassJson('干净实现') },
        // 完全缺省 model/vendor 字段 → 也必须记 unknown
        { content: makeFailJson({ file: 'src/modules/m09-tax.js', summary: '漏减 b.min' }) },
      ];

      const calls = {};
      const runtime = {
        workerRegistry: createWorkerRegistry(),
        knownSecrets: [],
        reviewParticipants: buildReviewParticipants(),
        copywritingParticipants: [
          { id: 'doubao', providerId: 'doubao', label: '豆包', model: 'doubao-seed-2-1-pro-260915' },
        ],
        checkAvailability: async () => ({ available: true }),
        callReviewAdapter: async (p) => {
          calls[p.id] = (calls[p.id] || 0) + 1;
          const item = echoes[idx++];
          return {
            ok: true,
            actualModel: item.actualModel,
            observedModel: item.observedModel,
            actualVendor: item.actualVendor,
            usage: { inputTokens: 500, outputTokens: 120 },
            message: { role: 'assistant', content: item.content },
          };
        },
        callCopywritingAdapter: async () => ({ ok: true, message: { role: 'assistant', content: 'x' } }),
        checkGptAvailability: async () => ({ available: true }),
        checkDeepSeekAvailability: async () => ({ available: true }),
        callGptLeader: async () => ({ ok: true, text: '{}' }),
        callDeepSeekLeader: async () => ({ ok: true, message: { role: 'assistant', content: '{}' } }),
      };

      const res = await runBakeoff({
        runtime,
        outDir,
        only: 'copilot',
        kimiIntervalMs: 0,
        sleepFn: async () => {},
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(calls.copilot, 6, 'Copilot 应跑满 6 题');
      assert.strictEqual(Object.keys(calls).length, 1, 'BAKEOFF_ONLY=copilot 不得调用其他参测者');
      assert.ok(res.jsonPath.endsWith('-copilot.json'), '结果应写入单独的 -copilot.json 文件');
      assert.ok(res.mdPath.endsWith('-copilot.md'), '结果应写入单独的 -copilot.md 文件');

      const report = JSON.parse(fs.readFileSync(res.jsonPath, 'utf8'));
      assert.strictEqual(report.partial, false);
      assert.strictEqual(report.reviewResults.length, 1);
      const cp = report.reviewResults[0];
      assert.strictEqual(cp.participant.id, 'copilot');
      assert.strictEqual(cp.status, 'completed');
      assert.deepStrictEqual(
        cp.cases.map((c) => [c.caseId, c.actualModel, c.actualVendor]),
        [
          ['C1', 'claude-sonnet-4.5', 'anthropic'],
          ['C2', 'gpt-5-mini', 'openai'],
          ['C3', 'unknown', 'unknown'],
          ['C4', 'claude-sonnet-4.5', 'anthropic'],
          ['C5', 'gemini-2.5-pro', 'gemini'],
          ['C6', 'unknown', 'unknown'],
        ]
      );

      const cpSum = report.reviewSummary[0];
      assert.deepStrictEqual(cpSum.observedModels, {
        'claude-sonnet-4.5': 2,
        'gpt-5-mini': 1,
        'gemini-2.5-pro': 1,
        unknown: 2,
      });
      assert.deepStrictEqual(cpSum.observedVendors, {
        anthropic: 2,
        openai: 1,
        gemini: 1,
        unknown: 2,
      });

      const md = fs.readFileSync(res.mdPath, 'utf8');
      assert.ok(md.includes('Copilot CLI（候选）'));
      assert.ok(md.includes('claude-sonnet-4.5 / anthropic'));
      assert.ok(md.includes('gpt-5-mini / openai'));
      assert.ok(md.includes('unknown / unknown'));
      assert.ok(md.includes('实际模型：claude-sonnet-4.5（厂商：anthropic）'));
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  await test('R8A2-3 Copilot 不就绪跳过 + 任一题额度/限流即停测', async () => {
    const copilotParticipant = {
      id: 'copilot',
      label: 'Copilot CLI（候选）',
      role: 'candidate_reviewer',
      model: 'auto',
      vendor: 'unknown',
    };

    // 1) 不就绪 → 零调用跳过并写原因
    let callsSkip = 0;
    const rSkip = await runReviewSuiteForParticipant({
      participant: copilotParticipant,
      cases: REVIEW_CASES,
      checkAvailability: async () => ({ available: false, error: 'AUTH', statusText: '未登录 Copilot CLI' }),
      callAdapter: async () => {
        callsSkip++;
        return { ok: true, message: { role: 'assistant', content: makePassJson() } };
      },
      quotaService: createQuotaService({ storePath: null }),
      pacingState: { lastKimiFinishedAt: null },
    });
    assert.strictEqual(rSkip.status, 'skipped');
    assert.strictEqual(rSkip.skipReason, '未登录 Copilot CLI');
    assert.strictEqual(callsSkip, 0);

    // 2) 第 1 题成功、第 2 题返回 RATE_LIMIT → 立即停测，不再调用第 3–6 题
    let callsRl = 0;
    const rRl = await runReviewSuiteForParticipant({
      participant: copilotParticipant,
      cases: REVIEW_CASES,
      checkAvailability: async () => ({ available: true }),
      callAdapter: async () => {
        callsRl++;
        if (callsRl === 1) {
          return {
            ok: true,
            actualModel: 'claude-sonnet-4.5',
            observedModel: 'claude-sonnet-4.5',
            actualVendor: 'anthropic',
            message: { role: 'assistant', content: makeFailJson({ summary: 'off-by-one' }) },
          };
        }
        return { ok: false, error: 'RATE_LIMIT', status: 429, detail: '429 rate limit exceeded' };
      },
      quotaService: createQuotaService({ storePath: null }),
      pacingState: { lastKimiFinishedAt: null },
      maxConsecutiveFailures: 2,
    });
    assert.strictEqual(callsRl, 2, 'Copilot 遇限流应立即停测，绝不继续调用第 3–6 题');
    assert.strictEqual(rRl.status, 'halted');
    assert.strictEqual(rRl.haltedOnQuotaOrRateLimit, true);
    assert.strictEqual(rRl.haltedAfterConsecutiveFailures, false);
    assert.strictEqual(
      rRl.cases.filter((c) => c.status === 'skipped' && c.skipReason === 'HALTED_ON_QUOTA_OR_RATE_LIMIT').length,
      4
    );

    // 3) 第 1 题返回 QUOTA → 立即停测，仅调用 1 次
    let callsQuota = 0;
    const rQuota = await runReviewSuiteForParticipant({
      participant: copilotParticipant,
      cases: REVIEW_CASES,
      checkAvailability: async () => ({ available: true }),
      callAdapter: async () => {
        callsQuota++;
        return { ok: false, error: 'QUOTA', status: 402, detail: 'out of credits' };
      },
      quotaService: createQuotaService({ storePath: null }),
      pacingState: { lastKimiFinishedAt: null },
      maxConsecutiveFailures: 2,
    });
    assert.strictEqual(callsQuota, 1, 'Copilot 遇额度不足应 1 次即停测');
    assert.strictEqual(rQuota.status, 'halted');
    assert.strictEqual(rQuota.haltedOnQuotaOrRateLimit, true);
    assert.strictEqual(
      rQuota.cases.filter((c) => c.status === 'skipped' && c.skipReason === 'HALTED_ON_QUOTA_OR_RATE_LIMIT').length,
      5
    );
  });
}

module.exports = { runRound8aTests };

if (require.main === module) {
  const { test } = require('node:test');
  runRound8aTests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
