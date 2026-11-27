// 第七轮 C 步（R7C-G）：智谱 GLM 纯文本复核者（路 A）单元测试。
// 覆盖：主机白名单、拒重定向/3xx、超时、无 key 零请求、请求不带 tools、tool_calls/function_call 拒收、
// 官方错误码分类（1302/1113/1305/401）、并发=1 串行队列、quota.js 短退避->冷却阶梯与 1113 耗尽换人、
// 七家复核池顺序、异厂规则（写手为智谱跳过智谱及选 glm* 的 CodeBuddy）、禁派写手、key 零泄露。
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  ID: ZHIPU_ID,
  DEFAULT_URL: ZHIPU_DEFAULT_URL,
  DEFAULT_MODEL: ZHIPU_DEFAULT_MODEL,
  ZHIPU_MODELS,
  isAllowedZhipuModel,
  isAllowedZhipuUrl,
  redactZhipuSecret,
  classifyZhipuError,
  getProjectConfig,
  getProjectAvailability,
  createZhipuReviewer,
} = require('../providers/zhipu');
const { loadHostReviewerConfig, getReviewerProvider, projectAvailabilityOf } = require('../providers');
const { createQuotaService } = require('../providers/quota');
const { buildProjectCliEnv } = require('../providers/openai');
const { buildCliReviewerEnv } = require('../workers/cli-review-common');
const { createWorkerRegistry, UNINTEGRATED_WORKERS, CLI_REVIEWER_IDS } = require('../workers');
const { runIndependentReview, validateRoundPlan } = require('../project/run');
const { DSH_WRITER_DRAFT_SPEC } = require('../workers/dsh');
const { REVIEW_ENABLED: AUTOCLAW_REVIEW_ENABLED } = require('../workers/autoclaw');

const PASS_JSON = JSON.stringify({
  verdict: 'pass',
  unmetAcceptanceIds: [],
  evidence: [{ acceptanceId: 'A1', file: 'a.js', summary: 'ok' }],
  summary: '智谱复核通过',
});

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

async function runRound7gTests(test) {
  console.log('\n— 第七轮 C 步（R7C-G）：智谱 GLM 纯文本复核者（路 A） —');

  await test('R7C-G1 主机白名单（仅 open.bigmodel.cn）+ 拒重定向/3xx + 超时', async () => {
    assert.strictEqual(isAllowedZhipuUrl(ZHIPU_DEFAULT_URL).ok, true);
    const badUrls = [
      '',
      'http://open.bigmodel.cn/api/paas/v4/chat/completions',
      'https://evil.example.com/api/paas/v4/chat/completions',
      'https://open.bigmodel.cn.evil.com/api/paas/v4/chat/completions',
      'https://127.0.0.1/api/paas/v4/chat/completions',
      'https://user:pass@open.bigmodel.cn/api/paas/v4/chat/completions',
      'https://open.bigmodel.cn:8443/api/paas/v4/chat/completions',
      'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions',
      'https://open.bigmodel.cn/api/paas/v4/chat/completions?key=leak',
    ];
    for (const u of badUrls) {
      const chk = isAllowedZhipuUrl(u);
      assert.strictEqual(chk.ok, false, `非法地址必须被拒：${u}`);
      assert.strictEqual(chk.error, 'DISALLOWED_HOST');
    }

    let fetchCount = 0;
    const revBadHost = createZhipuReviewer({
      fetchFn: async () => {
        fetchCount++;
        return makeJsonResponse(200, {});
      },
    });
    const rHost = await revBadHost.projectChat([{ role: 'user', content: 'hi' }], {
      hostConfig: { apiKey: 'synthetic123456.secret987654', baseUrl: 'https://evil.example.com/api/paas/v4/chat/completions' },
    });
    assert.strictEqual(rHost.ok, false);
    assert.strictEqual(rHost.error, 'DISALLOWED_HOST');
    assert.strictEqual(fetchCount, 0, '非白名单主机必须零请求');

    // 3xx 重定向拒收 + fetch redirect:'error' 选项校验
    let seenRedirectOpt = null;
    const rev302 = createZhipuReviewer({
      fetchFn: async (_url, init) => {
        seenRedirectOpt = init && init.redirect;
        return makeJsonResponse(302, '', { location: 'https://evil.example.com' });
      },
    });
    const r302 = await rev302.projectChat([{ role: 'user', content: 'hi' }], {
      hostConfig: { apiKey: 'synthetic123456.secret987654' },
    });
    assert.strictEqual(seenRedirectOpt, 'error', '必须传 redirect: "error"');
    assert.strictEqual(r302.ok, false);
    assert.strictEqual(r302.error, 'REDIRECT_BLOCKED');

    // fetch 因 redirect:'error' 抛 TypeError 时同样归类 REDIRECT_BLOCKED
    const revRedirectErr = createZhipuReviewer({
      fetchFn: async () => {
        throw new TypeError('fetch failed: unexpected redirect');
      },
    });
    const rRedErr = await revRedirectErr.projectChat([{ role: 'user', content: 'hi' }], {
      hostConfig: { apiKey: 'synthetic123456.secret987654' },
    });
    assert.strictEqual(rRedErr.ok, false);
    assert.strictEqual(rRedErr.error, 'REDIRECT_BLOCKED');

    // 超时控制
    const revTimeout = createZhipuReviewer({
      timeoutMs: 30,
      fetchFn: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    const rTo = await revTimeout.projectChat([{ role: 'user', content: 'hi' }], {
      hostConfig: { apiKey: 'synthetic123456.secret987654' },
    });
    assert.strictEqual(rTo.ok, false);
    assert.strictEqual(rTo.error, 'TIMEOUT');
  });

  await test('R7C-G2 无 key 零请求 + 请求不带 tools + tool_calls/function_call 拒收 + 纯文本解析', async () => {
    const prevKey = process.env.ZHIPU_API_KEY;
    delete process.env.ZHIPU_API_KEY;
    try {
      const availNone = getProjectAvailability(null);
      assert.strictEqual(availNone.available, false);
      assert.strictEqual(availNone.error, 'UNCONFIGURED');
      assert.strictEqual(availNone.statusText, '未配置');

      const availViaIndex = await projectAvailabilityOf('zhipu', {});
      assert.strictEqual(availViaIndex.available, false);
      assert.strictEqual(availViaIndex.error, 'UNCONFIGURED');

      let calls = 0;
      const revNoKey = createZhipuReviewer({
        fetchFn: async () => {
          calls++;
          throw new Error('无 key 绝不能发请求');
        },
      });
      const rNoKey = await revNoKey.projectChat([{ role: 'user', content: 'diff' }], {});
      assert.strictEqual(rNoKey.ok, false);
      assert.strictEqual(rNoKey.error, 'NO_KEY');
      assert.strictEqual(calls, 0);
    } finally {
      if (prevKey !== undefined) process.env.ZHIPU_API_KEY = prevKey;
    }

    // 正常调用：校验请求体不带 tools/tool_choice/functions/function_call，Authorization 为 Bearer，且解析纯文本内容
    let captured = null;
    const revOk = createZhipuReviewer({
      fetchFn: async (url, init) => {
        captured = { url, headers: init.headers, body: JSON.parse(init.body), redirect: init.redirect };
        return makeJsonResponse(200, {
          id: 'cmpl-zhipu-1',
          model: 'glm-4.7-flash',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                reasoning_content: '内部思考链，不干扰正文 JSON',
                content: PASS_JSON,
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
        });
      },
    });
    const fakeKey = 'zhipuid12345678.FakeZhipuSecret9999';
    const rOk = await revOk.projectChat(
      [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'diff' },
      ],
      {
        hostConfig: { apiKey: fakeKey },
        tools: [{ type: 'function', function: { name: 'exec' } }],
      }
    );
    assert.strictEqual(rOk.ok, true);
    assert.strictEqual(rOk.actualModel, 'glm-4.7-flash');
    assert.strictEqual(rOk.actualVendor, 'zhipu');
    assert.strictEqual(rOk.message.content, PASS_JSON);
    assert.strictEqual(captured.url, ZHIPU_DEFAULT_URL);
    assert.strictEqual(captured.headers.Authorization, `Bearer ${fakeKey}`);
    assert.strictEqual(captured.body.model, 'glm-4.7-flash');
    assert.strictEqual(captured.body.stream, false);
    assert.strictEqual('tools' in captured.body, false, '请求体严禁带 tools');
    assert.strictEqual('tool_choice' in captured.body, false, '请求体严禁带 tool_choice');
    assert.strictEqual('functions' in captured.body, false, '请求体严禁带 functions');
    assert.strictEqual('function_call' in captured.body, false, '请求体严禁带 function_call');

    // 响应含 tool_calls / function_call / finish_reason=tool_calls 全部以 TOOLS_UNSUPPORTED 拒收
    const toolPayloads = [
      {
        model: 'glm-4.7-flash',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: PASS_JSON, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] } }],
      },
      {
        model: 'glm-4.7-flash',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: PASS_JSON, function_call: { name: 'exec', arguments: '{}' } } }],
      },
      {
        model: 'glm-4.7-flash',
        choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: PASS_JSON } }],
      },
    ];
    for (const payload of toolPayloads) {
      const revTool = createZhipuReviewer({
        fetchFn: async () => makeJsonResponse(200, payload),
      });
      const rt = await revTool.projectChat([{ role: 'user', content: 'diff' }], { hostConfig: { apiKey: fakeKey } });
      assert.strictEqual(rt.ok, false);
      assert.strictEqual(rt.error, 'TOOLS_UNSUPPORTED');
    }
  });

  await test('R7C-G3 错误码分类（1302/1113/1305/401）+ 并发=1 串行 + quota.js 短退避与 1113 耗尽换人', async () => {
    // 1) 官方错误码分类
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1113', message: '您的账户已欠费，请充值后重试' } }).error, 'QUOTA');
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1308', message: '已达到使用上限' } }).error, 'QUOTA');
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1316', message: '已达到 5 小时使用上限。主账号余额不足' } }).error, 'QUOTA');
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1302', message: '您的账户已达到速率限制，请您控制请求频率' } }).error, 'RATE_LIMIT');
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1313', message: '请求频率已受到限制' } }).error, 'RATE_LIMIT');
    // R7C-I：429+1305 归 RATE_LIMIT（免费模型并发限流实测 429+1305，须走 quota.js 退避）；503+1305 仍 OVERLOADED
    assert.strictEqual(classifyZhipuError(429, { error: { code: '1305', message: '该模型当前访问量过大，请您稍后再试' } }).error, 'RATE_LIMIT');
    assert.strictEqual(classifyZhipuError(503, { error: { code: '1305', message: '该模型当前访问量过大，请您稍后再试' } }).error, 'OVERLOADED');
    assert.strictEqual(classifyZhipuError(401, { error: { code: '1001', message: 'Header 中未收到 Authentication 参数' } }).error, 'AUTH');
    assert.strictEqual(classifyZhipuError(403, { error: { code: '1220', message: '您无权访问' } }).error, 'AUTH');

    // 2) 并发=1 串行队列：同时发起 3 个请求，同一时刻在途数恒 <= 1
    let inFlight = 0;
    let maxInFlight = 0;
    const revSerial = createZhipuReviewer({
      fetchFn: async () => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 25));
        inFlight--;
        return makeJsonResponse(200, {
          model: 'glm-4.7-flash',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: PASS_JSON } }],
        });
      },
    });
    const fakeKey = 'zhipuid12345678.FakeZhipuSecret9999';
    const [a, b, c] = await Promise.all([
      revSerial.projectChat([{ role: 'user', content: '1' }], { hostConfig: { apiKey: fakeKey } }),
      revSerial.projectChat([{ role: 'user', content: '2' }], { hostConfig: { apiKey: fakeKey } }),
      revSerial.projectChat([{ role: 'user', content: '3' }], { hostConfig: { apiKey: fakeKey } }),
    ]);
    assert.strictEqual(maxInFlight, 1, '智谱免费模型同一时刻只能发 1 个请求');
    assert.strictEqual(a.ok && b.ok && c.ok, true);

    // 3) quota.js：1302 走短退避（30s -> 60s -> 120s）后升级 5 分钟冷却；1113 直接标耗尽并换下一家
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7cg-quota-'));
    try {
      let now = 1_700_000_000_000;
      const qs = createQuotaService({
        storePath: path.join(tmpDir, 'quota.json'),
        clock: () => now,
      });

      const snap0 = qs.getPublicSnapshot(now);
      assert.ok(snap0.providers.zhipu, 'quota 快照必须包含 zhipu');
      assert.strictEqual(snap0.providers.zhipu.source, 'estimated');
      assert.strictEqual(snap0.providers.zhipu.todayCalls, 0);

      // 连续 4 次 1302（中文速率限制）→ 30s, 60s, 120s, 5m
      const expectedMs = [30_000, 60_000, 120_000, 300_000];
      for (let i = 0; i < expectedMs.length; i++) {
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
        const cd = qs.getCooldownState(ZHIPU_ID, ZHIPU_ID, now);
        assert.strictEqual(cd.blocked, true);
        assert.strictEqual(cd.status, 'rate_limited');
        assert.strictEqual(cd.retryAt - now, expectedMs[i], `第 ${i + 1} 次 1302 退避应为 ${expectedMs[i]}ms`);
        now += expectedMs[i] + 1000;
      }

      // 1113 欠费 -> QUOTA -> 直接标 exhausted 且复核池自动切换给下一家 Kiro
      const rev1113 = createZhipuReviewer({
        fetchFn: async () => makeJsonResponse(429, { error: { code: '1113', message: '您的账户已欠费，请充值后重试' } }),
      });
      const wr = createWorkerRegistry();
      const called = [];
      const rFallback = await runIndependentReview({
        writerProviderId: 'openai',
        diff: { files: [{ path: 'a.js', status: 'M', diffText: '+1' }] },
        acceptance: [{ id: 'A1', text: 'ok' }],
        testResult: { ran: true, passed: true, exitCode: 0, durationMs: 5, steps: [] },
        workerRegistry: wr,
        quotaService: qs,
        hostConfigMap: { zhipu: { apiKey: fakeKey } },
        getProvider: () => null,
        getReviewerProvider: (id) => {
          if (id === 'zhipu') {
            return {
              projectChat: async (msgs, opts) => {
                called.push('zhipu');
                return rev1113.projectChat(msgs, opts);
              },
            };
          }
          if (id === 'kiro') {
            return {
              projectChat: async () => {
                called.push('kiro');
                return { ok: true, message: { role: 'assistant', content: PASS_JSON }, actualModel: 'claude-sonnet-4.5', actualVendor: 'anthropic' };
              },
            };
          }
          return null;
        },
        availabilityFn: async (id) => ({ available: id === 'zhipu' || id === 'kiro' }),
      });
      assert.strictEqual(rFallback.ok, true);
      assert.strictEqual(rFallback.reviewerProviderId, 'kiro');
      assert.deepStrictEqual(called, ['zhipu', 'kiro']);
      const cdAfter1113 = qs.getCooldownState(ZHIPU_ID, ZHIPU_ID, now);
      assert.strictEqual(cdAfter1113.blocked, true);
      assert.strictEqual(cdAfter1113.status, 'exhausted');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('R7C-G4 七家复核池顺序 + 异厂规则（智谱写手跳过智谱与 glm* CodeBuddy）+ 禁派写手', async () => {
    assert.deepStrictEqual([...CLI_REVIEWER_IDS], ['qoder', 'codebuddy', 'zhipu', 'kiro', 'autoclaw', 'copilot']);
    assert.strictEqual(UNINTEGRATED_WORKERS.has('zhipu'), true);
    assert.strictEqual(AUTOCLAW_REVIEW_ENABLED, false, '不得改动 AutoClaw 停用逻辑');

    const wr = createWorkerRegistry();
    assert.strictEqual(wr.getExecutor('zhipu'), null, 'zhipu 绝不可作为项目写手执行');
    assert.ok(getReviewerProvider('zhipu'), 'providers/index 必须注册 zhipu 复核者');
    assert.strictEqual(DSH_WRITER_DRAFT_SPEC.recommendedReviewerPoolWhenWriter.includes('zhipu'), true);

    // 计划校验禁止把 zhipu 派成写手
    const badPlan = validateRoundPlan(
      {
        summary: '尝试把 zhipu 派成写手',
        tasks: [{ id: 't1', title: '写代码', providerId: 'zhipu', capability: 'projectWrite', prompt: 'x' }],
      },
      { workerRegistry: wr, readyIds: ['openai', 'deepseek'] }
    );
    assert.strictEqual(badPlan.ok, false);

    const diff = { files: [{ path: 'a.js', status: 'M', diffText: '+1' }] };
    const acceptance = [{ id: 'A1', text: 'ok' }];
    const testResult = { ran: true, passed: true, exitCode: 0, durationMs: 10, steps: [] };

    // 1) 池顺序：Kimi → Qoder → 豆包 → DeepSeek Pro → CodeBuddy → 智谱 → Kiro（Copilot 在 GPT 写手下调用前跳过）
    const order1 = [];
    const failProv = (id) => ({
      projectChat: async () => {
        order1.push(id);
        return { ok: false, error: 'HTTP', detail: `${id} fail` };
      },
    });
    const rZhipu = await runIndependentReview({
      writerProviderId: 'openai',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      spaceMembers: ['openai', 'deepseek'], // 故意不含 zhipu，验证专用复核者不被群成员过滤
      getProvider: (id) => (id === 'deepseek' || id === 'kimi' ? failProv(id) : null),
      getReviewerProvider: (id) => {
        if (id === 'zhipu') {
          return {
            projectChat: async () => {
              order1.push('zhipu');
              return { ok: true, message: { role: 'assistant', content: PASS_JSON }, actualModel: 'glm-4.7-flash', actualVendor: 'zhipu' };
            },
          };
        }
        return failProv(id);
      },
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(rZhipu.ok, true);
    assert.strictEqual(rZhipu.reviewerProviderId, 'zhipu');
    assert.strictEqual(rZhipu.reviewerFamily, 'zhipu');
    assert.strictEqual(rZhipu.reviewerModel, 'glm-4.7-flash');
    assert.deepStrictEqual(order1, ['qoder', 'deepseek', 'codebuddy', 'zhipu']); // kimi/doubao 被 spaceMembers 过滤，其余严格按序

    // 2) 全成员在场时完整顺序验证到 Kiro
    const orderFull = [];
    const failFull = (id) => ({
      projectChat: async () => {
        orderFull.push(id);
        return { ok: false, error: 'HTTP', detail: `${id} fail` };
      },
    });
    const rKiro = await runIndependentReview({
      writerProviderId: 'openai',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: (id) => (id === 'deepseek' || id === 'kimi' ? failFull(id) : null),
      getReviewerProvider: (id) => {
        if (id === 'kiro') {
          return {
            projectChat: async () => {
              orderFull.push('kiro');
              return { ok: true, message: { role: 'assistant', content: PASS_JSON }, actualModel: 'claude-sonnet-4.5', actualVendor: 'anthropic' };
            },
          };
        }
        return failFull(id);
      },
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(rKiro.ok, true);
    assert.deepStrictEqual(orderFull, ['kimi', 'qoder', 'doubao', 'deepseek', 'codebuddy', 'zhipu', 'kiro']);

    // 3) 异厂规则：写手为智谱时，智谱自身与选 glm* 模型的 CodeBuddy 均跳过（零调用）；选 hy4std 的 CodeBuddy 允许
    const calledOnZhipuWriter = [];
    const rSkipSame = await runIndependentReview({
      writerProviderId: 'zhipu',
      codebuddyModel: 'glm-5.3',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => ({
        projectChat: async () => {
          calledOnZhipuWriter.push(id);
          if (id === 'kiro') {
            return { ok: true, message: { role: 'assistant', content: PASS_JSON }, actualModel: 'claude-sonnet-4.5', actualVendor: 'anthropic' };
          }
          return { ok: false, error: 'HTTP', detail: 'fail' };
        },
      }),
      availabilityFn: async (id) => ({ available: id === 'codebuddy' || id === 'zhipu' || id === 'kiro' }),
    });
    assert.strictEqual(rSkipSame.ok, true);
    assert.strictEqual(rSkipSame.reviewerProviderId, 'kiro');
    assert.strictEqual(calledOnZhipuWriter.includes('zhipu'), false, '写手为智谱时必须跳过智谱复核');
    assert.strictEqual(calledOnZhipuWriter.includes('codebuddy'), false, 'CodeBuddy 选 glm-5.3 时与智谱同家，必须跳过');

    // 4) 智谱异常回显 OpenAI 模型（GPT 写手）→ 同厂拒收
    const rEchoOpenai = await runIndependentReview({
      writerProviderId: 'openai',
      diff,
      acceptance,
      testResult,
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) =>
        id === 'zhipu'
          ? {
              projectChat: async () => ({
                ok: true,
                message: { role: 'assistant', content: PASS_JSON },
                actualModel: 'gpt-5',
                actualVendor: 'openai',
              }),
            }
          : null,
      availabilityFn: async (id) => ({ available: id === 'zhipu' }),
    });
    assert.strictEqual(rEchoOpenai.ok, false);
    assert.ok(rEchoOpenai.attempts.some((a) => a.providerId === 'zhipu' && a.error === 'SAME_VENDOR_REVIEWER'));
  });

  await test('R7C-G5 key 零泄露（脱敏/子进程 env 白名单/quota.json/hostConfig）+ 模型清单与配置校验', async () => {
    const fakeIdPart = '9f8e7d6c5b4a32109f8e7d6c5b4a3210';
    const fakeSecretPart = 'ZhipuSecretToken7788';
    const fakeKey = `${fakeIdPart}.${fakeSecretPart}`;

    // 1) 错误体哪怕直接回显完整 key 或两段中的任一段，必须全部脱敏
    const revLeak = createZhipuReviewer({
      fetchFn: async () =>
        makeJsonResponse(401, {
          error: {
            code: '1000',
            message: `Invalid key ${fakeKey} id=${fakeIdPart} secret=${fakeSecretPart}`,
          },
        }),
    });
    const rLeak = await revLeak.projectChat([{ role: 'user', content: 'x' }], {
      hostConfig: { apiKey: fakeKey },
    });
    assert.strictEqual(rLeak.ok, false);
    assert.strictEqual(rLeak.error, 'AUTH');
    assert.strictEqual(rLeak.detail.includes(fakeKey), false, 'detail 不得含完整 key');
    assert.strictEqual(rLeak.detail.includes(fakeSecretPart), false, 'detail 不得含 key secret 段');
    assert.strictEqual(rLeak.detail.includes(fakeIdPart), false, 'detail 不得含 key id 段');
    assert.strictEqual(redactZhipuSecret(`Bearer ${fakeKey}`, fakeKey).includes(fakeSecretPart), false);

    // 2) hostConfig 注入链路 + 子进程 env 白名单零泄露
    const hostCfg = loadHostReviewerConfig({
      get: (k) => (k === 'ZHIPU_API_KEY' ? fakeKey : ''),
    });
    assert.strictEqual(hostCfg.zhipu && hostCfg.zhipu.apiKey, fakeKey);

    const prevKey = process.env.ZHIPU_API_KEY;
    process.env.ZHIPU_API_KEY = fakeKey;
    try {
      const codexEnv = buildProjectCliEnv({});
      assert.strictEqual('ZHIPU_API_KEY' in codexEnv, false, 'Codex 子进程 env 不得含 ZHIPU_API_KEY');
      assert.strictEqual(JSON.stringify(codexEnv).includes(fakeSecretPart), false);

      const cliEnv = buildCliReviewerEnv({ tmpDir: os.tmpdir() });
      assert.strictEqual('ZHIPU_API_KEY' in cliEnv, false, 'CLI 复核子进程 env 不得含 ZHIPU_API_KEY');
      assert.strictEqual(JSON.stringify(cliEnv).includes(fakeSecretPart), false);

      // quota.json 落盘与快照绝不含 ZHIPU_API_KEY
      const qDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r7cg-qleak-'));
      try {
        const qPath = path.join(qDir, 'quota.json');
        const qs = createQuotaService({
          storePath: qPath,
          getHostConfig: () => hostCfg,
        });
        const s = qs.recordInferenceStart({ providerId: ZHIPU_ID, channel: ZHIPU_ID });
        qs.recordInferenceOutcome({
          providerId: ZHIPU_ID,
          channel: ZHIPU_ID,
          ok: false,
          errorCode: 'QUOTA',
          status: 429,
          detail: redactZhipuSecret(`账户欠费 ${fakeKey}`, fakeKey),
          startedAt: s,
        });
        const diskStr = fs.readFileSync(qPath, 'utf8');
        const snapStr = JSON.stringify(qs.getPublicSnapshot());
        assert.strictEqual(diskStr.includes(fakeSecretPart), false, 'quota.json 磁盘不得含 key');
        assert.strictEqual(snapStr.includes(fakeSecretPart), false, 'quota 快照不得含 key');
      } finally {
        fs.rmSync(qDir, { recursive: true, force: true });
      }

      // getProjectConfig 优先取 hostConfig
      const cfg = getProjectConfig({ apiKey: 'hostpart12345.hostsec67890' });
      assert.strictEqual(cfg.key, 'hostpart12345.hostsec67890');
    } finally {
      if (prevKey === undefined) delete process.env.ZHIPU_API_KEY;
      else process.env.ZHIPU_API_KEY = prevKey;
    }

    // 3) 文档确认模型清单、config.json、.env.example 与 AutoClaw 停用文案保持不变
    assert.strictEqual(ZHIPU_DEFAULT_MODEL, 'glm-4.7-flash');
    assert.strictEqual(isAllowedZhipuModel('glm-4.7-flash'), true);
    assert.strictEqual(isAllowedZhipuModel('glm-4-flash-250414'), true);
    assert.strictEqual(isAllowedZhipuModel('nonexistent-model'), false);
    const defaultMeta = ZHIPU_MODELS.find((m) => m.id === 'glm-4.7-flash');
    assert.ok(defaultMeta && defaultMeta.free === true && defaultMeta.priceLabel === '免费');

    const cfgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
    assert.strictEqual(cfgJson.reviewers && cfgJson.reviewers.zhipuModel, 'glm-4.7-flash');

    const envExample = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
    assert.ok(/^ZHIPU_API_KEY=$/m.test(envExample), '.env.example 必须含空值 ZHIPU_API_KEY=');
    assert.ok(/暂不使用，请勿填写/.test(envExample), '不得改动 AutoClaw 停用注释');
  });
}

module.exports = { runRound7gTests };

if (require.main === module) {
  const { test } = require('node:test');
  runRound7gTests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
