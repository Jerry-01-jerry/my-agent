'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const demand = '帮我做一份面向团队的 2 页项目介绍 PPT。';
const question = '这份介绍要用哪种风格？';
const mergeLine = '检查通过，可以把改动合进项目。';
const readiness = 'Boolean(window.V32Shell && providerStatus.some(p => p.id === "deepseek" && p.availability === "ready"))';

function runBothLaunches() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x18-')));
  const electron = require('electron');
  let passed = 0;
  let failed = 0;
  try {
    for (const phase of ['initial', 'restart']) {
      const result = spawnSync(electron, [__filename], {
        env: { ...process.env, X18_TEMP_ROOT: root, X18_PHASE: phase },
        stdio: 'inherit',
        timeout: 55000,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, phase + ' 真窗口验收失败');
      passed++;
    }
  } catch (error) {
    failed++;
    console.error(error.stack);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = Number(failed > 0);
  }
}

async function runElectron() {
  const { app, BrowserWindow } = require('electron');
  const root = process.env.X18_TEMP_ROOT;
  assert.ok(root && root.startsWith(fs.realpathSync(os.tmpdir()) + path.sep));
  const phase = process.env.X18_PHASE;
  const verifyCopy = process.env.X26_SCREENSHOTS === '1';
  assert.ok(['initial', 'restart'].includes(phase));
  const profile = path.join(root, 'user-data');
  const folder = path.join(root, '项目介绍');
  const output = process.env.X18_SHOT_DIR || path.resolve(__dirname, '../docs/x18-assets');
  for (const dir of [profile, folder, output]) fs.mkdirSync(dir, { recursive: true });
  app.setPath('userData', profile);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(profile, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x18-offline-stub';
  process.env.DOUBAO_API_KEY = 'x18-offline-stub';
  if (phase === 'initial') {
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
      defaultMode: 'independent', tier: 'balanced', ...(verifyCopy ? { outroEnabled: false } : {}),
    }));
  }
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ cancelled: false, filePath: folder });
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: ['deepseek', 'doubao'].includes(id) });
  global.__TEST_CONFIRM_DIALOG_HOOK__ = ({ title }) => {
    // X26 文案：原生合并确认保留，标题改为用户操作。
    assert.match(title, /^确认合并改动/);
    return true;
  };

  const reply = (model, content, extra = {}) => ({
    ok: true, observedModel: model, message: { content, ...extra },
    usage: { inputTokens: 110, outputTokens: 35 },
  });
  let drafts = 0;
  let writerTurns = 0;
  let requestsClarification = true;
  const ds = require('../providers/deepseek');
  ds.chat = ds.projectChat = async (messages, options) => {
    if (verifyCopy && messages.some(message => message.content === '测试一条报错')) {
      return { ok: false, error: 'OVERLOADED', status: 503, detail: 'UPSTREAM_TEST_ERROR' };
    }
    if (options.leaderMode) {
      drafts++;
      await delay(170);
      options.onReasoning?.('我会先确认风格，再安排工程师制作两页介绍。');
      const prompt = messages.map(message => message.content).join('\n');
      if (requestsClarification && !prompt.includes('同一需求已澄清')) {
        return reply(options.model, JSON.stringify({
          clarification: { questions: [
            { id: 'style', prompt: question, options: [
              { id: 'simple', label: '简洁清晰', recommended: true }, { id: 'visual', label: '侧重图片' },
            ] },
            { id: 'accent', prompt: '重点介绍什么？', options: [
              { id: 'goals', label: '项目目标', recommended: true }, { id: 'results', label: '已经取得的成果' },
            ] },
          ] },
        }));
      }
      if (requestsClarification) assert.match(prompt, /简洁清晰.*项目目标/s);
      return reply(options.model, JSON.stringify({
        goal: '制作 2 页项目介绍 PPT',
        statusSummary: '项目目标与交付节奏已明确。',
        acceptance: [{ id: 'A1', text: '输出 2 页 project-intro.pptx' }],
        testCommand: 'node --test verify-ppt.test.js',
        roundPlan: { title: '制作项目介绍', tasks: [{
          id: 'T1', title: '制作两页项目介绍', providerId: 'deepseek', model: 'deepseek-v4-flash',
          strength: 'default', selectionReason: '可用内置工程师', capability: 'projectWrite',
          writeScope: ['project-intro.pptx'], acceptanceIds: ['A1'],
          instruction: '用 create_pptx 生成两页 project-intro.pptx',
        }] },
      }));
    }
    if (!options.tools?.length) {
      await delay(80);
      const text = options.fastChat || messages.some(message => /项目经理|最近对话/.test(message.content))
        ? (verifyCopy ? '**收到，我可以先确认**介绍的风格和重点。' : '收到，我可以先确认介绍的风格和重点。')
        : 'DeepSeek 的独立意见。';
      options.onDelta?.(text);
      return reply(options.model, text);
    }
    writerTurns++;
    if (writerTurns === 1) return reply(options.model, '', {
      tool_calls: [{ id: 'create-ppt', type: 'function', function: {
        name: 'create_pptx', arguments: JSON.stringify({ path: 'project-intro.pptx', title: '项目介绍', slides: [
          { title: '项目目标', bullets: ['统一协作流程', '减少交付等待'] },
          { title: '交付节奏', bullets: ['确认需求', '制作和复核'] },
        ] }),
      } }],
    });
    return reply(options.model, '两页项目介绍已生成。');
  };
  const doubao = require('../providers/doubao');
  doubao.chat = doubao.projectChat = async (messages, options) => {
    if (/审查整个功能/.test(messages[0].content)) {
      return reply(options.model, JSON.stringify({ findings: [], checked: ['A1'] }));
    }
    if (messages.some(message => /分别谈谈/.test(message.content))) return reply(options.model, '豆包的独立意见。');
    return reply(options.model, JSON.stringify({ verdict: 'approve', findings: [], reason: '页数正确，内容清楚。' }));
  };
  require('../main');
  const manager = global.__MY_AGENT_TEST_SERVICES__.spacesManager;

  await app.whenReady();
  const win = BrowserWindow.getAllWindows()[0] ||
    await new Promise(resolve => app.once('browser-window-created', (_event, created) => resolve(created)));
  if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.setContentSize(1280, 800);

  const ipcErrors = [];
  win.webContents.on('console-message', details => {
    if (/No handler registered|Uncaught/.test(details.message)) ipcErrors.push(details.message);
  });
  const js = source => win.webContents.executeJavaScript(source);
  const textInLog = text => `document.querySelector('#group-log').innerText.includes(${JSON.stringify(text)})`;
  async function waitFor(source) {
    for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
      if (await js(source)) return;
      await delay(40);
    }
    assert.fail('等待超时 ' + source + '\n' + await js('document.querySelector("#main-pane").innerText.slice(-2200)'));
  }
  async function screenshot(name, center) {
    if (verifyCopy && /^(02|05|06)-/.test(name)) return;
    if (center) await js(`document.querySelector(${JSON.stringify(center)})?.scrollIntoView({ block: 'center' })`);
    else await js('window.__scrollChatToBottom?.(document.querySelector("#group-log"), true)');
    await delay(220);
    fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG());
  }
  const click = label => js(`(() => {
    const button = [...document.querySelectorAll('#group-log button')].find(el =>
      el.textContent === ${JSON.stringify(label)} && !el.disabled);
    if (!button) throw Error('未找到可点的按钮');
    button.click();
  })()`);
  async function type(text) {
    await waitFor('!groupActiveRun && !groupActionBusy && !window.UiLeaderInline.getSummary().running');
    await js(`(() => {
      const box = document.querySelector('#box');
      box.value = ${JSON.stringify(text)};
      box.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('!document.querySelector("#send").disabled');
    await js('document.querySelector("#send").click()');
  }
  const clarify = '#group-log [data-clarification]';
  const work = '#group-log [data-work-approval]';
  const merge = '#group-log .v32-compact-merge';
  const checks = [];
  const check = (name, fn) => checks.push({ name, fn });

  if (phase === 'initial') {
    check('主群自动协作，澄清只在消息流出现一份', async () => {
      await waitFor(readiness);
      await js('document.querySelector("[aria-label=新建项目]").click()');
      await waitFor('document.querySelector("#v32-new-project-leader")?.open');
      await js('document.querySelector("#v32-new-project-leader button[value=continue]").click()');
      await waitFor('currentSpaceId !== "casual" && selection === "group" && window.UiLeaderInline.getSummary().state?.spaceId === currentSpaceId');
      assert.equal(await js('currentSpaceMeta().collaborationMode.mode'), 'auto');
      assert.equal(await js('getComputedStyle(document.querySelector("#v32-mode-btn")).display'), 'none');
      assert.equal(await js('Boolean(document.querySelector("#member-mode-select"))'), false);
      assert.equal(await js('document.querySelector("#member-collab-panel").parentElement.id'), 'group-log');
      await type(demand);
      await waitFor(textInLog('收到，我可以先确认'));
      if (verifyCopy) {
        await waitFor('document.querySelector("#v32-dm-leader small")?.textContent.includes("收到，我可以先确认")');
        assert.doesNotMatch(await js('document.querySelector("#v32-dm-leader small").textContent'), /\*\*/);
      }
      await screenshot('01-主群提出需求.png');
      await type('开始吧');
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(clarify)})) && !window.UiLeaderInline.getSummary().running`);
      assert.equal(drafts, 1);
      assert.equal(await js(`document.querySelectorAll(${JSON.stringify(clarify)}).length`), 1);
      assert.equal(await js('Boolean(document.querySelector("main #member-clarification-card"))'), false);
      assert.equal(await js(`document.querySelectorAll(${JSON.stringify(clarify + ' .v32-chip')}).length`), 4);
      assert.equal(await js(textInLog('老板：')), false);
      const stale = await js(`window.api.leaderAnswerClarification({
        scope: { ...currentScope('group'), channel: 'leader' }, skip: true,
        requirementId: window.UiLeaderInline.getSummary().state.project.pendingClarification.requirementId,
      })`);
      assert.equal(stale.error, 'STALE_CONTEXT');
      assert.doesNotMatch(stale.detail, /清空重建|STALE_CONTEXT/);
      await screenshot('02-开工前问题仅一条.png', clarify);
    });
    check('点击按推荐继续立即进入原计划', async () => {
      await click('按推荐继续');
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(work)})) && !window.UiLeaderInline.getSummary().running`);
      assert.equal(drafts, 2);
      assert.ok(await js(textInLog('DeepSeek')));
      await screenshot('03-按推荐继续后的计划卡.png', work);
    });
    check('工程师有独立角色，合并确认一句话', async () => {
      await js(`document.querySelector(${JSON.stringify(work + ' button.pri')}).click()`);
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(merge)}))`);
      assert.equal(await js(`document.querySelector(${JSON.stringify(merge + ' details')}).open`), false);
      assert.equal(await js(`document.querySelector(${JSON.stringify(merge)}).innerText.includes('这次会改什么')`), false);
      assert.ok(await js(textInLog(mergeLine)));
      assert.equal(await js(`[...document.querySelectorAll('[data-work-message]')].find(x => x.textContent.includes('收到，我来做')).querySelector('.v32-tag').textContent`), '工程师');
      await screenshot('04-开工后合并确认.png', merge);
      await click('批准合并');
      await waitFor('window.UiLeaderInline.getSummary().state?.project?.lastRun?.status === "completed"');
      assert.ok(fs.existsSync(path.join(folder, 'project-intro.pptx')));
      await screenshot('05-合并完成.png');
    });
    check('项目历史受保护，多人点名各回复一次', async () => {
      const rejected = await js(`window.api.sessionReset({ scope: currentScope('group'), channel: 'group' })`);
      assert.equal(rejected.error, 'PROJECT_HISTORY_PROTECTED');
      await type('请 @DeepSeek @豆包 分别谈谈');
      await waitFor(textInLog('豆包的独立意见。'));
      const group = await js("window.api.groupGetState(currentScope('group'))");
      assert.deepEqual(group.messages.filter(row => row.kind === 'reply').map(row => row.authorId).sort(), ['deepseek', 'doubao']);
    });
    if (verifyCopy) {
      check('X26 文案在设置、引导和报错里可见', async () => {
        await js('V32Shell.openSettingsModal("notify")');
        const getFrame = page => win.webContents.mainFrame.frames.find(frame => frame.url.includes(`/ui/${page}/index.html`));
        for (let i = 0; i < 50 && !getFrame('settings'); i++) await delay(50);
        await waitFor('document.querySelector(".v32-settings-backdrop.open")?.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2))');
        const settings = getFrame('settings');
        assert.ok(settings);
        assert.match(await settings.executeJavaScript('document.body.innerText'), /代理网络提醒/);
        await screenshot('07-设置.png');
        await js('V32Shell.closeSettingsModal(); V32Shell.openOnboardingOverlay("full")');
        for (let i = 0; i < 50 && !getFrame('onboarding'); i++) await delay(50);
        const onboarding = getFrame('onboarding');
        assert.ok(onboarding);
        await onboarding.executeJavaScript('document.querySelector("#intro-skip")?.click()');
        for (let i = 0; i < 35 && await onboarding.executeJavaScript('Boolean(document.querySelector("#intro"))'); i++) await delay(50);
        assert.equal(await onboarding.executeJavaScript('Boolean(document.querySelector("#intro"))'), false);
        assert.match(await onboarding.executeJavaScript('document.body.innerText'), /项目经理会安排分工/);
        await screenshot('08-引导.png');
        await js('V32Shell.closeOnboardingOverlay(); selectSingleMember("deepseek")');
        await type('测试一条报错');
        await waitFor('document.querySelector("#log .single-thread.active .msg.err")?.textContent.includes("繁忙")');
        const error = await js('document.querySelector("#log .single-thread.active .msg.err").textContent');
        assert.match(error, /DeepSeek 繁忙，稍后再试/);
        assert.doesNotMatch(error, /503|UPSTREAM_TEST_ERROR|OVERLOADED/);
        await screenshot('09-报错.png', '#log .single-thread.active .msg.err');
        await js('V32Shell.enterMainGroup()');
      });
    }
    check('有待答选项时说开始吧等同按推荐继续', async () => {
      await type('再做一份两页 PPT，介绍今年的计划。');
      await waitFor(textInLog('再做一份两页 PPT'));
      await type('开始吧');
      await waitFor("Boolean(window.UiLeaderInline.getSummary().state?.project?.pendingClarification) && !window.UiLeaderInline.getSummary().running");
      const before = drafts;
      await type('开始吧！');
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(work)})) && !window.UiLeaderInline.getSummary().state?.project?.pendingClarification && !window.UiLeaderInline.getSummary().running`);
      assert.equal(drafts, before + 1);
    });
  } else {
    check('重启 App 后项目与点名聊天保留，已失效的卡不可点击', async () => {
      await waitFor(readiness);
      await waitFor(textInLog(demand));
      await waitFor(textInLog('豆包的独立意见。'));
      assert.ok(await js(textInLog(question)));
      assert.ok(await js(textInLog(mergeLine)));
      assert.ok(await js(textInLog('已过期')));
      assert.equal(await js(`(() => {
        const text = document.querySelector('#group-log').innerText;
        return text.indexOf(${JSON.stringify(demand)}) < text.indexOf('豆包的独立意见。');
      })()`), true);
      assert.equal(await js(`document.querySelectorAll(${JSON.stringify(work)}).length`), 0);
      assert.equal(await js(`[...document.querySelectorAll(${JSON.stringify(clarify + ' button')})].every(btn => btn.disabled)`), true);
      assert.equal(await js(textInLog('该会话已清空重建')), false);
      await screenshot('06-重启后记录保留.png', '#group-log .v32-expired-card');
    });
    check('没有待答选项时说开始吧直接出计划', async () => {
      requestsClarification = false;
      await type('帮我再做一份 2 页的 PPT。');
      await waitFor(textInLog('帮我再做一份 2 页'));
      await type('开始吧');
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(work)})) && !window.UiLeaderInline.getSummary().running`);
      assert.equal(drafts, 1);
    });
  }

  let passed = 0;
  let failed = 0;
  for (const { name, fn } of checks) {
    try {
      await fn();
      console.log('ok ' + name);
      passed++;
    } catch (error) {
      console.error('FAIL ' + name + '\n' + error.stack);
      failed++;
      break;
    }
  }
  if (ipcErrors.length) {
    console.error(ipcErrors);
    failed++;
  }
  await manager.flushAll();
  console.log(`${passed} passed, ${failed} failed`);
  app.exit(Number(failed > 0));
}

if (require.main === module || process.versions.electron) {
  if (process.versions.electron) runElectron().catch(error => {
    console.error(error.stack);
    console.log('0 passed, 1 failed');
    require('electron').app.exit(1);
  });
  else runBothLaunches();
}
