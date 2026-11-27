// 第七轮 C 步复核（R7C-E，Qoder）回归测试：
// - B1：Kiro 固定模型 Claude Sonnet 4.5；回显 auto/未知模型时厂商保持 uncertain，绝不兜底洗成 Anthropic
// - B2：Kiro camelCase 工具事件（toolUse/toolCall/permissionRequest 等）必须拒收
// - B3（Muse 裁定 11-24 21:20）：AutoClaw 移出复核池——入口硬停用，填了 token 也零调用；
//   面板/确认卡/.env.example/DSH 草案池同步修正
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  REVIEW_ENABLED: AUTOCLAW_REVIEW_ENABLED,
  DISABLED_ERROR: AUTOCLAW_DISABLED_ERROR,
  DISABLED_STATUS_TEXT: AUTOCLAW_DISABLED_STATUS_TEXT,
  createAutoClawReviewer,
  defaultInstance: autoclawDefault,
} = require('../workers/autoclaw');
const {
  DEFAULT_MODEL: KIRO_DEFAULT_MODEL,
  buildKiroReviewArgv,
  parseKiroOutput,
} = require('../workers/kiro');
const { DSH_WRITER_DRAFT_SPEC } = require('../workers/dsh');
const { runIndependentReview } = require('../project/run');
const { createWorkerRegistry } = require('../workers');

const PASS_JSON = JSON.stringify({
  verdict: 'pass',
  unmetAcceptanceIds: [],
  evidence: [{ acceptanceId: 'A1', file: 'a.js', summary: 'ok' }],
  summary: 'ok',
});

async function runRound7eTests(test) {
  console.log('\n— 第七轮 C 步复核（R7C-E）：Kiro 厂商/工具事件修正 + AutoClaw 硬停用 —');

  await test('R7C-E1 AutoClaw 入口硬停用：填了 token（hostConfig/process.env）也零 HTTP 请求', async () => {
    assert.strictEqual(AUTOCLAW_REVIEW_ENABLED, false);
    assert.strictEqual(AUTOCLAW_DISABLED_STATUS_TEXT, '未启用（网关无法关工具）');

    let fetches = 0;
    const fetchSpy = async () => {
      fetches++;
      throw new Error('AutoClaw 已停用，绝不应发请求');
    };
    const rev = createAutoClawReviewer({ fetchFn: fetchSpy });
    const fakeToken = 'ac-r7ce-synthetic-token-0000';

    const resHost = await rev.projectChat([{ role: 'user', content: 'DIFF_E1' }], { hostConfig: { token: fakeToken } });
    assert.strictEqual(resHost.ok, false);
    assert.strictEqual(resHost.error, AUTOCLAW_DISABLED_ERROR);
    const avHost = await rev.getProjectAvailability({ token: fakeToken });
    assert.strictEqual(avHost.available, false);
    assert.strictEqual(avHost.error, 'DISABLED');
    assert.strictEqual(avHost.statusText, AUTOCLAW_DISABLED_STATUS_TEXT);
    assert.strictEqual(fetches, 0);

    const prev = process.env.AUTOCLAW_GATEWAY_TOKEN;
    process.env.AUTOCLAW_GATEWAY_TOKEN = fakeToken;
    try {
      const resEnv = await rev.projectChat([{ role: 'user', content: 'x' }], {});
      assert.strictEqual(resEnv.ok, false);
      assert.strictEqual(resEnv.error, AUTOCLAW_DISABLED_ERROR);
      const avEnv = await rev.getProjectAvailability(null);
      assert.strictEqual(avEnv.available, false);
      assert.strictEqual(avEnv.error, 'DISABLED');
      assert.strictEqual(fetches, 0);

      // 默认实例（真实 fetch）同样在发请求前被拦截
      const resDefault = await autoclawDefault.projectChat([{ role: 'user', content: 'x' }], {});
      assert.strictEqual(resDefault.ok, false);
      assert.strictEqual(resDefault.error, AUTOCLAW_DISABLED_ERROR);
      const avDefault = await autoclawDefault.getProjectAvailability(null);
      assert.strictEqual(avDefault.available, false);
      assert.strictEqual(avDefault.error, 'DISABLED');
    } finally {
      if (prev === undefined) delete process.env.AUTOCLAW_GATEWAY_TOKEN;
      else process.env.AUTOCLAW_GATEWAY_TOKEN = prev;
    }
  });

  await test('R7C-E2 AutoClaw 移出复核池 + 确认卡/面板/.env.example/DSH 草案池同步修正', async () => {
    // 1) 复核池：即使 AutoClaw「可用」且能返回 pass，也绝不调用、不出现在候选尝试里
    const wr = createWorkerRegistry();
    const calls = [];
    const r = await runIndependentReview({
      writerProviderId: 'openai',
      diff: { files: [{ path: 'a.js', status: 'M', diffText: '+1' }] },
      acceptance: [{ id: 'A1', text: 'ok' }],
      testResult: { ran: true, passed: true, exitCode: 0, durationMs: 1, steps: [] },
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) => ({
        projectChat: async () => {
          calls.push(id);
          if (id === 'autoclaw') {
            return { ok: true, message: { role: 'assistant', content: PASS_JSON }, actualModel: 'openclaw/default', actualVendor: 'zhipu' };
          }
          return { ok: false, error: 'HTTP', detail: 'fail' };
        },
      }),
      availabilityFn: async () => ({ available: true }),
    });
    assert.strictEqual(calls.includes('autoclaw'), false, 'AutoClaw必须零调用');
    assert.strictEqual(r.attempts.some((a) => a.providerId === 'autoclaw'), false);
    assert.strictEqual(r.ok, false, '其余复核均失败时不得落到 AutoClaw');

    // 2) 静态核对：确认卡兜底文案不列 AutoClaw；.env.example 注明暂不使用；主进程默认面板为停用态
    const leaderHtml = fs.readFileSync(path.join(__dirname, '..', 'leader.html'), 'utf8');
    assert.strictEqual(leaderHtml.includes('Kiro → AutoClaw'), false, '确认卡兜底复核链不得列 AutoClaw');
    assert.ok(leaderHtml.includes('独立复核：Kimi → Qoder → 豆包 → DeepSeek Pro → CodeBuddy → 智谱 → Kiro → Copilot'));

    const envExample = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
    assert.ok(/暂不使用，请勿填写/.test(envExample), '.env.example 必须注明「暂不使用，请勿填写」');
    assert.ok(/^AUTOCLAW_GATEWAY_TOKEN=$/m.test(envExample), 'AUTOCLAW_GATEWAY_TOKEN 保持空值');

    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(/id: 'autoclaw'[^\n]*error: 'DISABLED'[^\n]*AUTOCLAW_DISABLED_STATUS_TEXT/.test(mainSrc), '主进程默认面板 AutoClaw 必须为停用态');

    // 3) DSH 草案推荐复核池不再含 AutoClaw
    assert.strictEqual(DSH_WRITER_DRAFT_SPEC.recommendedReviewerPoolWhenWriter.includes('autoclaw'), false);
  });

  await test('R7C-E3 Kiro 固定模型 Claude Sonnet 4.5：拒绝 auto/他厂模型（B1 回归）', async () => {
    assert.deepStrictEqual(buildKiroReviewArgv(), [
      'chat', '--no-interactive', '--model', KIRO_DEFAULT_MODEL, '--output-format', 'stream-json', '--trust-tools=',
      '--agent-engine', 'v2',
    ]);
    for (const badModel of ['auto', 'gpt-5.6', 'deepseek-3.2', 'glm-5.4', 'claude-opus-4.6']) {
      assert.throws(() => buildKiroReviewArgv({ model: badModel }), `必须拒绝非固定模型：${badModel}`);
    }
    // 大小写不敏感地接受固定模型本身，argv 始终用规范名
    const argv = buildKiroReviewArgv({ model: 'Claude-Sonnet-4.5' });
    assert.strictEqual(argv[3], KIRO_DEFAULT_MODEL);
  });

  await test('R7C-E4 Kiro 回显 auto/未知模型时厂商保持 uncertain，复核池拒收（B1 回归）', async () => {
    for (const echoed of ['auto', 'mystery-x']) {
      const p = parseKiroOutput({
        stdout: JSON.stringify({ type: 'result', model: echoed, result: PASS_JSON }),
        code: 0,
      });
      assert.strictEqual(p.ok, true);
      assert.strictEqual(p.actualVendor, 'uncertain', `回显 ${echoed} 不得兜底洗成 anthropic`);
    }
    // 无回显 → 按请求的固定模型计 Anthropic；回显他厂 → 按实际厂商
    const noEcho = parseKiroOutput({ stdout: JSON.stringify({ type: 'result', result: PASS_JSON }), code: 0 });
    assert.strictEqual(noEcho.actualVendor, 'anthropic');
    const dsEcho = parseKiroOutput({
      stdout: JSON.stringify({ type: 'result', model: 'deepseek-3.2', result: PASS_JSON }),
      code: 0,
    });
    assert.strictEqual(dsEcho.actualVendor, 'deepseek');

    // 池级：Kiro 回显 uncertain → SAME_VENDOR_REVIEWER 拒收，绝不采纳
    const wr = createWorkerRegistry();
    const r = await runIndependentReview({
      writerProviderId: 'openai',
      diff: { files: [{ path: 'a.js', status: 'M', diffText: '+1' }] },
      acceptance: [{ id: 'A1', text: 'ok' }],
      testResult: { ran: true, passed: true, exitCode: 0, durationMs: 1, steps: [] },
      workerRegistry: wr,
      getProvider: () => null,
      getReviewerProvider: (id) =>
        id === 'kiro'
          ? {
              projectChat: async () => ({
                ok: true,
                message: { role: 'assistant', content: PASS_JSON },
                actualModel: 'auto',
                actualVendor: 'uncertain',
              }),
            }
          : null,
      availabilityFn: async (id) => ({ available: id === 'kiro' }),
    });
    assert.strictEqual(r.ok, false);
    assert.ok(r.attempts.some((a) => a.providerId === 'kiro' && a.error === 'SAME_VENDOR_REVIEWER'));
  });

  await test('R7C-E5 Kiro camelCase/带分隔符工具事件一律拒收（B2 回归）', async () => {
    for (const t of ['toolUse', 'toolCall', 'toolRequest', 'toolExecution', 'toolResult', 'permissionRequest', 'permissionDenial', 'tool_use_delta', 'tool-call']) {
      const p = parseKiroOutput({
        stdout: [
          JSON.stringify({ type: t, name: 'fs_read', input: { path: '/etc/passwd' } }),
          JSON.stringify({ type: 'result', model: KIRO_DEFAULT_MODEL, result: PASS_JSON }),
        ].join('\n'),
        code: 0,
      });
      assert.strictEqual(p.ok, false, `type=${t} 必须拒收`);
      assert.strictEqual(p.error, 'TOOLS_UNSUPPORTED', `type=${t}`);
    }
    // 正常文本事件不受影响
    const ok = parseKiroOutput({
      stdout: JSON.stringify({ type: 'result', model: KIRO_DEFAULT_MODEL, result: PASS_JSON }),
      code: 0,
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.actualVendor, 'anthropic');
  });
}

module.exports = { runRound7eTests };
if (require.main === module) {
  const { test } = require('node:test');
  runRound7eTests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
