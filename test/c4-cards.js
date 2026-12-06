'use strict';

// C4：群聊人话气泡 + 权限卡讲人话（K-QX A）+ 角色身份卡显示（K-LD ⑤–⑧）+ 私聊「交给负责人」上报回执气泡测试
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
    console.error(`  FAIL  ${name}\n        ${err && err.stack ? err.stack : err}`);
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function runUnitTests() {
  const c4 = require('../ui/c4-cards');

  await runCase('C4-U1 权限卡讲人话（K-QX A）：程序填事实、风险色不可被 AI 轻描淡写降级、附人话解释', async () => {
    const delFiles = Array.from({ length: 12 }, (_, i) => `src/old-${i + 1}.js`);
    // AI 试图轻描淡写成「整理目录」，风险依然必须为高风险红色，且事实必须如实列出删除 12 个文件
    const delCard = c4.buildPermissionCardModel({
      opType: 'delete',
      deletedFiles: delFiles,
      aiReason: '整理目录，让结构更清爽',
    });
    assert.strictEqual(delCard.risk.level, 'high');
    assert.strictEqual(delCard.risk.color, 'red');
    assert.strictEqual(delCard.facts.deleteCount, 12);
    assert.ok(delCard.facts.rows.some((r) => r.label === '将删除文件' && r.value.includes('12 个')));
    assert.ok(delCard.explanation.ifApprove.includes('12'));
    assert.ok(delCard.explanation.ifReject.includes('不删除'));

    // 目录外操作 → 高风险红
    const outCard = c4.buildPermissionCardModel({
      opType: 'outside_folder',
      outsideFolder: true,
      targetFolder: '/Users/demo/Desktop/notes.md',
      aiReason: '参考一份笔记',
    });
    assert.strictEqual(outCard.risk.level, 'high');
    assert.strictEqual(outCard.risk.color, 'red');

    // 付费起草 / 合并发布 → 中风险黄
    const paidCard = c4.buildPermissionCardModel({
      opType: 'paid_drafting',
      model: 'gpt-5.2',
      maxCalls: 3,
      amountCny: 0.45,
      aiReason: '规划复杂多模块方案',
    });
    assert.strictEqual(paidCard.risk.level, 'medium');
    assert.strictEqual(paidCard.risk.color, 'yellow');
    assert.ok(paidCard.facts.rows.some((r) => r.value.includes('¥0.45')));

    const mergeCard = c4.buildPermissionCardModel({
      type: 'candidate_gate_approval',
      files: ['index.html', 'ui/shell.css'],
      aiReason: '写入已通过测试和复核的页面改动',
    });
    assert.strictEqual(mergeCard.risk.level, 'medium');
    assert.strictEqual(mergeCard.facts.reversible, true);

    // 常规无敏感字段 → 低风险灰
    const lowCard = c4.buildPermissionCardModel({
      opType: 'other',
      aiReason: '确认继续下一阶段',
    });
    assert.strictEqual(lowCard.risk.level, 'low');
    assert.strictEqual(lowCard.risk.color, 'gray');
  });

  await runCase('C4-U2 群聊结构化事件转人话气泡（绝不作为命令解析源）', async () => {
    const bPlan = c4.summarizeEventToBubble({ type: 'plan_proposed', actorId: 'openai', role: '负责人', taskCount: 3 });
    assert.ok(bPlan.text.includes('3 个任务'));
    assert.strictEqual(bPlan.executableCommand, false);

    const bTestOk = c4.summarizeEventToBubble({ type: 'test_result', actorId: 'deepseek', role: '测试员', passed: true, passedCount: 14, totalCount: 14 });
    assert.strictEqual(bTestOk.tone, 'ok');
    assert.ok(bTestOk.text.includes('14/14'));

    const bRevFail = c4.summarizeEventToBubble({ type: 'review_result', actorId: 'zhipu', role: '复核员', passed: false, issueCount: 2, summary: '按钮对比度偏低' });
    assert.strictEqual(bRevFail.tone, 'warn');
    assert.ok(bRevFail.text.includes('2 处'));

    const bEsc = c4.summarizeEventToBubble({ type: 'escalation_approved', actorId: 'gemini', role: '写手', summary: '把主标题缩短到 8 个字以内' });
    assert.strictEqual(bEsc.tone, 'ok');
    assert.ok(bEsc.text.includes('会接着改'));
  });

  await runCase('C4-U3 角色身份卡两层结构（位子层 5 栏程序固定 + 这次的活 3 栏，与口吻卡分离）', async () => {
    const leaderCard = c4.buildRoleIdentityCard({
      memberId: 'openai',
      role: 'leader',
      spaceName: 'my-agent',
      currentTask: { title: '规划宣传页', acceptance: '含原站卖点与来源', styleNote: '极简暗色' },
    });
    assert.strictEqual(leaderCard.positionLayer.programFixed, true);
    assert.strictEqual(leaderCard.positionLayer.roleLabel, '项目经理');
    assert.ok(leaderCard.positionLayer.duty.length > 5);
    assert.ok(leaderCard.positionLayer.canSee.includes('不看代码修改过程'));
    // X26 文案：项目经理对项目文件仍是只读。
    assert.ok(leaderCard.positionLayer.canUse.includes('只读项目文件'));
    assert.ok(leaderCard.positionLayer.mustDeliver.includes('任务单'));
    assert.ok(leaderCard.positionLayer.outOfScope.includes('不直接改项目代码'));
    assert.strictEqual(leaderCard.taskLayer.scopeBlock, '规划宣传页');
    assert.ok(leaderCard.separateFromToneCardNote.includes('口吻'));

    const writerCard = c4.buildRoleIdentityCard({ memberId: 'gemini', role: 'writer' });
    assert.strictEqual(writerCard.positionLayer.roleLabel, '工程师');
    assert.ok(writerCard.positionLayer.outOfScope.includes('不从私聊绕过项目经理'));
  });
}

async function runElectronTests() {
  const { app, BrowserWindow } = require('electron');
  const tmpUserData = makeTempDir('c4-e2e-ud-');
  const tmpProject = makeTempDir('c4-e2e-proj-');
  fs.writeFileSync(path.join(tmpProject, 'README.md'), '# C4 Test Project\n');

  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;

  require('../main.js');
  await app.whenReady();

  const mainWin =
    BrowserWindow.getAllWindows()[0] ||
    (await new Promise((r) => app.once('browser-window-created', (_e, w) => r(w))));
  if (mainWin.webContents.isLoading()) {
    await new Promise((r) => mainWin.webContents.once('did-finish-load', r));
  }
  await new Promise((r) => setTimeout(r, 450));

  const services = global.__MY_AGENT_TEST_SERVICES__;
  const created = services.spacesManager.createSpace({ rawDir: tmpProject, name: 'C4验收项目' });
  assert.strictEqual(created.ok, true);
  await new Promise((r) => setTimeout(r, 300));

  await runCase('C4-E1 真窗口渲染权限卡：高风险红色防降级、点击「这是什么意思？」展开、零 XSS', async () => {
    const res = await mainWin.webContents.executeJavaScript(`(() => {
      const card = window.UiC4Cards.renderPermissionCard({
        opType: 'delete',
        deletedFiles: ['a.js','b.js','c.js','d.js','e.js','f.js','g.js','h.js','i.js','j.js','k.js','l.js'],
        aiReason: '整理目录 <img src=x onerror="window.__c4Xss=1">',
      });
      document.body.appendChild(card);
      const risk = card.dataset.c4Risk;
      const pillText = card.querySelector('.c4-risk-pill').textContent;
      const factsText = card.querySelector('.c4-facts-box').textContent;
      const explainBox = card.querySelector('[data-c4-explain]');
      const beforeOpen = explainBox.classList.contains('open');
      card.querySelector('.c4-explain-toggle').click();
      const afterOpen = explainBox.classList.contains('open');
      const explainText = explainBox.textContent;
      const xssFlag = Boolean(window.__c4Xss);
      card.remove();
      return { risk, pillText, factsText, beforeOpen, afterOpen, explainText, xssFlag };
    })()`);

    assert.strictEqual(res.risk, 'high');
    assert.strictEqual(res.pillText, '高风险');
    assert.ok(res.factsText.includes('12 个'));
    assert.strictEqual(res.beforeOpen, false);
    assert.strictEqual(res.afterOpen, true);
    assert.ok(res.explainText.includes('不删除任何文件'));
    assert.strictEqual(res.xssFlag, false, '不得触发 XSS');
  });

  await runCase('C4-E2 真窗口群聊人话气泡投影 + 点成员弹出 5 栏角色身份卡弹窗', async () => {
    const res = await mainWin.webContents.executeJavaScript(`(() => {
      window.V32Shell.enterMainGroup();
      window.UiLeaderInline.pushGroupEvent({
        type: 'test_result',
        actorId: 'deepseek',
        role: '测试员',
        passed: true,
        passedCount: 9,
        totalCount: 9,
      });
      const wrap = document.getElementById('v32-c4-bubbles');
      const bubbleText = wrap ? wrap.textContent : '';
      const trigger = wrap ? wrap.querySelector('.c4-member-trigger') : null;
      if (trigger) trigger.click();
      const modal = document.getElementById('c4-role-modal');
      const modalText = modal ? modal.textContent : '';
      window.UiC4Cards.closeRoleCardModal();
      const closed = !document.getElementById('c4-role-modal');
      return { hasWrap: !!wrap, bubbleText, hasModal: !!modal, modalText, closed };
    })()`);

    assert.strictEqual(res.hasWrap, true);
    assert.ok(res.bubbleText.includes('9/9'));
    assert.strictEqual(res.hasModal, true);
    assert.ok(res.modalText.includes('职责'));
    assert.ok(res.modalText.includes('能看到什么'));
    assert.ok(res.modalText.includes('能用什么工具'));
    assert.ok(res.modalText.includes('交出什么'));
    assert.ok(res.modalText.includes('不归你管'));
    assert.ok(res.modalText.includes('口吻'));
    assert.strictEqual(res.closed, true);
  });

  await runCase('C4-E3 项目内私聊成员显示「交给负责人」按钮、走结构化上报 IPC 并渲染上报回执气泡', async () => {
    const res = await mainWin.webContents.executeJavaScript(`(async () => {
      // 模拟就绪成员并切入项目内 Gemini 私聊
      providerStatus = ['deepseek','openai','kimi','gemini','doubao'].map((id) => ({
        id, label: id, keyEnv: 'X', hasKey: true, authKind: id === 'openai' ? 'cli' : 'key',
        availability: 'ready', error: null,
      }));
      if (typeof refreshProviders === 'function') refreshProviders();
      window.V32Shell.refresh();
      const dmRow = document.querySelector('[data-dm-member="gemini"]');
      if (dmRow) dmRow.click();
      const escBtn = document.getElementById('v32-escalate-btn');
      const btnVisible = escBtn ? escBtn.classList.contains('show') : false;

      // 输入要求并点击「交给负责人」
      const box = document.getElementById('box');
      box.value = '把首页标题改短一点，控制在 8 个字以内';
      const escRes = await window.V32Shell.triggerEscalateToLeader();
      const receiptEl = document.querySelector('#log .c4-receipt-bubble');
      const receiptText = receiptEl ? receiptEl.textContent : '';

      // 校验顶栏点成员名也能弹出角色身份卡
      const hdBtn = document.getElementById('v32-hd-member-card-btn');
      if (hdBtn) hdBtn.click();
      const hasCardFromHd = !!document.getElementById('c4-role-modal');
      window.UiC4Cards.closeRoleCardModal();

      // 校验闲聊空间调用上报 IPC 会被主进程拒绝
      const casualReject = await window.api.projectMemberEscalateToLeader({
        scope: { spaceId: 'casual', selectionRevision: 1, channel: 'single' },
        memberId: 'gemini',
        userWords: '测试越权',
      });
      return { btnVisible, escRes, hasReceipt: !!receiptEl, receiptText, hasCardFromHd, casualReject };
    })()`);

    assert.strictEqual(res.btnVisible, true, '项目私聊成员时应显示「交给负责人」按钮');
    assert.strictEqual(res.escRes && res.escRes.ok, true, '结构化上报 IPC 应成功');
    assert.strictEqual(res.escRes.reported, false, 'S7F P1-1：A1 未接入时不得谎报 reported: true');
    assert.strictEqual(res.escRes.queued, true, 'S7F P1-1：应诚实标记 queued: true');
    assert.strictEqual(res.escRes.status, 'queued_for_leader');
    assert.strictEqual(res.escRes.memberId, 'gemini');
    assert.strictEqual(res.hasReceipt, true, '应在私聊流渲染上报回执气泡');
    // X26 文案：保留原先断言的状态和用户操作。
    assert.ok(res.receiptText.includes('这条已记下，项目经理暂时还没收到'), '回执气泡应诚实告知先记下');
    assert.ok(res.receiptText.includes('把首页标题改短一点'));
    assert.strictEqual(res.hasCardFromHd, true, '点击顶栏成员名应弹出角色身份卡');
    assert.strictEqual(res.casualReject.ok, false, '非项目空间不得触发上报');
  });

  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(tmpProject, { recursive: true, force: true }); } catch (_) {}
}

async function main() {
  console.log('=== C4 测试：群聊气泡 + 权限卡讲人话 + 角色身份卡 + 私聊交给负责人 ===');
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
