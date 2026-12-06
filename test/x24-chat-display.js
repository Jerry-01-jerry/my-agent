'use strict';
require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const article = [
  '## 雨后的街道',
  '夜雨停时，沿街的铺子刚刚开门。檐下积水一滴滴落下，行人放慢脚步，让抱着纸箱的店员先过。',
  '面包店的玻璃起了一层雾，里面的人抬手画出窗外的屋檐。过一会儿，第一盘面包便端了出来。',
  '巷尾的修表师傅搬出一把椅子，坐在光亮处擦拭玻璃。来取表的人坐在旁边，也一起等天放晴。',
  '## 回到河边',
  '河岸没有了昨晚的喧哗。水流带走几片新叶，石阶上的脚印从深到浅，慢慢融成一色。',
  '卖花人把摊位往里移了一点，给撑伞的人留出空处。收伞的人走过时，顺手扶住摇晃的花桶。',
  '等最后一朵乌云散开，水面映出了整条街。我们沿着石阶回去，谁也没有催谁。',
  '全文完。',
].join('\n\n');
const thought = '先确定文章的场景与段落顺序，再从街道过渡到河边。';
const facts = '北京故宫始建于 1406 年，1420 年建成。';
const source = { title: '故宫博物院 · 历史简介', url: 'https://museum.example.org/about/history?collection=palace&lang=zh' };
const factualAnswer = `${facts}\n\n### 参考来源\n- [${source.title}](${source.url})`;
const linkExample = '请阅读 [项目说明](https://example.org/docs/guide(v2).html?mode=full&lang=zh) 后再开始。';

function makeModelStub(calls, id) {
  return async (messages, options) => {
    const prompt = messages.findLast(message => message.role === 'user')?.content || '';
    if (options.mode === 'route') return { ok: true, message: { content: '{"category":"daily"}' } };
    calls.push({ id, prompt, mode: options.mode });
    const social = prompt.trim() === '？';
    const factual = prompt.includes('故宫');
    const content = social ? '我在，怎么了？' : factual ? factualAnswer : prompt.includes('项目说明') ? linkExample : article;
    options.onReasoning?.(thought);
    await delay(prompt.includes('各写') ? 2500 : 1350);
    options.onDelta?.(content);
    await delay(250);
    return {
      ok: true, observedModel: options.model,
      message: { content }, meta: { sources: factual || social ? [source] : [] }, usage: { inputTokens: 14, outputTokens: 40 },
    };
  };
}

function windowChecks(win) {
  const js = sourceCode => win.webContents.executeJavaScript(sourceCode);
  const wait = async predicate => {
    for (const deadline = Date.now() + 10000; Date.now() < deadline;) {
      if (await js(predicate)) return;
      await delay(35);
    }
    assert.fail('等待超时 ' + predicate + '\n' + (await js('document.body.innerText.slice(-1500)')));
  };
  const send = (input, button, text) => js(`(() => {
    const box = document.querySelector(${JSON.stringify(input)});
    box.value = ${JSON.stringify(text)};
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector(${JSON.stringify(button)}).click();
  })()`);
  const capture = async name => {
    const dir = path.resolve(__dirname, '../docs/x24-assets');
    fs.mkdirSync(dir, { recursive: true });
    await win.webContents.capturePage();
    await delay(120);
    fs.writeFileSync(path.join(dir, name), (await win.webContents.capturePage()).toPNG());
  };
  const newest = selector => `[...document.querySelectorAll(${JSON.stringify(selector)})].at(-1)`;
  const finished = row => `${row}?.querySelector('.v32-markdown')?.innerText.includes('全文完。') && Boolean(${row}?.querySelector('.v32-reply-actions'))`;
  const verifyBody = async row => {
    const data = await js(`(() => {
      const b = ${row};
      const markdown = b.querySelector('.v32-markdown');
      const thought = b.querySelector('details.v32-think-box');
      return { text: markdown.innerText, clipped: markdown.scrollHeight > markdown.clientHeight + 1,
        closed: thought && !thought.open, label: thought?.querySelector('summary').textContent };
    })()`);
    assert.match(data.text, /雨后的街道[\s\S]*第一盘面包[\s\S]*回到河边[\s\S]*全文完。/);
    assert.equal(data.clipped, false);
    assert.equal(data.closed, true);
    assert.match(data.label, /^已思考 \d+ 秒$/);
  };
  const errors = [];
  win.webContents.on('console-message', ({ message }) => {
    if (/No handler registered|Uncaught/.test(message)) errors.push(message);
  });
  return { js, wait, send, capture, newest, finished, verifyBody, errors };
}

async function verifyMain(profile, check) {
  const { app, BrowserWindow } = require('electron');
  const project = path.join(profile, '雨后街道');
  fs.mkdirSync(project);
  global.__TEST_CONFIG_PATH__ = path.join(profile, 'config.json');
  global.__TEST_CHOOSE_FOLDER_HOOK__ = async () => ({ filePath: project });
  const providers = ['deepseek', 'kimi', 'openai'];
  global.__TEST_PROJECT_AVAIL_OVERRIDE__ = id => ({ available: providers.includes(id) });
  const calls = [];
  for (const id of providers) {
    const provider = require('../providers/' + id);
    provider.chat = provider.projectChat = makeModelStub(calls, id);
    if (id === 'openai') provider.getAvailability = provider.getCliAvailability = async () => ({ available: true, authKind: 'cli' });
  }
  require('../main');
  await app.whenReady();
  const win = BrowserWindow.getAllWindows()[0] ||
    await new Promise(resolve => app.once('browser-window-created', (_event, window) => resolve(window)));
  win.setContentSize(1320, 890);
  const { js, wait, send, capture, newest, finished, verifyBody, errors } = windowChecks(win);
  const sendChat = text => send('#box', '#send', text);
  await wait('Boolean(window.V32Shell && providerStatus.some(p => p.id === "openai" && p.availability === "ready"))');

  const single = newest('#log .single-thread.active .single-reply');
  await check('「全部 AI」GPT 私聊中「？」不联网也不带来源，事实题的来源收成标题列表', async () => {
    assert.equal(await js('localStorage.getItem("ma.ui.webSearch")'), null);
    assert.equal(await js('V32Shell.getWebSearchOn()'), true);
    await js('document.querySelector("#v32-all-ai-row [data-gai=openai]").click()');
    await wait('currentSpaceId === "casual" && selection === "openai"');
    await sendChat('？');
    await wait(`${single}?.querySelector('.v32-reply-actions') && ${single}.innerText.includes('我在，怎么了？')`);
    assert.equal(calls.at(-1).mode, 'chat');
    assert.equal(await js(`Boolean(${single}.querySelector('.v32-message-sources'))`), false);
    await capture('01-全部AI-GPT私聊-问号无来源.png');

    await sendChat('北京故宫何时始建、何时建成？');
    await wait(`Boolean(${single}?.querySelector('.v32-message-sources'))`);
    assert.equal(calls.at(-1).mode, 'web');
    assert.equal(await js(`${single}.querySelector('.v32-markdown').textContent.trim()`), facts);
    assert.equal(await js(`${single}.querySelector('.v32-message-sources').open`), false);
    assert.equal(await js(`${single}.querySelector('.v32-message-sources summary').textContent`), '来源 1');
    await capture('02-全部AI-GPT私聊-来源收起.png');
    await js(`${single}.querySelector('.v32-message-sources summary').click()`);
    assert.equal(await js(`${single}.querySelector('.v32-message-sources a').textContent`), source.title);
    assert.equal(await js(`${single}.querySelector('.v32-message-sources a').href`), source.url);
    assert.equal(await js(`${single}.innerText.includes(${JSON.stringify(source.url)})`), false);
    await capture('03-全部AI-GPT私聊-来源只显示标题.png');
    await js('document.querySelector("#v32-web-btn").click()');
  });

  const created = await js('window.api.spaceCreate({ name: "雨后街道", leaderProviderId: "deepseek" })');
  assert.ok(created.ok, JSON.stringify(created));
  await js(`window.api.spaceSelect({ spaceId: ${JSON.stringify(created.spaceId || created.space.spaceId)} })`);
  await wait('currentSpaceId !== "casual" && Boolean(document.querySelector("#v32-ch-roundtable"))');
  const admitted = await js('window.api.spaceAdmitMembers({ spaceId: currentSpaceId, memberIds: ["kimi"] })');
  assert.ok(admitted.ok, JSON.stringify(admitted));
  await js('V32Shell.enterMainGroup()');

  await check('项目主群正文完整，思考正文开始后收起，动作可悬停和键盘操作', async () => {
    const main = newest('#group-log .v32-leader-reply');
    await sendChat('请写一篇关于雨后街道的文章。');
    await wait(`Boolean(${main}?.querySelector('[data-thinking]'))`);
    await wait(finished(main));
    await verifyBody(main);
    const actions = `${main}.querySelector('.v32-reply-actions')`;
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 40, y: 50 });
    await wait(`getComputedStyle(${actions}).visibility === 'hidden'`);
    const bubblePoint = await js(`(() => {
      const rect = ${main}.querySelector('.v32-markdown').getBoundingClientRect();
      return { x: Math.round(rect.left + 10), y: Math.round(rect.top + 25) };
    })()`);
    win.webContents.sendInputEvent({ type: 'mouseMove', ...bubblePoint });
    await wait(`getComputedStyle(${actions}).visibility === 'visible'`);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 40, y: 50 });
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab', modifiers: ['shift'] });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab', modifiers: ['shift'] });
    await js(`${actions}.parentElement.focus()`);
    await wait(`getComputedStyle(${actions}).visibility === 'visible'`);
    assert.deepEqual(await js(`[...${actions}.children].map(button => button.textContent)`), ['复制', '重试']);
    await js(`${actions}.parentElement.blur()`);
    await wait(`getComputedStyle(${actions}).visibility === 'hidden'`);
    await js(`${main}.scrollIntoView({ block: 'nearest' })`);
    await capture('04-项目主群-长文和收起的思考.png');
    await js(`${main}.querySelector('.v32-think-box summary').click()`);
    assert.equal(await js(`${main}.querySelector('.v32-think-box').open`), true);
    assert.equal(await js(`${main}.querySelector('.v32-think-body').innerText`), thought);
  });

  await check('项目经理私聊与成员私聊完整展示，含嵌套括号的 Markdown 链接正常', async () => {
    await js('V32Shell.enterLeaderDm()');
    const leader = newest('#leader-log .v32-leader-reply');
    await sendChat('再写一篇关于雨后街道的文章。');
    await wait(finished(leader));
    await verifyBody(leader);
    await js('V32Shell.enterMainGroup(); selectSingleMember("kimi");');
    await sendChat('请发项目说明链接。');
    await wait(`Boolean(${single}?.querySelector('.v32-markdown a') && ${single}.querySelector('.v32-reply-actions'))`);
    assert.deepEqual(await js(`(() => {
      const a = ${single}.querySelector('.v32-markdown a');
      return [a.textContent, a.href, a.querySelector('code')];
    })()`), ['项目说明', 'https://example.org/docs/guide(v2).html?mode=full&lang=zh', null]);
    assert.equal(await js(`${single}.querySelector('.v32-think-box').open`), false);
    await capture('05-项目成员私聊-Markdown链接.png');
  });

  await check('圆桌两位成员实时思考，正文开始即收起思考，两篇文章完整显示', async () => {
    await js('document.querySelector("#v32-ch-roundtable").click()');
    await send('#v32-rt-input', '#v32-rt-send', '请各写一篇关于雨后街道的文章。');
    await wait(`[...document.querySelectorAll('#v32-rt-list [data-thinking]')].filter(box =>
      box.offsetHeight > 0 && box.firstElementChild.textContent === '思考中… 1 秒').length === 2`);
    await capture('06-圆桌-实时思考.png');
    await wait('document.querySelectorAll("#v32-rt-list details.v32-think-box").length === 2');
    assert.equal(await js('document.querySelectorAll("#v32-rt-list .v32-think-box[open]").length'), 0);
    await wait('document.querySelector("#v32-rt-list .v32-rt-status")?.textContent === "已结束"');
    for (let i = 0; i < 2; i++) {
      await verifyBody(`document.querySelectorAll('#v32-rt-list .v32-rt-bubble[data-reply-id]')[${i}]`);
    }
    await js('document.querySelector("#v32-rt-list .v32-rt-bubble[data-reply-id]").scrollIntoView({ block: "center" })');
    await capture('07a-圆桌-DeepSeek全文和收起的思考.png');
    await js('document.querySelector("#v32-rt-list .v32-rt-bubble[data-reply-id]:last-child").scrollIntoView({ block: "nearest" })');
    await capture('07-圆桌-长文和收起的思考.png');
    assert.deepEqual(errors, []);
  });
}

async function verifyChat(check) {
  const { app } = require('electron');
  const calls = [];
  const openai = require('../providers/openai');
  openai.getAvailability = openai.getCliAvailability = async () => ({ available: false, authKind: 'cli', error: 'CLI_NOT_FOUND' });
  const provider = require('../providers/deepseek');
  provider.chat = provider.projectChat = makeModelStub(calls, 'deepseek');
  const entry = require('../apps/chat/main').bootElectronApp();
  await app.whenReady();
  const win = entry.getWindow();
  win.setContentSize(1280, 860);
  const { js, wait, send, capture, newest, finished, verifyBody, errors } = windowChecks(win);
  const reply = newest('#msgCol .msg.assistant');
  await wait('Boolean(window.chatApi && document.querySelector("#msgInput"))');
  await check('独立聊天 App 同步长文、思考、来源，重试替换原回复', async () => {
    await send('#msgInput', '#btnSend', '请写一篇关于雨后街道的文章。');
    await wait('Boolean(document.querySelector("#streamingBody [data-thinking]"))');
    await wait(finished(reply));
    await verifyBody(reply);
    await js(`${reply}.scrollIntoView({ block: 'nearest' })`);
    await capture('08-独立聊天App-长文和收起的思考.png');

    await send('#msgInput', '#btnSend', '请核实故宫的建成年份。');
    await wait(`Boolean(${reply}?.querySelector('.v32-message-sources'))`);
    assert.equal(await js(`${reply}.querySelector('.v32-message-sources').open`), false);
    const before = entry.getService().listConversations()[0];
    const original = entry.getService().getConversation(before.id).messages[3];
    await js(`${reply}.querySelector('button[title=重试]').click()`);
    await wait('Boolean(document.querySelector("#streamingBody [data-thinking]"))');
    await wait(`Boolean(${reply}?.querySelector('.v32-message-sources'))`);
    const after = entry.getService().getConversation(before.id);
    assert.equal(after.messages.length, 4);
    assert.equal(after.messages[3].id, original.id);
    assert.equal(after.messages[3].reasoning, thought);
    assert.equal(calls.length, 3);
    assert.deepEqual(errors, []);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 40, y: 120 });
    await capture('09-独立聊天App-事实来源.png');
  });
}

async function run(mode) {
  const { app } = require('electron');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x24-'));
  app.setPath('userData', profile);
  process.env.MY_AGENT_TEST_MODE = '1';
  process.env.MY_AGENT_SECRETS_PATH = path.join(profile, 'test-secrets.json');
  process.env.DEEPSEEK_API_KEY = 'x24-offline';
  process.env.MOONSHOT_API_KEY = 'x24-offline';
  let passed = 0;
  const total = mode === 'main' ? 4 : 1;
  const check = async (name, test) => {
    await test();
    passed++;
    console.log('  PASS  ' + name);
  };
  try {
    if (mode === 'main') await verifyMain(profile, check);
    else await verifyChat(check);
  } finally {
    console.log(`${passed} passed, ${total - passed} failed`);
    process.once('exit', () => fs.rmSync(profile, { recursive: true, force: true }));
  }
}

if (require.main === module || process.versions.electron) {
  if (process.versions.electron) {
    run(process.argv[2]).then(() => require('electron').app.exit(0), error => {
      console.error(error.stack || error);
      require('electron').app.exit(1);
    });
  } else {
    for (const mode of ['main', 'chat']) {
      const result = spawnSync(require('electron'), [__filename, mode], { stdio: 'inherit', timeout: 45000 });
      if (result.error) console.error(result.error);
      if (result.signal) console.error(`Electron ${mode} 收到 ${result.signal}`);
      if (result.status !== 0) process.exitCode = result.status ?? 1;
    }
    if (!process.exitCode) console.log('5 passed, 0 failed (X24 真窗口)');
  }
}
