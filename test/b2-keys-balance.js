require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createSecretStore,
  PROVIDER_ONBOARDING_GUIDE,
  classifyCustomVendorEndpoint,
  maskLast4,
} = require('../providers/secret-store');
const providersIndex = require('../providers');
const keysIpc = require('../ipc/keys');
const balanceIpc = require('../ipc/balance');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

// 模拟 Electron safeStorage（可逆异或加密，验证磁盘绝无明文 key）
function makeMockSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => {
      const b = Buffer.from(String(plain), 'utf8');
      const out = Buffer.alloc(b.length);
      for (let i = 0; i < b.length; i += 1) out[i] = b[i] ^ 0x5a;
      return out;
    },
    decryptString: (buf) => {
      const b = Buffer.from(buf);
      const out = Buffer.alloc(b.length);
      for (let i = 0; i < b.length; i += 1) out[i] = b[i] ^ 0x5a;
      return out.toString('utf8');
    },
  };
}

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test('B2 ① Electron safeStorage 加密落盘（0600 零明文）、界面仅显示末 4 位、旧 .env 兼容与优先级', async () => {
  const dir = mkTmpDir('my-agent-b2-keys-');
  const storePath = path.join(dir, 'secrets.enc.json');
  try {
    const fakeEnv = {
      get: (k) => (k === 'DEEPSEEK_API_KEY' ? 'sk-legacy-env-key-1111' : ''),
    };
    const store = createSecretStore({
      storePath,
      safeStorageImpl: makeMockSafeStorage(),
      envMod: fakeEnv,
    });

    // 1) 未存 safeStorage 时，旧 .env 仍可用作兼容，且只展示末 4 位
    const listBefore = store.listConfiguredKeys();
    const dsBefore = listBefore.providers.find((p) => p.id === 'deepseek');
    assert.strictEqual(dsBefore.configured, true);
    assert.strictEqual(dsBefore.source, 'env');
    assert.strictEqual(dsBefore.masked, '••••1111');
    assert.ok(!JSON.stringify(listBefore).includes('sk-legacy-env-key-1111'));

    // 2) 写入 safeStorage 后，safeStorage 覆盖 .env；磁盘上绝不含明文 key；权限 0600
    const setRes = store.setProviderKey({
      providerId: 'deepseek',
      apiKey: 'sk-safe-storage-secret-9876',
      model: 'deepseek-v4.1-flash',
    });
    assert.strictEqual(setRes.ok, true);
    assert.strictEqual(setRes.provider.encrypted, true);
    assert.strictEqual(setRes.provider.source, 'safeStorage');
    assert.strictEqual(setRes.provider.masked, '••••9876');

    const rawDisk = fs.readFileSync(storePath, 'utf8');
    assert.ok(!rawDisk.includes('sk-safe-storage-secret-9876'), '磁盘密文文件绝不能出现明文 key');
    assert.ok(rawDisk.includes('"enc": "safeStorage"'));
    assert.strictEqual(fs.statSync(storePath).mode & 0o777, 0o600);

    // 3) loadHostReviewerConfig 能自动读出 safeStorage 中的 key 覆盖 .env
    const hostCfg = providersIndex.loadHostReviewerConfig(fakeEnv, { secretStore: store });
    assert.strictEqual(hostCfg.deepseek.apiKey, 'sk-safe-storage-secret-9876');

    // 4) 删除 safeStorage 条目后，仍优雅退回旧 .env 兼容
    const delRes = store.deleteProviderKey('deepseek');
    assert.strictEqual(delRes.ok, true);
    assert.strictEqual(delRes.configured, true);
    assert.strictEqual(delRes.source, 'env');
    assert.strictEqual(delRes.masked, '••••1111');

    // 5) 通用加密存储接口（供 D1 ChatGPT 令牌等复用）
    const tokRes = store.setSecret('chatgpt.oauth.refresh', 'rt-super-secret-4321');
    assert.strictEqual(tokRes.ok, true);
    assert.strictEqual(tokRes.masked, '••••4321');
    assert.strictEqual(store.getSecret('chatgpt.oauth.refresh'), 'rt-super-secret-4321');
    store.deleteSecret('chatgpt.oauth.refresh');
    assert.strictEqual(store.getSecret('chatgpt.oauth.refresh'), '');
  } finally {
    rmDirSafe(dir);
  }
});

test('B2 ② 自定义 OpenAI 兼容接入：只许 https、须声明厂商、非官方域名标「自定义（厂商未核实）」且不算异厂、拒重定向', async () => {
  const dir = mkTmpDir('my-agent-b2-custom-');
  const storePath = path.join(dir, 'secrets.enc.json');
  try {
    // 1) 规则校验：拒 http://、拒缺厂商、区分官方域名与第三方中转
    const httpErr = classifyCustomVendorEndpoint('http://relay.example.com/v1/chat/completions', 'deepseek');
    assert.strictEqual(httpErr.ok, false);
    assert.strictEqual(httpErr.error, 'HTTPS_REQUIRED');

    const noVendor = classifyCustomVendorEndpoint('https://relay.example.com/v1/chat/completions', '');
    assert.strictEqual(noVendor.ok, false);
    assert.strictEqual(noVendor.error, 'VENDOR_REQUIRED');

    const unverified = classifyCustomVendorEndpoint('https://relay.example.com/v1/chat/completions', 'deepseek');
    assert.strictEqual(unverified.ok, true);
    assert.strictEqual(unverified.vendorVerified, false);
    assert.strictEqual(unverified.badgeLabel, '自定义（厂商未核实）');
    assert.strictEqual(unverified.countsAsCrossVendor, false);

    const verified = classifyCustomVendorEndpoint('https://api.deepseek.com/v1/chat/completions', 'deepseek');
    assert.strictEqual(verified.ok, true);
    assert.strictEqual(verified.vendorVerified, true);
    assert.strictEqual(verified.countsAsCrossVendor, true);

    // 2) 通过 ipc/keys.js 注册并测试：确认 redirect:'error' 必传且报错不泄 key
    const store = createSecretStore({ storePath, safeStorageImpl: makeMockSafeStorage() });
    const seenFetches = [];
    const fakeFetch = async (url, init) => {
      seenFetches.push({ url, redirect: init.redirect, headers: init.headers });
      if (url.includes('redirect-trap')) {
        throw new TypeError('redirect mode is set to error');
      }
      return { ok: true, status: 200, text: async () => '{"data":[]}' };
    };
    const handlers = new Map();
    const fakeIpc = {
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    };
    keysIpc.register(fakeIpc, { secretStore: store, fetchFn: fakeFetch });

    const addOut = await handlers.get('keys:add-custom')(null, {
      id: 'my-relay',
      name: '中转站 DeepSeek',
      baseUrl: 'https://relay.example.com/v1/chat/completions',
      apiKey: 'sk-custom-relay-key-7788',
      model: 'deepseek-chat',
      declaredVendor: 'deepseek',
    });
    assert.strictEqual(addOut.ok, true);
    assert.strictEqual(addOut.customProvider.badgeLabel, '自定义（厂商未核实）');
    assert.strictEqual(addOut.customProvider.countsAsCrossVendor, false);
    assert.strictEqual(addOut.customProvider.masked, '••••7788');
    assert.ok(!JSON.stringify(addOut).includes('sk-custom-relay-key-7788'));

    // 运行时注册的 provider 也携带未核实标记与不算异厂
    const runtimeProv = providersIndex.getCustomProvider('my-relay');
    assert.ok(runtimeProv);
    assert.strictEqual(runtimeProv.vendorVerified, false);
    assert.strictEqual(runtimeProv.countsAsCrossVendor, false);
    assert.strictEqual(runtimeProv.badgeLabel, '自定义（厂商未核实）');

    // 测试连接：必须带 redirect:'error'
    const testOk = await handlers.get('keys:test')(null, { customId: 'my-relay' });
    assert.strictEqual(testOk.ok, true);
    assert.strictEqual(seenFetches[0].redirect, 'error');

    // 重定向拒绝测试
    const testRedir = await handlers.get('keys:test')(null, {
      baseUrl: 'https://redirect-trap.example.com/v1/chat/completions',
      apiKey: 'sk-trap-secret-9999',
      declaredVendor: 'other',
    });
    assert.strictEqual(testRedir.ok, false);
    assert.ok(!String(testRedir.detail || '').includes('sk-trap-secret-9999'));

    // 清理自定义接入
    const rmOut = await handlers.get('keys:remove-custom')(null, { id: 'my-relay' });
    assert.strictEqual(rmOut.ok, true);
    assert.strictEqual(providersIndex.getCustomProvider('my-relay'), null);
  } finally {
    rmDirSafe(dir);
  }
});

test('B2 ③ 接入向导数据（keys:guide）覆盖主流厂商申请链接与价格档', async () => {
  const handlers = new Map();
  keysIpc.register({ handle: (ch, fn) => handlers.set(ch, fn), removeHandler: () => {} }, { syncCustomOnRegister: false });
  const guideRes = await handlers.get('keys:guide')(null);
  assert.strictEqual(guideRes.ok, true);
  assert.strictEqual(guideRes.guides.length, PROVIDER_ONBOARDING_GUIDE.length);
  for (const g of guideRes.guides) {
    assert.ok(g.applyUrl.startsWith('https://'));
    assert.ok(g.priceTier && g.priceNote && g.checkedAt);
  }
});

test('B2 ④ 余额 IPC（ipc/balance.js）：DeepSeek/Kimi 走官方余额接口，其余本地计数标估算', async () => {
  const dir = mkTmpDir('my-agent-b2-bal-');
  const secretsPath = path.join(dir, 'secrets.enc.json');
  const balancePath = path.join(dir, 'balance-estimates.json');
  try {
    const store = createSecretStore({
      storePath: secretsPath,
      safeStorageImpl: makeMockSafeStorage(),
      envMod: { get: () => '' },
    });
    store.setProviderKey({ providerId: 'deepseek', apiKey: 'sk-ds-bal-1234' });
    store.setProviderKey({ providerId: 'kimi', apiKey: 'sk-km-bal-5678' });
    store.setProviderKey({ providerId: 'doubao', apiKey: 'ark-db-bal-9012' });

    const fakeHttpGet = async (url) => {
      if (url.includes('api.deepseek.com')) {
        return {
          ok: true,
          status: 200,
          json: {
            is_available: true,
            balance_infos: [{ currency: 'CNY', total_balance: '18.50' }],
          },
        };
      }
      if (url.includes('api.moonshot.cn')) {
        return {
          ok: true,
          status: 200,
          json: {
            code: 0,
            status: true,
            data: { available_balance: 32.4 },
          },
        };
      }
      return { ok: false, status: 404, json: null };
    };

    const handlers = new Map();
    const fakeIpc = {
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
    };
    const reg = balanceIpc.register(fakeIpc, {
      secretStore: store,
      estimateStorePath: balancePath,
      httpGet: fakeHttpGet,
    });
    assert.deepStrictEqual(reg.channels.sort(), ['balance:get', 'balance:record', 'balance:reset-estimates']);

    // 给豆包记录 2 次本地使用
    await handlers.get('balance:record')(null, { providerId: 'doubao', inputTokens: 50000, outputTokens: 10000 });
    await handlers.get('balance:record')(null, { providerId: 'doubao', inputTokens: 50000, outputTokens: 10000 });

    const all = await handlers.get('balance:get')(null, {});
    assert.strictEqual(all.ok, true);

    const ds = all.items.find((i) => i.providerId === 'deepseek');
    assert.strictEqual(ds.source, 'official-api');
    assert.strictEqual(ds.isEstimate, false);
    assert.strictEqual(ds.balance, 18.5);
    assert.ok(ds.displayText.includes('¥18.50') && ds.displayText.includes('官方余额'));

    const km = all.items.find((i) => i.providerId === 'kimi');
    assert.strictEqual(km.source, 'official-api');
    assert.strictEqual(km.isEstimate, false);
    assert.strictEqual(km.balance, 32.4);
    assert.ok(km.displayText.includes('¥32.40') && km.displayText.includes('官方余额'));

    const db = all.items.find((i) => i.providerId === 'doubao');
    assert.strictEqual(db.source, 'local-estimate');
    assert.strictEqual(db.isEstimate, true);
    assert.strictEqual(db.calls, 2);
    assert.ok(db.displayText.includes('本地估算') && db.displayText.includes('2 次调用'));

    // 重置估算
    await handlers.get('balance:reset-estimates')(null, { providerId: 'doubao' });
    const dbAfter = (await handlers.get('balance:get')(null, { providerId: 'doubao' })).items[0];
    assert.strictEqual(dbAfter.calls, 0);
  } finally {
    rmDirSafe(dir);
  }
});

async function main() {
  let passed = 0;
  let failed = 0;
  console.log('\n— B2：用户自接 API（safeStorage 加密、末 4 位掩码、.env 兼容、自定义 HTTPS/未核实、向导与官方/估算余额 IPC） —');
  for (const t of TESTS) {
    try {
      await t.fn();
      console.log(`  ok  ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`  FAIL ${t.name}`);
      console.error('      ', err && err.stack ? err.stack : err);
      failed += 1;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  main();
}

module.exports = { TESTS, main };
