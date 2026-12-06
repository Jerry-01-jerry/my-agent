'use strict';

if (require.main === module) require('./_isolate-env');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { verifyLeader } = require('../project/verify-leader.cjs');
const { findProjectMember } = require('../project/member-roster');
const { runCandidateInvocation } = require('../evals/prompt-exam/bin/candidate.cjs');
const apiSeats = require('../evals/prompt-exam/bin/api-seats.cjs');

async function runTests(test) {
  for (const [id, model] of [['kimi', 'kimi-k3.1-pro'], ['doubao', 'doubao-seed-2-1-pro-260915']]) {
    await test(id + ' 只读草稿经付费确认，收到原站事实和同一说明书', async () => {
      const fact = '加入后 48 小时内兑换，双方各得 10 亿词元。';
      const src = 'https://ai-code-pool.netlify.app/';
      let calls = 0;
      const provider = { DEFAULT_MODEL: model, async projectChat(msgs, options) {
        calls++;
        assert.match(msgs[0].content, /负责人说明书/);
        assert.ok(msgs[1].content.includes(src) && msgs[1].content.includes(fact));
        assert.equal(options.model, model);
        assert.equal(options.tools, undefined);
        return { ok: true, observedModel: model, usage: { inputTokens: 40, outputTokens: 20 },
          message: { content: JSON.stringify({ goal: fact, acceptance: [{ id: 'A1', text: fact }],
            testCommand: 'node --test', roundPlan: { title: '实现页面', reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash',
              strength: 'default', selectionReason: '复现 Kimi 在只读草稿中指定未就绪的复核员' }, tasks: [{
              id: 'T1', title: '页面', providerId: 'openai', model: 'codex-cli', strength: 'default',
              capability: 'projectWrite', writeScope: ['index.html'], selectionReason: '可写页面',
              instruction: fact + src, acceptanceIds: ['A1'], dependsOn: [],
            }] } }) } };
      } };
      const result = await verifyLeader({ id, stub: true, config: {}, getProvider: key => key === id ? provider : null,
        availability: async key => ({ available: [id, 'openai'].includes(key) }),
        ...(id === 'kimi' ? { listProjectMembers: () => [{ id, model, roles: ['leader'], strength: 'low', ready: true }] } : {}),
        requestPageResponse: async () => Object.assign(Readable.from([Buffer.from(fact)]), {
          statusCode: 200, headers: { 'content-type': 'text/plain' },
        }),
      });
      assert.equal(calls, 1);
      assert.equal(result.observations[0].observed, model);
      assert.ok(result.dispatchable);
      assert.equal(result.roundPlan.reviewerPreference, null);
      assert.equal(result.roundPlan.reviewerPreferenceRejected.providerId, 'zhipu');
      assert.ok(result.generatedFiles.includes('PROJECT.md'));
      assert.deepEqual(result.collapsibleDetails.webSearch.pages, [{ url: src, status: 'opened', fact }]);
      assert.equal(result.executionRounds, 0);
      assert.equal(result.spend.calls, 1);
    });
  }
  await test('名单关闭、缺角色、换模型均拒选', () => {
    const record = { id: 'seat', roles: ['leader'], model: 'one' };
    assert.equal(findProjectMember([{ ...record, enabled: false }], 'seat', 'leader'), null);
    assert.equal(findProjectMember([record], 'seat', 'writer'), null);
    assert.equal(findProjectMember([record], 'seat', 'leader', 'two'), null);
  });
  await test('B6 真名单的 runRole 接到负责人，只给已打开且具备该角色的工位', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kal-b6-'));
    try {
      const { createExternalSoftwareManager } = require('../ipc/external');
      const { createExternalRoster, projectRoleProvider } = require('../project/member-roster');
      const manager = createExternalSoftwareManager({ settingsPath: path.join(root, 'settings.json'),
        adapters: { 'codex:leader': async ({ prompt }) => ({ ok: true, content: prompt }) } });
      const list = createExternalRoster(manager);
      assert.equal(findProjectMember(list(), 'codex', 'leader'), null);
      manager.toggleSoftware({ id: 'codex', enabled: true });
      const seat = findProjectMember(list(), 'codex', 'leader');
      assert.equal(seat.source, 'external');
      const answer = await projectRoleProvider(seat, 'leader').projectChat([{ role: 'user', content: '原话' }], {});
      assert.match(answer.message.content, /原话/);
      manager.toggleSoftware({ id: 'codex', enabled: false });
      assert.equal(findProjectMember(list(), 'codex', 'leader'), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  await test('API 考生走固定端点，模型回显不符剔除', async () => {
    const label = 'doubao-api';
    const prev = process.env.DOUBAO_API_KEY;
    process.env.DOUBAO_API_KEY = 'fixture-only';
    try {
      for (const match of [true, false]) {
        const record = await runCandidateInvocation({ candidateLabel: label, candidatesPath: apiSeats.registryPath,
          prompt: '只输出结构化结果', fetchFn: async (url, options) => {
            assert.equal(url, apiSeats.seats.get(label).url);
            const body = JSON.parse(options.body);
            assert.equal(body.tools, undefined);
            const data = { model: match ? body.model : 'other', choices: [{ delta: { content: '{}' }, finish_reason: 'stop' }] };
            return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
          } });
        assert.equal(record.scoreEligible, match, JSON.stringify(record));
        assert.equal(record.toolCallsCount, 0);
      }
    } finally {
      if (prev === undefined) delete process.env.DOUBAO_API_KEY;
      else process.env.DOUBAO_API_KEY = prev;
    }
  });
}
module.exports = { runTests };
if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runTests(async (name, fn) => {
    try { await fn(); passed++; console.log('ok', name); }
    catch (err) { failed++; console.error(name, err); }
  }).then(() => { console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0; });
}
