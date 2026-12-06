'use strict';
if (require.main === module) require('./_isolate-env');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectManager } = require('../project/run');
const { createWorkerRegistry } = require('../workers');
const { createGroupChat } = require('../group-chat');

async function runTests(test) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's7fa-')));
  const limits = { budgetPerRoundCny: 0.01, budgetMonthlyCny: 50 };
  let reportedFen = null;
  let sends = 0, month = new Date(2026, 8, 15).valueOf();
  function project(spaceId) {
    const folder = path.join(root, spaceId);
    fs.mkdirSync(folder, { recursive: true });
    const alerts = [];
    const manager = createProjectManager({ spaceId, autonomyEventsV2: true, autonomyDataDir: root, memberDataDir: root,
      lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'), now: () => month,
      getBudgetLimits: () => limits, getHostConfigMap: () => ({}),
      groupChat: createGroupChat({ spaceId, availabilityOf: async () => false }),
      workerRegistry: createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
      projectAvailabilityOf: async id => ({ available: ['kimi','openai'].includes(id) }),
      getProvider: id => id !== 'kimi' ? null : { DEFAULT_MODEL: 'kimi-k3.1-pro', async projectChat() {
        sends++;
        return { ok: true, observedModel: 'kimi-k3.1-pro', usage: { inputTokens: 6000, outputTokens: 500, reportedAmount: reportedFen, reportedUnit: 'cny_fen' },
          message: { content: JSON.stringify({ goal:'演示', acceptance: [{ id:'A1',text:'写欢迎词' }],
            testCommand:'node --test', roundPlan: { tasks: [{ id:'T1',title:'写欢迎词',instruction:'欢迎',
              writeScope:['page.txt'],providerId:'openai',model:'codex-cli',strength:'default',selectionReason:'订阅写手',
              capability:'projectWrite',acceptanceIds:['A1'],dependsOn:[] }] } }) } };
      } },
      onEvent: ev => { if (ev.type === 'project-budget-limit') alerts.push(ev.action); },
    });
    assert.equal(manager.bindFolder(folder).ok,true);
    async function propose() {
      const p = { text: '交付一份欢迎词', providerId:'kimi', testCommand:'node --test' };
      let result = await manager.proposeProject(p);
      if (result.draftingCard) {
        const approved = manager.decidePendingDraftingCard({ cardId: result.draftingCard.cardId, decision:'approve' });
        assert.ok(approved.ok);
        result = await manager.proposeProject({ ...p, draftingApprovalRef: approved.approvalRef });
      }
      return result;
    }
    return { manager, alerts, propose };
  }
  const a = project('spc-first'), b = project('spc-second');
  try {
    await test('每轮 0.01 元：首笔按费率结算后停下并显示具体金额', async () => {
      const res = await a.propose();
      assert.equal(sends,1);
      assert.equal(res.error, 'BUDGET_LIMIT_REACHED', JSON.stringify(res));
      assert.equal(a.alerts.length,1);
      assert.equal(a.alerts[0].roundCap,1);
      assert.ok(a.alerts[0].roundSpend >= 1);
      assert.match(a.manager.getState().budgetLimitCard.detail,/本月已花/);
    });
    await test('月上限覆盖不同项目，重开项目时付费前拦截', async () => {
      limits.budgetPerRoundCny = 3;
      limits.budgetMonthlyCny = 0.01;
      const result = await b.propose();
      assert.equal(result.error,'BUDGET_LIMIT_REACHED',JSON.stringify(result));
      assert.equal(sends,1);
      assert.equal(b.alerts.at(-1).monthCap,1);
      assert.equal(b.alerts.at(-1).roundSpend,0);
    });
    await test('调高月上限后重新读设置，恢复出草稿', async () => {
      limits.budgetMonthlyCny = 50;
      const result = await b.propose();
      assert.ok(result.draft,JSON.stringify(result));
      assert.equal(sends,2);
    });
    await test('新自然月从零计数，首笔后按新月上限暂停', async () => {
      month = new Date(2026,9,1).valueOf();
      reportedFen = 17;
      limits.budgetMonthlyCny = 0.01;
      const c = project('spc-newmonth');
      try {
        const result = await c.propose();
        assert.equal(result.error,'BUDGET_LIMIT_REACHED',JSON.stringify(result));
        assert.equal(sends,3);
        assert.equal(c.alerts.at(-1).monthSpend,17);
        assert.equal(c.alerts.at(-1).roundSpend,17);
      } finally { c.manager.closeMemberStores(); }
    });
  } finally { a.manager.closeMemberStores(); b.manager.closeMemberStores(); fs.rmSync(root,{recursive:true,force:true}); }
}
module.exports = { runTests };
if (require.main === module) {
  let passed=0, failed=0;
  runTests(async (name, fn) => {
    try { await fn(); passed++; console.log('ok',name); }
    catch (err) { failed++; console.error(name,err.stack); }
  }).then(() => { console.log(passed + ' passed, ' + failed + ' failed'); process.exitCode = failed ? 1 : 0; });
}
