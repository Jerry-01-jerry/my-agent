'use strict';
require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const onboarding = require('../ui/onboarding');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) { handlers.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
    async invoke(channel, ...args) {
      if (!handlers.has(channel)) throw new Error(`No handler for ${channel}`);
      return handlers.get(channel)({}, ...args);
    },
  };
}

function makeFakeElement(tag, attrs = {}) {
  const classes = new Set((attrs.className || '').split(/\s+/).filter(Boolean));
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id: attrs.id || '',
    dataset: { ...(attrs.dataset || {}) },
    style: {},
    value: attrs.value || '',
    textContent: attrs.textContent || '',
    innerHTML: '',
    disabled: false,
    offsetWidth: 120,
    parentNode: { removeChild() {} },
    children: [],
    classList: {
      add(...names) { names.forEach((n) => classes.add(n)); },
      remove(...names) { names.forEach((n) => classes.delete(n)); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) { classes.delete(name); return false; }
          classes.add(name); return true;
        }
        if (force) classes.add(name); else classes.delete(name);
        return Boolean(force);
      },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      const fns = listeners.get('click') || [];
      for (const fn of fns) fn({ target: el, preventDefault() {} });
    },
    appendChild(child) { el.children.push(child); return child; },
    remove() { el.removed = true; },
  };
  return el;
}

function runOnboardingScriptInVm(search) {
  const jsCode = fs.readFileSync(path.join(ROOT, 'ui', 'onboarding', 'onboarding.js'), 'utf8');
  const byId = new Map();
  const reg = (id, tag = 'div', attrs = {}) => {
    const el = makeFakeElement(tag, { ...attrs, id });
    byId.set(id, el);
    return el;
  };

  reg('intro');
  reg('glow');
  reg('hero');
  reg('line');
  reg('brand');
  reg('intro-skip', 'button');
  reg('stage');
  reg('right-pane');
  reg('preview-card');
  reg('howto-demo');
  reg('howto-channel');
  reg('vendor-tabs');
  reg('key-label');
  reg('key-input', 'input');
  reg('key-masked');
  reg('btn-chatgpt-login', 'button');
  reg('guide-box');
  reg('key-status');
  reg('btn-save-key', 'button');
  reg('btn-toggle-guide', 'button');
  reg('member-grid');
  reg('cross-vendor-badge');
  reg('project-name', 'input', { value: '测试项目' });
  reg('project-prompt', 'input', { value: '' });
  reg('folder-path');
  reg('btn-pick-folder', 'button');
  reg('btn-clear-folder', 'button');
  reg('sum-keys');
  reg('sum-leader');
  reg('sum-members');
  reg('sum-tier');
  reg('sum-project');
  reg('btn-skip-all', 'button');
  reg('btn-enter-app', 'button');
  reg('dots', 'div', { className: 'dots hidden' });

  const steps = [0, 1, 2, 3, 4, 5].map((n) => makeFakeElement('section', {
    className: n === 0 ? 'step on' : 'step',
    dataset: { step: String(n) },
  }));
  const dots = [0, 1, 2, 3].map((n) => makeFakeElement('i', { className: n === 0 ? 'on' : '' }));
  const goButtons = [1, 2, 3, 4, 5, 3, 4].map((target) => makeFakeElement('button', { dataset: { go: String(target) } }));
  const howtoItems = [0, 1, 2].map((n) => makeFakeElement('div', {
    className: n === 0 ? 'item howto-item sel' : 'item howto-item',
    dataset: { scene: String(n) },
  }));
  const howtoTabs = [0, 1, 2].map((n) => makeFakeElement('button', {
    className: n === 0 ? 'htab on' : 'htab',
    dataset: { scene: String(n) },
  }));
  const howtoScenes = [0, 1, 2].map((n) => makeFakeElement('div', {
    className: n === 0 ? 'howto-scene on' : 'howto-scene',
    dataset: { scene: String(n) },
  }));
  const tierCards = ['best', 'balanced', 'budget'].map((t) => makeFakeElement('div', {
    className: t === 'balanced' ? 'tcard sel' : 'tcard',
    dataset: { tier: t },
  }));

  const selectors = {
    '.step': steps,
    '#dots i': dots,
    '[data-go]': goButtons,
    '#howto-list .howto-item': howtoItems,
    '#howto-tabs .htab': howtoTabs,
    '#howto-demo .howto-scene': howtoScenes,
    '#tier-row .tcard': tierCards,
  };

  const timers = [];
  const doc = {
    getElementById(id) { return byId.get(id) || null; },
    querySelector(sel) {
      if (sel === '.wrap') return makeFakeElement('div');
      const list = selectors[sel];
      return list ? list[0] : null;
    },
    querySelectorAll(sel) { return selectors[sel] || []; },
    createElement(tag) { return makeFakeElement(tag); },
    addEventListener() {},
  };

  const win = {
    location: { search: search || '' },
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    dispatchEvent() {},
    UiLogos: { LOGOS: {} },
  };
  win.parent = win;

  const sandbox = {
    window: win,
    document: doc,
    URLSearchParams,
    CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; },
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    localStorage: { setItem() {}, getItem() { return null; } },
    console,
  };

  vm.runInNewContext(jsCode, sandbox, { filename: 'ui/onboarding/onboarding.js' });
  return { byId, steps, dots, goButtons, howtoItems, howtoTabs, howtoScenes, timers };
}

async function runTests() {
  const tests = [];
  function test(name, fn) { tests.push({ name, fn }); }

  test('1. 全新安装（清空引导已看标记的临时目录）触发首次引导且不污染真实用户目录', async () => {
    const tmp = makeTempDir('d3-fresh-install-');
    try {
      const freshPath = path.join(tmp, 'ui-onboarding.json');
      assert.strictEqual(fs.existsSync(freshPath), false, '临时目录初始无状态文件');
      assert.strictEqual(onboarding.shouldShowOnboarding({ statePath: freshPath }), true, '全新安装应展示引导页');

      const store = onboarding.createOnboardingStore({ statePath: freshPath, appVersion: '1.0.0' });
      const ipc = makeMockIpcMain();
      onboarding.register(ipc, { store });

      const init = await ipc.invoke('onboarding:get-state');
      assert.strictEqual(init.ok, true);
      assert.strictEqual(init.shouldShow, true);
      assert.strictEqual(init.state.completed, false);
      assert.strictEqual(init.state.leader, 'deepseek', '内部字段 leader 保持兼容');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('2. 引导页新增第 4 步「怎么提需求」及 3 个场景与 4 个设置进度点', () => {
    const html = fs.readFileSync(onboarding.getOnboardingHtmlPath(), 'utf8');
    assert.ok(html.includes('data-step="4" id="step-how-to-ask"'), '存在 Step 4 怎么提需求节点');
    assert.ok(html.includes('<h1>怎么提需求</h1>'), '标题为「怎么提需求」');
    assert.ok(html.includes('第 4 / 4 步'), '步骤标为第 4 / 4 步');
    assert.ok(html.includes('在主群说要什么'), '包含主群提需求说明');
    assert.ok(html.includes('想单独改某一块，私聊对应成员'), '包含私聊单独改说明');
    assert.ok(html.includes('转告项目经理'), '包含私聊成员转告项目经理说明');
    assert.ok(html.includes('@ 谁就是点名谁回'), '包含 @ 点名说明');
    assert.ok(html.includes('id="howto-demo"'), '包含右侧动画示意卡片');
    assert.strictEqual((html.match(/class="howto-scene/g) || []).length, 3, '包含 3 个动画场景');
    assert.strictEqual((html.match(/data-step="[0-5]"/g) || []).length, 6, '共有 6 个步骤面板（0..5）');
    const dotsMatch = html.match(/<div class="dots[^"]*" id="dots"[^>]*>([\s\S]*?)<\/div>/);
    assert.ok(dotsMatch, '存在底部步骤点容器');
    assert.strictEqual((dotsMatch[1].match(/<i\b/g) || []).length, 4, '底部进度点与第 1–4 / 4 步对齐（4 个点）');
  });

  test('3. 引导页角色显示名全量改用新名，无旧名残留，零 CDN 依赖', () => {
    const html = fs.readFileSync(onboarding.getOnboardingHtmlPath(), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'ui', 'onboarding', 'onboarding.js'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'ui', 'onboarding', 'onboarding.css'), 'utf8');
    const combined = html + '\n' + js;

    for (const role of ['项目经理', '工程师', '测试工程师', '评审专家']) {
      assert.ok(combined.includes(role), `引导页包含新角色名「${role}」`);
    }
    for (const oldRole of ['负责人', '写手', '测试员', '复核员', '审查员']) {
      assert.ok(!combined.includes(oldRole), `引导页不应残留旧角色名「${oldRole}」`);
    }
    assert.ok(css.includes('.howto-demo') && css.includes('@keyframes howtoFadeUp') && css.includes('@keyframes relayFlow'), '包含怎么提需求动画样式');
    assert.ok(css.includes('prefers-reduced-motion: reduce'), '支持减弱动态效果降级');
    assert.ok(!/https?:\/\/[^\s"']*cdn/i.test(combined + css), '保持零 CDN 依赖');
  });

  test('4. 引导页前端交互：可从 Step 0 走到 Step 4「怎么提需求」并切换 3 个动画场景，再进入 Step 5', () => {
    const ctx = runOnboardingScriptInVm('?skipIntro=1');
    assert.strictEqual(ctx.steps[0].classList.contains('on'), true, '初始在 Step 0');

    // 依次点击 data-go=1,2,3,4
    ctx.goButtons[0].click(); // -> 1
    ctx.goButtons[1].click(); // -> 2
    ctx.goButtons[2].click(); // -> 3
    ctx.goButtons[3].click(); // -> 4

    assert.strictEqual(ctx.steps[4].classList.contains('on'), true, '切换到 Step 4');
    assert.strictEqual(ctx.dots[3].classList.contains('on'), true, '第 4 个进度点亮起（对应第 4 / 4 步）');
    assert.strictEqual(ctx.byId.get('dots').classList.contains('hidden'), false, 'Step 4 显示进度点');
    assert.strictEqual(ctx.byId.get('right-pane').classList.contains('howto-mode'), true, '右侧切入动画模式');
    assert.strictEqual(ctx.byId.get('howto-demo').classList.contains('on'), true, '动画演示卡片显示');
    assert.strictEqual(ctx.byId.get('preview-card').classList.contains('on'), false, 'Step 4 隐藏旧预览卡');
    assert.strictEqual(ctx.byId.get('howto-channel').textContent, '# 主群');
    assert.strictEqual(ctx.howtoScenes[0].classList.contains('playing'), true, '场景 0 播放动画');

    // 点击场景 1（私聊单独改）
    ctx.howtoItems[1].click();
    assert.strictEqual(ctx.howtoItems[1].classList.contains('sel'), true);
    assert.strictEqual(ctx.howtoScenes[1].classList.contains('on'), true);
    assert.strictEqual(ctx.howtoScenes[1].classList.contains('playing'), true);
    assert.strictEqual(ctx.byId.get('howto-channel').textContent, '私聊 · 工程师');

    // 点击场景 2（@ 点名）
    ctx.howtoTabs[2].click();
    assert.strictEqual(ctx.howtoItems[2].classList.contains('sel'), true);
    assert.strictEqual(ctx.howtoScenes[2].classList.contains('on'), true);
    assert.strictEqual(ctx.byId.get('howto-channel').textContent, '# 主群');

    // 继续到 Step 5 完成页
    ctx.goButtons[4].click(); // -> 5
    assert.strictEqual(ctx.steps[5].classList.contains('on'), true, '可进入 Step 5 完成页');
    assert.strictEqual(ctx.byId.get('howto-demo').classList.contains('on'), false, '离开 Step 4 关闭动画卡');
    assert.strictEqual(ctx.byId.get('sum-project').textContent, '测试项目');
  });

  test('5. 支持直达 URL 参数（?step=4&scene=1&skipIntro=1）供全新安装核验与截图', () => {
    const ctx = runOnboardingScriptInVm('?step=4&scene=1&skipIntro=1');
    assert.strictEqual(ctx.steps[4].classList.contains('on'), true);
    assert.strictEqual(ctx.howtoScenes[1].classList.contains('on'), true);
    assert.strictEqual(ctx.byId.get('howto-channel').textContent, '私聊 · 工程师');
  });

  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${t.name}`);
      console.error(err && err.stack ? err.stack : err);
      failed++;
    }
  }
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  runTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { runTests };
