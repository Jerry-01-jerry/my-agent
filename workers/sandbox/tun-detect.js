'use strict';
// R9-W3 一期接线③：Clash TUN Fake-IP 检测 + 老板一次性信任（裁定 D2、F-P1-4③）。
//
// 背景：老板本机跑 Clash TUN，公网域名在 DNS 层被解析成 198.18.0.0/15（RFC 2544 保留段）。
// 产品代理 workers/sandbox/domain-proxy.js 默认拒绝这个段（trustFakeIp:false），否则「只放公网单播
// IPv4」的防线就破了。结果是：不加这一层，Qoder 在老板本机上拿 403、完全不能联网。
//
// 本模块只做三件事，不碰界面、不接 run.js、不调用模型：
//   ① 检测：用系统 DNS 解析探针域名（默认 registry.npmjs.org / example.com，外加一个 .invalid 随机名），
//      落在 198.18.0.0/15 即判定 Fake-IP。解析全失败 → verdict 'unknown'，同样按「不信任」处理。
//   ② 一次性信任：老板显式 confirm 之后才生成信任记录（granter 必须看到 verdict==='fake_ip'），
//      记录里带上**当时的网络指纹**（接口 IPv4 + utun 地址 + DNS 服务器 + 平台）与到期时间。
//   ③ 变化即撤销：每次取用都重算指纹并重新检测；指纹一变（换 Wi-Fi、改 DNS、utun 起落）
//      立即撤销信任且**黏住**，必须老板重新确认；网络不再是 Fake-IP 也撤销；检测失败只拒本次，不撤销。
//
// 与启动器的契约（R9-W4 接线用）：
//   const gate = createTrustGate();
//   const decision = await gate.resolveLauncherTrust();   // { allowed, trustFakeIp, reason, … }
//   const spec = await gate.buildLauncherSpec(baseSpec);  // 把 trustFakeIp 严格按 decision 落进 spec
//   spec.trustFakeIp === true 只能来自老板已确认且指纹未变的记录；否则恒为 false。
//   导出接口里的 applyTrustToLauncherSpec 是纯函数，只做「显式请求 true 但没被授权就抛错」的守卫，
//   不是授权边界——授权边界是 gate 自己（记录不可从外部塞进 evaluate）。
//
// 隐私：指纹只含接口名/地址/掩码、utun 地址与 DNS 服务器，不含 MAC（macOS 私有 MAC 会抖动）、
// 不含 SSID、不含任何凭证；测试全部注入假解析器与假网卡快照，零外网。

const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const os = require('os');

const FAKE_IP_CIDR = '198.18.0.0/15';

const FAKE_IP_V4 = new net.BlockList();
FAKE_IP_V4.addSubnet('198.18.0.0', 15, 'ipv4');

const LOOPBACK_V4 = new net.BlockList();
LOOPBACK_V4.addSubnet('127.0.0.0', 8, 'ipv4');

const PRIVATE_V4 = new net.BlockList();
for (const [base, prefix] of [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
]) PRIVATE_V4.addSubnet(base, prefix, 'ipv4');

const NON_UNICAST_V4 = new net.BlockList();
for (const [base, prefix] of [
  ['0.0.0.0', 8],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) NON_UNICAST_V4.addSubnet(base, prefix, 'ipv4');

const DEFAULT_PROBE_HOSTS = Object.freeze(['registry.npmjs.org', 'example.com']);
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
// 「一次性信任」的默认有效期。到期只是拒绝，不撤销记录；老板再点一次确认即可续。
const DEFAULT_MAX_TRUST_MS = 12 * 60 * 60 * 1000;
const MAX_TRUST_MS_HARD_CAP = 7 * 24 * 60 * 60 * 1000;
const MIN_TRUST_MS = 60 * 1000;

const TRUST_VERSION = 1;
const FINGERPRINT_VERSION = 1;

const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const TRUST_ID_RE = /^[0-9a-f]{16,64}$/;

// reason 全集：界面/日志只认这些码，不要拼自由文本。
const REASONS = Object.freeze({
  TRUSTED: 'trusted',
  NOT_GRANTED: 'not_granted',
  REVOKED: 'revoked',
  FINGERPRINT_CHANGED: 'network_fingerprint_changed',
  EXPIRED: 'expired',
  FAKE_IP_GONE: 'fake_ip_not_detected',
  DETECTION_UNKNOWN: 'detection_unknown',
  INVALID_RECORD: 'invalid_trust_record',
});

function makeError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isFakeIpAddress(ip) {
  if (typeof ip !== 'string' || net.isIP(ip) !== 4) return false;
  return FAKE_IP_V4.check(ip, 'ipv4');
}

// 只用于诊断/证据展示，不参与放行判断（放行一律走 domain-proxy 的 isAllowedAddress）。
function classifyAddress(ip) {
  if (typeof ip !== 'string' || net.isIP(ip) !== 4) return net.isIP(ip) === 6 ? 'ipv6' : 'invalid';
  if (LOOPBACK_V4.check(ip, 'ipv4')) return 'loopback';
  if (FAKE_IP_V4.check(ip, 'ipv4')) return 'fake_ip';
  if (PRIVATE_V4.check(ip, 'ipv4')) return 'private';
  if (NON_UNICAST_V4.check(ip, 'ipv4')) return 'non_unicast';
  return 'public';
}

function defaultResolve4(host) {
  return dns.promises.resolve4(host);
}

function raceWithTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(makeError(`dns timeout after ${timeoutMs}ms: ${label}`, 'DNS_TIMEOUT'));
    }, timeoutMs);
    // 不能 unref：解析器挂住时如果没有任何 ref 的句柄，Node 会在 await 中途直接退出（退出码 0，静默漏测）。
    // 这个定时器寿命上限就是 timeoutMs，结算即清，不会拖住进程。
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function hasUtunInterface(interfaces) {
  if (!interfaces || typeof interfaces !== 'object') return false;
  return Object.keys(interfaces).some((name) => /^utun\d*$/i.test(name));
}

function validateProbeHosts(hosts) {
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > 8) {
    throw new TypeError('probeHosts must be an array of 1..8 hostnames');
  }
  return hosts.map((raw) => {
    const host = String(raw).trim().toLowerCase();
    if (!HOSTNAME_RE.test(host) || host.length > 253) throw new TypeError(`invalid probe host: ${raw}`);
    if (net.isIP(host) !== 0) throw new TypeError(`probe host must be a domain name: ${raw}`);
    return host;
  });
}

// ---------------------------------------------------------------------------
// ① 检测
// ---------------------------------------------------------------------------

// 返回 { verdict: 'fake_ip' | 'clean' | 'unknown', fakeIpDetected, probes, tunHint, … }
// 判定规则（保守）：
//   - 任一探针（含 .invalid 随机名）落在 198.18.0.0/15 → fake_ip；
//   - 否则至少一个**正常域名**探针成功解析出非 Fake-IP → clean；
//   - 否则 → unknown（fail-closed，不信任，也不撤销已有记录）。
async function detectFakeIp(options = {}) {
  const {
    resolve4 = defaultResolve4,
    probeHosts = DEFAULT_PROBE_HOSTS,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    probeNonexistent = true,
    networkInterfaces = os.networkInterfaces,
    now = Date.now,
    randomLabel = () => crypto.randomBytes(6).toString('hex'),
  } = options;

  if (typeof resolve4 !== 'function') throw new TypeError('resolve4 must be a function');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be a positive number');
  const hosts = validateProbeHosts(probeHosts);

  const targets = hosts.map((host) => ({ host, kind: 'probe' }));
  if (probeNonexistent) {
    const label = String(randomLabel() || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    targets.push({ host: `r9-tun-${label || 'probe'}.invalid`, kind: 'nonexistent' });
  }

  const startedAt = now();
  const probes = await Promise.all(targets.map(async (target) => {
    const t0 = now();
    let addresses = [];
    let error = null;
    try {
      const resolved = await raceWithTimeout(
        Promise.resolve().then(() => resolve4(target.host)),
        timeoutMs,
        target.host
      );
      if (!Array.isArray(resolved)) throw makeError('resolver must return an array of IPv4 strings', 'BAD_RESOLVER_RESULT');
      addresses = resolved.map((a) => String(a));
    } catch (err) {
      error = {
        code: (err && err.code) || 'RESOLVE_FAILED',
        message: String((err && err.message) || err).slice(0, 200),
      };
      addresses = [];
    }
    return {
      host: target.host,
      kind: target.kind,
      addresses,
      classes: addresses.map(classifyAddress),
      error,
      ms: Math.max(0, now() - t0),
    };
  }));

  const fakeHits = probes.filter((p) => p.classes.includes('fake_ip'));
  const answeredProbe = probes.filter((p) => p.kind === 'probe' && !p.error && p.addresses.length > 0);

  let verdict;
  if (fakeHits.length > 0) verdict = 'fake_ip';
  else if (answeredProbe.length > 0) verdict = 'clean';
  else verdict = 'unknown';

  let interfaces = null;
  try { interfaces = typeof networkInterfaces === 'function' ? networkInterfaces() : networkInterfaces; } catch (_) { interfaces = null; }

  return Object.freeze({
    verdict,
    fakeIpDetected: verdict === 'fake_ip',
    cidr: FAKE_IP_CIDR,
    probes,
    // 有探针失败但结论仍成立 → partial:true，界面可以提示「部分网络故障」。
    partial: probes.some((p) => p.error !== null),
    tunHint: hasUtunInterface(interfaces),
    elapsedMs: Math.max(0, now() - startedAt),
    checkedAt: new Date(startedAt).toISOString(),
  });
}

// ---------------------------------------------------------------------------
// ② 网络指纹
// ---------------------------------------------------------------------------

function freezeDeep(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) freezeDeep(value[key]);
    Object.freeze(value);
  }
  return value;
}

// 指纹只取「网络身份」：非回环 IPv4（接口名 + 地址/掩码）、utun 的 IPv4 地址、DNS 服务器、平台。
// 刻意排除：MAC（私有 MAC 抖动）、IPv6 临时地址（隐私地址几小时一变）、SSID（隐私）、主机名（会随网络变）。
// utunN 的编号在重启后会重排，所以 utun 只记地址集合、不记编号，避免无谓的撤销。
function collectNetworkFingerprint(options = {}) {
  const {
    networkInterfaces = os.networkInterfaces,
    dnsServers = () => dns.getServers(),
    platform = os.platform,
  } = options;

  let interfaces;
  try {
    interfaces = typeof networkInterfaces === 'function' ? networkInterfaces() : networkInterfaces;
  } catch (err) {
    throw makeError('cannot read network interfaces: ' + ((err && err.message) || err), 'FINGERPRINT_UNAVAILABLE');
  }
  if (!interfaces || typeof interfaces !== 'object') {
    throw makeError('cannot read network interfaces', 'FINGERPRINT_UNAVAILABLE');
  }

  const ipv4 = [];
  const utunAddrs = [];
  let utunPresent = false;

  for (const name of Object.keys(interfaces).sort()) {
    const records = Array.isArray(interfaces[name]) ? interfaces[name] : [];
    const isUtun = /^utun\d*$/i.test(name);
    if (isUtun && records.length > 0) utunPresent = true;
    for (const record of records) {
      if (!record || record.internal === true) continue;
      const family = record.family === 'IPv4' || record.family === 4 ? 4 : record.family;
      if (family !== 4) continue;
      const address = String(record.address || '');
      if (net.isIP(address) !== 4) continue;
      const entry = `${address}/${String(record.netmask || '')}`;
      if (isUtun) utunAddrs.push(entry);
      else ipv4.push(`${name.toLowerCase()}|${entry}`);
    }
  }
  ipv4.sort();
  utunAddrs.sort();

  let serversRaw;
  try {
    serversRaw = typeof dnsServers === 'function' ? dnsServers() : dnsServers;
  } catch (_) {
    serversRaw = [];
  }
  const servers = Array.isArray(serversRaw) ? serversRaw.map((s) => String(s).toLowerCase()) : [];
  const dnsList = [...new Set(servers)].sort();

  const components = freezeDeep({
    version: FINGERPRINT_VERSION,
    platform: String(platform()),
    dnsServers: dnsList,
    ipv4,
    utun: { present: utunPresent, addrs: utunAddrs },
  });

  // 固定键序 + 已排序数组 → 同样的网络必然同一摘要（不依赖 JSON 键插入顺序）。
  const canonical = JSON.stringify({
    v: components.version,
    platform: components.platform,
    dns: components.dnsServers,
    ipv4: components.ipv4,
    utunPresent: components.utun.present,
    utunAddrs: components.utun.addrs,
  });
  const digest = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');

  return Object.freeze({ digest, components, canonical });
}

// ---------------------------------------------------------------------------
// ③ 信任记录（纯函数校验，便于宿主持久化后再校验）
// ---------------------------------------------------------------------------

// 注意：record 只是「老板确认过什么」，不是授权凭证本身。gate.evaluate 每次都会重算指纹 + 重新检测，
// 所以伪造 record 最多骗到「格式合法」，骗不到放行。
function checkTrustRecord(record, context = {}) {
  const { digest, now = Date.now, maxTrustMs = DEFAULT_MAX_TRUST_MS } = context;
  if (!record || typeof record !== 'object') return { ok: false, reason: REASONS.INVALID_RECORD };
  if (record.version !== TRUST_VERSION) return { ok: false, reason: REASONS.INVALID_RECORD };
  if (typeof record.id !== 'string' || !TRUST_ID_RE.test(record.id)) return { ok: false, reason: REASONS.INVALID_RECORD };
  if (typeof record.digest !== 'string' || !DIGEST_RE.test(record.digest)) return { ok: false, reason: REASONS.INVALID_RECORD };
  if (!Number.isFinite(record.grantedAt) || !Number.isFinite(record.expiresAt)) {
    return { ok: false, reason: REASONS.INVALID_RECORD };
  }
  if (record.expiresAt <= record.grantedAt) return { ok: false, reason: REASONS.INVALID_RECORD };
  if (record.expiresAt - record.grantedAt > MAX_TRUST_MS_HARD_CAP) return { ok: false, reason: REASONS.INVALID_RECORD };
  if (record.expiresAt - record.grantedAt > maxTrustMs) return { ok: false, reason: REASONS.INVALID_RECORD };
  if (record.verdict !== 'fake_ip') return { ok: false, reason: REASONS.INVALID_RECORD };
  if (typeof digest === 'string' && record.digest !== digest) {
    return { ok: false, reason: REASONS.FINGERPRINT_CHANGED };
  }
  if (now() >= record.expiresAt) return { ok: false, reason: REASONS.EXPIRED };
  return { ok: true, reason: REASONS.TRUSTED };
}

function cloneRecord(record) {
  if (!record) return null;
  return freezeDeep(JSON.parse(JSON.stringify(record)));
}

function shortDigest(digest) {
  return typeof digest === 'string' && digest.length >= 12 ? digest.slice(0, 12) : String(digest || '');
}

// ---------------------------------------------------------------------------
// ④ 信任闸门
// ---------------------------------------------------------------------------

function createTrustGate(options = {}) {
  const {
    resolve4 = defaultResolve4,
    networkInterfaces = os.networkInterfaces,
    dnsServers = () => dns.getServers(),
    platform = os.platform,
    now = Date.now,
    maxTrustMs = DEFAULT_MAX_TRUST_MS,
    probeHosts = DEFAULT_PROBE_HOSTS,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    probeNonexistent = true,
    randomLabel,
  } = options;

  if (!Number.isFinite(maxTrustMs) || maxTrustMs < MIN_TRUST_MS || maxTrustMs > MAX_TRUST_MS_HARD_CAP) {
    throw new TypeError(`maxTrustMs must be within [${MIN_TRUST_MS}, ${MAX_TRUST_MS_HARD_CAP}]`);
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  let trustRecord = null;
  let revokedReason = null;
  let lastRevokedDigest = null;
  const revokeListeners = new Set();

  function fingerprint() {
    return collectNetworkFingerprint({ networkInterfaces, dnsServers, platform });
  }

  function detectionOptions() {
    return {
      resolve4,
      probeHosts,
      timeoutMs: probeTimeoutMs,
      probeNonexistent,
      networkInterfaces,
      now,
      ...(randomLabel ? { randomLabel } : {}),
    };
  }

  function detect() {
    return detectFakeIp(detectionOptions());
  }

  function revokeInternal(reason, digest) {
    if (revokedReason) return;
    revokedReason = reason;
    lastRevokedDigest = digest || null;
    const event = Object.freeze({ reason, digest: lastRevokedDigest, at: new Date(now()).toISOString() });
    for (const listener of [...revokeListeners]) {
      try { listener(event); } catch (_) { /* 监听器自己的错误不能影响撤销 */ }
    }
  }

  function denied(reason, ctx) {
    return Object.freeze({
      allowed: false,
      trustFakeIp: false,
      reason,
      revoked: revokedReason !== null,
      revokedReason,
      record: cloneRecord(trustRecord),
      fingerprintDigest: ctx && ctx.digest ? ctx.digest : null,
      detection: ctx && ctx.detection ? ctx.detection : null,
    });
  }

  async function evaluate() {
    let fp;
    try {
      fp = fingerprint();
    } catch (err) {
      // 读不到网络身份 = 无法证明网络没变 → 拒绝（但不撤记录，避免一次瞬时故障把老板的确认作废）。
      return denied(REASONS.DETECTION_UNKNOWN, { detection: null });
    }

    const detection = await detect();

    if (!trustRecord) return denied(REASONS.NOT_GRANTED, { digest: fp.digest, detection });
    if (revokedReason) return denied(REASONS.REVOKED, { digest: fp.digest, detection });

    const check = checkTrustRecord(trustRecord, { digest: fp.digest, now, maxTrustMs });
    if (!check.ok) {
      if (check.reason === REASONS.FINGERPRINT_CHANGED) revokeInternal(REASONS.FINGERPRINT_CHANGED, fp.digest);
      return denied(check.reason, { digest: fp.digest, detection });
    }

    // 指纹没变也要重新确认「这个网络现在仍是 Fake-IP」：信任的对象是「Fake-IP 这个事实」，不是网络本身。
    if (detection.verdict === 'clean') {
      revokeInternal(REASONS.FAKE_IP_GONE, fp.digest);
      return denied(REASONS.FAKE_IP_GONE, { digest: fp.digest, detection });
    }
    if (detection.verdict !== 'fake_ip') {
      // DNS 暂时失败：只拒本次，保留记录；DNS 恢复后不用老板重按。
      return denied(REASONS.DETECTION_UNKNOWN, { digest: fp.digest, detection });
    }

    return Object.freeze({
      allowed: true,
      trustFakeIp: true,
      reason: REASONS.TRUSTED,
      revoked: false,
      revokedReason: null,
      record: cloneRecord(trustRecord),
      fingerprintDigest: fp.digest,
      detection,
    });
  }

  // 老板点「信任」时调用。confirm 必须是字面量 true（不允许界面把点击默认值漏传成 undefined）。
  async function grant({ confirm } = {}) {
    if (confirm !== true) throw makeError('boss confirmation is required to trust Fake-IP', 'TRUST_REQUIRES_CONFIRMATION');
    const detection = await detect();
    if (detection.verdict !== 'fake_ip') {
      const err = makeError(`Fake-IP is not detected (verdict=${detection.verdict}); trust is not applicable`, 'TRUST_NOT_APPLICABLE');
      err.detection = detection;
      throw err;
    }
    const fp = fingerprint();
    const grantedAt = now();
    trustRecord = freezeDeep({
      version: TRUST_VERSION,
      id: crypto.randomBytes(16).toString('hex'),
      digest: fp.digest,
      grantedAt,
      expiresAt: grantedAt + maxTrustMs,
      verdict: 'fake_ip',
      cidr: FAKE_IP_CIDR,
      evidence: detection.probes
        .filter((p) => p.classes.includes('fake_ip'))
        .map((p) => ({ host: p.host, classes: p.classes })),
      tunHint: detection.tunHint,
      fingerprint: {
        platform: fp.components.platform,
        dnsServers: fp.components.dnsServers,
        ipv4: fp.components.ipv4,
        utun: fp.components.utun,
      },
    });
    revokedReason = null;
    lastRevokedDigest = null;
    return Object.freeze({
      allowed: true,
      trustFakeIp: true,
      reason: REASONS.TRUSTED,
      revoked: false,
      revokedReason: null,
      record: cloneRecord(trustRecord),
      fingerprintDigest: fp.digest,
      detection,
    });
  }

  function revoke(reason = REASONS.REVOKED) {
    revokeInternal(String(reason || REASONS.REVOKED), null);
    return peek();
  }

  function peek() {
    return Object.freeze({
      granted: trustRecord !== null,
      revoked: revokedReason !== null,
      revokedReason,
      record: cloneRecord(trustRecord),
    });
  }

  function exportTrust() {
    return cloneRecord(trustRecord);
  }

  // 宿主持久化后再恢复：仍然要求老板确认，且必须与**当前**指纹一致、当前网络确实是 Fake-IP。
  async function importTrust(record, { confirm } = {}) {
    if (confirm !== true) throw makeError('boss confirmation is required to trust Fake-IP', 'TRUST_REQUIRES_CONFIRMATION');
    const fp = fingerprint();
    const check = checkTrustRecord(record, { digest: fp.digest, now, maxTrustMs });
    if (!check.ok) {
      throw makeError(`trust record rejected: ${check.reason}`, check.reason === REASONS.FINGERPRINT_CHANGED
        ? 'TRUST_FINGERPRINT_CHANGED'
        : 'TRUST_RECORD_INVALID');
    }
    const detection = await detect();
    if (detection.verdict !== 'fake_ip') {
      const err = makeError(`Fake-IP is not detected (verdict=${detection.verdict})`, 'TRUST_NOT_APPLICABLE');
      err.detection = detection;
      throw err;
    }
    trustRecord = cloneRecord({ ...record, version: TRUST_VERSION, verdict: 'fake_ip' });
    revokedReason = null;
    lastRevokedDigest = null;
    return Object.freeze({
      allowed: true,
      trustFakeIp: true,
      reason: REASONS.TRUSTED,
      revoked: false,
      revokedReason: null,
      record: cloneRecord(trustRecord),
      fingerprintDigest: fp.digest,
      detection,
    });
  }

  function onRevoke(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    revokeListeners.add(listener);
    return () => revokeListeners.delete(listener);
  }

  return Object.freeze({
    detect,
    fingerprint,
    evaluate,
    resolveLauncherTrust: evaluate,
    grant,
    importTrust,
    exportTrust,
    revoke,
    peek,
    onRevoke,
    buildLauncherSpec: async (spec) => applyTrustToLauncherSpec(spec, await evaluate()),
  });
}

// ---------------------------------------------------------------------------
// ⑤ 启动器参数守卫（纯函数）
// ---------------------------------------------------------------------------

// 规则：
//   - spec.trustFakeIp === true 且 decision 没放行 → 抛 TRUST_NOT_GRANTED（宁可拒绝启动，也不悄悄放行）；
//   - spec.trustFakeIp === false → 保持 false（老板/宿主可以比闸门更严）；
//   - spec.trustFakeIp 未写 → 按 decision 落（闸门是唯一授权来源）。
// 注意：这不是授权边界——decision 由调用方提供，真正防伪造的是 gate 内部记录。
function applyTrustToLauncherSpec(spec, decision) {
  if (!spec || typeof spec !== 'object') throw new TypeError('launcher spec must be an object');
  const requested = spec.trustFakeIp;
  const allowed = !!(decision && decision.allowed === true && decision.trustFakeIp === true);
  if (requested === true && !allowed) {
    throw makeError(
      `launcher spec requested trustFakeIp but Fake-IP trust is not granted (${(decision && decision.reason) || 'no_decision'})`,
      'TRUST_NOT_GRANTED'
    );
  }
  const value = requested === false ? false : allowed;
  return Object.freeze({ ...spec, trustFakeIp: value });
}

// 给确认卡/日志用的一句话（不含凭证；W4 直接展示）。
function formatTrustStatus(decision) {
  const d = decision || {};
  const det = d.detection || null;
  switch (d.reason) {
    case REASONS.TRUSTED:
      return `已信任 Clash TUN Fake-IP（${FAKE_IP_CIDR}，指纹 ${shortDigest(d.fingerprintDigest)}，`
        + `有效期至 ${d.record ? new Date(d.record.expiresAt).toISOString() : '未知'}）`;
    case REASONS.NOT_GRANTED:
      return det && det.verdict === 'fake_ip'
        ? `检测到 Clash TUN Fake-IP（${FAKE_IP_CIDR}），老板尚未确认信任：沙盒代理会拒绝该段地址，Qoder 将无法联网`
        : '未授予 Fake-IP 信任（默认拒绝 198.18.0.0/15）';
    case REASONS.FINGERPRINT_CHANGED:
      return '网络指纹已变化（换网/改 DNS/utun 起落），Fake-IP 信任已自动撤销，请老板重新确认';
    case REASONS.REVOKED:
      return `Fake-IP 信任已撤销${d.revokedReason && d.revokedReason !== REASONS.REVOKED ? `（${d.revokedReason}）` : ''}，需老板重新确认`;
    case REASONS.EXPIRED:
      return 'Fake-IP 信任已到期，请老板重新确认';
    case REASONS.FAKE_IP_GONE:
      return '当前网络已不是 Fake-IP，Fake-IP 信任自动撤销';
    case REASONS.DETECTION_UNKNOWN:
      return '无法完成 Fake-IP 检测（DNS 不可用或网络身份读取失败）：按不信任处理';
    default:
      return 'Fake-IP 信任状态未知：按不信任处理';
  }
}

module.exports = {
  FAKE_IP_CIDR,
  DEFAULT_PROBE_HOSTS,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_MAX_TRUST_MS,
  MAX_TRUST_MS_HARD_CAP,
  REASONS,
  isFakeIpAddress,
  classifyAddress,
  detectFakeIp,
  collectNetworkFingerprint,
  checkTrustRecord,
  createTrustGate,
  applyTrustToLauncherSpec,
  formatTrustStatus,
  shortDigest,
};
