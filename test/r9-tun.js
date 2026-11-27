// R9-W3 回归测试：Clash TUN Fake-IP 检测 + 老板一次性信任（workers/sandbox/tun-detect.js）。
//
// 覆盖：① 198.18.0.0/15 判定与地址分类边界；② 检测在 fake/clean/unknown/混合/超时/坏解析器下的结论；
// ③ 网络指纹的稳定性（顺序、MAC、IPv6 抖动不变）与敏感性（换 IP、改 DNS、utun 起落会变）；
// ④ 默认不信任；⑤ 必须老板显式 confirm 才能 grant，且只在真检测到 Fake-IP 时可用；
// ⑥ 指纹变化即自动撤销并黏住，需重新确认；⑦ 到期、显式撤销；⑧ 网络变干净即撤销；
// ⑨ 检测暂时失败只拒本次、不撤销；⑩ 伪造/篡改的信任记录不能恢复；⑪ 启动器参数守卫与端到端落值。
//
// 全部离线：解析器、网卡快照、DNS 服务器列表、时钟全部注入；不联网、不写文件、不读凭证、不调模型。
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const {
  FAKE_IP_CIDR,
  DEFAULT_MAX_TRUST_MS,
  REASONS,
  isFakeIpAddress,
  classifyAddress,
  detectFakeIp,
  collectNetworkFingerprint,
  checkTrustRecord,
  createTrustGate,
  applyTrustToLauncherSpec,
  formatTrustStatus,
} = require('../workers/sandbox/tun-detect');

const NXDOMAIN_HOST = 'r9-tun-fixed.invalid';

// 假网卡快照：lo0（回环，必须被忽略）+ en0（物理网卡）+ utun4（Clash TUN）。
function ifaces(opts = {}) {
  const {
    en0Address = '192.168.1.23',
    en0Netmask = '255.255.255.0',
    utun = true,
    utunAddress = '198.18.0.1',
    utunName = 'utun4',
    extra = {},
    en0Mac = 'aa:aa:aa:aa:aa:aa',
    en0IPv6 = 'fe80::1234',
  } = opts;
  const out = {
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true, mac: '00:00:00:00:00:00' }],
    en0: [{ address: en0Address, netmask: en0Netmask, family: 'IPv4', internal: false, mac: en0Mac }],
  };
  if (en0IPv6 !== null) {
    out.en0.push({ address: en0IPv6, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false, mac: en0Mac, scopeid: 5 });
  }
  if (utun) {
    out[utunName] = [{ address: utunAddress, netmask: '255.255.0.0', family: 'IPv4', internal: false, mac: '00:00:00:00:00:00' }];
  }
  return { ...out, ...extra };
}

// 假解析器：表里有就返回/抛，没有就 NXDOMAIN（模拟真 DNS 对 .invalid 的回答）。
function makeResolver(table, calls) {
  return async (host) => {
    if (calls) calls.push(host);
    if (Object.prototype.hasOwnProperty.call(table, host)) {
      const value = table[host];
      if (value instanceof Error) throw value;
      if (typeof value === 'function') return value(host);
      return value;
    }
    const err = new Error(`getaddrinfo ENOTFOUND ${host}`);
    err.code = 'ENOTFOUND';
    throw err;
  };
}

function nxdomain() {
  const err = new Error('getaddrinfo ENOTFOUND');
  err.code = 'ENOTFOUND';
  return err;
}

// Fake-IP 网络的解析结果。
const FAKE_TABLE = {
  'registry.npmjs.org': ['198.18.0.5'],
  'example.com': ['198.18.0.6'],
  [NXDOMAIN_HOST]: ['198.18.0.7'],
};

// 正常公网网络：真的 NXDOMAIN。
const CLEAN_TABLE = {
  'registry.npmjs.org': ['104.16.24.34'],
  'example.com': ['93.184.216.34'],
  [NXDOMAIN_HOST]: nxdomain(),
};

function makeClock(start = 1764200000000) {
  const clock = { t: start };
  clock.now = () => clock.t;
  clock.advance = (ms) => { clock.t += ms; };
  return clock;
}

function makeGate(extra = {}) {
  const clock = extra.clock || makeClock();
  const gate = createTrustGate({
    resolve4: extra.resolve4 || makeResolver(extra.table || FAKE_TABLE),
    networkInterfaces: extra.networkInterfaces || (() => ifaces(extra.ifacesOpts || {})),
    dnsServers: extra.dnsServers || (() => ['192.168.1.1', '8.8.8.8']),
    platform: () => 'darwin',
    now: clock.now,
    maxTrustMs: extra.maxTrustMs || 60 * 60 * 1000,
    probeTimeoutMs: extra.probeTimeoutMs || 200,
    randomLabel: () => 'fixed',
  });
  return { gate, clock };
}

async function runRound9TunTests(test) {
  // -------------------------------------------------------------------------
  // ① 地址判定
  // -------------------------------------------------------------------------
  await test('R9W3-1 198.18.0.0/15 判定与分类边界', async () => {
    assert.strictEqual(FAKE_IP_CIDR, '198.18.0.0/15');
    assert.strictEqual(isFakeIpAddress('198.18.0.0'), true);
    assert.strictEqual(isFakeIpAddress('198.18.0.1'), true);
    assert.strictEqual(isFakeIpAddress('198.19.255.255'), true);
    assert.strictEqual(isFakeIpAddress('198.17.255.255'), false, '198.17/16 是公网，不能误判');
    assert.strictEqual(isFakeIpAddress('198.20.0.0'), false);
    assert.strictEqual(isFakeIpAddress('::ffff:198.18.0.1'), false, 'IPv6 形式一律不认');
    assert.strictEqual(isFakeIpAddress('198.018.0.1'), false);
    assert.strictEqual(isFakeIpAddress(null), false);
    assert.strictEqual(classifyAddress('198.18.0.9'), 'fake_ip');
    assert.strictEqual(classifyAddress('104.16.24.34'), 'public');
    assert.strictEqual(classifyAddress('192.168.1.1'), 'private');
    assert.strictEqual(classifyAddress('127.0.0.1'), 'loopback');
    assert.strictEqual(classifyAddress('169.254.10.1'), 'private');
    assert.strictEqual(classifyAddress('fe80::1'), 'ipv6');
    assert.strictEqual(classifyAddress('not-an-ip'), 'invalid');
  });

  // -------------------------------------------------------------------------
  // ② 检测
  // -------------------------------------------------------------------------
  await test('R9W3-2 两个正常探针都解析到 Fake-IP → fake_ip', async () => {
    const calls = [];
    const det = await detectFakeIp({
      resolve4: makeResolver(FAKE_TABLE, calls),
      probeHosts: ['registry.npmjs.org', 'example.com'],
      probeTimeoutMs: 200,
      randomLabel: () => 'fixed',
      networkInterfaces: () => ifaces(),
      now: makeClock().now,
    });
    assert.strictEqual(det.verdict, 'fake_ip');
    assert.strictEqual(det.fakeIpDetected, true);
    assert.strictEqual(det.cidr, '198.18.0.0/15');
    assert.strictEqual(det.tunHint, true);
    assert.strictEqual(det.partial, false);
    assert.strictEqual(det.probes.length, 3, '2 个域名 + 1 个 .invalid 随机名');
    assert.strictEqual(det.probes.filter((p) => p.classes.includes('fake_ip')).length, 3);
    assert.ok(calls.includes('registry.npmjs.org'));
    assert.ok(det.probes.every((p) => p.error === null));
    assert.ok(typeof det.checkedAt === 'string' && det.checkedAt.endsWith('Z'));
  });

  await test('R9W3-3 正常网络（.invalid 正常 NXDOMAIN）→ clean', async () => {
    const det = await detectFakeIp({
      resolve4: makeResolver(CLEAN_TABLE),
      probeHosts: ['registry.npmjs.org', 'example.com'],
      probeTimeoutMs: 200,
      randomLabel: () => 'fixed',
      networkInterfaces: () => ifaces({ utun: false }),
      now: makeClock().now,
    });
    assert.strictEqual(det.verdict, 'clean');
    assert.strictEqual(det.fakeIpDetected, false);
    assert.strictEqual(det.tunHint, false);
    assert.strictEqual(det.partial, true, 'NXDOMAIN 记了 error，但属于预期');
    const nx = det.probes.find((p) => p.kind === 'nonexistent');
    assert.strictEqual(nx.error.code, 'ENOTFOUND');
  });

  await test('R9W3-4 全部解析失败 → unknown（fail-closed）', async () => {
    const det = await detectFakeIp({
      resolve4: async () => { throw nxdomain(); },
      probeHosts: ['registry.npmjs.org', 'example.com'],
      probeTimeoutMs: 200,
      randomLabel: () => 'fixed',
      networkInterfaces: () => ifaces(),
      now: makeClock().now,
    });
    assert.strictEqual(det.verdict, 'unknown');
    assert.strictEqual(det.fakeIpDetected, false);
    assert.strictEqual(det.partial, true);
  });

  await test('R9W3-5 混合（一个 Fake-IP、一个公网）→ 保守判 fake_ip', async () => {
    const det = await detectFakeIp({
      resolve4: makeResolver({ 'registry.npmjs.org': ['198.18.0.5'], 'example.com': ['93.184.216.34'] }),
      probeHosts: ['registry.npmjs.org', 'example.com'],
      probeTimeoutMs: 200,
      probeNonexistent: false,
      networkInterfaces: () => ifaces(),
      now: makeClock().now,
    });
    assert.strictEqual(det.verdict, 'fake_ip', '只要一条落在 198.18/15 就不能当正常网络');
    assert.strictEqual(det.probes.length, 2);
  });

  await test('R9W3-6 只有 .invalid 随机名回 Fake-IP 也判 fake_ip（Clash 特征）', async () => {
    const det = await detectFakeIp({
      resolve4: makeResolver({
        'registry.npmjs.org': ['104.16.24.34'],
        'example.com': ['93.184.216.34'],
        [NXDOMAIN_HOST]: ['198.18.0.7'],
      }),
      probeHosts: ['registry.npmjs.org', 'example.com'],
      probeTimeoutMs: 200,
      randomLabel: () => 'fixed',
      networkInterfaces: () => ifaces(),
      now: makeClock().now,
    });
    assert.strictEqual(det.verdict, 'fake_ip');
    const nx = det.probes.find((p) => p.kind === 'nonexistent');
    assert.ok(nx.classes.includes('fake_ip'));
  });

  await test('R9W3-7 解析超时 → unknown 且不挂住进程', async () => {
    const clock = makeClock();
    const started = Date.now();
    const det = await detectFakeIp({
      resolve4: () => new Promise(() => {}),
      probeHosts: ['registry.npmjs.org'],
      probeTimeoutMs: 30,
      probeNonexistent: false,
      networkInterfaces: () => ifaces(),
      now: clock.now,
    });
    const wall = Date.now() - started;
    assert.strictEqual(det.verdict, 'unknown');
    assert.strictEqual(det.probes[0].error.code, 'DNS_TIMEOUT');
    assert.ok(wall < 2000, `超时必须按注入的 probeTimeoutMs 生效（实际 ${wall}ms）`);
  });

  await test('R9W3-8 解析器返回非数组 → 记 error，不抛出', async () => {
    const det = await detectFakeIp({
      resolve4: async () => '198.18.0.5',
      probeHosts: ['registry.npmjs.org'],
      probeTimeoutMs: 200,
      probeNonexistent: false,
      networkInterfaces: () => ifaces(),
      now: makeClock().now,
    });
    assert.strictEqual(det.verdict, 'unknown');
    assert.strictEqual(det.probes[0].error.code, 'BAD_RESOLVER_RESULT');
  });

  await test('R9W3-9 非法 probeHosts 直接拒绝（不接受 IP/通配/空表）', async () => {
    for (const bad of [[], ['bad host'], ['1.2.3.4'], ['*.example.com'], new Array(9).fill('example.com')]) {
      await assert.rejects(
        () => detectFakeIp({ resolve4: async () => [], probeHosts: bad, networkInterfaces: () => ifaces() }),
        TypeError,
        `应拒绝 ${JSON.stringify(bad)}`
      );
    }
  });

  // -------------------------------------------------------------------------
  // ③ 指纹
  // -------------------------------------------------------------------------
  await test('R9W3-10 指纹：键序/地址序/MAC/IPv6 抖动都不变', async () => {
    const a = collectNetworkFingerprint({
      networkInterfaces: () => ifaces(),
      dnsServers: () => ['192.168.1.1', '8.8.8.8'],
      platform: () => 'darwin',
    });
    const reordered = {
      utun4: [{ address: '198.18.0.1', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
      en0: [
        { address: 'fe80::9999', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false, mac: 'ff:ff:ff:ff:ff:ff' },
        { address: '192.168.1.23', netmask: '255.255.255.0', family: 4, internal: false, mac: 'ff:ff:ff:ff:ff:ff' },
      ],
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    };
    const b = collectNetworkFingerprint({
      networkInterfaces: () => reordered,
      dnsServers: () => ['8.8.8.8', '192.168.1.1', '192.168.1.1'],
      platform: () => 'darwin',
    });
    assert.strictEqual(a.digest, b.digest, 'MAC/IPv6/键序变化不得改变网络指纹');
    assert.match(a.digest, /^[0-9a-f]{64}$/);
    assert.deepStrictEqual(a.components.dnsServers, ['192.168.1.1', '8.8.8.8']);
    assert.deepStrictEqual(a.components.ipv4, ['en0|192.168.1.23/255.255.255.0']);
    assert.deepStrictEqual(a.components.utun.addrs, ['198.18.0.1/255.255.0.0']);
  });

  await test('R9W3-11 指纹：换 IP / 改 DNS / utun 起落会变，utun 改名不变', async () => {
    const base = (opts, dns = ['192.168.1.1', '8.8.8.8']) => collectNetworkFingerprint({
      networkInterfaces: () => ifaces(opts),
      dnsServers: () => dns,
      platform: () => 'darwin',
    }).digest;
    const d0 = base({});
    assert.notStrictEqual(d0, base({ en0Address: '192.168.1.24' }), '换 DHCP 地址必须变');
    assert.notStrictEqual(d0, base({}, ['192.168.1.1']), 'DNS 服务器变化必须变');
    assert.notStrictEqual(d0, base({ utun: false }), 'utun 消失必须变');
    assert.notStrictEqual(d0, base({ utunAddress: '198.18.0.2' }), 'utun 地址变化必须变');
    assert.strictEqual(d0, base({ utunName: 'utun9' }), 'utunN 编号重排不得误撤销');
    assert.strictEqual(d0, base({ en0Mac: '11:22:33:44:55:66' }), '私有 MAC 抖动不得误撤销');
  });

  // -------------------------------------------------------------------------
  // ④⑤ 默认拒绝 / grant
  // -------------------------------------------------------------------------
  await test('R9W3-12 默认不信任：老板没确认时一律 false', async () => {
    const { gate } = makeGate();
    const decision = await gate.resolveLauncherTrust();
    assert.strictEqual(decision.allowed, false);
    assert.strictEqual(decision.trustFakeIp, false);
    assert.strictEqual(decision.reason, REASONS.NOT_GRANTED);
    assert.strictEqual(decision.detection.verdict, 'fake_ip', '即使检测到 Fake-IP 也仍然拒绝');
    assert.strictEqual(gate.peek().granted, false);
  });

  await test('R9W3-13 grant 必须老板字面量确认（confirm===true）', async () => {
    const { gate } = makeGate();
    for (const opts of [undefined, {}, { confirm: false }, { confirm: 'true' }, { confirm: 1 }]) {
      await assert.rejects(() => gate.grant(opts), (err) => err.code === 'TRUST_REQUIRES_CONFIRMATION');
    }
    assert.strictEqual(gate.peek().granted, false);
  });

  await test('R9W3-14 clean / unknown 网络不能 grant（信任只对 Fake-IP 有意义）', async () => {
    const clean = makeGate({ table: CLEAN_TABLE });
    await assert.rejects(() => clean.gate.grant({ confirm: true }), (err) => {
      assert.strictEqual(err.code, 'TRUST_NOT_APPLICABLE');
      assert.strictEqual(err.detection.verdict, 'clean');
      return true;
    });
    const unknown = makeGate({ resolve4: async () => { throw nxdomain(); } });
    await assert.rejects(() => unknown.gate.grant({ confirm: true }), (err) => err.code === 'TRUST_NOT_APPLICABLE');
    assert.strictEqual(clean.gate.peek().granted, false);
    assert.strictEqual(unknown.gate.peek().granted, false);
  });

  await test('R9W3-15 grant 成功：记录绑定当前指纹、有效期与证据', async () => {
    const { gate, clock } = makeGate({ maxTrustMs: 60 * 60 * 1000 });
    const decision = await gate.grant({ confirm: true });
    assert.strictEqual(decision.allowed, true);
    assert.strictEqual(decision.trustFakeIp, true);
    assert.strictEqual(decision.reason, REASONS.TRUSTED);
    const rec = decision.record;
    assert.match(rec.id, /^[0-9a-f]{32}$/);
    assert.strictEqual(rec.version, 1);
    assert.strictEqual(rec.verdict, 'fake_ip');
    assert.strictEqual(rec.digest, decision.fingerprintDigest);
    assert.deepStrictEqual(gate.fingerprint().digest, rec.digest);
    assert.strictEqual(rec.grantedAt, clock.t);
    assert.strictEqual(rec.expiresAt - rec.grantedAt, 60 * 60 * 1000);
    assert.strictEqual(rec.cidr, FAKE_IP_CIDR);
    assert.ok(rec.evidence.some((e) => e.host === 'registry.npmjs.org' && e.classes.includes('fake_ip')));
    assert.strictEqual(rec.evidence.some((e) => 'addresses' in e), false, '证据只留域名与分类，不留具体地址');
    assert.strictEqual(rec.tunHint, true);
    assert.strictEqual(Object.isFrozen(decision), true);
    assert.strictEqual(Object.isFrozen(rec), true);

    const again = await gate.resolveLauncherTrust();
    assert.strictEqual(again.allowed, true);
    assert.strictEqual(again.trustFakeIp, true);
    assert.strictEqual(again.reason, REASONS.TRUSTED);
  });

  await test('R9W3-16 指纹变化 → 自动撤销且黏住，必须重新确认', async () => {
    let net = ifaces();
    const gate = createTrustGate({
      resolve4: makeResolver(FAKE_TABLE),
      networkInterfaces: () => net,
      dnsServers: () => ['192.168.1.1', '8.8.8.8'],
      platform: () => 'darwin',
      now: makeClock().now,
      maxTrustMs: 60 * 60 * 1000,
      probeTimeoutMs: 200,
      randomLabel: () => 'fixed',
    });
    const events = [];
    gate.onRevoke((ev) => events.push(ev));

    assert.strictEqual((await gate.grant({ confirm: true })).allowed, true);
    net = ifaces({ en0Address: '10.0.0.77' }); // 换到另一个网络
    const after = await gate.evaluate();
    assert.strictEqual(after.allowed, false);
    assert.strictEqual(after.trustFakeIp, false);
    assert.strictEqual(after.reason, REASONS.FINGERPRINT_CHANGED);
    assert.strictEqual(after.revoked, true);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].reason, REASONS.FINGERPRINT_CHANGED);

    // 撤销黏住：网络改回原样也不恢复
    net = ifaces();
    const back = await gate.evaluate();
    assert.strictEqual(back.allowed, false);
    assert.strictEqual(back.reason, REASONS.REVOKED, '撤销是黏性的，必须老板重新确认');
    assert.strictEqual(events.length, 1, '撤销事件只发一次');

    // 重新确认后恢复
    const regrant = await gate.grant({ confirm: true });
    assert.strictEqual(regrant.allowed, true);
    assert.notStrictEqual(regrant.record.id, after.record && after.record.id);
  });

  await test('R9W3-17 到期 → expired，且不撤销记录（再确认即可续）', async () => {
    const clock = makeClock();
    const { gate } = makeGate({ clock, maxTrustMs: 60 * 1000 });
    assert.strictEqual((await gate.grant({ confirm: true })).allowed, true);
    clock.advance(59 * 1000);
    assert.strictEqual((await gate.evaluate()).allowed, true);
    clock.advance(2 * 1000);
    const expired = await gate.evaluate();
    assert.strictEqual(expired.allowed, false);
    assert.strictEqual(expired.reason, REASONS.EXPIRED);
    assert.strictEqual(gate.peek().revoked, false, '到期不是撤销');
  });

  await test('R9W3-18 显式撤销 + onRevoke 幂等 + 退订生效', async () => {
    const { gate } = makeGate();
    const events = [];
    const off = gate.onRevoke((ev) => events.push(ev));
    await gate.grant({ confirm: true });
    gate.revoke('operator_revoked');
    assert.strictEqual((await gate.evaluate()).allowed, false);
    gate.revoke('operator_revoked');
    assert.strictEqual(events.length, 1, '重复撤销不得重复派发');
    off();
    await gate.grant({ confirm: true });
    gate.revoke('x');
    assert.strictEqual(events.length, 1, '退订后不再收到');
    assert.strictEqual(gate.peek().revokedReason, 'x');
  });

  await test('R9W3-19 网络变干净（指纹不变）→ fake_ip_not_detected 撤销', async () => {
    const table = { ...FAKE_TABLE };
    const { gate } = makeGate({ resolve4: makeResolver(table) });
    assert.strictEqual((await gate.grant({ confirm: true })).allowed, true);
    table['registry.npmjs.org'] = ['104.16.24.34'];
    table['example.com'] = ['93.184.216.34'];
    table[NXDOMAIN_HOST] = nxdomain();
    const decision = await gate.evaluate();
    assert.strictEqual(decision.allowed, false);
    assert.strictEqual(decision.reason, REASONS.FAKE_IP_GONE);
    assert.strictEqual(decision.revoked, true);
  });

  await test('R9W3-20 检测暂时失败只拒本次、不撤销；DNS 恢复后自动可用', async () => {
    let broken = false;
    const { gate } = makeGate({
      resolve4: async (host) => {
        if (broken) throw Object.assign(new Error('dns down'), { code: 'EAI_AGAIN' });
        return makeResolver(FAKE_TABLE)(host);
      },
    });
    assert.strictEqual((await gate.grant({ confirm: true })).allowed, true);
    broken = true;
    const down = await gate.evaluate();
    assert.strictEqual(down.allowed, false);
    assert.strictEqual(down.reason, REASONS.DETECTION_UNKNOWN);
    assert.strictEqual(down.revoked, false, '一次 DNS 故障不能把老板的确认作废');
    broken = false;
    const recovered = await gate.evaluate();
    assert.strictEqual(recovered.allowed, true);
    assert.strictEqual(recovered.reason, REASONS.TRUSTED);
  });

  // -------------------------------------------------------------------------
  // ⑥ 记录完整性
  // -------------------------------------------------------------------------
  await test('R9W3-21 篡改/伪造的信任记录不能恢复', async () => {
    const { gate } = makeGate();
    const decision = await gate.grant({ confirm: true });
    const good = gate.exportTrust();

    // 换指纹的记录
    const wrongDigest = { ...good, digest: 'a'.repeat(64) };
    await assert.rejects(() => gate.importTrust(wrongDigest, { confirm: true }), (err) => err.code === 'TRUST_FINGERPRINT_CHANGED');
    // 超长有效期（超过硬上限）
    const longLived = { ...good, expiresAt: good.grantedAt + 30 * 24 * 3600 * 1000 };
    await assert.rejects(() => gate.importTrust(longLived, { confirm: true }), (err) => err.code === 'TRUST_RECORD_INVALID');
    // 没确认
    await assert.rejects(() => gate.importTrust(good, {}), (err) => err.code === 'TRUST_REQUIRES_CONFIRMATION');
    // 结构坏掉
    for (const bad of [null, 'x', { ...good, version: 2 }, { ...good, verdict: 'trusted' }, { ...good, id: 'zz' }, { ...good, expiresAt: good.grantedAt }]) {
      await assert.rejects(() => gate.importTrust(bad, { confirm: true }), (err) => err.code === 'TRUST_RECORD_INVALID');
    }
    // 闸门自己的记录没被这些失败尝试动过
    assert.strictEqual(gate.peek().record.id, decision.record.id);
    // 纯校验函数也给出同样结论
    assert.strictEqual(checkTrustRecord(null, {}).ok, false);
    assert.strictEqual(checkTrustRecord(good, { digest: gate.fingerprint().digest, now: () => good.grantedAt + 1000 }).ok, true);
  });

  await test('R9W3-22 export/import 往返：新进程恢复后仍要确认，且重新检测', async () => {
    const { gate } = makeGate();
    await gate.grant({ confirm: true });
    const exported = gate.exportTrust();

    const second = makeGate();
    const decision = await second.gate.importTrust(exported, { confirm: true });
    assert.strictEqual(decision.allowed, true);
    assert.strictEqual(decision.trustFakeIp, true);
    assert.strictEqual(second.gate.peek().record.digest, exported.digest);

    // 格式合法但网络已换的新进程：拒绝
    const third = makeGate({ ifacesOpts: { en0Address: '10.9.9.9' } });
    await assert.rejects(() => third.gate.importTrust(exported, { confirm: true }), (err) => err.code === 'TRUST_FINGERPRINT_CHANGED');
  });

  await test('R9W3-23 applyTrustToLauncherSpec：显式要求 true 但未授权必须抛错', async () => {
    const denied = Object.freeze({ allowed: false, trustFakeIp: false, reason: REASONS.NOT_GRANTED });
    const allowed = Object.freeze({ allowed: true, trustFakeIp: true, reason: REASONS.TRUSTED });

    const spec = { projectDir: '/tmp/x', trustFakeIp: true };
    assert.throws(() => applyTrustToLauncherSpec(spec, denied), (err) => err.code === 'TRUST_NOT_GRANTED');
    assert.throws(() => applyTrustToLauncherSpec(spec, null), (err) => err.code === 'TRUST_NOT_GRANTED');

    const out = applyTrustToLauncherSpec(spec, allowed);
    assert.strictEqual(out.trustFakeIp, true);
    assert.strictEqual(Object.isFrozen(out), true);
    assert.strictEqual(spec.trustFakeIp, true, '不得改动传入对象');

    assert.strictEqual(applyTrustToLauncherSpec({}, allowed).trustFakeIp, true, '未写时按闸门结论落');
    assert.strictEqual(applyTrustToLauncherSpec({}, denied).trustFakeIp, false);
    assert.strictEqual(applyTrustToLauncherSpec({ trustFakeIp: false }, allowed).trustFakeIp, false, '显式 false 优先');
    assert.strictEqual(applyTrustToLauncherSpec({ trustFakeIp: 'yes' }, denied).trustFakeIp, false, '非 true 一律不放行');
    assert.throws(() => applyTrustToLauncherSpec(null, allowed), TypeError);
  });

  await test('R9W3-24 buildLauncherSpec 端到端：未确认 false → 确认 true → 撤销 false', async () => {
    const { gate } = makeGate();
    const base = { projectDir: '/tmp/x', allowedDomains: ['registry.npmjs.org'] };
    assert.strictEqual((await gate.buildLauncherSpec(base)).trustFakeIp, false);
    await gate.grant({ confirm: true });
    assert.strictEqual((await gate.buildLauncherSpec(base)).trustFakeIp, true);
    gate.revoke('operator');
    assert.strictEqual((await gate.buildLauncherSpec(base)).trustFakeIp, false);
    await assert.rejects(() => gate.buildLauncherSpec({ ...base, trustFakeIp: true }), (err) => err.code === 'TRUST_NOT_GRANTED');
  });

  await test('R9W3-25 返回的记录是副本，改它不影响闸门', async () => {
    const { gate } = makeGate();
    const decision = await gate.grant({ confirm: true });
    try { decision.record.digest = 'b'.repeat(64); } catch (_) { /* 冻结对象严格模式下会抛 */ }
    assert.strictEqual(gate.peek().record.digest, decision.fingerprintDigest);
    const exported = gate.exportTrust();
    try { exported.expiresAt = 0; } catch (_) {}
    assert.notStrictEqual(gate.peek().record.expiresAt, 0);
  });

  // -------------------------------------------------------------------------
  // ⑦ 边界：源码约束 + 文案
  // -------------------------------------------------------------------------
  await test('R9W3-26 源码不 exec、不联网、不写文件、不在导入期做检测', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'workers', 'sandbox', 'tun-detect.js'), 'utf8');
    assert.strictEqual(/require\(\s*['"]child_process['"]\s*\)/.test(src), false, '不得 exec 任何系统命令');
    assert.strictEqual(/require\(\s*['"](http|https|net)['"]\s*\)/.test(src.replace(/require\('net'\)/g, '')) && /require\(\s*['"](http|https)['"]\s*\)/.test(src), false, '不得起网络服务/请求');
    assert.strictEqual(/require\(\s*['"]fs['"]\s*\)/.test(src), false, '模块自己不做文件 IO');
    assert.strictEqual(/shelljs|execSync|spawnSync|execFile/.test(src), false);

    // 导入期不能触发解析：构造闸门后、evaluate 之前，解析器一次都不该被调用。
    const calls = [];
    const gate = createTrustGate({
      resolve4: makeResolver(FAKE_TABLE, calls),
      networkInterfaces: () => ifaces(),
      dnsServers: () => ['192.168.1.1'],
      platform: () => 'darwin',
      now: makeClock().now,
    });
    assert.strictEqual(calls.length, 0);
    await gate.evaluate();
    assert.ok(calls.length >= 3);
  });

  await test('R9W3-27 确认卡文案：说明拒绝/撤销原因，且不含具体地址与凭证', async () => {
    const { gate } = makeGate();
    const notGranted = await gate.evaluate();
    const t1 = formatTrustStatus(notGranted);
    assert.ok(t1.includes('老板尚未确认信任'), t1);
    assert.ok(t1.includes('198.18.0.0/15'));

    const trusted = await gate.grant({ confirm: true });
    const t2 = formatTrustStatus(trusted);
    assert.ok(t2.includes('已信任'));
    assert.ok(t2.includes(trusted.fingerprintDigest.slice(0, 12)));

    gate.revoke('operator');
    assert.ok(formatTrustStatus(await gate.evaluate()).includes('重新确认'));

    const { gate: g2 } = makeGate();
    await g2.grant({ confirm: true });
    g2.revoke(REASONS.FINGERPRINT_CHANGED);
    const t4 = formatTrustStatus(await g2.evaluate());
    for (const text of [t1, t2, t4]) {
      const stripped = text.split(FAKE_IP_CIDR).join(''); // 网段本身要展示，具体地址不要
      assert.strictEqual(/198\.18\.0\.\d/.test(stripped), false, '文案不得出现具体 Fake-IP 地址');
      assert.strictEqual(/[0-9a-f]{64}/.test(text), false, '文案不得输出完整摘要');
      assert.strictEqual(/[0-9a-f]{32}/.test(text), false, '文案不得输出信任记录 id');
    }
  });
}

module.exports = { runRound9TunTests };

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const runOne = async (name, fn) => {
    try {
      await fn();
      passed += 1;
      console.log('  ok  ' + name);
    } catch (err) {
      failed += 1;
      console.log('FAIL  ' + name + '\n      ' + ((err && (err.stack || err.message)) || err));
    }
  };
  runRound9TunTests(runOne).then(() => {
    console.log(`\n=== r9-tun: ${passed} passed, ${failed} failed ===`);
    process.exit(failed ? 1 : 0);
  });
}
