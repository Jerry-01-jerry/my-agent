'use strict';

// C10 测试：设置页自定义服务接入 D4 keys:presets 厂商预设 + 闲聊空白页去调试文案（#23）
// 支持直跑：`node test/c10-custom-presets-ui.js` 与 `npx electron test/c10-custom-presets-ui.js`
// 设环境变量 C10_SHOT_DIR=docs/c10-assets 可输出真窗口选 MiniMax 后地址自动填好的验收截图。
require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { createSecretStore } = require('../providers/secret-store');
const { createKeysHandlers } = require('../ipc/keys');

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
      this.placeholder = '';
      this.readOnly = false;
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
    dispatchEvent(ev) {
      const type = ev && ev.type;
      const list = this._listeners.get(type) || [];
      for (const fn of list) fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev });
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click' });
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
  ].forEach((id) => register(id));

  const document = {
    readyState: 'complete',
    activeElement: null,
    createElement(tag) { return new MiniElement(tag); },
    getElementById(id) {
      return byId.get(id) || root.querySelector('#' + id);
    },
    querySelector(sel) {
      if (sel.startsWith('#') && !sel.includes(' ')) {
        return byId.get(sel.slice(1)) || root.querySelector(sel);
      }
      return root.querySelector(sel);
    },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
    addEventListener() {},
  };

  return { document, byId };
}

async function mountSettingsWithRealKeys(secretStore) {
  const handlers = createKeysHandlers({ secretStore });
  const settingsApi = {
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
    keysList: () => handlers['keys:list'](),
    keysGuide: () => handlers['keys:guide'](),
    keysPresets: () => handlers['keys:presets'](),
    keysAddCustom: (payload) => handlers['keys:add-custom'](null, payload),
    keysRemoveCustom: (id) => handlers['keys:remove-custom'](null, id),
    balanceGet: async () => ({ ok: true, items: [] }),
    mcpList: async () => ({ ok: true, servers: [] }),
    externalList: async () => ({ ok: true, items: [] }),
  };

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
    URL,
    setTimeout,
    clearTimeout,
    console,
  };

  const code = fs.readFileSync(SETTINGS_JS_PATH, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: SETTINGS_JS_PATH });
  await flushAsync(60);
  return { document, handlers };
}

async function runNodeTests() {
  await runCase('C10-U1 设置页接 keys:presets：选厂商自动填地址、国内/海外切换、模型下拉、去声明厂商框、选其他才出手填框', async () => {
    const dir = makeTempDir('c10-u1-');
    const storePath = path.join(dir, 'secrets.enc.json');
    const store = createSecretStore({ storePath, safeStorageImpl: null });
    // 预置用户已手动添加的 minimax 服务，确认不会丢失或被修改
    const seedRes = store.addCustomProvider({
      id: 'minimax',
      name: 'MiniMax-手动',
      baseUrl: 'https://api.minimaxi.com/v1',
      model: 'MiniMax-M4',
      declaredVendor: 'minimax',
      apiKey: 'sk-mm-existing-1111',
    });
    assert.strictEqual(seedRes.ok, true);

    const { document } = await mountSettingsWithRealKeys(store);

    // 既有手动 minimax 行原样保留
    const existingRow = document.querySelector('#custom-providers-group [data-provider-row="minimax"]');
    assert.ok(existingRow, '已手动加好的 minimax 行必须保留');
    assert.ok(existingRow.textContent.includes('MiniMax-手动'));

    // 不再有「声明厂商」输入框
    assert.strictEqual(document.querySelector('#cp-vendor'), null, '声明厂商输入框必须已移除');

    // 下拉选项覆盖 5 家 D4 预设 + 其他
    const presetSel = document.querySelector('#cp-preset');
    assert.ok(presetSel, '应渲染厂商预设下拉框 #cp-preset');
    const optVals = presetSel.children.map((o) => o.value);
    for (const expected of ['minimax', 'qwen', 'zhipu', 'siliconflow', 'openrouter', 'other']) {
      assert.ok(optVals.includes(expected), `厂商下拉应包含 ${expected}，实际：${optVals.join(',')}`);
    }

    // 未选厂商前，预设区与手填区均隐藏
    const presetFields = document.querySelector('#cp-preset-fields');
    const manualFields = document.querySelector('#cp-manual-fields');
    assert.strictEqual(presetFields.style.display, 'none');
    assert.strictEqual(manualFields.style.display, 'none');

    // 选择 MiniMax → 自动填国内地址 + 显示国内/海外切换 + 模型下拉 + 隐藏手填区
    presetSel.value = 'minimax';
    presetSel.dispatchEvent({ type: 'change' });
    assert.strictEqual(presetFields.style.display, 'flex');
    assert.strictEqual(manualFields.style.display, 'none');
    const urlAuto = document.querySelector('#cp-url-auto');
    assert.strictEqual(urlAuto.value, 'https://api.minimaxi.com/v1');
    const epSwitch = document.querySelector('#cp-endpoint-switch');
    assert.strictEqual(epSwitch.style.display, 'inline-flex');
    const epBtns = epSwitch.querySelectorAll('.cp-ep-btn');
    assert.strictEqual(epBtns.length, 2, 'MiniMax 应提供国内/海外两个端点切换按钮');
    assert.strictEqual(epBtns[0].classList.contains('on'), true);

    // 切换到海外地址
    epBtns[1].click();
    assert.strictEqual(urlAuto.value, 'https://api.minimax.io/v1');
    assert.strictEqual(epBtns[1].classList.contains('on'), true);
    assert.strictEqual(epBtns[0].classList.contains('on'), false);

    // 模型下拉默认 MiniMax-M4，含 MiniMax-M3.1-Flash
    const modelSel = document.querySelector('#cp-model-select');
    assert.strictEqual(modelSel.value, 'MiniMax-M4');
    assert.ok(modelSel.children.some((o) => o.value === 'MiniMax-M3.1-Flash'));

    // 切换 OpenRouter（仅单一全球地址）→ 隐藏国内/海外切换，自动填全球地址
    presetSel.value = 'openrouter';
    presetSel.dispatchEvent({ type: 'change' });
    assert.strictEqual(epSwitch.style.display, 'none');
    assert.strictEqual(urlAuto.value, 'https://openrouter.ai/api/v1');

    // 切换「其他」→ 才出现手填名称/地址/模型框，预设区隐藏
    presetSel.value = 'other';
    presetSel.dispatchEvent({ type: 'change' });
    assert.strictEqual(presetFields.style.display, 'none');
    assert.strictEqual(manualFields.style.display, 'flex');
    assert.ok(document.querySelector('#cp-name'));
    assert.ok(document.querySelector('#cp-url'));
    assert.ok(document.querySelector('#cp-model'));
    assert.strictEqual(document.querySelector('#cp-vendor'), null);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runCase('C10-U2 D4 人话报错直出、仅贴 Key 保存预设、「其他」自动推断厂商，既有 minimax 不丢不被改', async () => {
    const dir = makeTempDir('c10-u2-');
    const storePath = path.join(dir, 'secrets.enc.json');
    const store = createSecretStore({ storePath, safeStorageImpl: null });
    store.addCustomProvider({
      id: 'minimax',
      name: 'MiniMax-手动',
      baseUrl: 'https://api.minimaxi.com/v1',
      model: 'MiniMax-M4',
      declaredVendor: 'minimax',
      apiKey: 'sk-mm-existing-1111',
    });

    const { document } = await mountSettingsWithRealKeys(store);

    // 1) 选 MiniMax 但不贴 key → 显示 D4 人话报错
    const presetSel = document.querySelector('#cp-preset');
    presetSel.value = 'minimax';
    presetSel.dispatchEvent({ type: 'change' });
    document.querySelector('#cp-save').click();
    await flushAsync(40);
    assert.strictEqual(document.querySelector('#cp-msg').textContent, '请填写 API Key。');
    assert.strictEqual(document.querySelector('#cp-msg').classList.contains('bad'), true);

    // 2) 选「其他」且不填地址 / 填 http:// → 显示 D4 人话报错
    presetSel.value = 'other';
    presetSel.dispatchEvent({ type: 'change' });
    document.querySelector('#cp-name').value = '测试代理';
    document.querySelector('#cp-model').value = 'gpt-4o-mini';
    document.querySelector('#cp-key').value = 'sk-proxy-2222';
    document.querySelector('#cp-url').value = '';
    document.querySelector('#cp-save').click();
    await flushAsync(40);
    assert.ok(document.querySelector('#cp-msg').textContent.includes('请填写接口地址'));

    document.querySelector('#cp-url').value = 'http://insecure.example.com/v1';
    document.querySelector('#cp-save').click();
    await flushAsync(40);
    assert.ok(document.querySelector('#cp-msg').textContent.includes('必须以 https:// 开头'));

    // 3) 选「其他」填自定义 https 代理 → 无需填声明厂商即可保存成功
    document.querySelector('#cp-url').value = 'https://proxy.campus.edu/v1';
    document.querySelector('#cp-save').click();
    await flushAsync(60);
    let listed = store.listConfiguredKeys().customProviders;
    const proxyRec = listed.find((c) => c.baseUrl === 'https://proxy.campus.edu/v1');
    assert.ok(proxyRec, '其他自定义 https 代理应保存成功');
    assert.strictEqual(proxyRec.vendorVerified, false);

    // 4) 重新在渲染后的表单里选 MiniMax 海外 + 仅贴 Key 保存 → 新增一条且不覆写既有 minimax
    const presetSel2 = document.querySelector('#cp-preset');
    presetSel2.value = 'minimax';
    presetSel2.dispatchEvent({ type: 'change' });
    const epBtns2 = document.querySelector('#cp-endpoint-switch').querySelectorAll('.cp-ep-btn');
    epBtns2[1].click(); // 海外
    document.querySelector('#cp-model-select').value = 'MiniMax-M3.1-Flash';
    document.querySelector('#cp-key').value = 'sk-mm-intl-9999';
    document.querySelector('#cp-save').click();
    await flushAsync(60);

    listed = store.listConfiguredKeys().customProviders;
    const origMinimax = listed.find((c) => c.id === 'minimax');
    assert.ok(origMinimax, '原有手动 minimax 服务不得丢失');
    assert.strictEqual(origMinimax.name, 'MiniMax-手动', '原有手动 minimax 名称不得被改');
    assert.strictEqual(origMinimax.baseUrl, 'https://api.minimaxi.com/v1', '原有手动 minimax 地址不得被改');
    assert.strictEqual(origMinimax.model, 'MiniMax-M4', '原有手动 minimax 模型不得被改');

    const newIntl = listed.find((c) => c.baseUrl === 'https://api.minimax.io/v1');
    assert.ok(newIntl, '新添加的 MiniMax 海外预设应保存成功');
    assert.strictEqual(newIntl.declaredVendor, 'minimax');
    assert.strictEqual(newIntl.vendorVerified, true);
    assert.strictEqual(newIntl.model, 'MiniMax-M3.1-Flash');

    fs.rmSync(dir, { recursive: true, force: true });
  });
}

async function runElectronTests() {
  const { app, BrowserWindow } = require('electron');
  const tmpUserData = makeTempDir('c10-e2e-ud-');
  const secretsPath = path.join(tmpUserData, 'secrets.json');

  app.setPath('userData', tmpUserData);
  process.env.MY_AGENT_SECRETS_PATH = secretsPath;
  process.env.MY_AGENT_TEST_MODE = '1';
  global.__TEST_MODE__ = true;
  global.__TEST_DISABLE_AUTO_QUOTA__ = true;

  // 在启动前先在隔离的测试 secrets 文件里写入一条已手动加好的 minimax，验证真窗口绝不丢不改
  const seededStore = createSecretStore({ storePath: secretsPath, safeStorageImpl: null });
  seededStore.addCustomProvider({
    id: 'minimax',
    name: 'MiniMax（已有手动配置）',
    baseUrl: 'https://api.minimaxi.com/v1',
    model: 'MiniMax-M4',
    declaredVendor: 'minimax',
    apiKey: 'sk-mm-keep-7777',
  });

  require('../main.js');
  await app.whenReady();

  const mainWin =
    BrowserWindow.getAllWindows()[0] ||
    (await new Promise((r) => app.once('browser-window-created', (_e, w) => r(w))));
  if (mainWin.webContents.isLoading()) {
    await new Promise((r) => mainWin.webContents.once('did-finish-load', r));
  }
  await flushAsync(650);

  await runCase('C10-E1 bugs-boss #23：闲聊空白页无「窗口通了，桥也通了…」，只保留「直接说想聊什么。」', async () => {
    const res = await mainWin.webContents.executeJavaScript(`(() => {
      const log = document.getElementById('log');
      const fullText = log ? log.textContent.trim() : '';
      const welcomes = log ? Array.from(log.querySelectorAll('[data-welcome="true"]')).map((el) => el.textContent.trim()) : [];
      return { fullText, welcomes };
    })()`);
    assert.ok(!res.fullText.includes('窗口通了'), '不得残留「窗口通了」调试文案，实际：' + res.fullText);
    assert.ok(!res.fullText.includes('桥也通了'), '不得残留「桥也通了」调试文案，实际：' + res.fullText);
    assert.deepStrictEqual(res.welcomes, ['直接说想聊什么。'], '闲聊空白页应只留一句「直接说想聊什么。」');
  });

  await runCase('C10-E2 真窗口设置页走真实 keys:presets IPC：选 MiniMax 自动填地址、切换国内/海外、保留已有 minimax，支持截验收图', async () => {
    mainWin.setContentSize(1280, 800);
    // 打开主窗口居中设置浮层并等待自定义服务预设加载完毕
    const loaded = await mainWin.webContents.executeJavaScript(`(async () => {
      document.getElementById('v32-settings-btn').click();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const frame = document.getElementById('v32-settings-frame');
        const sd = frame && frame.contentDocument;
        const sel = sd && sd.getElementById('cp-preset');
        if (sel && sel.querySelector('option[value="minimax"]')) return true;
        await new Promise((r) => setTimeout(r, 80));
      }
      return false;
    })()`);
    assert.strictEqual(loaded, true, '设置浮层应经由真实 keys:presets IPC 加载出 MiniMax 等厂商选项');

    // 打开添加自定义服务抽屉并选择 MiniMax
    const mmState = await mainWin.webContents.executeJavaScript(`(async () => {
      const frame = document.getElementById('v32-settings-frame');
      const sd = frame.contentDocument;
      const existingRow = sd.querySelector('#custom-providers-group [data-provider-row="minimax"]');
      sd.getElementById('cp-add-toggle').click();
      const sel = sd.getElementById('cp-preset');
      sel.value = 'minimax';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      // 滚到自定义服务区域让截图一眼看到选 MiniMax 后自动填好的地址与模型下拉
      const cGrp = sd.getElementById('custom-providers-group');
      if (cGrp) cGrp.scrollIntoView({ block: 'center' });
      await new Promise((r) => setTimeout(r, 120));
      return {
        hasExistingMinimax: Boolean(existingRow),
        existingText: existingRow ? existingRow.textContent : '',
        hasVendorInput: Boolean(sd.getElementById('cp-vendor')),
        presetOptions: Array.from(sel.options).map((o) => ({ value: o.value, text: o.textContent })),
        urlAuto: sd.getElementById('cp-url-auto').value,
        modelValue: sd.getElementById('cp-model-select').value,
        modelOptions: Array.from(sd.getElementById('cp-model-select').options).map((o) => o.value),
        epButtons: Array.from(sd.querySelectorAll('#cp-endpoint-switch .cp-ep-btn')).map((b) => ({
          id: b.dataset.endpointId,
          label: b.textContent,
          on: b.classList.contains('on'),
        })),
        manualDisplay: getComputedStyle(sd.getElementById('cp-manual-fields')).display,
      };
    })()`);

    assert.strictEqual(mmState.hasExistingMinimax, true, '已有手动 minimax 服务必须完好显示');
    assert.ok(mmState.existingText.includes('MiniMax（已有手动配置）'));
    assert.strictEqual(mmState.hasVendorInput, false, '不得再显示「声明厂商」输入框');
    assert.strictEqual(mmState.urlAuto, 'https://api.minimaxi.com/v1', '选 MiniMax 后应自动填入国内官方地址');
    assert.strictEqual(mmState.modelValue, 'MiniMax-M4', '应默认选中 MiniMax-M4');
    assert.ok(mmState.modelOptions.includes('MiniMax-M3.1-Flash'));
    assert.strictEqual(mmState.epButtons.length, 2, '应展示国内/海外两个地址切换');
    assert.strictEqual(mmState.epButtons[0].on, true);
    assert.strictEqual(mmState.manualDisplay, 'none', '选预设时手填框必须隐藏');

    // 截真窗口验收图（选 MiniMax 后地址自动填好）
    const shotDir = process.env.C10_SHOT_DIR;
    if (shotDir) {
      fs.mkdirSync(shotDir, { recursive: true });
      await flushAsync(200);
      const img = await mainWin.webContents.capturePage();
      const shotPath = path.join(shotDir, 'c10-minimax-preset.png');
      fs.writeFileSync(shotPath, img.toPNG());
      console.log('  shot  ' + shotPath);
    }

    // 切海外 → 地址切到 https://api.minimax.io/v1；再选「其他」→ 显示手填框且 D4 报错直出
    const switchRes = await mainWin.webContents.executeJavaScript(`(async () => {
      const frame = document.getElementById('v32-settings-frame');
      const sd = frame.contentDocument;
      const intlBtn = sd.querySelector('#cp-endpoint-switch .cp-ep-btn[data-endpoint-id="intl"]');
      intlBtn.click();
      const intlUrl = sd.getElementById('cp-url-auto').value;

      const sel = sd.getElementById('cp-preset');
      sel.value = 'other';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const manualDisplay = getComputedStyle(sd.getElementById('cp-manual-fields')).display;
      const presetDisplay = getComputedStyle(sd.getElementById('cp-preset-fields')).display;

      sd.getElementById('cp-name').value = '测试';
      sd.getElementById('cp-url').value = 'http://not-https.example.com/v1';
      sd.getElementById('cp-model').value = 'demo-model';
      sd.getElementById('cp-key').value = 'sk-demo-0000';
      sd.getElementById('cp-save').click();
      await new Promise((r) => setTimeout(r, 150));
      const errText = sd.getElementById('cp-msg').textContent;
      const listAfter = await frame.contentWindow.settingsApi.keysList();
      return { intlUrl, manualDisplay, presetDisplay, errText, customAfter: listAfter.customProviders };
    })()`);

    assert.strictEqual(switchRes.intlUrl, 'https://api.minimax.io/v1', '切海外后地址应切为 https://api.minimax.io/v1');
    assert.strictEqual(switchRes.manualDisplay, 'flex', '选「其他」后应出现手填地址与模型框');
    assert.strictEqual(switchRes.presetDisplay, 'none');
    assert.ok(switchRes.errText.includes('必须以 https:// 开头'), '应展示 D4 人话报错，实际：' + switchRes.errText);
    const keepMm = (switchRes.customAfter || []).find((c) => c.id === 'minimax');
    assert.ok(keepMm && keepMm.name === 'MiniMax（已有手动配置）' && keepMm.baseUrl === 'https://api.minimaxi.com/v1',
      '整个流程结束后已有手动 minimax 必须完好无损');
  });

  const services = global.__MY_AGENT_TEST_SERVICES__;
  if (services && services.c2Services && services.c2Services.hudRuntime) {
    services.c2Services.hudRuntime.destroy();
  }
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch (_) {}
}

async function main() {
  console.log('=== C10 测试：设置页厂商预设接线 + 闲聊空白页去调试文案 ===');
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
