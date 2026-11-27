'use strict';
// R9-E 回归测试：产品版宿主域名代理（workers/sandbox/domain-proxy.js）。
// 独立可跑：node test/r9-proxy.js。全部注入假 DNS / 假上游 socket，客户端只连 127.0.0.1，
// 零真实外网、零真实模型调用、零 .env / 凭证读取。
// 覆盖 docs/review-r9-c.md 验证清单 V2 / V3 / V4 / V6（§3.1 用例表全表驱动），
// 并先对旧原型 scripts/sandbox/domain-proxy.js 复现 P0-2 / P0-3（只读引用，不改它）。

const assert = require('assert');
const net = require('net');
const dns = require('dns');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { PassThrough } = require('stream');

const {
  DEFAULTS,
  parseAuthority,
  validateAllowedDomain,
  isAllowedAddress,
  createDomainProxy,
} = require('../workers/sandbox/domain-proxy');

const PUBLIC_IP = '93.184.216.34';
const DOMAIN = 'openapi.qoder.com.cn';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 2000, step = 10) {
  const start = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - start > timeout) return false;
    await sleep(step);
  }
}

function makeLookup() {
  const pending = [];
  return {
    pending,
    lookup(host, opts, cb) { pending.push({ host, opts, cb }); },
    fire(i, err, addrs) { pending[i].cb(err, addrs); },
    fireOk(i, ip = PUBLIC_IP) { pending[i].cb(null, [{ address: ip, family: 4 }]); },
  };
}

function makeDial(mode = 'echo') {
  const calls = [];
  return {
    calls,
    dial(port, address, onConnect) {
      const up = new PassThrough();
      calls.push({ port, address, onConnect, up });
      if (mode === 'echo') setImmediate(() => onConnect());
      else if (mode === 'error') setImmediate(() => up.destroy(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })));
      return up;
    },
  };
}

function mkProxy(overrides = {}) {
  const L = makeLookup();
  const D = makeDial(overrides.dialMode || 'echo');
  const seen = [];
  const opts = {
    allowedDomains: [DOMAIN, 'api.example.com'],
    lookup: L.lookup,
    dial: D.dial,
    onEvent: (e) => seen.push(e),
    lookupTimeoutMs: 1000,
    connectTimeoutMs: 500,
    idleTimeoutMs: 500,
    maxConnectionDurationMs: 5000,
    leaseDurationMs: 10000,
    closeGraceMs: 300,
    ...overrides,
  };
  delete opts.dialMode;
  const proxy = createDomainProxy(opts);
  return { proxy, L, D, seen };
}

function connectClient(port, extra = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ port, host: '127.0.0.1', ...extra }, () => resolve(s));
    s.once('error', reject);
  });
}
// R9-H：真 TCP 上游（本机回环），用于替代 PassThrough 掩盖半关闭 / RST / 背压。
function makeRealUpstream(onSocket) {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    onSocket(sock);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      sockets,
      close: () => new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
    }));
  });
}
function makeRealDial(upstreamPort) {
  const calls = [];
  return {
    calls,
    dial(port, address, onConnect) {
      const up = net.connect({ port: upstreamPort, host: '127.0.0.1' }, onConnect);
      up.on('error', () => {});
      calls.push({ port, address, onConnect, up });
      return up;
    },
  };
}
function mkRealProxy(upstreamPort, overrides = {}) {
  const L = makeLookup();
  const D = makeRealDial(upstreamPort);
  const seen = [];
  const proxy = createDomainProxy({
    allowedDomains: [DOMAIN, 'api.example.com'],
    lookup: L.lookup,
    dial: D.dial,
    onEvent: (e) => seen.push(e),
    lookupTimeoutMs: 1000,
    connectTimeoutMs: 1000,
    idleTimeoutMs: 5000,
    maxConnectionDurationMs: 20000,
    leaseDurationMs: 30000,
    closeGraceMs: 300,
    ...overrides,
  });
  return { proxy, L, D, seen };
}
function collect(s) {
  const chunks = [];
  s.on('data', (c) => chunks.push(c));
  return { text: () => Buffer.concat(chunks).toString('latin1') };
}
function authHeader(cred) {
  return `Proxy-Authorization: Basic ${Buffer.from('my-agent:' + cred).toString('base64')}\r\n`;
}
function sendConnect(s, authority, extra = '') {
  s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${extra}\r\n`);
}
async function connectWithAuth(port, proxy, authority, extra = '') {
  const s = await connectClient(port);
  const c = collect(s);
  sendConnect(s, authority, (proxy.credential ? authHeader(proxy.credential) : '') + extra);
  return { s, c };
}
function captureUncaught() {
  const errs = [];
  const h = (e) => errs.push(e);
  process.on('uncaughtException', h);
  return { errs, stop() { process.removeListener('uncaughtException', h); } };
}
async function establish(port, proxy, L, D, authority = `${DOMAIN}:443`) {
  const before = L.pending.length;
  const { s, c } = await connectWithAuth(port, proxy, authority);
  assert.ok(await waitFor(() => L.pending.length > before), 'lookup queued');
  L.fireOk(L.pending.length - 1);
  assert.ok(await waitFor(() => c.text().includes('200 Connection Established')), 'tunnel established');
  return { s, c, up: D.calls[D.calls.length - 1].up };
}

function makeFakeClock(start = 1000000) {
  let current = start;
  let nextId = 1;
  const scheduled = new Map();
  return {
    now: () => current,
    setTimer(fn, ms) {
      const id = nextId++;
      scheduled.set(id, { fn, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimer(id) {
      scheduled.delete(id);
    },
    advance(ms) {
      const target = current + ms;
      for (;;) {
        let earliest = null;
        for (const [id, entry] of scheduled.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.entry.at || (entry.at === earliest.entry.at && id < earliest.id))) {
            earliest = { id, entry };
          }
        }
        if (!earliest) break;
        current = earliest.entry.at;
        scheduled.delete(earliest.id);
        earliest.entry.fn();
      }
      current = target;
    },
    pendingCount: () => scheduled.size,
  };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// I-P3-1：环境依赖用例找不到合适网卡时明确跳过并记原因，不算通过也不算失败。
class SkipTest extends Error {
  constructor(reason) { super(reason); this.__skip = true; this.reason = reason; }
}
function skip(reason) { throw new SkipTest(reason); }

// I-P3-1：按网段整段排除，而不是字符串前缀。198.18.0.0/15 是 Fake-IP/TUN（含 198.19.*）。
const NON_TEST_NET_V4 = new net.BlockList();
NON_TEST_NET_V4.addSubnet('198.18.0.0', 15, 'ipv4');
NON_TEST_NET_V4.addSubnet('169.254.0.0', 16, 'ipv4');

// ---------- 旧原型复现（P0-2 / P0-3）：只读引用，临时替换 dns/net 模块方法，finally 还原 ----------

test('REPRO P0-2 旧原型：close() 后迟到 DNS 回调仍拨号（信息性，结果如实记录）', async () => {
  const origLookup = dns.lookup;
  const origConnect = net.connect;
  const cap = captureUncaught();
  const pending = [];
  let dialsAfterClose = 0;
  let closeCalled = false;
  // 只拦截非回环目标：listen/测试客户端自身的 127.0.0.1 仍走真实实现。
  dns.lookup = (host, opts, cb) => {
    if (host === '127.0.0.1' || host === 'localhost') return origLookup(host, opts, cb);
    pending.push(cb);
  };
  net.connect = (...args) => {
    const opts = typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
    if (opts.host === '127.0.0.1' || opts.host === 'localhost') return origConnect(...args);
    if (closeCalled) dialsAfterClose += 1;
    const up = new PassThrough();
    up.setTimeout = () => {};
    return up;
  };
  let proto = null;
  let client = null;
  try {
    proto = require('../scripts/sandbox/domain-proxy').createDomainProxy({ allowedDomains: ['example.com'] });
    const port = await proto.listen();
    client = await connectClient(port);
    sendConnect(client, 'example.com:443');
    assert.ok(await waitFor(() => pending.length === 1), '原型 lookup 挂起');
    const closePromise = proto.close();
    closeCalled = true;
    pending[0](null, PUBLIC_IP);
    await sleep(50);
    const resolved = await Promise.race([closePromise.then(() => true), sleep(400).then(() => false)]);
    const reproduced = dialsAfterClose > 0;
    console.log(`    [REPRO P0-2] ${reproduced ? '复现成功' : '未复现（如实降级）'}：close 后拨号 ${dialsAfterClose} 次；close() 400ms 内 resolve=${resolved}`);
    assert.ok(reproduced, '预期旧原型在 close 后仍拨号（P0-2）');
  } finally {
    if (client) client.destroy();
    if (proto) await Promise.race([proto.close(), sleep(300)]);
    dns.lookup = origLookup;
    net.connect = origConnect;
    cap.stop();
  }
});

test('REPRO P0-3 旧原型：解析期间客户端 RST（信息性，结果如实记录）', async () => {
  const origLookup = dns.lookup;
  const origConnect = net.connect;
  const cap = captureUncaught();
  const pending = [];
  dns.lookup = (host, opts, cb) => {
    if (host === '127.0.0.1' || host === 'localhost') return origLookup(host, opts, cb);
    pending.push(cb);
  };
  net.connect = (...args) => {
    const opts = typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
    if (opts.host === '127.0.0.1' || opts.host === 'localhost') return origConnect(...args);
    const up = new PassThrough();
    up.setTimeout = () => {};
    return up;
  };
  let proto = null;
  try {
    proto = require('../scripts/sandbox/domain-proxy').createDomainProxy({ allowedDomains: ['example.com'] });
    const port = await proto.listen();
    const client = await connectClient(port);
    sendConnect(client, 'example.com:443');
    assert.ok(await waitFor(() => pending.length === 1), '原型 lookup 挂起');
    client.resetAndDestroy();
    await sleep(150);
    const rst = cap.errs.filter((e) => e && (e.code === 'ECONNRESET' || /ECONNRESET/.test(String(e.message))));
    const reproduced = rst.length > 0;
    console.log(`    [REPRO P0-3] ${reproduced ? '复现成功' : '未复现（Node 保留了错误处理，按 review 降为 P2）'}：uncaughtException ${cap.errs.length} 个（ECONNRESET ${rst.length}）`);
    // R9-H（F-P3-3）：这条不是「永远通过的信息性测试」，旧原型在本机必须复现 RST 崩溃路径。
    assert.ok(reproduced, `旧原型应复现 P0-3（uncaught ECONNRESET），实际 0（可能是 Node 版本行为变化，需重评 P0-3）`);
  } finally {
    if (proto) await Promise.race([proto.close(), sleep(300)]);
    dns.lookup = origLookup;
    net.connect = origConnect;
    cap.stop();
  }
});

// ---------- V6：authority 解析（review §3.1 全表，解析层） ----------

test('V6-parse authority 严格解析表驱动', () => {
  const valid = [
    [`${DOMAIN}:443`, DOMAIN, 443],
    [`${DOMAIN.toUpperCase()}:443`, DOMAIN, 443],
    [`${DOMAIN}.:443`, DOMAIN, 443],
    ['api.example.com:8443', 'api.example.com', 8443],
    ['evil.com:443', 'evil.com', 443],
    ['localhost:443', 'localhost', 443],
    ['0x7f.1:443', '0x7f.1', 443],
  ];
  for (const [raw, host, port] of valid) {
    const r = parseAuthority(raw);
    assert.ok(r, `应解析成功: ${raw}`);
    assert.strictEqual(r.host, host);
    assert.strictEqual(r.port, port);
  }
  const invalid = [
    DOMAIN,
    `${DOMAIN}:0x1bb`,
    `${DOMAIN}:443.0`,
    `${DOMAIN}:+443`,
    `${DOMAIN}: 443`,
    `${DOMAIN}:0443`,
    `${DOMAIN}:0`,
    `${DOMAIN}:65536`,
    `${DOMAIN}:99999`,
    `[${DOMAIN}]:443`,
    `user@${DOMAIN}:443`,
    `${DOMAIN}..:443`,
    `openapi..qoder.com.cn:443`,
    `.${DOMAIN}:443`,
    `${DOMAIN}:443:443`,
    '127.0.0.1:443',
    '[::1]:443',
    'boo\u212A.example.com:443',
    'api.\u212Aimi.com:443',
    `${DOMAIN}:443\r\n`,
    '',
    ':443',
    null,
    undefined,
    123,
  ];
  for (const raw of invalid) {
    assert.strictEqual(parseAuthority(raw), null, `应拒绝: ${JSON.stringify(raw)}`);
  }
});

test('V6-e2e CONNECT 用例表驱动（review §3.1 全部行）', async () => {
  const { proxy, L } = mkProxy({ allowedDomains: [DOMAIN, 'api.kimi.com'] });
  const port = await proxy.listen();
  const rows = [
    ['evil.com:443', '403', 'blocked_allowlist'],
    [`${DOMAIN}.evil.com:443`, '403', 'blocked_allowlist'],
    [`x${DOMAIN}:443`, '403', 'blocked_allowlist'],
    [`${DOMAIN.toUpperCase()}:443`, '200', 'ok', DOMAIN],
    [`${DOMAIN}.:443`, '200', 'ok', DOMAIN],
    [`${DOMAIN}..:443`, '400', 'bad_authority'],
    [`${DOMAIN}:0x1bb`, '400', 'bad_authority'],
    [`${DOMAIN}:443.0`, '400', 'bad_authority'],
    [`${DOMAIN}:+443`, '400', 'bad_authority'],
    [`${DOMAIN}: 443`, '400', 'bad_request'],
    [DOMAIN, '400', 'bad_authority'],
    [`[${DOMAIN}]:443`, '400', 'bad_authority'],
    [`user@${DOMAIN}:443`, '400', 'bad_authority'],
    ['127.0.0.1:443', '400', 'bad_authority'],
    ['[::1]:443', '400', 'bad_authority'],
    ['localhost:443', '403', 'blocked_allowlist'],
    ['0x7f.1:443', '403', 'blocked_allowlist'],
    [`api.\u212Aimi.com:443`, '400', 'bad_request'],
    [`${DOMAIN}:80`, '403', 'blocked_allowlist'],
  ];
  try {
    for (const [authority, status, reason, lookupHost] of rows) {
      const before = L.pending.length;
      const { s, c } = await connectWithAuth(port, proxy, authority);
      if (status === '200') {
        assert.ok(await waitFor(() => L.pending.length > before), `lookup queued: ${authority}`);
        const req = L.pending[L.pending.length - 1];
        assert.strictEqual(req.host, lookupHost, '规范化后的同一串用于解析');
        assert.deepStrictEqual(req.opts, { all: true, family: 4 }, '必须 all:true + family:4');
        L.fireOk(L.pending.length - 1);
      }
      assert.ok(await waitFor(() => c.text().includes(`HTTP/1.1 ${status}`)), `期望 ${status}: ${authority}，实际 ${JSON.stringify(c.text())}`);
      const evs = proxy.getEvents();
      assert.strictEqual(evs[evs.length - 1].reason, reason, `reason: ${authority}`);
      s.destroy();
      await sleep(5);
    }
  } finally {
    await proxy.close();
  }
});

// ---------- V4：地址判定（只放公网单播） ----------

test('V4-address 地址表驱动（默认拒 / 公网放 / Fake-IP 开关）', () => {
  const denied = [
    '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::',
    'ff02::1', 'fec0::', 'fc00::1', 'fd00::1', 'fe80::1',
    '0.0.0.0', '0.1.2.3', '255.255.255.255', '100.64.0.1', '198.51.100.1', '203.0.113.1',
    '192.0.0.1', '192.0.2.1', '192.88.99.1', '224.0.0.1', '240.0.0.1',
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.255', '169.254.1.1', '192.168.1.1',
    'not-an-ip', '999.1.1.1', '1.2.3', '0x7f.1', '', null, undefined, 123,
  ];
  for (const ip of denied) {
    assert.strictEqual(isAllowedAddress(ip), false, `默认应拒: ${JSON.stringify(ip)}`);
  }
  const allowed = ['93.184.216.34', '8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '198.17.255.255', '198.20.0.1'];
  for (const ip of allowed) {
    assert.strictEqual(isAllowedAddress(ip), true, `公网应放: ${ip}`);
  }
  for (const ip of ['198.18.0.1', '198.19.255.255']) {
    assert.strictEqual(isAllowedAddress(ip), false, `Fake-IP 默认拒: ${ip}`);
    assert.strictEqual(isAllowedAddress(ip, { trustFakeIp: true }), true, `显式信任才放: ${ip}`);
    assert.strictEqual(isAllowedAddress(ip, { trustFakeIp: 'yes' }), false, '非严格 true 不放');
  }
});

test('V4-group 整组校验：任一不合格整组拒，零拨号', async () => {
  const { proxy, L, D } = mkProxy();
  const port = await proxy.listen();
  try {
    const cases = [
      [[{ address: PUBLIC_IP, family: 4 }, { address: '127.0.0.1', family: 4 }], '403', 'private_ip'],
      [[{ address: PUBLIC_IP, family: 4 }, { address: '198.18.0.1', family: 4 }], '403', 'fake_ip_untrusted'],
      [[{ address: PUBLIC_IP, family: 4 }, { address: '2606:2800::1', family: 6 }], '403', 'ipv6_rejected'],
      [[{ address: '2606:2800::1', family: 6 }], '403', 'ipv6_rejected'],
      [[{ address: 'not-an-ip', family: 4 }], '502', 'dns_failed'],
      [[], '502', 'dns_failed'],
    ];
    for (const [addrs, status, reason] of cases) {
      const before = L.pending.length;
      const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
      assert.ok(await waitFor(() => L.pending.length > before));
      L.fire(L.pending.length - 1, null, addrs);
      assert.ok(await waitFor(() => c.text().includes(`HTTP/1.1 ${status}`)), `${reason}: ${JSON.stringify(c.text())}`);
      const evs = proxy.getEvents();
      assert.strictEqual(evs[evs.length - 1].reason, reason);
      s.destroy();
      await sleep(5);
    }
    const beforeErr = L.pending.length;
    const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length > beforeErr));
    L.fire(L.pending.length - 1, new Error('ENOTFOUND'));
    assert.ok(await waitFor(() => c.text().includes('HTTP/1.1 502')));
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'dns_failed');
    s.destroy();
    assert.strictEqual(D.calls.length, 0, '整组拒后零拨号');
  } finally {
    await proxy.close();
  }
});

test('V4-fakeip Fake-IP 默认拒 / trustFakeIp=true 才放（裁定 D2）', async () => {
  const a = mkProxy();
  const pa = await a.proxy.listen();
  try {
    const { s, c } = await connectWithAuth(pa, a.proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => a.L.pending.length > 0));
    a.L.fireOk(0, '198.18.0.32');
    assert.ok(await waitFor(() => c.text().includes('HTTP/1.1 403')));
    assert.strictEqual(a.proxy.getEvents().slice(-1)[0].reason, 'fake_ip_untrusted');
    assert.strictEqual(a.D.calls.length, 0);
    s.destroy();
  } finally {
    await a.proxy.close();
  }
  const b = mkProxy({ trustFakeIp: true });
  const pb = await b.proxy.listen();
  try {
    const { s, c } = await connectWithAuth(pb, b.proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => b.L.pending.length > 0));
    b.L.fireOk(0, '198.18.0.32');
    assert.ok(await waitFor(() => c.text().includes('200 Connection Established')));
    assert.strictEqual(b.D.calls[0].address, '198.18.0.32', '按数值地址拨号');
    s.destroy();
    // 即使 trustFakeIp=true，混合私网答案仍须整组拒且零新增拨号
    const before = b.L.pending.length;
    const { s: s2, c: c2 } = await connectWithAuth(pb, b.proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => b.L.pending.length > before));
    b.L.fire(b.L.pending.length - 1, null, [{ address: '198.18.0.32', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    assert.ok(await waitFor(() => c2.text().includes('HTTP/1.1 403')));
    assert.strictEqual(b.proxy.getEvents().slice(-1)[0].reason, 'private_ip');
    assert.strictEqual(b.D.calls.length, 1);
    s2.destroy();
  } finally {
    await b.proxy.close();
  }
});

// ---------- V2：P0-3 新模块解析期间 RST 不崩宿主 ----------

test('V2 解析期间客户端 RST：零 uncaughtException，代理继续服务', async () => {
  const cap = captureUncaught();
  const { proxy, L, D } = mkProxy();
  const port = await proxy.listen();
  try {
    const s1 = await connectClient(port);
    sendConnect(s1, `${DOMAIN}:443`, authHeader(proxy.credential));
    assert.ok(await waitFor(() => L.pending.length === 1));
    s1.resetAndDestroy();
    await sleep(80);
    assert.strictEqual(cap.errs.length, 0, `宿主被打崩: ${cap.errs.map((e) => e.message)}`);
    L.fireOk(0);
    await sleep(30);
    assert.strictEqual(D.calls.length, 0, '客户端已死，迟到解析不拨号');
    const est = await establish(port, proxy, L, D);
    est.s.write('ping-123');
    assert.ok(await waitFor(() => est.c.text().includes('ping-123')), '隧道回显');
    est.s.destroy();
  } finally {
    await proxy.close();
    cap.stop();
  }
});

// ---------- V3：P0-2 撤销回收 ----------

test('V3a revoke 后迟到 DNS 回调：零拨号，代次递增', async () => {
  const { proxy, L, D } = mkProxy();
  const port = await proxy.listen();
  const { s } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
  assert.ok(await waitFor(() => L.pending.length === 1));
  const gen0 = proxy.generation;
  proxy.revoke();
  assert.strictEqual(proxy.generation, gen0 + 1);
  L.fireOk(0);
  await sleep(30);
  assert.strictEqual(D.calls.length, 0, '撤销后绝不拨号');
  assert.ok(s.destroyed);
  await proxy.close();
});

test('V3b close() 后迟到 DNS 回调：零拨号，close 限时 resolve', async () => {
  const { proxy, L, D } = mkProxy();
  const port = await proxy.listen();
  const { s } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
  assert.ok(await waitFor(() => L.pending.length === 1));
  const t0 = Date.now();
  await proxy.close();
  assert.ok(Date.now() - t0 < 1000, 'close 限时 resolve');
  L.fireOk(0);
  await sleep(30);
  assert.strictEqual(D.calls.length, 0);
  assert.ok(s.destroyed);
});

test('V3c 已建立隧道 revoke：两端限时销毁', async () => {
  const { proxy, L, D } = mkProxy();
  const port = await proxy.listen();
  const est = await establish(port, proxy, L, D);
  proxy.revoke();
  assert.ok(await waitFor(() => est.up.destroyed && est.s.destroyed, 500), '两端都销毁');
  const t0 = Date.now();
  await proxy.close();
  assert.ok(Date.now() - t0 < 1000);
});

test('V3d 撤销后迟到的拨号成功回调：不写 200、不建管道', async () => {
  const { proxy, L, D } = mkProxy({ dialMode: 'manual' });
  const port = await proxy.listen();
  const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
  assert.ok(await waitFor(() => L.pending.length === 1));
  L.fireOk(0);
  assert.ok(await waitFor(() => D.calls.length === 1));
  proxy.revoke();
  D.calls[0].onConnect();
  await sleep(30);
  assert.strictEqual(c.text(), '', '撤销后客户端零字节');
  assert.ok(D.calls[0].up.destroyed);
  assert.ok(s.destroyed);
  await proxy.close();
});

test('V3e 活隧道 close()：限时 resolve 且两端销毁', async () => {
  const { proxy, L, D } = mkProxy();
  const port = await proxy.listen();
  const est = await establish(port, proxy, L, D);
  const t0 = Date.now();
  await proxy.close();
  assert.ok(Date.now() - t0 < 1000, 'close 不等隧道自然结束');
  assert.ok(est.up.destroyed, '上游立即销毁');
  assert.ok(await waitFor(() => est.s.destroyed, 500), '客户端回环 socket 限时销毁');
});

// ---------- 租约认证与凭证 ----------

test('AUTH 无凭证/错凭证 407，正确凭证放行', async () => {
  const { proxy, L, D } = mkProxy();
  const port = await proxy.listen();
  try {
    const s1 = await connectClient(port);
    const c1 = collect(s1);
    sendConnect(s1, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => c1.text().includes('407')));
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'auth_failed');
    s1.destroy();
    const s2 = await connectClient(port);
    const c2 = collect(s2);
    sendConnect(s2, `${DOMAIN}:443`, authHeader('wrong-credential'));
    assert.ok(await waitFor(() => c2.text().includes('407')));
    s2.destroy();
    assert.strictEqual(L.pending.length, 0, '认证失败不进解析');
    const est = await establish(port, proxy, L, D);
    est.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('AUTH 正确凭证端到端 + requireAuth=false', async () => {
  const a = mkProxy();
  const pa = await a.proxy.listen();
  try {
    const est = await establish(pa, a.proxy, a.L, a.D);
    est.s.write('hello');
    assert.ok(await waitFor(() => est.c.text().includes('hello')));
    est.s.destroy();
  } finally {
    await a.proxy.close();
  }
  const b = mkProxy({ requireAuth: false });
  const pb = await b.proxy.listen();
  try {
    assert.strictEqual(b.proxy.credential, null);
    const s = await connectClient(pb);
    const c = collect(s);
    sendConnect(s, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => b.L.pending.length === 1));
    b.L.fireOk(0);
    assert.ok(await waitFor(() => c.text().includes('200 Connection Established')));
    s.destroy();
  } finally {
    await b.proxy.close();
  }
});

test('AUTH 凭证随机且绝不进日志/事件', async () => {
  const a = mkProxy();
  const b = mkProxy();
  assert.ok(a.proxy.credential && b.proxy.credential);
  assert.notStrictEqual(a.proxy.credential, b.proxy.credential);
  const pa = await a.proxy.listen();
  try {
    const s = await connectClient(pa);
    const c = collect(s);
    sendConnect(s, `${DOMAIN}:443`, authHeader('wrong'));
    await waitFor(() => c.text().includes('407'));
    s.destroy();
    const est = await establish(pa, a.proxy, a.L, a.D);
    est.s.destroy();
    await sleep(20);
    const dump = JSON.stringify(a.proxy.getEvents()) + JSON.stringify(a.seen) + JSON.stringify(a.proxy.getCounters());
    assert.ok(!dump.includes(a.proxy.credential), '凭证出现在日志');
  } finally {
    await a.proxy.close();
  }
  await b.proxy.close();
});

// ---------- 上限与超时 ----------

test('LIMIT 单租约连接数上限', async () => {
  const { proxy, L, D } = mkProxy({ maxLeaseConnections: 1 });
  const port = await proxy.listen();
  try {
    const est = await establish(port, proxy, L, D);
    const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => c.text().includes('503')));
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'conn_limit');
    s.destroy();
    est.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('LIMIT 在途解析上限改为有界排队（F-P1-4④）：队列内不 503', async () => {
  const { proxy, L, D } = mkProxy({ maxInflightLookups: 1, maxQueuedLookups: 4 });
  const port = await proxy.listen();
  try {
    const a = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1));
    const b = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    // 旧行为是立刻 503 dns_busy；新行为排队，客户端收不到任何响应字节。
    await sleep(80);
    assert.strictEqual(b.c.text(), '', '排队时不得回 503');
    assert.strictEqual(L.pending.length, 1, '名额满时不得并发发起第二次解析');
    assert.strictEqual(proxy.getCounters().lookup_queued, 1, '必须记录 lookup_queued');
    L.fireOk(0);
    assert.ok(await waitFor(() => a.c.text().includes('200 Connection Established')));
    assert.ok(await waitFor(() => L.pending.length === 2), '名额释放后队列中的解析启动');
    L.fireOk(1);
    assert.ok(await waitFor(() => b.c.text().includes('200 Connection Established')), '排队连接最终建立');
    assert.strictEqual(D.calls.length, 2);
    a.s.destroy();
    b.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('LIMIT 解析队列有上限：队满才 503 dns_busy，且被拒连接不占名额', async () => {
  const { proxy, L, D } = mkProxy({ maxInflightLookups: 1, maxQueuedLookups: 1 });
  const port = await proxy.listen();
  try {
    const a = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1));
    const b = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    await sleep(40);
    assert.strictEqual(b.c.text(), '', '队列还有空位，b 应排队');
    const c = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => c.c.text().includes('503')), '队满必须 503');
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'dns_busy');
    c.s.destroy();
    L.fireOk(0);
    assert.ok(await waitFor(() => a.c.text().includes('200 Connection Established')));
    assert.ok(await waitFor(() => L.pending.length === 2));
    L.fireOk(1);
    assert.ok(await waitFor(() => b.c.text().includes('200 Connection Established')));
    assert.strictEqual(D.calls.length, 2);
    a.s.destroy();
    b.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('LIMIT 解析超时只回复客户端，名额等真实回调才释放（F-P2-2）', async () => {
  const { proxy, L, D } = mkProxy({ lookupTimeoutMs: 60, maxInflightLookups: 1, maxQueuedLookups: 4 });
  const port = await proxy.listen();
  try {
    const a = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => a.c.text().includes('504'), 1000));
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'dns_timeout');
    // 超时后 libuv 线程池里的 getaddrinfo 仍在跑：在途名额不得提前释放。
    const b = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    await sleep(120);
    assert.strictEqual(L.pending.length, 1, '超时后不得立刻放进下一条解析');
    assert.strictEqual(b.c.text(), '', 'b 应仍在排队');
    L.fireOk(0); // 迟到的真实回调：释放名额，但不拨号
    await sleep(30);
    assert.strictEqual(D.calls.length, 0, '超时连接迟到回调不拨号');
    assert.ok(await waitFor(() => L.pending.length === 2), '真实回调到达后队列前进');
    L.fireOk(1);
    assert.ok(await waitFor(() => b.c.text().includes('200 Connection Established')));
    assert.strictEqual(D.calls.length, 1);
    a.s.destroy();
    b.s.destroy();
  } finally {
    await proxy.close();
  }
});

// ---------- R9-H2：R9-I 复核修复（I-P1-1 / I-P2-1 / I-P3-1） ----------

test('QUEUE 排队者关闭后队列容量必须归还（I-P1-1）：C 能接替排队，B 不解析不拨号', async () => {
  const { proxy, L, D } = mkProxy({ maxInflightLookups: 1, maxQueuedLookups: 1 });
  const port = await proxy.listen();
  try {
    const a = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1), 'A 必须占住唯一在途名额');
    const b = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => proxy.getCounters().lookup_queued === 1), 'B 必须进队列');
    assert.strictEqual(b.c.text(), '', 'B 排队期间不得收到响应');
    b.s.destroy();
    assert.ok(await waitFor(() => b.s.destroyed, 1000), 'B 客户端应已关闭');
    await sleep(60); // 等代理侧 close 处理完
    const c = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    await sleep(80);
    // 旧实现：B 只被标 dropped 不出队，队列长度仍是 1，C 立刻 503 dns_busy。
    assert.strictEqual(c.c.text(), '', '已关闭的 B 必须释放队列位，C 应排队而不是 503');
    assert.strictEqual(proxy.getCounters().dns_busy || 0, 0, '不得因已关闭的排队者报 dns_busy');
    L.fireOk(0);
    assert.ok(await waitFor(() => a.c.text().includes('200 Connection Established')), 'A 建立');
    assert.ok(await waitFor(() => L.pending.length === 2), 'A 真实回调后只启动 C 的解析');
    assert.strictEqual(L.pending.length, 2, 'B 不得发起解析');
    assert.strictEqual(D.calls.length, 1, 'B 不得拨号');
    L.fireOk(1);
    assert.ok(await waitFor(() => c.c.text().includes('200 Connection Established')), 'C 最终建立');
    assert.strictEqual(D.calls.length, 2, '只有 A、C 拨号');
    assert.strictEqual(L.pending.length, 2, '总共只应有 A、C 两次解析');
    a.s.destroy();
    c.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('QUEUE 连续多个排队者关闭后新连接仍可排队（I-P1-1）', async () => {
  const { proxy, L, D } = mkProxy({ maxInflightLookups: 1, maxQueuedLookups: 2 });
  const port = await proxy.listen();
  try {
    const a = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1), 'A 占住在途名额');
    const b = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    const c = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => (proxy.getCounters().lookup_queued || 0) === 2), 'B、C 占满队列');
    b.s.destroy();
    c.s.destroy();
    assert.ok(await waitFor(() => b.s.destroyed && c.s.destroyed, 1000));
    await sleep(60);
    const d = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    const e = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    await sleep(80);
    assert.strictEqual(d.c.text(), '', 'B、C 关闭后 D 必须能排队');
    assert.strictEqual(e.c.text(), '', 'B、C 关闭后 E 必须能排队');
    assert.strictEqual(proxy.getCounters().dns_busy || 0, 0, '不得因已关闭的排队者报 dns_busy');
    L.fireOk(0);
    assert.ok(await waitFor(() => L.pending.length === 2), 'A 回调后只启动 D');
    assert.strictEqual(D.calls.length, 1);
    L.fireOk(1);
    assert.ok(await waitFor(() => L.pending.length === 3), 'D 回调后只启动 E');
    assert.strictEqual(L.pending.length, 3, '退出的 B、C 从未解析');
    L.fireOk(2);
    assert.ok(await waitFor(() => e.c.text().includes('200 Connection Established')), 'E 最终建立');
    assert.strictEqual(D.calls.length, 3, '只应有 A、D、E 三次拨号');
    for (const s of [a.s, d.s, e.s]) s.destroy();
  } finally {
    await proxy.close();
  }
});

test('QUEUE 已开始的解析在客户端提前关闭后仍占名额，真实回调到达才前进（F-P2-2 不变）', async () => {
  const { proxy, L, D } = mkProxy({ maxInflightLookups: 1, maxQueuedLookups: 2 });
  const port = await proxy.listen();
  try {
    const a = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1), 'A 的解析已开始（占在途名额）');
    const b = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => proxy.getCounters().lookup_queued === 1), 'B 排队');
    a.s.destroy();
    assert.ok(await waitFor(() => a.s.destroyed, 1000));
    await sleep(80);
    // 已 started 的任务不得提前减在途数：B 必须继续排队。
    assert.strictEqual(L.pending.length, 1, '客户端提前关闭不得释放仍在跑的解析名额');
    assert.strictEqual(b.c.text(), '', 'B 必须继续排队，不得被提前启动或 503');
    assert.strictEqual(proxy.getCounters().dns_busy || 0, 0);
    L.fireOk(0); // A 的迟到回调：还名额，已关闭的连接不拨号
    await sleep(40);
    assert.strictEqual(D.calls.length, 0, '已关闭的 A 在回调后不得拨号');
    assert.ok(await waitFor(() => L.pending.length === 2), '真实回调后 B 才启动');
    L.fireOk(1);
    assert.ok(await waitFor(() => b.c.text().includes('200 Connection Established')), 'B 建立');
    assert.strictEqual(D.calls.length, 1);
    b.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('QUEUE 撤销后迟到 DNS 回调不拨号、不崩（I-P1-1 回归）', async () => {
  const { proxy, L, D } = mkProxy({ maxInflightLookups: 1, maxQueuedLookups: 2 });
  const port = await proxy.listen();
  const cap = captureUncaught();
  let a = null;
  try {
    a = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1));
    await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => proxy.getCounters().lookup_queued === 1));
    proxy.revoke();
    assert.ok(await waitFor(() => a.s.destroyed, 1000), '撤销必须销毁已登记连接');
    L.fireOk(0); // 迟到的真实回调：只还名额
    await sleep(40);
    assert.strictEqual(D.calls.length, 0, '撤销后迟到回调不得拨号');
    assert.strictEqual(L.pending.length, 1, '被撤销的排队者不得在撤销后发起解析');
    assert.strictEqual(cap.errs.length, 0, `撤销路径不得抛未捕获异常: ${cap.errs.map(String).join(';')}`);
  } finally {
    cap.stop();
    if (a) a.s.destroy();
    await proxy.close();
  }
});

test('QUEUE maxQueuedLookups=0 表示不排队（I-P2-1）：空闲立即解析，在途满才 503', async () => {
  assert.doesNotThrow(
    () => createDomainProxy({ allowedDomains: [DOMAIN], maxQueuedLookups: 0 }),
    '0 必须是合法配置',
  );
  const { proxy, L, D } = mkProxy({ maxInflightLookups: 1, maxQueuedLookups: 0 });
  const port = await proxy.listen();
  try {
    // 空闲 + 队列上限 0：仍必须能立即解析（旧实现在这里 0 >= 0 直接 503 dns_busy）。
    const a = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1), '队列上限 0 且空闲时必须立即发起解析');
    await sleep(40);
    assert.strictEqual(a.c.text(), '', '空闲连接不得被 503');
    assert.strictEqual(proxy.getCounters().dns_busy || 0, 0);
    // 在途已满且不允许排队：立即 503 dns_busy。
    const b = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => b.c.text().includes('503')), '在途满 + 不排队必须立即 503');
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'dns_busy');
    assert.strictEqual(L.pending.length, 1, '被拒连接不得进入解析');
    L.fireOk(0);
    assert.ok(await waitFor(() => a.c.text().includes('200 Connection Established')), 'A 正常建立');
    assert.strictEqual(D.calls.length, 1);
    a.s.destroy();
    b.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('LIMIT 单连接字节上限：超限两端销毁', async () => {
  const { proxy, L, D } = mkProxy({ maxConnectionBytes: 16 });
  const port = await proxy.listen();
  try {
    const est = await establish(port, proxy, L, D);
    est.s.write('x'.repeat(64));
    assert.ok(await waitFor(() => est.s.destroyed && est.up.destroyed, 1000));
    assert.ok(proxy.getCounters().byte_limit >= 1);
  } finally {
    await proxy.close();
  }
});

test('LIMIT 租约总字节上限：跨连接累计（双向计数）', async () => {
  const { proxy, L, D } = mkProxy({ maxLeaseBytes: 40 });
  const port = await proxy.listen();
  try {
    const e1 = await establish(port, proxy, L, D);
    e1.s.write('x'.repeat(15));
    await sleep(30);
    assert.ok(!e1.s.destroyed, '第一连接未超限');
    const e2 = await establish(port, proxy, L, D);
    e2.s.write('x'.repeat(15));
    assert.ok(await waitFor(() => e2.s.destroyed && e2.up.destroyed, 1000));
    assert.ok(proxy.getCounters().byte_limit >= 1);
    e1.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('LIMIT 租约总时长：到期 revoke，新连接被拒', async () => {
  const { proxy, L, D } = mkProxy({ leaseDurationMs: 80 });
  const port = await proxy.listen();
  try {
    assert.ok(await waitFor(() => proxy.revoked, 1000));
    assert.strictEqual(proxy.getCounters().lease_expired, 1);
    const s = await connectClient(port);
    const c = collect(s);
    sendConnect(s, `${DOMAIN}:443`, authHeader(proxy.credential));
    assert.ok(await waitFor(() => s.destroyed, 500));
    assert.strictEqual(c.text(), '');
    assert.strictEqual(L.pending.length, 0);
  } finally {
    await proxy.close();
  }
});

test('LIMIT server.maxConnections 生效', async () => {
  const { proxy } = mkProxy({ maxConnections: 2 });
  const port = await proxy.listen();
  try {
    const s1 = await connectClient(port);
    const s2 = await connectClient(port);
    const s3 = await connectClient(port);
    assert.ok(await waitFor(() => s3.destroyed, 500), '超额连接被服务器关闭');
    s1.destroy();
    s2.destroy();
  } finally {
    await proxy.close();
  }
});

test('LIMIT 头大小上限：超长头 header_too_large', async () => {
  const { proxy } = mkProxy({ maxHeaderBytes: 512 });
  const port = await proxy.listen();
  try {
    const s = await connectClient(port);
    const c = collect(s);
    sendConnect(s, `${DOMAIN}:443`, authHeader(proxy.credential) + 'X-Pad: ' + 'a'.repeat(2000) + '\r\n');
    assert.ok(await waitFor(() => c.text().includes('400') || s.destroyed, 1000));
    assert.ok(proxy.getCounters().header_too_large >= 1);
    s.destroy();
  } finally {
    await proxy.close();
  }
});

test('TIMEOUT 拨号连接超时 504，上游销毁', async () => {
  const { proxy, L, D } = mkProxy({ dialMode: 'hang', connectTimeoutMs: 60 });
  const port = await proxy.listen();
  try {
    const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1));
    L.fireOk(0);
    assert.ok(await waitFor(() => c.text().includes('504'), 1000));
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'connect_timeout');
    assert.ok(await waitFor(() => D.calls[0].up.destroyed, 500));
    assert.ok(!proxy.getEvents().some((e) => e.reason === 'ok'), '未建立不得记 ok');
    s.destroy();
  } finally {
    await proxy.close();
  }
});

test('TIMEOUT 建立前上游错误 502 connect_error', async () => {
  const { proxy, L } = mkProxy({ dialMode: 'error' });
  const port = await proxy.listen();
  try {
    const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1));
    L.fireOk(0);
    assert.ok(await waitFor(() => c.text().includes('502'), 1000));
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'connect_error');
    s.destroy();
  } finally {
    await proxy.close();
  }
});

test('TIMEOUT 空闲超时可配；默认 ≥120s；有流量则续期', async () => {
  assert.ok(DEFAULTS.idleTimeoutMs >= 120000, '默认空闲超时不得低于 120s');
  assert.strictEqual(DEFAULTS.connectTimeoutMs, 10000);
  // 阈值留出机器负载抖动余量（R9-H2 实测一次 80ms 阈值在负载下抖动误报），语义不变。
  const { proxy, L, D } = mkProxy({ idleTimeoutMs: 120 });
  const port = await proxy.listen();
  try {
    const est = await establish(port, proxy, L, D);
    assert.ok(await waitFor(() => est.s.destroyed, 1500), '空闲被断');
    assert.ok(proxy.getCounters().idle_timeout >= 1);
    const e2 = await establish(port, proxy, L, D);
    const iv = setInterval(() => { if (!e2.s.destroyed) e2.s.write('keep'); }, 25);
    await sleep(300);
    clearInterval(iv);
    assert.ok(!e2.s.destroyed, '有流量不应被空闲超时切断');
    e2.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('TIMEOUT 单连接总时限：持续有流量也到期关闭', async () => {
  const { proxy, L, D } = mkProxy({ maxConnectionDurationMs: 100, idleTimeoutMs: 500 });
  const port = await proxy.listen();
  try {
    const est = await establish(port, proxy, L, D);
    const iv = setInterval(() => { if (!est.s.destroyed) est.s.write('keep'); }, 20);
    assert.ok(await waitFor(() => est.s.destroyed, 1000));
    clearInterval(iv);
    assert.ok(proxy.getCounters().total_timeout >= 1);
  } finally {
    await proxy.close();
  }
});

test('P1-5 隧道建立后上游出错：只关闭，不向 TLS 流写明文', async () => {
  const { proxy, L, D } = mkProxy();
  const port = await proxy.listen();
  try {
    const est = await establish(port, proxy, L, D);
    est.s.write('abc');
    assert.ok(await waitFor(() => est.c.text().includes('abc')));
    est.up.destroy(Object.assign(new Error('boom'), { code: 'ECONNRESET' }));
    assert.ok(await waitFor(() => est.s.destroyed, 1000));
    const text = est.c.text();
    assert.ok(text.startsWith('HTTP/1.1 200 Connection Established\r\n\r\n'));
    assert.ok(!text.includes('502') && !text.includes('HTTP/1.1 5'), '建立后不得写明文错误响应');
    assert.ok(proxy.getCounters().upstream_error >= 1);
  } finally {
    await proxy.close();
  }
});

// ---------- P2-1 / P2-2 / P3：日志与登记 ----------

test('LOG 未知主机只记 unknown，攻击者构造的主机串不进日志', async () => {
  const { proxy } = mkProxy();
  const port = await proxy.listen();
  try {
    const { s, c } = await connectWithAuth(port, proxy, 'secret-token-123.evil.com:443');
    assert.ok(await waitFor(() => c.text().includes('403')));
    s.destroy();
    const s2 = await connectClient(port);
    const c2 = collect(s2);
    s2.write('GET http://openapi.qoder.com.cn/private?token=abc HTTP/1.1\r\nHost: openapi.qoder.com.cn\r\n\r\n');
    assert.ok(await waitFor(() => c2.text().includes('403')));
    s2.destroy();
    await sleep(20);
    const dump = JSON.stringify(proxy.getEvents()) + JSON.stringify(proxy.getCounters());
    assert.ok(!dump.includes('secret-token-123'), '未知主机串泄露');
    assert.ok(!dump.includes('private?token'), '明文 HTTP URL 泄露');
    const evs = proxy.getEvents();
    assert.ok(evs.every((e) => e.domainId === 'unknown' || typeof e.domainId === 'number'));
    const plain = evs.find((e) => e.reason === 'plain_http_blocked');
    assert.ok(plain && plain.allowed === false, '明文 HTTP 即使白名单主机也 allowed=false');
  } finally {
    await proxy.close();
  }
});

test('LOG 定长环形缓冲 + 计数器；返回副本不可改写内部', async () => {
  const { proxy } = mkProxy({ eventBufferSize: 4 });
  const port = await proxy.listen();
  try {
    for (let i = 0; i < 10; i += 1) {
      const { s, c } = await connectWithAuth(port, proxy, 'evil.com:443');
      assert.ok(await waitFor(() => c.text().includes('403')));
      s.destroy();
      await sleep(3);
    }
    const evs = proxy.getEvents();
    assert.strictEqual(evs.length, 4, '环形缓冲定长');
    assert.strictEqual(proxy.getCounters().blocked_allowlist, 10);
    for (let i = 1; i < evs.length; i += 1) assert.ok(evs[i].seq > evs[i - 1].seq);
    const snapshot = JSON.stringify(evs);
    evs.length = 0;
    const evs2 = proxy.getEvents();
    assert.strictEqual(JSON.stringify(evs2), snapshot, '调用方改写不影响内部');
    evs2[0].reason = 'tampered';
    assert.strictEqual(proxy.getEvents()[0].reason, JSON.parse(snapshot)[0].reason);
  } finally {
    await proxy.close();
  }
});

test('LOG allowed 以实际行为为准：只有真建立隧道才 ok/allowed=true', async () => {
  const { proxy, L } = mkProxy({ dialMode: 'hang', connectTimeoutMs: 60 });
  const port = await proxy.listen();
  try {
    const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1));
    L.fireOk(0);
    await waitFor(() => c.text().includes('504'), 1000);
    s.destroy();
    assert.ok(proxy.getEvents().every((e) => e.allowed === false));
  } finally {
    await proxy.close();
  }
});

test('REG 登记域名校验：禁通配符/空标签/大写/IP/localhost/数字尾标（fail-closed 抛错）', () => {
  const bad = [
    '*.example.com', '*.', '..x.com', '.example.com', 'example.com.', 'EXAMPLE.com',
    'example..com', 'localhost', '1.2.3.4', '0x7f.1', '127.1', 'x.local', 'x.internal',
    'example.com:443', 'user@example.com', '', 'a', '-example.com', 'example-.com',
  ];
  for (const d of bad) {
    assert.throws(() => validateAllowedDomain(d), `应拒绝登记: ${JSON.stringify(d)}`);
    assert.throws(() => createDomainProxy({ allowedDomains: [d] }), `构造应拒绝: ${JSON.stringify(d)}`);
  }
  assert.strictEqual(validateAllowedDomain('api.example.com'), 'api.example.com');
  assert.throws(() => createDomainProxy({ allowedPorts: [0] }));
  assert.throws(() => createDomainProxy({ allowedPorts: [70000] }));
});

test('CLOCK 注入假时钟：默认超时 10s/120s/30m/60m、closeGrace 兜底与 atMs 确定性', async () => {
  const clock = makeFakeClock(5000000);
  const L = makeLookup();
  const D = makeDial('hang');
  const proxy = createDomainProxy({
    allowedDomains: [DOMAIN],
    lookup: L.lookup,
    dial: D.dial,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const port = await proxy.listen();
  try {
    // 1) 默认 connectTimeoutMs = 10000ms
    const c1 = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length === 1));
    L.fireOk(0);
    assert.ok(await waitFor(() => D.calls.length === 1));
    clock.advance(9999);
    assert.strictEqual(proxy.getCounters().connect_timeout || 0, 0, '9999ms 未到连接超时');
    clock.advance(1);
    assert.strictEqual(proxy.getCounters().connect_timeout, 1, '恰 10000ms 触发 connect_timeout');
    assert.strictEqual(proxy.getEvents().slice(-1)[0].atMs, 10000);
    assert.ok(D.calls[0].up.destroyed);
    c1.s.destroy();

    // 2) 默认 idleTimeoutMs = 120000ms（手动触发 onConnect 建立隧道）
    const before2 = L.pending.length;
    const c2 = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length > before2));
    L.fireOk(L.pending.length - 1);
    assert.ok(await waitFor(() => D.calls.length === 2));
    D.calls[1].onConnect();
    assert.ok(await waitFor(() => c2.c.text().includes('200 Connection Established')));
    clock.advance(119999);
    assert.strictEqual(proxy.getCounters().idle_timeout || 0, 0, '119999ms 未到默认空闲超时');
    clock.advance(1);
    assert.strictEqual(proxy.getCounters().idle_timeout, 1, '恰 120000ms 触发 idle_timeout');
    assert.ok(D.calls[1].up.destroyed);
    c2.s.destroy();

    // 3) 默认 maxConnectionDurationMs = 30m（每 60s 续期避免空闲，仍在 30m 总时限断开）
    const before3 = L.pending.length;
    const c3 = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => L.pending.length > before3));
    L.fireOk(L.pending.length - 1);
    assert.ok(await waitFor(() => D.calls.length === 3));
    D.calls[2].onConnect();
    assert.ok(await waitFor(() => c3.c.text().includes('200 Connection Established')));
    for (let i = 0; i < 29; i += 1) {
      clock.advance(60000);
      const before = c3.c.text().length;
      c3.s.write('k');
      // R9-H（F-P3-3）：不再 sleep(2) 赌续期时机，等续期流量真的回环再推进时钟。
      assert.ok(await waitFor(() => c3.c.text().length > before, 1000), `第 ${i + 1} 次续期流量未回环`);
    }
    assert.strictEqual(proxy.getCounters().total_timeout || 0, 0, '29 分钟未到单连接总时限');
    clock.advance(60000);
    assert.strictEqual(proxy.getCounters().total_timeout, 1, '恰 30 分钟触发 total_timeout');
    c3.s.destroy();

    // 4) 默认 leaseDurationMs = 60m（距 listen 启动已过 10s+120s+1800s=1930s，再推进剩余时间）
    const remaining = DEFAULTS.leaseDurationMs - (clock.now() - 5000000);
    clock.advance(remaining - 1);
    assert.strictEqual(proxy.revoked, false, '租约未到期');
    clock.advance(1);
    assert.strictEqual(proxy.revoked, true, '恰 60 分钟租约到期自动 revoke');
    assert.strictEqual(proxy.getCounters().lease_expired, 1);
  } finally {
    await proxy.close();
  }

  // 5) server.close 永不回调时 closeGraceMs 限时 resolve
  const clock2 = makeFakeClock(0);
  const EventEmitter = require('events');
  const fakeProxy = createDomainProxy({
    allowedDomains: [DOMAIN],
    now: clock2.now,
    setTimer: clock2.setTimer,
    clearTimer: clock2.clearTimer,
    closeGraceMs: 2000,
    createServer() {
      const srv = new EventEmitter();
      srv.listen = (_p, _h, cb) => cb();
      srv.address = () => ({ port: 12345 });
      srv.close = () => { /* 故意永不回调，验证 grace 超时兜底 */ };
      return srv;
    },
  });
  await fakeProxy.listen();
  let resolved = false;
  const p = fakeProxy.close().then(() => { resolved = true; });
  await sleep(10);
  assert.strictEqual(resolved, false, 'closeGraceMs 前尚未超时');
  clock2.advance(2000);
  await p;
  assert.strictEqual(resolved, true, 'closeGraceMs 到期必定 resolve');
});

test('LIMIT CONNECT 携带超限 head：不写 200、allowed=false、触发 byte_limit', async () => {
  const { proxy, L } = mkProxy({ maxConnectionBytes: 8 });
  const port = await proxy.listen();
  try {
    const s = await connectClient(port);
    const c = collect(s);
    const hdr = `CONNECT ${DOMAIN}:443 HTTP/1.1\r\nHost: ${DOMAIN}:443\r\n${authHeader(proxy.credential)}\r\n`;
    s.write(hdr + '0123456789abcdef');
    assert.ok(await waitFor(() => L.pending.length === 1));
    L.fireOk(0);
    assert.ok(await waitFor(() => s.destroyed, 1000));
    assert.strictEqual(c.text(), '', '超限 head 不得收到 200');
    assert.strictEqual(proxy.getCounters().byte_limit, 1);
    assert.ok(proxy.getEvents().every((e) => e.allowed === false));
  } finally {
    await proxy.close();
  }
});

test('DEFAULT 默认值符合裁定：trustFakeIp=false / requireAuth=true / 在途解析 ≤2', () => {
  assert.strictEqual(DEFAULTS.trustFakeIp, false);
  assert.strictEqual(DEFAULTS.requireAuth, true);
  assert.strictEqual(DEFAULTS.maxInflightLookups, 2);
  const p = createDomainProxy({ allowedDomains: ['api.example.com'] });
  assert.ok(p.credential, '默认生成随机凭证');
  assert.strictEqual(p.revoked, false);
});

test('P3 拒绝响应用 end() 完整送达（403 全文可读）', async () => {
  const { proxy } = mkProxy();
  const port = await proxy.listen();
  try {
    const { s, c } = await connectWithAuth(port, proxy, 'evil.com:443');
    assert.ok(await waitFor(() => s.destroyed || c.text().includes('\r\n\r\n'), 1000));
    const text = c.text();
    assert.ok(text.includes('HTTP/1.1 403 Forbidden'), '响应首行完整');
    assert.ok(text.includes('\r\n\r\n'), '响应头完整送达');
    s.destroy();
  } finally {
    await proxy.close();
  }
});

// ---------- R9-H：代理部分复核修复（F-P2-1 / F-P2-2 / F-P2-3 / F-P2-4 / F-P3-5） ----------

test('LIMIT 并发连接数（F-P2-1）：顺序开 6 条、每条用完就关，不得累计成 conn_limit', async () => {
  const { proxy, L, D } = mkProxy({ maxLeaseConnections: 2 });
  const port = await proxy.listen();
  try {
    for (let i = 0; i < 6; i += 1) {
      const est = await establish(port, proxy, L, D);
      est.s.destroy();
      assert.ok(await waitFor(() => est.up.destroyed, 500), `第 ${i + 1} 条上游未随连接关闭释放`);
    }
    assert.strictEqual(proxy.getCounters().conn_limit || 0, 0, '已关闭的连接不得计入并发数');
  } finally {
    await proxy.close();
  }
});

test('LIMIT 并发上限语义：占满即 503 conn_limit，关一条立即释放名额', async () => {
  const { proxy, L, D } = mkProxy({ maxLeaseConnections: 2, maxLeaseTotalConnections: 10 });
  const port = await proxy.listen();
  try {
    const e1 = await establish(port, proxy, L, D);
    const e2 = await establish(port, proxy, L, D);
    const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => c.text().includes('503')));
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'conn_limit');
    s.destroy();
    assert.strictEqual(L.pending.length, 2, '被拒连接不得进入解析');
    e1.s.destroy();
    assert.ok(await waitFor(() => e1.up.destroyed, 500));
    const e3 = await establish(port, proxy, L, D);
    assert.ok(e3.c.text().includes('200 Connection Established'));
    e2.s.destroy();
    e3.s.destroy();
  } finally {
    await proxy.close();
  }
});

test('LIMIT 租约累计上限：maxLeaseTotalConnections 单独计数，被拒连接不累加', async () => {
  const { proxy, L, D } = mkProxy({ maxLeaseConnections: 5, maxLeaseTotalConnections: 2 });
  const port = await proxy.listen();
  try {
    for (let i = 0; i < 2; i += 1) {
      const est = await establish(port, proxy, L, D);
      est.s.destroy();
      assert.ok(await waitFor(() => est.up.destroyed, 500));
    }
    for (let i = 0; i < 2; i += 1) {
      const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
      assert.ok(await waitFor(() => c.text().includes('503')));
      assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'conn_total_limit');
      s.destroy();
    }
    assert.strictEqual(proxy.getCounters().conn_limit || 0, 0, '累计上限不得占用并发拒绝原因');
    assert.strictEqual(proxy.getCounters().conn_total_limit, 2);
    assert.strictEqual(L.pending.length, 2);
  } finally {
    await proxy.close();
  }
});

test('LIMIT 拒绝响应后短超时强制销毁（F-P2-4）：不让拒绝连接长期占 maxConnections', async () => {
  let srv = null;
  const { proxy } = mkProxy({
    responseLingerMs: 60,
    createServer: (opts, handler) => {
      srv = http.createServer(opts, handler);
      return srv;
    },
  });
  const port = await proxy.listen();
  const conns = () => new Promise((resolve) => srv.getConnections((e, n) => resolve(e ? -1 : n)));
  try {
    const s = await connectClient(port, { allowHalfOpen: true });
    const c = collect(s);
    sendConnect(s, 'evil.com:443', authHeader(proxy.credential));
    assert.ok(await waitFor(() => c.text().includes('403')), '拒绝响应必须完整送达');
    assert.ok((await conns()) >= 1, '响应送达后连接此刻仍被占着（客户端没关）');
    const t0 = Date.now();
    while (Date.now() - t0 < 1500 && (await conns()) > 0) await sleep(20);
    assert.strictEqual(await conns(), 0, '拒绝响应后短超时必须强制销毁，否则恶意客户端长期占 maxConnections');
    assert.ok(!s.destroyed, '是本端强制销毁，不是等客户端关闭');
  } finally {
    await proxy.close();
  }
});

test('AUTH 凭证最短长度强制（F-P3-5）', () => {
  assert.strictEqual(DEFAULTS.minCredentialLength, 16);
  assert.throws(() => createDomainProxy({ allowedDomains: [DOMAIN], credential: 'short' }), /credential/i);
  assert.throws(() => createDomainProxy({ allowedDomains: [DOMAIN], credential: 'x'.repeat(15) }), /credential/i);
  assert.throws(() => createDomainProxy({ allowedDomains: [DOMAIN], credential: 12345 }), /credential/i);
  const ok = createDomainProxy({ allowedDomains: [DOMAIN], credential: 'x'.repeat(16) });
  assert.strictEqual(ok.credential, 'x'.repeat(16));
  const rnd = createDomainProxy({ allowedDomains: [DOMAIN], credential: '' });
  assert.ok(rnd.credential.length >= 16, '空凭证回落到随机生成');
});

test('LISTEN 只绑 127.0.0.1（复核 3.2：绑定地址没被断言）', async () => {
  const { proxy } = mkProxy();
  const port = await proxy.listen();
  try {
    // 主断言与宿主网卡无关：地址本身就是结论。
    assert.strictEqual(proxy.boundAddress, '127.0.0.1');
    const nonLoop = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const i of list || []) {
        if (!i || i.family !== 'IPv4' || i.internal) continue;
        // I-P3-1：整段排除 Fake-IP/TUN 198.18.0.0/15（含 198.19.*）与 link-local 169.254/16，
        // 这两类地址上的连接会被本机隧道/链路接管，不能当反证。
        if (NON_TEST_NET_V4.check(i.address, 'ipv4')) continue;
        nonLoop.push(i.address);
      }
    }
    if (nonLoop.length === 0) {
      skip('本机没有可用于反向验证的非回环 IPv4 物理网卡（已排除 198.18.0.0/15 Fake-IP/TUN 与 169.254.0.0/16）；boundAddress 断言仍已执行');
    }
    for (const addr of nonLoop.slice(0, 2)) {
      const out = await new Promise((resolve) => {
        const s = net.connect({ port, host: addr });
        let got = '';
        const done = (err) => { s.destroy(); resolve({ err, got }); };
        s.on('data', (d) => { got += d.toString('latin1'); });
        s.once('connect', () => { s.write('CONNECT evil.com:443 HTTP/1.1\r\n\r\n'); setTimeout(() => done(null), 300); });
        s.once('error', done);
      });
      assert.ok(out.err || out.got === '', `${addr} 上不得接受连接（只能绑回环），实测响应 ${JSON.stringify(out.got)}`);
    }
  } finally {
    await proxy.close();
  }
});

test('DEFAULT-LOOKUP 默认 lookup 被执行，{all:true,family:4} 形状被接受并按数值地址拨号', async () => {
  const orig = dns.lookup;
  let calls = 0;
  let shape = null;
  // 只接管目标域名；其他主机（含 net 内部解析 127.0.0.1）一律委派原函数。
  dns.lookup = (host, opts, cb) => {
    if (host !== DOMAIN) { orig.call(dns, host, opts, cb); return; }
    calls += 1;
    shape = opts;
    setImmediate(() => cb(null, [{ address: PUBLIC_IP, family: 4 }]));
  };
  const dialer = makeDial('echo');
  const proxy = createDomainProxy({ allowedDomains: [DOMAIN], dial: dialer.dial, lookupTimeoutMs: 1000, connectTimeoutMs: 500, idleTimeoutMs: 2000 });
  try {
    const port = await proxy.listen();
    const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => c.text().includes('200 Connection Established')), `默认 lookup 未生效: ${JSON.stringify(c.text())}`);
    assert.strictEqual(calls, 1, '默认 lookup 必须被执行一次');
    assert.deepStrictEqual(shape, { all: true, family: 4 }, '必须按 all:true/family:4 取整组 IPv4');
    assert.strictEqual(dialer.calls[0].address, PUBLIC_IP);
    s.destroy();
  } finally {
    await proxy.close();
    dns.lookup = orig;
  }
});

test('DEFAULT-LOOKUP 真 dns.lookup 返回形状（本机 localhost，不碰外网）', async () => {
  const real = dns.lookup;
  const addrs = await new Promise((resolve, reject) => real('localhost', { all: true, family: 4 }, (e, a) => (e ? reject(e) : resolve(a))));
  assert.ok(Array.isArray(addrs) && addrs.length > 0, 'all:true 必须返回数组');
  for (const a of addrs) {
    assert.strictEqual(typeof a.address, 'string');
    assert.strictEqual(a.family, 4);
  }
  assert.strictEqual(isAllowedAddress(addrs[0].address), false, 'localhost → 回环地址必须拒');
  const dialer = makeDial('echo');
  const proxy = createDomainProxy({
    allowedDomains: [DOMAIN],
    dial: dialer.dial,
    connectTimeoutMs: 500,
    idleTimeoutMs: 2000,
    lookup(host, opts, cb) { real('localhost', opts, cb); },
  });
  const port = await proxy.listen();
  try {
    const { s, c } = await connectWithAuth(port, proxy, `${DOMAIN}:443`);
    assert.ok(await waitFor(() => c.text().includes('403')), JSON.stringify(c.text()));
    assert.strictEqual(proxy.getEvents().slice(-1)[0].reason, 'private_ip', '形状必须被消费成地址判定，而不是 dns_failed');
    s.destroy();
  } finally {
    await proxy.close();
  }
});

test('TCP 真上游：大载荷回显 + 慢读客户端背压（不丢字节）', async () => {
  const up = await makeRealUpstream((sock) => { sock.on('data', (d) => { sock.write(d); }); });
  const { proxy, L, D } = mkRealProxy(up.port);
  const port = await proxy.listen();
  let est = null;
  try {
    est = await establish(port, proxy, L, D);
    assert.strictEqual(est.up.remotePort, up.port, '必须连到真 TCP 上游');
    est.s.pause();
    const payload = crypto.randomBytes(8 * 1024 * 1024);
    est.s.write(payload);
    assert.ok(await waitFor(() => est.up.isPaused(), 5000), '客户端不读时管道必须暂停上游，否则是无界缓存');
    est.s.resume();
    const got = await new Promise((resolve, reject) => {
      const chunks = [];
      let len = 0;
      const timer = setTimeout(() => reject(new Error(`只收到 ${len}/${payload.length} 字节`)), 15000);
      const onData = (c) => {
        chunks.push(c);
        len += c.length;
        if (len >= payload.length) {
          clearTimeout(timer);
          est.s.removeListener('data', onData);
          resolve(Buffer.concat(chunks));
        }
      };
      est.s.on('data', onData);
    });
    assert.strictEqual(got.length, payload.length);
    assert.ok(got.equals(payload), '回显字节必须完全一致');
    assert.strictEqual(proxy.getCounters().byte_limit || 0, 0);
  } finally {
    if (est) est.s.destroy();
    await proxy.close();
    await up.close();
  }
});

test('TCP 真上游：上游 RST → 隧道关闭、客户端销毁、无明文错误、记 upstream_error', async () => {
  const up = await makeRealUpstream((sock) => { sock.once('data', () => sock.resetAndDestroy()); });
  const { proxy, L, D } = mkRealProxy(up.port);
  const port = await proxy.listen();
  try {
    const est = await establish(port, proxy, L, D);
    est.s.write('boom');
    assert.ok(await waitFor(() => est.s.destroyed, 3000), '上游 RST 后客户端必须被销毁');
    assert.ok(proxy.getCounters().upstream_error >= 1, '必须记 upstream_error');
    assert.ok(!/HTTP\/1\.1 5/.test(est.c.text()), '建立后不得写明文错误响应');
    assert.ok(est.c.text().startsWith('HTTP/1.1 200 Connection Established'), '已写出的 200 保留');
  } finally {
    await proxy.close();
    await up.close();
  }
});

test('TCP 真上游：客户端半关闭后仍收到上游响应（F-P2-3 / 复核 E2）', async () => {
  let received = '';
  const up = await makeRealUpstream((sock) => {
    sock.on('data', (d) => { received += d.toString('latin1'); });
    sock.on('end', () => {
      setTimeout(() => { if (!sock.destroyed) { sock.write('RESPONSE-AFTER-CLIENT-FIN'); sock.end(); } }, 150);
    });
  });
  const { proxy, L, D } = mkRealProxy(up.port);
  const port = await proxy.listen();
  try {
    const est = await establish(port, proxy, L, D);
    est.s.write('REQUEST');
    await new Promise((r) => est.s.end(r));
    assert.ok(await waitFor(() => est.c.text().includes('RESPONSE-AFTER-CLIENT-FIN'), 3000), `客户端半关闭后响应丢失: ${JSON.stringify(est.c.text())}`);
    assert.strictEqual(received, 'REQUEST', '上游必须收到半关闭前的请求体');
    assert.ok(await waitFor(() => est.s.destroyed, 2000), '两个方向都结束后 socket 关闭');
    assert.strictEqual(proxy.getCounters().idle_timeout || 0, 0);
    assert.strictEqual(proxy.getCounters().upstream_error || 0, 0);
  } finally {
    await proxy.close();
    await up.close();
  }
});

// ---------- 运行 ----------

async function main() {
  const keepalive = setInterval(() => {}, 1000);
  const watchdog = setTimeout(() => {
    console.error('r9-proxy: 全局超时 120s，测试未完成（非 0 退出）');
    process.exit(1);
  }, 120000);
  let finished = false;
  process.once('beforeExit', () => {
    if (!finished) {
      console.error('r9-proxy: 事件循环被意外清空，测试未完成（非 0 退出）');
      process.exit(1);
    }
  });
  let pass = 0;
  let fail = 0;
  let skipped = 0;
  console.log('— R9-E 回归：产品版域名代理（V2/V3/V4/V6 + 旧原型 P0-2/P0-3 复现）—');
  for (const t of tests) {
    try {
      await t.fn();
      pass += 1;
      console.log(`  PASS ${t.name}`);
    } catch (e) {
      if (e && e.__skip) {
        skipped += 1;
        console.log(`  SKIP ${t.name}（${e.reason}）`);
        continue;
      }
      fail += 1;
      console.error(`  FAIL ${t.name}\n    ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e}`);
    }
  }
  console.log(`r9-proxy: ${pass}/${pass + fail} 通过${skipped ? `，${skipped} 跳过` : ''}${fail ? `，${fail} 失败` : ''}`);
  finished = true;
  clearInterval(keepalive);
  clearTimeout(watchdog);
  process.exit(fail ? 1 : 0);
}

main();