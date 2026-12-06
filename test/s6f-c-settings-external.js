'use strict';

// S6F-C：设置页外部软件区对齐 ipc/external.js 真实字段（toggleable / requiresConsent / consentMessage / needsConsent / consentAccepted）
// 支持直跑：`node test/s6f-c-settings-external.js` 与 `npx electron test/s6f-c-settings-external.js`
require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { createExternalSoftwareManager } = require('../ipc/external');

const SETTINGS_JS_PATH = path.join(__dirname, '..', 'ui', 'settings', 'settings.js');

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

async function flushAsync(ms = 40) {
  await new Promise((r) => setTimeout(r, ms));
}

// 极简可交互 Node DOM，用于在纯 Node 环境真实执行 ui/settings/settings.js 并触发点击链路
function createInteractiveMiniDom() {
  class MiniClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _toString() {
      return Array.from(this._set).join(' ');
    }
    add(...cls) { cls.forEach((c) => this._set.add(c)); }
    remove(...cls) { cls.forEach((c) => this._set.delete(c)); }
    contains(c) { return this._set.has(c); }
    toggle(c, force) {
      if (force === undefined) {
        if (this._set.has(c)) { this._set.delete(c); return false; }
        this._set.add(c); return true;
      }
      if (force) { this._set.add(c); return true; }
      this._set.delete(c); return false;
    }
  }

  class MiniElement {
    constructor(tagName, id = '') {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.id = id;
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this.style = {};
      this.attributes = {};
      this.classList = new MiniClassList(this);
      this._listeners = new Map();
      this._textContent = '';
      this._innerHTML = '';
      this.title = '';
      this.value = '';
      this.type = '';
      this.disabled = false;
      this.offsetTop = 0;
      this.offsetHeight = 32;
      this.offsetLeft = 0;
      this.offsetWidth = 60;
      this.scrollTop = 0;
      this.clientHeight = 600;
      this.scrollHeight = 800;
    }
    get className() { return this.classList._toString(); }
    set className(v) { this.classList._syncFromString(v); }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._innerHTML = '';
      this._textContent = String(v == null ? '' : v);
    }
    get innerHTML() { return this._innerHTML || this.textContent; }
    set innerHTML(v) {
      this.children = [];
      this._textContent = '';
      this._innerHTML = String(v == null ? '' : v);
      const idRe = /<([a-z0-9]+)[^>]*\bid="([^"]+)"/gi;
      let m;
      while ((m = idRe.exec(this._innerHTML)) !== null) {
        this.appendChild(new MiniElement(m[1], m[2]));
      }
    }
    setAttribute(k, v) { this.attributes[String(k)] = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      nodes.forEach((n) => {
        if (typeof n === 'string') this._textContent += n;
        else if (n) this.appendChild(n);
      });
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    click() {
      if (this.disabled) return;
      const list = this._listeners.get('click') || [];
      for (const fn of list) fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
    }
    focus() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 32 }; }
    matches(sel) {
      const s = String(sel || '').trim();
      if (!s) return false;
      if (s.startsWith('#')) return this.id === s.slice(1);
      const attrMatch = s.match(/^\[data-([a-z0-9-]+)="([^"]+)"\]$/i);
      if (attrMatch) {
        const camel = attrMatch[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return this.dataset[camel] === attrMatch[2];
      }
      if (s.startsWith('.')) {
        const classes = s.split('.').filter(Boolean);
        return classes.every((c) => this.classList.contains(c));
      }
      return this.tagName === s.toUpperCase();
    }
    querySelectorAll(selector) {
      const parts = String(selector || '').trim().split(/\s+/).filter(Boolean);
      const results = [];
      const walk = (node, ancestors) => {
        for (const ch of node.children) {
          const chain = ancestors.concat(ch);
          if (parts.length === 1) {
            if (ch.matches(parts[0])) results.push(ch);
          } else if (parts.length === 2) {
            if (ch.matches(parts[1]) && ancestors.some((a) => a.matches(parts[0]))) results.push(ch);
          }
          walk(ch, chain);
        }
      };
      walk(this, []);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const root = new MiniElement('body');
  const byId = new Map();
  function register(id, tag = 'div') {
    const el = new MiniElement(tag, id);
    byId.set(id, el);
    root.appendChild(el);
    return el;
  }

  [
    'sl', 'main', 'q', 'empty', 'chatgpt-group', 'providers-group',
    'custom-providers-group', 'mcp-group', 'external-group', 'mem-group',
    'excluded-chips', 'excluded-add', 'excluded-input', 'settings-path',
    'tierd', 'qd', 'pd', 'seg-tier', 'seg-mode', 'seg-rtr', 'seg-queue',
    'seg-err', 'seg-office-mode', 'seg-hud-dock', 'seg-proxy',
    'in-budget-round', 'in-budget-month', 'sel-default-leader',
    'btn-open-office', 'btn-replay-intro', 'btn-open-folder',
    'ext-confirm-modal', 'ext-modal-cancel', 'ext-modal-ok',
    'ext-modal-title', 'ext-modal-desc',
  ].forEach((id) => register(id, id.startsWith('btn-') || id.startsWith('ext-modal-') ? 'button' : 'div'));

  const document = {
    readyState: 'complete',
    activeElement: null,
    createElement(tag) { return new MiniElement(tag); },
    getElementById(id) { return byId.get(id) || null; },
    querySelector(sel) {
      if (sel.startsWith('#') && !sel.includes(' ')) return byId.get(sel.slice(1)) || null;
      return root.querySelector(sel);
    },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
    addEventListener() {},
  };

  return { document, byId };
}

async function mountSettingsJsInNode(settingsApi) {
  const { document } = createInteractiveMiniDom();
  const windowObj = {
    settingsApi,
    UiLogos: { LOGOS: {} },
    addEventListener() {},
    dispatchEvent() {},
  };
  windowObj.parent = windowObj;

  const sandbox = {
    window: windowObj,
    document,
    location: { hash: '' },
    requestAnimationFrame: (fn) => fn(),
    CSS: { escape: (s) => String(s) },
    CustomEvent: class CustomEvent { constructor(name, opts) { this.type = name; this.detail = opts && opts.detail; } },
    setTimeout,
    clearTimeout,
    console,
  };
  const code = fs.readFileSync(SETTINGS_JS_PATH, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: SETTINGS_JS_PATH });
  await flushAsync(50);
  return { document };
}

function makeSettingsApiWithExternalManager(manager, overrides = {}) {
  const toggleCalls = [];
  const api = {
    getSettings: async () => ({
      ok: true,
      settings: {
        tier: 'balanced',
        defaultMode: 'auto',
        roundtableMaxRounds: 2,
        messageWhileWorking: 'queue',
        consecutiveFailPause: 3,
        officeSceneMode: '3d',
        hudDock: 'right',
        proxyMode: 'system',
        budgetPerRoundCny: 3,
        budgetMonthlyCny: 50,
        defaultLeader: 'auto',
        memories: [],
        lockedExcludedPatterns: ['.env'],
        excludedPatterns: [],
      },
    }),
    updateSettings: async () => ({ ok: true }),
    onSettingsChanged: () => () => {},
    chatgptStatus: async () => ({ ok: true, signedIn: false }),
    keysList: async () => ({ ok: true, providers: [], customProviders: [] }),
    keysGuide: async () => ({ ok: true, guides: [] }),
    balanceGet: async () => ({ ok: true, items: [] }),
    mcpList: async () => ({ ok: true, servers: [] }),
    externalList: async () => manager.listItems(),
    externalDetect: async (opts) => manager.detectAll(opts || {}),
    externalToggle: async (payload) => {
      toggleCalls.push(JSON.parse(JSON.stringify(payload || {})));
      return manager.toggleSoftware(payload || {});
    },
    ...overrides,
  };
  return { api, toggleCalls };
}

async function runNodeTests() {
  await runCase('S6F-C-U1 真实 external:list 结构渲染外部软件区，点击 Codex 开关直接开启并持久化，不可接项保持禁用', async () => {
    const dir = makeTempDir('s6f-c-u1-');
    const settingsPath = path.join(dir, 'external-software.json');
    const manager = createExternalSoftwareManager({ settingsPath });
    const { api, toggleCalls } = makeSettingsApiWithExternalManager(manager);

    const { document } = await mountSettingsJsInNode(api);
    const extGrp = document.getElementById('external-group');

    const codexRow = extGrp.querySelector('[data-external-id="codex"]');
    const qoderRow = extGrp.querySelector('[data-external-id="qoder"]');
    const codebuddyRow = extGrp.querySelector('[data-external-id="codebuddy"]');
    const kiroRow = extGrp.querySelector('[data-external-id="kiro"]');
    const claudeRow = extGrp.querySelector('[data-external-id="claude-code"]');

    assert.ok(codexRow && qoderRow && codebuddyRow && kiroRow && claudeRow, '应渲染真实 catalog 外部软件行');
    assert.ok(codexRow.querySelector('.t').textContent.includes('Codex CLI'), '应优先显示真实 label 字段');
    assert.ok(codexRow.querySelector('.tag.ok'), 'supported 状态标签应使用 ok 样式');
    assert.ok(qoderRow.querySelector('.tag.warn'), 'caution 状态标签应使用 warn 样式');

    const codexTg = codexRow.querySelector('.tg');
    assert.strictEqual(codexTg.disabled, false, 'Codex toggleable:true 开关必须可点击');
    assert.strictEqual(codexTg.classList.contains('on'), false, 'Codex 默认关闭');
    assert.strictEqual(qoderRow.querySelector('.tg').disabled, false, 'Qoder toggleable:true 开关必须可点击');
    assert.strictEqual(codebuddyRow.querySelector('.tg').disabled, false, 'CodeBuddy toggleable:true 开关必须可点击');
    assert.strictEqual(kiroRow.querySelector('.tg').disabled, true, 'Kiro toggleable:false 开关必须禁用');
    assert.strictEqual(claudeRow.querySelector('.tg').disabled, true, 'Claude Code toggleable:false 开关必须禁用');

    // 点击禁用项不应触发任何 toggle 调用
    kiroRow.querySelector('.tg').click();
    await flushAsync(20);
    assert.strictEqual(toggleCalls.length, 0);

    // 点击 Codex 开启
    codexTg.click();
    await flushAsync(40);

    assert.strictEqual(toggleCalls.length, 1);
    assert.deepStrictEqual(toggleCalls[0], { id: 'codex', enabled: true });
    assert.strictEqual(document.getElementById('ext-confirm-modal').classList.contains('open'), false, 'Codex 无需弹确认卡');

    const codexRowAfter = extGrp.querySelector('[data-external-id="codex"]');
    assert.strictEqual(codexRowAfter.querySelector('.tg').classList.contains('on'), true, 'Codex 开启后开关应亮起');
    assert.strictEqual(manager.listItems().items.find((i) => i.id === 'codex').enabled, true);
    assert.ok(manager.listUnifiedExternalMembers().some((m) => m.id === 'codex'), '开启后应进入统一外部成员名单');

    // 再点一次关闭 Codex
    codexRowAfter.querySelector('.tg').click();
    await flushAsync(40);
    assert.strictEqual(extGrp.querySelector('[data-external-id="codex"]').querySelector('.tg').classList.contains('on'), false);
    assert.strictEqual(manager.listItems().items.find((i) => i.id === 'codex').enabled, false);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runCase('S6F-C-U2 真实 external:list 结构下点击 Qoder → 弹风险确认卡（真实 consentMessage）→ 确认发送 consentAccepted:true → 开启成功', async () => {
    const dir = makeTempDir('s6f-c-u2-');
    const settingsPath = path.join(dir, 'external-software.json');
    const manager = createExternalSoftwareManager({ settingsPath });
    const { api, toggleCalls } = makeSettingsApiWithExternalManager(manager);

    const { document } = await mountSettingsJsInNode(api);
    const extGrp = document.getElementById('external-group');
    const modal = document.getElementById('ext-confirm-modal');
    const modalTitle = document.getElementById('ext-modal-title');
    const modalDesc = document.getElementById('ext-modal-desc');

    const qoderCatalog = manager.listItems().items.find((i) => i.id === 'qoder');
    assert.strictEqual(qoderCatalog.toggleable, true);
    assert.strictEqual(qoderCatalog.requiresConsent, true);

    // 1) 点击 Qoder 开关 → 弹出确认卡且未开启
    extGrp.querySelector('[data-external-id="qoder"]').querySelector('.tg').click();
    await flushAsync(30);
    assert.strictEqual(modal.classList.contains('open'), true, '点击 Qoder 必须弹出确认卡');
    assert.ok(modalTitle.textContent.includes('Qoder CLI'), '弹窗标题应包含真实 label');
    assert.strictEqual(modalDesc.textContent, qoderCatalog.consentMessage, '弹窗正文应显示真实 consentMessage');
    assert.strictEqual(manager.listItems().items.find((i) => i.id === 'qoder').enabled, false, '确认前不可开启');

    // 2) 点击取消 → 关闭弹窗且 Qoder 仍为关闭
    document.getElementById('ext-modal-cancel').click();
    await flushAsync(20);
    assert.strictEqual(modal.classList.contains('open'), false);
    assert.strictEqual(toggleCalls.length, 0);
    assert.strictEqual(manager.listItems().items.find((i) => i.id === 'qoder').enabled, false);

    // 3) 再次点击 Qoder 弹卡 → 点击确认 → 发送 consentAccepted:true → 开启成功
    extGrp.querySelector('[data-external-id="qoder"]').querySelector('.tg').click();
    await flushAsync(20);
    assert.strictEqual(modal.classList.contains('open'), true);

    document.getElementById('ext-modal-ok').click();
    await flushAsync(40);
    assert.strictEqual(modal.classList.contains('open'), false, '确认后应关闭弹窗');
    assert.strictEqual(toggleCalls.length, 1);
    assert.deepStrictEqual(toggleCalls[0], { id: 'qoder', enabled: true, consentAccepted: true });

    const qoderAfter = manager.listItems().items.find((i) => i.id === 'qoder');
    assert.strictEqual(qoderAfter.enabled, true, 'Qoder 应已开启');
    assert.strictEqual(qoderAfter.consented, true, 'Qoder 应记录已同意');
    assert.strictEqual(
      extGrp.querySelector('[data-external-id="qoder"]').querySelector('.tg').classList.contains('on'),
      true,
      'DOM 开关应已亮起'
    );
    assert.ok(manager.listUnifiedExternalMembers().some((m) => m.id === 'qoder'), 'Qoder 开启后应进入外部成员名单');

    // 4) 关闭后再重新开启（已 consented:true），不再重复弹卡
    extGrp.querySelector('[data-external-id="qoder"]').querySelector('.tg').click();
    await flushAsync(40);
    assert.strictEqual(manager.listItems().items.find((i) => i.id === 'qoder').enabled, false);

    extGrp.querySelector('[data-external-id="qoder"]').querySelector('.tg').click();
    await flushAsync(40);
    assert.strictEqual(modal.classList.contains('open'), false, '已同意过的软件再次开启无需重复弹卡');
    assert.strictEqual(manager.listItems().items.find((i) => i.id === 'qoder').enabled, true);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runCase('S6F-C-U3 服务端返回 needsConsent:true 时捕获并弹卡，确认后以 consentAccepted:true 重发成功', async () => {
    const dir = makeTempDir('s6f-c-u3-');
    const settingsPath = path.join(dir, 'external-software.json');
    const manager = createExternalSoftwareManager({ settingsPath });
    let stripFirstList = true;
    const { api, toggleCalls } = makeSettingsApiWithExternalManager(manager, {
      externalList: async () => {
        const res = manager.listItems();
        if (!stripFirstList) return res;
        stripFirstList = false;
        // 故意去掉前端缓存的 requiresConsent，迫使 UI 直接发 externalToggle 并走服务端 needsConsent 兜底分支
        return {
          ...res,
          items: res.items.map((it) => (it.id === 'codebuddy' ? { ...it, requiresConsent: false } : it)),
        };
      },
    });

    const { document } = await mountSettingsJsInNode(api);
    const extGrp = document.getElementById('external-group');
    const modal = document.getElementById('ext-confirm-modal');
    const modalDesc = document.getElementById('ext-modal-desc');

    const cbRow = extGrp.querySelector('[data-external-id="codebuddy"]');
    assert.ok(cbRow);
    cbRow.querySelector('.tg').click();
    await flushAsync(40);

    // 第一次请求不带 consentAccepted，被真实 manager 拦截返回 needsConsent:true
    assert.strictEqual(toggleCalls.length, 1);
    assert.deepStrictEqual(toggleCalls[0], { id: 'codebuddy', enabled: true });
    assert.strictEqual(modal.classList.contains('open'), true, '收到 needsConsent 后必须弹出确认卡');
    assert.ok(modalDesc.textContent.includes('确认同意后再开启'), '应展示服务端返回的 consentMessage');
    assert.strictEqual(manager.listItems().items.find((i) => i.id === 'codebuddy').enabled, false);

    // 点确认后以 consentAccepted:true 重发并成功开启
    document.getElementById('ext-modal-ok').click();
    await flushAsync(40);
    assert.strictEqual(toggleCalls.length, 2);
    assert.deepStrictEqual(toggleCalls[1], { id: 'codebuddy', enabled: true, consentAccepted: true });
    assert.strictEqual(modal.classList.contains('open'), false);
    assert.strictEqual(manager.listItems().items.find((i) => i.id === 'codebuddy').enabled, true);
    assert.strictEqual(
      extGrp.querySelector('[data-external-id="codebuddy"]').querySelector('.tg').classList.contains('on'),
      true
    );

    fs.rmSync(dir, { recursive: true, force: true });
  });
}

async function runElectronTests() {
  const { app, BrowserWindow } = require('electron');
  const tmpUserData = makeTempDir('s6f-c-e2e-ud-');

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
  await flushAsync(450);

  const services = global.__MY_AGENT_TEST_SERVICES__;
  assert.ok(services && services.c2Services && services.c2Services.externalManager, 'main.js 必须暴露真实 externalManager');

  // 打开主窗口居中设置浮层并等待外部软件区加载完成
  await mainWin.webContents.executeJavaScript(`(async () => {
    document.getElementById('v32-settings-btn').click();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const frame = document.getElementById('v32-settings-frame');
      const sd = frame && frame.contentDocument;
      if (sd && sd.querySelector('#external-group [data-external-id="codex"] .tg')) return true;
      await new Promise((r) => setTimeout(r, 80));
    }
    return false;
  })()`);

  await runCase('S6F-C-E1 Electron 真窗口设置页走真实 external:list/toggle IPC：点 Codex 开启成功，不可接项保持禁用', async () => {
    const before = await mainWin.webContents.executeJavaScript(`(() => {
      const sd = document.getElementById('v32-settings-frame').contentDocument;
      const codexRow = sd.querySelector('#external-group [data-external-id="codex"]');
      const kiroRow = sd.querySelector('#external-group [data-external-id="kiro"]');
      const codexTg = codexRow && codexRow.querySelector('.tg');
      const kiroTg = kiroRow && kiroRow.querySelector('.tg');
      return {
        codexTitle: codexRow ? codexRow.querySelector('.t').textContent : '',
        codexDisabled: codexTg ? codexTg.disabled : null,
        codexOn: codexTg ? codexTg.classList.contains('on') : null,
        kiroDisabled: kiroTg ? kiroTg.disabled : null,
      };
    })()`);

    assert.ok(before.codexTitle.includes('Codex CLI'), `应渲染真实 label，实际：${before.codexTitle}`);
    assert.strictEqual(before.codexDisabled, false, 'Codex 开关应可点');
    assert.strictEqual(before.codexOn, false, 'Codex 初始关闭');
    assert.strictEqual(before.kiroDisabled, true, 'Kiro 开关应禁用');

    // 在真实 Chromium DOM 里点击 Codex 开关
    const after = await mainWin.webContents.executeJavaScript(`(async () => {
      const frame = document.getElementById('v32-settings-frame');
      const sd = frame.contentDocument;
      const sw = frame.contentWindow;
      sd.querySelector('#external-group [data-external-id="codex"] .tg').click();
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const tg = sd.querySelector('#external-group [data-external-id="codex"] .tg');
        if (tg && tg.classList.contains('on')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const listRes = await sw.settingsApi.externalList();
      const codexItem = (listRes.items || []).find((i) => i.id === 'codex');
      return {
        domOn: sd.querySelector('#external-group [data-external-id="codex"] .tg').classList.contains('on'),
        modalOpen: sd.getElementById('ext-confirm-modal').classList.contains('open'),
        codexEnabled: codexItem ? codexItem.enabled : null,
      };
    })()`);

    assert.strictEqual(after.modalOpen, false, 'Codex 开启不应弹风险确认卡');
    assert.strictEqual(after.domOn, true, '点击后 Codex 开关 DOM 应为开启态');
    assert.strictEqual(after.codexEnabled, true, '真实 external:list 返回 codex.enabled 应为 true');
    assert.ok(
      services.c2Services.externalManager.listUnifiedExternalMembers().some((m) => m.id === 'codex'),
      '主进程 externalManager 应已把 codex 纳入统一成员名单'
    );
  });

  await runCase('S6F-C-E2 Electron 真窗口设置页走真实 external:list/toggle IPC：点 Qoder 弹卡 → 确认 → 开启成功', async () => {
    // 1) 点击 Qoder 开关，校验弹卡与真实 consentMessage，且未提前开启
    const modalState = await mainWin.webContents.executeJavaScript(`(async () => {
      const frame = document.getElementById('v32-settings-frame');
      const sd = frame.contentDocument;
      const sw = frame.contentWindow;
      const tg = sd.querySelector('#external-group [data-external-id="qoder"] .tg');
      const disabledBefore = tg.disabled;
      tg.click();
      await new Promise((r) => setTimeout(r, 120));
      const modal = sd.getElementById('ext-confirm-modal');
      const listRes = await sw.settingsApi.externalList();
      const qoderItem = (listRes.items || []).find((i) => i.id === 'qoder');
      return {
        disabledBefore,
        modalOpen: modal.classList.contains('open'),
        modalTitle: sd.getElementById('ext-modal-title').textContent,
        modalDesc: sd.getElementById('ext-modal-desc').textContent,
        qoderEnabledBeforeConfirm: qoderItem ? qoderItem.enabled : null,
        qoderExpectedMsg: qoderItem ? qoderItem.consentMessage : null,
      };
    })()`);

    assert.strictEqual(modalState.disabledBefore, false, 'Qoder 开关应可点击');
    assert.strictEqual(modalState.modalOpen, true, '点击 Qoder 必须弹出确认卡');
    assert.ok(modalState.modalTitle.includes('Qoder CLI'), `确认卡标题应含 Qoder CLI，实际：${modalState.modalTitle}`);
    assert.strictEqual(modalState.modalDesc, modalState.qoderExpectedMsg, '确认卡正文应与真实 consentMessage 一致');
    assert.strictEqual(modalState.qoderEnabledBeforeConfirm, false, '未点确认前 Qoder 必须仍为关闭');

    // 2) 点击确认按钮，等待开启完成并核验 DOM 与主进程状态
    const afterConfirm = await mainWin.webContents.executeJavaScript(`(async () => {
      const frame = document.getElementById('v32-settings-frame');
      const sd = frame.contentDocument;
      const sw = frame.contentWindow;
      sd.getElementById('ext-modal-ok').click();
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const tg = sd.querySelector('#external-group [data-external-id="qoder"] .tg');
        if (tg && tg.classList.contains('on')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const listRes = await sw.settingsApi.externalList();
      const qoderItem = (listRes.items || []).find((i) => i.id === 'qoder');
      return {
        modalOpen: sd.getElementById('ext-confirm-modal').classList.contains('open'),
        domOn: sd.querySelector('#external-group [data-external-id="qoder"] .tg').classList.contains('on'),
        qoderEnabled: qoderItem ? qoderItem.enabled : null,
        qoderConsented: qoderItem ? qoderItem.consented : null,
      };
    })()`);

    assert.strictEqual(afterConfirm.modalOpen, false, '点确认后弹窗应关闭');
    assert.strictEqual(afterConfirm.domOn, true, '点确认后 Qoder 开关 DOM 应亮起');
    assert.strictEqual(afterConfirm.qoderEnabled, true, '真实 external:list 返回 qoder.enabled 应为 true');
    assert.strictEqual(afterConfirm.qoderConsented, true, '真实 external:list 返回 qoder.consented 应为 true');
    assert.ok(
      services.c2Services.externalManager.listUnifiedExternalMembers().some((m) => m.id === 'qoder'),
      '主进程 externalManager 应已把 qoder 纳入统一成员名单'
    );
  });

  if (services.c2Services.hudRuntime) services.c2Services.hudRuntime.destroy();
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
}

async function main() {
  console.log('=== S6F-C 测试：设置页外部软件区真实字段对齐与确认链 ===');
  await runNodeTests();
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
