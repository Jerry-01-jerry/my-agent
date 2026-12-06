'use strict';

// S5F-C：设置页余额区对齐 ipc/balance.js 真实字段（estimatedSpendYuan / calls / displayText）回归测试
// 支持直跑：`node test/s5f-c-settings-balance.js` 与 `npx electron test/s5f-c-settings-balance.js`
require('./_isolate-env.js');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { createBalanceService } = require('../ipc/balance');

const SETTINGS_JS_PATH = path.join(__dirname, '..', 'ui', 'settings', 'settings.js');
const SETTINGS_HTML_PATH = path.join(__dirname, '..', 'ui', 'settings', 'index.html');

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

// 构造接近真实生产的桩数据：经由真实 ipc/balance.js 的 createBalanceService 生成余额响应
async function buildRealBalanceStubData() {
  const dir = makeTempDir('s5f-c-bal-');
  const estimateStorePath = path.join(dir, 'balance-estimates.json');

  const fakeCreds = {
    deepseek: { apiKey: 'sk-ds-stub-1111' },
    kimi: { apiKey: 'sk-km-stub-2222' },
    doubao: { apiKey: 'sk-db-stub-3333' },
    gemini: { apiKey: 'sk-gm-stub-4444' },
    zhipu: null,
    openai: null,
    qwen: null,
  };
  const customProviders = [
    {
      id: 'custom-campus',
      name: '校内代理',
      baseUrl: 'https://proxy.example.edu/v1',
      model: 'gpt-4o-mini',
      declaredVendor: 'openai',
      verifiedVendor: false,
      masked: '****9999',
      apiKey: 'sk-custom-9999',
    },
  ];

  const stubSecretStore = {
    getProviderCredential(id) {
      return fakeCreds[id] || null;
    },
    getCustomProviderCredential(id) {
      return customProviders.find((c) => c.id === id) || null;
    },
    listConfiguredKeys() {
      return { customProviders };
    },
  };

  // httpGet 桩：DeepSeek 返回官方余额 ¥28.60，Kimi 模拟查询失败
  const stubHttpGet = async (url) => {
    if (String(url).includes('deepseek')) {
      return {
        ok: true,
        status: 200,
        json: {
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '28.60' }],
        },
      };
    }
    return { ok: false, status: 500, json: null };
  };

  const svc = createBalanceService({
    secretStore: stubSecretStore,
    estimateStorePath,
    httpGet: stubHttpGet,
    clock: () => Date.UTC(2026, 11, 4, 4, 30, 0),
  });

  // 复现 docs/review-s5.md 中 S2 豆包 11 次真实调用（49,444 输入 / 1,453 输出 → 约 ¥0.04）
  for (let i = 0; i < 10; i += 1) {
    svc.recordUsage({ providerId: 'doubao', inputTokens: 4495, outputTokens: 132 });
  }
  svc.recordUsage({ providerId: 'doubao', inputTokens: 4494, outputTokens: 133 });

  // Kimi 记录本地估算（官方查询失败时作为 displayText 兜底信息）
  svc.recordUsage({ providerId: 'kimi', inputTokens: 10000, outputTokens: 5000 });

  // 自定义厂商记录 3 次调用（每单 6 分，合计 ¥0.18）
  for (let i = 0; i < 3; i += 1) {
    svc.recordUsage({ providerId: 'custom-campus', inputTokens: 1000, outputTokens: 500, estimatedFen: 6 });
  }

  const balanceRes = await svc.getBalances();

  const keysRes = {
    ok: true,
    encryptionAvailable: true,
    providers: [
      { id: 'deepseek', label: 'DeepSeek', configured: true, source: 'safeStorage', masked: '****1111' },
      { id: 'kimi', label: 'Kimi', configured: true, source: 'safeStorage', masked: '****2222' },
      { id: 'doubao', label: '豆包', configured: true, source: 'safeStorage', masked: '****3333' },
      { id: 'gemini', label: 'Gemini', configured: true, source: 'safeStorage', masked: '****4444' },
      { id: 'zhipu', label: '智谱', configured: false, source: 'none', masked: '' },
    ],
    customProviders,
  };

  const guidesRes = {
    ok: true,
    guides: [
      { id: 'deepseek', pricingTier: '官方按量', url: 'https://platform.deepseek.com' },
      { id: 'doubao', pricingTier: '火山方舟按量', url: 'https://console.volcengine.com' },
    ],
  };

  fs.rmSync(dir, { recursive: true, force: true });
  return { balanceRes, keysRes, guidesRes };
}

// 极简 Node DOM 桩，用于在纯 Node 环境加载并真实执行 ui/settings/settings.js
function createMiniDom() {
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
      // 仅解析带 id="..." 的占位元素，供 settings.js 绑定表单按钮事件
      const idRe = /<([a-z0-9]+)[^>]*\bid="([^"]+)"/gi;
      let m;
      while ((m = idRe.exec(this._innerHTML)) !== null) {
        this.appendChild(new MiniElement(m[1], m[2]));
      }
    }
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
    addEventListener() {}
    focus() {}
    click() {}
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

  // settings.js init / render 所需的容器节点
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

async function runSettingsJsInNode(stubApi) {
  const { document } = createMiniDom();
  const windowObj = {
    settingsApi: stubApi,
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
  // 等待 init() 里的异步 Promise.all 完成
  await new Promise((r) => setTimeout(r, 40));
  return { document };
}

function makeStubSettingsApi({ keysRes, guidesRes, balanceRes }) {
  return {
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
    keysList: async () => keysRes,
    keysGuide: async () => guidesRes,
    balanceGet: async () => balanceRes,
    mcpList: async () => ({ ok: true, servers: [] }),
    externalList: async () => ({ ok: true, items: [] }),
  };
}

async function runNodeTests() {
  await runCase('S5F-C-U1 设置页余额区读取 ipc/balance.js 真实字段（estimatedSpendYuan / calls / displayText / official-api）', async () => {
    const stubData = await buildRealBalanceStubData();
    const { document } = await runSettingsJsInNode(makeStubSettingsApi(stubData));

    const providersGroup = document.getElementById('providers-group');
    const customGroup = document.getElementById('custom-providers-group');

    // 1) 豆包：本地估算 11 次调用 ¥0.04（复现 review-s5.md）
    const doubaoRow = providersGroup.querySelector('[data-provider-row="doubao"]');
    assert.ok(doubaoRow, '应渲染 doubao 行');
    const doubaoQ = doubaoRow.querySelector('.q');
    assert.strictEqual(doubaoQ.querySelector('.n').textContent, '本月约 ¥0.04');
    assert.strictEqual(doubaoQ.querySelector('.s').textContent, '（11 次调用 · 本地估算）');
    assert.strictEqual(doubaoQ.textContent, '本月约 ¥0.04（11 次调用 · 本地估算）');
    assert.ok(doubaoQ.title.includes('¥0.04') && doubaoQ.title.includes('11 次调用'), 'title 应保留服务端 displayText');
    assert.ok(doubaoRow.querySelector('.d').textContent.includes('本机用量估算'));

    // 2) Gemini：已配置但 0 次调用
    const geminiRow = providersGroup.querySelector('[data-provider-row="gemini"]');
    assert.ok(geminiRow, '应渲染 gemini 行');
    assert.strictEqual(geminiRow.querySelector('.q').textContent, '本月约 ¥0.00（0 次调用 · 本地估算）');

    // 3) 智谱：未配置且无调用
    const zhipuRow = providersGroup.querySelector('[data-provider-row="zhipu"]');
    assert.ok(zhipuRow, '应渲染 zhipu 行');
    assert.strictEqual(zhipuRow.querySelector('.q').querySelector('.n').textContent, '—');
    assert.strictEqual(zhipuRow.querySelector('.q').querySelector('.s').textContent, '未配置');

    // 4) DeepSeek：官方余额接口（source === 'official-api'）
    const dsRow = providersGroup.querySelector('[data-provider-row="deepseek"]');
    assert.ok(dsRow, '应渲染 deepseek 行');
    assert.strictEqual(dsRow.querySelector('.q').querySelector('.n').textContent, '¥28.60');
    assert.strictEqual(dsRow.querySelector('.q').querySelector('.s').textContent, '官方余额');
    assert.ok(dsRow.querySelector('.d').textContent.includes('官方余额接口'), 'official-api 应识别为官方余额接口');

    // 5) Kimi：官方查询失败时消费 displayText
    const kimiRow = providersGroup.querySelector('[data-provider-row="kimi"]');
    assert.ok(kimiRow, '应渲染 kimi 行');
    assert.strictEqual(kimiRow.querySelector('.q').querySelector('.n').textContent, '查询失败');
    assert.ok(
      kimiRow.querySelector('.q').querySelector('.s').textContent.includes('官方余额查询失败'),
      '官方查询失败应展示服务端 displayText'
    );

    // 6) 自定义 OpenAI 兼容服务：同样展示本地估算金额与调用次数
    const customRow = customGroup.querySelector('[data-provider-row="custom-campus"]');
    assert.ok(customRow, '应渲染自定义服务行');
    assert.strictEqual(customRow.querySelector('.q').textContent, '本月约 ¥0.18（3 次调用 · 本地估算）');
  });

  await runCase('S5F-C-U2 仅提供 displayText 字段时正常兜底渲染且按纯文本输出不注入 HTML', async () => {
    const stubApi = makeStubSettingsApi({
      keysRes: {
        ok: true,
        providers: [
          { id: 'qwen', label: '通义千问', configured: true, source: 'safeStorage', masked: '****5555' },
        ],
        customProviders: [],
      },
      guidesRes: { ok: true, guides: [] },
      balanceRes: {
        ok: true,
        items: [
          {
            providerId: 'qwen',
            configured: true,
            source: 'local-estimate',
            isEstimate: true,
            balance: null,
            status: 'estimated',
            displayText: '本月约 ¥1.23（<img onerror=1> 5 次调用 · 本地估算）',
          },
        ],
      },
    });
    const { document } = await runSettingsJsInNode(stubApi);
    const row = document.getElementById('providers-group').querySelector('[data-provider-row="qwen"]');
    assert.ok(row, '应渲染 qwen 行');
    const q = row.querySelector('.q');
    assert.strictEqual(q.querySelector('.n').textContent, '本月约 ¥1.23（<img onerror=1> 5 次调用 · 本地估算）');
    assert.strictEqual(q.querySelector('.s').textContent, '本地估算');
    assert.strictEqual(q.querySelector('.n').children.length, 0, '必须通过 textContent 渲染，绝不解析为子 DOM');
  });
}

async function runElectronTests() {
  const { app, BrowserWindow } = require('electron');
  const tmpDir = makeTempDir('s5f-c-electron-');
  const preloadPath = path.join(tmpDir, 'stub-settings-preload.js');
  const stubData = await buildRealBalanceStubData();

  fs.writeFileSync(
    preloadPath,
    `'use strict';
const stubData = ${JSON.stringify(stubData)};
window.settingsApi = {
  platform: 'darwin',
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
  keysList: async () => stubData.keysRes,
  keysGuide: async () => stubData.guidesRes,
  balanceGet: async () => stubData.balanceRes,
  mcpList: async () => ({ ok: true, servers: [] }),
  externalList: async () => ({ ok: true, items: [] }),
};
`,
    'utf8'
  );

  await app.whenReady();

  await runCase('S5F-C-E1 真实 Electron 设置页加载 ui/settings/index.html + 桩数据，Chromium DOM 正确渲染余额与调用次数', async () => {
    const win = new BrowserWindow({
      show: false,
      width: 900,
      height: 700,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
        preload: preloadPath,
      },
    });
    try {
      await win.loadFile(SETTINGS_HTML_PATH);
      await new Promise((r) => setTimeout(r, 250));

      const dom = await win.webContents.executeJavaScript(`(() => {
        const pick = (rootSel, id) => {
          const row = document.querySelector(rootSel + ' [data-provider-row="' + id + '"]');
          if (!row) return null;
          const q = row.querySelector('.q');
          return {
            n: q && q.querySelector('.n') ? q.querySelector('.n').textContent : null,
            s: q && q.querySelector('.s') ? q.querySelector('.s').textContent : null,
            full: q ? q.textContent : null,
            title: q ? q.title : null,
            desc: row.querySelector('.d') ? row.querySelector('.d').textContent : null,
          };
        };
        return {
          doubao: pick('#providers-group', 'doubao'),
          gemini: pick('#providers-group', 'gemini'),
          zhipu: pick('#providers-group', 'zhipu'),
          deepseek: pick('#providers-group', 'deepseek'),
          kimi: pick('#providers-group', 'kimi'),
          custom: pick('#custom-providers-group', 'custom-campus'),
        };
      })()`);

      assert.ok(dom.doubao, 'Electron DOM 应包含 doubao 行');
      assert.strictEqual(dom.doubao.n, '本月约 ¥0.04');
      assert.strictEqual(dom.doubao.s, '（11 次调用 · 本地估算）');
      assert.strictEqual(dom.doubao.full, '本月约 ¥0.04（11 次调用 · 本地估算）');
      assert.ok(dom.doubao.desc.includes('本机用量估算'));

      assert.strictEqual(dom.gemini.full, '本月约 ¥0.00（0 次调用 · 本地估算）');
      assert.strictEqual(dom.zhipu.n, '—');
      assert.strictEqual(dom.zhipu.s, '未配置');

      assert.strictEqual(dom.deepseek.n, '¥28.60');
      assert.strictEqual(dom.deepseek.s, '官方余额');
      assert.ok(dom.deepseek.desc.includes('官方余额接口'));

      assert.strictEqual(dom.kimi.n, '查询失败');
      assert.ok(dom.kimi.s.includes('官方余额查询失败'));

      assert.strictEqual(dom.custom.full, '本月约 ¥0.18（3 次调用 · 本地估算）');
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  });

  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
}

async function main() {
  console.log('=== S5F-C 测试：设置页余额区真实字段对齐 ===');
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
