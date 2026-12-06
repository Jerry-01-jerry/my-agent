'use strict';
require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error('       ', err && err.stack ? err.stack : err);
  }
}

async function runUnitTests() {
  const c4 = require('../ui/c4-cards');
  const { createRuntimeEventAdapter } = require('../ui/runtime-event-adapter');
  const { createOffice3dStore } = require('../ui/office3d/state');
  const { createLeader } = require('../leader');

  await runCase('S7F-U1 (P2-3) 真实 candidate_gate_approval 字段完整展示且改可执行配置至少黄灯中风险', () => {
    // 场景 A：仅改可执行配置文件（无删文件、无目录外操作）→ 必须至少为 medium（黄），不得灰灯 low
    const execOnlyAction = {
      id: 'act-exec-only',
      type: 'candidate_gate_approval',
      title: '合并本轮改动',
      detail: '本轮修改了构建脚本',
      executableConfigFiles: ['package.json', 'scripts/build.sh'],
      deletedFiles: [],
      movedFiles: [],
      sensitiveOperations: [],
      dependencyChanges: null,
      confirmationCard: {
        residualRisk: '修改 package.json 脚本后需重新跑测试',
        lines: ['改动仅限当前项目目录'],
      },
    };
    const riskA = c4.classifyPermissionRisk(execOnlyAction);
    assert.strictEqual(riskA.level, 'medium', '修改可执行配置文件必须至少为中风险（黄）');
    assert.strictEqual(riskA.color, 'yellow');
    const modelA = c4.buildPermissionCardModel(execOnlyAction);
    assert.strictEqual(modelA.risk.level, 'medium');
    assert.strictEqual(modelA.risk.color, 'yellow');
    assert.ok(modelA.facts.rows.some((r) => r.label === '可执行配置' && r.value.includes('package.json') && r.value.includes('scripts/build.sh')), '应列出可执行配置文件路径');
    assert.ok(modelA.facts.rows.some((r) => r.label === '残余风险' && r.value.includes('重新跑测试')));

    // 场景 B：包含删除、移动、可执行配置、依赖变更、敏感操作与确认要点 → 红灯 high 且逐项列出
    const fullAction = {
      id: 'act-full',
      type: 'candidate_gate_approval',
      deletedFiles: ['legacy/old.js'],
      movedFiles: [{ from: 'src/a.js', to: 'src/b.js' }],
      executableConfigFiles: ['Makefile'],
      sensitiveOperations: [{ kind: 'network', detail: '新增外联接口调用' }],
      dependencyChanges: { packages: ['lodash@4.17.21', 'zod@3.23.0'] },
      confirmationCard: {
        residualRisk: '删除旧入口可能影响老脚本',
        lines: ['已自动创建本轮备份，可随时撤销'],
      },
    };
    const modelB = c4.buildPermissionCardModel(fullAction);
    assert.strictEqual(modelB.risk.level, 'high', '含删除文件时必须为高风险（红）');
    assert.strictEqual(modelB.risk.color, 'red');
    const joined = modelB.facts.rows.map((r) => `${r.label}:${r.value}`).join('\n');
    assert.ok(joined.includes('legacy/old.js'), '应列出删除文件');
    assert.ok(joined.includes('src/a.js → src/b.js'), '应列出移动文件');
    assert.ok(joined.includes('Makefile'), '应列出可执行配置');
    assert.ok(joined.includes('lodash@4.17.21'), '应列出依赖变更');
    assert.ok(joined.includes('新增外联接口调用'), '应列出敏感操作');
    assert.ok(joined.includes('已自动创建本轮备份'), '应列出确认要点');
    assert.ok(joined.includes('删除旧入口可能影响老脚本'), '应列出残余风险');
  });

  await runCase('S7F-U2 (P1-2 + P2-1 + S8 P1-3) 单一适配层消费真实 project-update/draft-ready/roundtable/quota 事件', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's7f-adapter-'));
    const officeStore = createOffice3dStore({ prefsPath: path.join(tmpDir, 'o3.json') });
    const hudLog = { updates: 0, dispatches: [], toasts: [] };
    const hudRuntime = {
      pushUpdate: () => { hudLog.updates += 1; },
      emitDispatchAnim: (p) => { hudLog.dispatches.push(p); },
      emitToast: (p) => { hudLog.toasts.push(p); },
    };

    const adapter = createRuntimeEventAdapter({
      getOfficeStore: () => officeStore,
      getHudRuntime: () => hudRuntime,
      getSettings: () => ({ planeAnimation: true }),
      getSpacesManager: () => null,
      getQuotaSnapshot: () => null,
    });

    // 1. project-draft-ready
    const c4Draft = adapter.handleLeaderEvent({
      type: 'project-draft-ready',
      spaceId: 'sp-demo',
      draft: {
        planId: 'plan-1',
        revision: 1,
        leaderProviderId: 'openai',
        plan: { summary: '重构导航栏', tasks: [{ id: 't1', providerId: 'gemini' }] },
      },
    });
    assert.ok(c4Draft.some((e) => e.type === 'plan_proposed'), '应产出 plan_proposed 气泡事件');
    assert.ok(hudLog.updates >= 1, '应触发 HUD 刷新');
    assert.ok(hudLog.toasts.length >= 1, '计划就绪应触发 HUD Toast');

    // 2. project-update: writing
    const c4Write = adapter.handleLeaderEvent({
      type: 'project-update',
      spaceId: 'sp-demo',
      projectRun: {
        runId: 'run-1',
        status: 'running',
        phase: 'writing',
        rounds: [
          {
            roundNo: 1,
            tasks: [{ id: 't1', title: '重写头部样式', providerId: 'gemini', status: 'running', attempts: 1 }],
          },
        ],
      },
    });
    assert.ok(c4Write.some((e) => e.type === 'task_started' && e.actorId === 'gemini'));
    assert.strictEqual(hudLog.dispatches.length, 1, '派活时应触发纸飞机动画');
    let st = officeStore.getState();
    assert.strictEqual(st.members.gemini.status, 'writing');

    // 3. project-update: testing + testResult + reviewResult + RATE_LIMIT resting + pendingAction
    const c4Mid = adapter.handleLeaderEvent({
      type: 'project-update',
      spaceId: 'sp-demo',
      projectRun: {
        runId: 'run-1',
        status: 'waiting_owner',
        phase: 'testing',
        pendingAction: {
          id: 'pa-gate-1',
          type: 'candidate_gate_approval',
          executableConfigFiles: ['package.json'],
        },
        rounds: [
          {
            roundNo: 1,
            changedFiles: ['index.html', 'package.json'],
            tasks: [
              { id: 't1', title: '重写头部样式', providerId: 'gemini', status: 'completed', attempts: 1 },
              { id: 't2', title: '补充脚本', providerId: 'deepseek', status: 'failed', errorCode: 'RATE_LIMIT', attempts: 1 },
            ],
            testResult: { ran: true, passed: true, exitCode: 0, invalidated: false },
            reviewResult: { ok: true, verdict: 'pass', reviewerProviderId: 'zhipu', summary: '测试与改动一致', invalidated: false },
          },
        ],
      },
    });
    assert.ok(c4Mid.some((e) => e.type === 'test_result' && e.passed === true));
    assert.ok(c4Mid.some((e) => e.type === 'review_result' && e.passed === true));
    assert.ok(c4Mid.some((e) => e.type === 'merge_ready' && e.filesChanged === 2));
    st = officeStore.getState();
    assert.strictEqual(st.members.gemini.status, 'testing');
    assert.strictEqual(st.members.deepseek.status, 'resting', 'RATE_LIMIT 成员在 3D 办公室应进入休息态');
    assert.strictEqual(st.members.zhipu.status, 'reviewing');
    assert.strictEqual(st.members.leader.status, 'reviewing');

    // 4. project-update: published + undone
    const c4Pub = adapter.handleLeaderEvent({
      type: 'project-update',
      spaceId: 'sp-demo',
      projectRun: {
        runId: 'run-1',
        status: 'completed',
        phase: 'done',
        rounds: [{ roundNo: 1, tasks: [], gateResult: { published: true }, undone: true }],
      },
    });
    assert.ok(c4Pub.some((e) => e.type === 'merge_published'));
    assert.ok(c4Pub.some((e) => e.type === 'round_undone'));

    // 5. roundtable:start + quota:update + run-end
    const c4Rt = adapter.handleLeaderEvent({
      type: 'roundtable:start',
      spaceId: 'sp-demo',
      topic: '是否拆分状态管理',
      participants: ['leader', 'gemini', 'claude'],
    });
    assert.ok(c4Rt.some((e) => e.type === 'roundtable_started'));
    st = officeStore.getState();
    assert.strictEqual(st.roundtable.active, true);
    assert.strictEqual(st.members.claude.status, 'roundtable');

    adapter.handleQuotaUpdate({
      providers: {
        openai: { fiveHourRemainingPct: 68 },
        deepseek: { balanceCny: 24.5 },
      },
    });
    st = officeStore.getState();
    assert.strictEqual(st.quotas[0].value, '68%');
    assert.strictEqual(st.quotas[1].value, '¥24.50');

    adapter.handleLeaderEvent({ type: 'roundtable:end', spaceId: 'sp-demo' });
    adapter.handleLeaderEvent({ type: 'run-end', spaceId: 'sp-demo', runId: 'run-1', status: 'completed' });
    st = officeStore.getState();
    assert.strictEqual(st.roundtable.active, false);
    assert.strictEqual(st.members.gemini.status, 'idle');

    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  await runCase('S7F-U3 (P1-3) leader.js 运行时实时读取与更新预算上限接口', () => {
    let live = { budgetPerRoundCny: 3, budgetMonthlyCny: 50, budgetWarnAt80: true };
    const leader = createLeader({
      spaceId: 'sp-budget',
      getBudgetLimits: () => ({ ...live }),
      getProvider: () => null,
      availabilityOf: () => ({ available: false }),
      getProviderStatus: () => [],
      groupChat: {
        getSessionId: () => 'gs-1',
        getState: () => ({ messages: [] }),
        appendSystemMessage: () => {},
      },
    });
    assert.strictEqual(leader.getBudgetLimits().budgetPerRoundCny, 3);
    assert.strictEqual(leader.getState().budgetLimits.budgetMonthlyCny, 50);

    live = { budgetPerRoundCny: 0.25, budgetMonthlyCny: 15, budgetWarnAt80: false };
    assert.strictEqual(leader.getBudgetLimits().budgetPerRoundCny, 0.25);

    const updated = leader.setBudgetLimits({ budgetPerRoundCny: 0.01, budgetMonthlyCny: 2, budgetWarnAt80: true });
    assert.strictEqual(updated.budgetPerRoundCny, 0.01);
    assert.strictEqual(updated.budgetMonthlyCny, 2);
    assert.strictEqual(leader.getState().budgetLimits.budgetPerRoundCny, 0.01);
  });
}

async function runElectronTests() {
  const { app, BrowserWindow } = require('electron');
  const settingsMod = require('../ui/settings');

  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-s7f-ud-'));
  const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-s7f-proj-'));
  fs.writeFileSync(path.join(tmpProject, 'README.md'), '# S7F Test Project\n');

  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_TEST_USER_DATA = tmpUserData;
  app.setPath('userData', tmpUserData);

  require('../main.js');
  await app.whenReady();
  await new Promise((r) => setTimeout(r, 900));

  const mainWin = BrowserWindow.getAllWindows()[0];
  assert.ok(mainWin && !mainWin.isDestroyed(), '主窗口应已创建');
  if (mainWin.webContents.isLoading()) {
    await new Promise((resolve) => mainWin.webContents.once('did-finish-load', resolve));
  }
  await new Promise((r) => setTimeout(r, 700));

  const services = global.__MY_AGENT_TEST_SERVICES__;
  assert.ok(services && services.c2Services && services.spacesManager, '测试服务句柄应就绪');

  // 创建并选中测试项目空间
  const created = services.spacesManager.createSpace({
    rawDir: tmpProject,
    name: 'S7F验收项目',
    memberIds: ['openai', 'gemini', 'deepseek'],
  });
  assert.strictEqual(created.ok, true);
  const spaceId = created.space.spaceId;
  services.spacesManager.selectSpace(spaceId);
  await new Promise((r) => setTimeout(r, 350));

  await runCase('S7F-E1 (P1-1) 私聊「交给负责人」无 A1 时诚实排队落盘 0o600，接入 A1 后自动补交', async () => {
    const res = await mainWin.webContents.executeJavaScript(`(async () => {
      providerStatus = ['deepseek','openai','kimi','gemini','doubao'].map((id) => ({
        id, label: id, keyEnv: 'X', hasKey: true, authKind: id === 'openai' ? 'cli' : 'key',
        availability: 'ready', error: null,
      }));
      if (typeof refreshProviders === 'function') refreshProviders();
      window.V32Shell.refresh();
      const dmRow = document.querySelector('[data-dm-member="gemini"]');
      if (dmRow) dmRow.click();
      const box = document.getElementById('box');
      box.value = '把登录页按钮文案改成立即开始';
      const escRes = await window.V32Shell.triggerEscalateToLeader();
      const listRes = await window.api.projectMemberListEscalations({ spaceId: '${spaceId}' });
      const receiptEl = document.querySelector('#log .c4-receipt-bubble');
      const receiptText = receiptEl ? receiptEl.textContent : '';
      return { escRes, listRes, receiptText };
    })()`);

    assert.strictEqual(res.escRes.ok, true);
    assert.strictEqual(res.escRes.reported, false, '无 A1 时必须返回 reported: false');
    assert.strictEqual(res.escRes.queued, true, '无 A1 时必须返回 queued: true');
    assert.strictEqual(res.escRes.status, 'queued_for_leader');
    // X26 文案：保留原先断言的状态和用户操作。
    assert.strictEqual(res.escRes.message, '这条已记下，项目经理暂时还没收到');
    // X26 文案：保留原先断言的状态和用户操作。
    assert.ok(res.receiptText.includes('这条已记下，项目经理暂时还没收到'));
    assert.strictEqual(res.receiptText.includes('已上报给负责人'), false, '绝不可谎报已上报给负责人');

    // 验证落盘文件存在且权限为 0o600
    const backlogPath = services.c2Services.escalationBacklogPath;
    assert.ok(fs.existsSync(backlogPath), '积压文件应已持久化落盘');
    const mode = fs.statSync(backlogPath).mode & 0o777;
    assert.strictEqual(mode, 0o600, '积压文件权限应为 0o600');
    assert.strictEqual(res.listRes.ok, true);
    assert.strictEqual(res.listRes.items.length, 1);
    assert.strictEqual(res.listRes.items[0].userWords, '把登录页按钮文案改成立即开始');

    // 模拟 A1 交付 handleMemberEscalation 后再发一条，验证历史积压自动补交并清空
    const rt = services.spacesManager.getRuntime(spaceId);
    const delivered = [];
    rt.leader.handleMemberEscalation = async (payload) => {
      delivered.push(payload);
      return { ok: true, reported: true, status: 'reported', receiptId: 'a1-' + delivered.length, memberId: payload.memberId, userWords: payload.userWords };
    };
    const secondRes = await mainWin.webContents.executeJavaScript(`(async () => {
      const box = document.getElementById('box');
      box.value = '再加一个记住密码选项';
      const escRes = await window.V32Shell.triggerEscalateToLeader();
      const listRes = await window.api.projectMemberListEscalations({ spaceId: '${spaceId}' });
      return { escRes, listRes };
    })()`);
    delete rt.leader.handleMemberEscalation;

    assert.strictEqual(secondRes.escRes.ok, true);
    assert.strictEqual(secondRes.escRes.reported, true);
    assert.strictEqual(secondRes.escRes.drainedBacklog, 1, '应自动补交之前积压的 1 条');
    assert.strictEqual(delivered.length, 2, '应依次收到历史积压条与当前新条');
    assert.strictEqual(delivered[0].userWords, '把登录页按钮文案改成立即开始');
    assert.strictEqual(delivered[1].userWords, '再加一个记住密码选项');
    assert.strictEqual(secondRes.listRes.items.length, 0, '补交完成后积压应清空');
  });

  await runCase('S7F-E2 (P1-2) 真实主进程 broadcastLeaderEvent 端到端渲染到 #group-log 群聊气泡', async () => {
    // 切回项目群聊频道
    await mainWin.webContents.executeJavaScript(`(() => {
      const grp = document.getElementById('v32-ch-group');
      if (grp) grp.click();
    })()`);
    await new Promise((r) => setTimeout(r, 150));

    // 通过主进程真实 broadcastLeaderEvent 发出真实生产结构事件
    services.broadcastLeaderEvent({
      type: 'project-draft-ready',
      spaceId,
      draft: {
        planId: 'plan-e2',
        revision: 1,
        leaderProviderId: 'openai',
        plan: { summary: '新增导出功能', tasks: [{ id: 't1', providerId: 'gemini' }] },
      },
    });
    services.broadcastLeaderEvent({
      type: 'project-update',
      spaceId,
      projectRun: {
        runId: 'run-e2',
        status: 'running',
        phase: 'writing',
        rounds: [
          {
            roundNo: 1,
            changedFiles: ['src/export.js'],
            tasks: [{ id: 't1', title: '编写导出模块', providerId: 'gemini', status: 'running', attempts: 1 }],
          },
        ],
      },
    });
    services.broadcastLeaderEvent({
      type: 'project-update',
      spaceId,
      projectRun: {
        runId: 'run-e2',
        status: 'waiting_owner',
        phase: 'gate',
        pendingAction: {
          id: 'pa-e2',
          type: 'candidate_gate_approval',
          executableConfigFiles: ['package.json'],
        },
        rounds: [
          {
            roundNo: 1,
            changedFiles: ['src/export.js', 'package.json'],
            tasks: [{ id: 't1', title: '编写导出模块', providerId: 'gemini', status: 'completed', attempts: 1 }],
            testResult: { ran: true, passed: true, exitCode: 0, invalidated: false },
            reviewResult: { ok: true, verdict: 'pass', reviewerProviderId: 'zhipu', summary: '导出逻辑完整', invalidated: false },
          },
        ],
      },
    });
    services.broadcastLeaderEvent({
      type: 'project-update',
      spaceId,
      projectRun: {
        runId: 'run-e2',
        status: 'completed',
        phase: 'done',
        rounds: [{ roundNo: 1, tasks: [], gateResult: { published: true } }],
      },
    });

    await new Promise((r) => setTimeout(r, 300));
    const dom = await mainWin.webContents.executeJavaScript(`(() => {
      const host = document.getElementById('v32-c4-bubbles');
      const items = host ? Array.from(host.querySelectorAll('.c4-bubble')).map((el) => el.textContent) : [];
      return { count: items.length, text: items.join('\\n') };
    })()`);

    assert.ok(dom.count >= 5, `真实主进程事件应渲染至少 5 条人话气泡，实际 ${dom.count}`);
    assert.ok(dom.text.includes('计划就绪') || dom.text.includes('拆成了'), '应渲染 plan_proposed 气泡');
    assert.ok(dom.text.includes('编写导出模块'), '应渲染 task_started 气泡');
    assert.ok(dom.text.includes('通过'), '应渲染 test_result / review_result 气泡');
    assert.ok(dom.text.includes('合并'), '应渲染 merge_ready / merge_published 气泡');
  });

  await runCase('S7F-E3 (P1-3) settingsStore 修改每轮/每月预算上限实时同步到 leader 运行时', async () => {
    const upd = await mainWin.webContents.executeJavaScript(`window.api.settingsUpdate({
      budgetPerRoundCny: 0.05,
      budgetMonthlyCny: 12,
      budgetWarnAt80: false,
    })`);
    assert.strictEqual(upd.ok, true);
    await new Promise((r) => setTimeout(r, 120));

    const rt = services.spacesManager.getRuntime(spaceId);
    const liveLimits = rt.leader.getBudgetLimits();
    const stateLimits = rt.leader.getState().budgetLimits;
    assert.strictEqual(liveLimits.budgetPerRoundCny, 0.05);
    assert.strictEqual(liveLimits.budgetMonthlyCny, 12);
    assert.strictEqual(liveLimits.budgetWarnAt80, false);
    assert.strictEqual(stateLimits.budgetPerRoundCny, 0.05);
    assert.strictEqual(stateLimits.budgetMonthlyCny, 12);
  });

  await runCase('S7F-E4 (P2-1 + P2-2) 真实 activeRun.pendingAction 出现在 HUD 待办卡，生产事件实时推送 update/纸飞机/Toast', async () => {
    // 包装真实 leader.getState，将真实 candidate_gate_approval 挂在 activeRun.pendingAction（而非错位的 proj.pendingAction）
    const rt = services.spacesManager.getRuntime(spaceId);
    const origGetState = rt.leader.getState.bind(rt.leader);
    rt.leader.getState = () => {
      const base = origGetState();
      return {
        ...base,
        project: {
          ...(base.project || {}),
          pendingAction: undefined,
          activeRun: {
            runId: 'run-hud-p22',
            status: 'waiting_owner',
            phase: 'gate',
            pendingAction: {
              id: 'pa-hud-1',
              type: 'candidate_gate_approval',
              deletedFiles: ['obsolete.js'],
              executableConfigFiles: ['package.json'],
              detail: '合并本轮改动前请确认',
            },
            rounds: [
              {
                roundNo: 1,
                tasks: [{ id: 't1', title: '修复菜单', providerId: 'gemini', status: 'running' }],
              },
            ],
          },
        },
      };
    };

    try {
      const showRes = await mainWin.webContents.executeJavaScript(`window.api.hudSetVisible(true)`);
      assert.strictEqual(showRes.ok, true);
      const hudWin = services.c2Services.hudRuntime.getWindow();
      assert.ok(hudWin && !hudWin.isDestroyed());
      if (hudWin.webContents.isLoading()) {
        await new Promise((resolve) => hudWin.webContents.once('did-finish-load', resolve));
      }
      await new Promise((r) => setTimeout(r, 250));

      // 在 HUD 窗口挂监听，统计真实生产推送的 hud:update / hud:dispatchAnim / hud:toast
      await hudWin.webContents.executeJavaScript(`(() => {
        window.__S7F_HUD_SPY__ = { updates: 0, dispatches: 0, toasts: 0 };
        window.hudApi.onUpdate(() => { window.__S7F_HUD_SPY__.updates += 1; });
        window.hudApi.onDispatchAnim(() => { window.__S7F_HUD_SPY__.dispatches += 1; });
        window.hudApi.onToast(() => { window.__S7F_HUD_SPY__.toasts += 1; });
      })()`);

      // 检查快照读取了 activeRun.pendingAction
      const snap = await hudWin.webContents.executeJavaScript(`window.hudApi.getSnapshot()`);
      const projItem = (snap.projects || []).find((p) => p.id === spaceId);
      assert.ok(projItem && projItem.card, 'HUD 快照应读取到 activeRun.pendingAction');
      assert.strictEqual(projItem.card.kind, 'action');
      assert.strictEqual(projItem.card.actionType, 'candidate_gate_approval');
      assert.ok(projItem.card.meta.includes('删除 1 个文件'), 'HUD 卡片应摘要删除文件');
      assert.ok(projItem.card.meta.includes('可执行配置 1 个'), 'HUD 卡片应摘要可执行配置');

      // 触发真实生产事件，验证实时推 HUD + 纸飞机 + Toast
      services.broadcastLeaderEvent({
        type: 'project-update',
        spaceId,
        projectRun: {
          runId: 'run-hud-live',
          status: 'waiting_owner',
          phase: 'writing',
          pendingAction: {
            id: 'pa-hud-live',
            type: 'candidate_gate_approval',
            executableConfigFiles: ['package.json'],
          },
          rounds: [
            {
              roundNo: 1,
              tasks: [{ id: 't-live-1', title: '派发实测', providerId: 'deepseek', status: 'running', attempts: 1 }],
            },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 260));

      const spy = await hudWin.webContents.executeJavaScript(`window.__S7F_HUD_SPY__`);
      assert.ok(spy.updates >= 1, `HUD 应收到实时 hud:update，实际 ${spy.updates}`);
      assert.ok(spy.dispatches >= 1, `HUD 应收到真实纸飞机派发动画，实际 ${spy.dispatches}`);
      assert.ok(spy.toasts >= 1, `HUD 应收到真实待确认 Toast，实际 ${spy.toasts}`);

      await mainWin.webContents.executeJavaScript(`window.api.hudSetVisible(false)`);
    } finally {
      rt.leader.getState = origGetState;
    }
  });

  await runCase('S7F-E5 (S8 P1-3) 真实生产事件驱动 3D 办公室成员状态、限流休息、圆桌与真实额度', async () => {
    await mainWin.webContents.executeJavaScript('window.api.settingsUpdate({ officeEnabled: true })');
    services.broadcastQuotaUpdate({
      providers: {
        openai: { fiveHourRemainingPct: 73 },
        deepseek: { balanceCny: 18.5 },
      },
    });
    services.broadcastLeaderEvent({
      type: 'project-update',
      spaceId,
      projectRun: {
        runId: 'run-o3',
        status: 'running',
        phase: 'writing',
        rounds: [
          {
            roundNo: 1,
            tasks: [
              { id: 't-o3-1', title: '编写组件', providerId: 'gemini', status: 'running', attempts: 1 },
              { id: 't-o3-2', title: '并发任务', providerId: 'deepseek', status: 'failed', errorCode: 'OVERLOADED', attempts: 1 },
            ],
            reviewResult: { ok: true, verdict: 'pass', reviewerProviderId: 'openai', summary: '通过', invalidated: false },
          },
        ],
      },
    });
    services.broadcastLeaderEvent({
      type: 'roundtable:start',
      spaceId,
      topic: '性能优化方案',
      participants: ['openai', 'claude'],
    });

    const o3 = services.c2Services.office3dRuntime.store.getState();
    assert.strictEqual(o3.quotas[0].value, '73%');
    assert.strictEqual(o3.quotas[1].value, '¥18.50');
    assert.strictEqual(o3.members.gemini.status, 'writing');
    assert.strictEqual(o3.members.deepseek.status, 'resting');
    assert.deepStrictEqual(Object.keys(o3.members).sort(), ['deepseek', 'gemini', 'openai']);
    assert.strictEqual(o3.roundtable.active, true);
    assert.deepStrictEqual(o3.roundtable.participants, ['openai']);
    assert.strictEqual(o3.members.openai.status, 'roundtable');
    services.broadcastLeaderEvent({ type: 'roundtable:end', spaceId });
    assert.strictEqual(services.c2Services.office3dRuntime.store.getState().members.openai.status, 'reviewing');
  });

  await runCase('S7F-E6 (S8 P2-1) 3D 办公室开关单一权威源：从 3D 办公室关闭写回 settingsStore 且重启后保持一致', async () => {
    // 1. 从 3D 办公室通道关闭
    const offRes = await mainWin.webContents.executeJavaScript(`window.api.office3dSetEnabled(false)`);
    assert.strictEqual(offRes.ok, true);
    assert.strictEqual(offRes.enabled, false);
    await new Promise((r) => setTimeout(r, 150));

    // 2. 权威源 settingsStore 必须同步为 false，且持久化到 settings.json
    const sNow = services.c2Services.settingsStore.get();
    assert.strictEqual(sNow.officeEnabled, false, 'settingsStore.officeEnabled 必须同步更新为 false');
    assert.strictEqual(services.c2Services.office3dRuntime.store.isEnabled(), false);

    // 3. 模拟重启：用同一路径重新加载 settingsStore，确认仍为 false
    const reloaded = settingsMod.createSettingsStore({ storePath: services.c2Services.settingsStore.storePath });
    assert.strictEqual(reloaded.get().officeEnabled, false, '重启重新加载后 officeEnabled 必须仍为 false');

    // 4. 从设置页重新开启，确认 3D 办公室状态同步恢复为 true
    const onRes = await mainWin.webContents.executeJavaScript(`window.api.settingsUpdate({ officeEnabled: true })`);
    assert.strictEqual(onRes.ok, true);
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(services.c2Services.office3dRuntime.store.isEnabled(), true);
  });

  services.c2Services.hudRuntime.destroy();
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(tmpProject, { recursive: true, force: true }); } catch (_) {}
}

async function main() {
  console.log('=== S7F 接线回归测试（S7 P1×3 + P2×3 + S8 P1-3 + P2-1）===');
  await runUnitTests();
  if (process.versions && process.versions.electron) {
    await runElectronTests();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (process.versions && process.versions.electron) {
    const { app } = require('electron');
    app.exit(failed > 0 ? 1 : 0);
  } else {
    process.exit(failed > 0 ? 1 : 0);
  }
}

if (require.main === module || Boolean(process.versions && process.versions.electron)) {
  main().catch((err) => {
    console.error(err);
    if (process.versions && process.versions.electron) {
      try { require('electron').app.exit(1); } catch (_) {}
    }
    process.exit(1);
  });
}

module.exports = { main };
