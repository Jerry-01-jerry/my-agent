'use strict';
// R9-E 产品版宿主域名代理（只做模块，未接 app）。
// 依据 docs/review-r9-c.md：P0-2/P0-3、P1-1..P1-5、P2-1..P2-3、P3；裁定 D2。
// 保留原型唯一正确设计：先验白名单 → 宿主解析一次 → 只按数值地址拨号（防 DNS 重绑定）。
// 一个实例 = 一个租约。trustFakeIp 只能由宿主构造参数传入，绝不暴露给界面/模型。
//
// R9-H（依据 docs/review-r9-f.md 代理部分）：
//   F-P2-1 连接数：maxLeaseConnections 是「并发」，连接结束即递减；累计另设 maxLeaseTotalConnections。
//   F-P2-2 DNS：在途名额只在真实回调到达时释放；超时只回复客户端；超上限改成有界排队。
//   F-P2-3 半关闭：只转发 FIN，两个方向都结束（或出错）才收尾，不再用双向 pipeline 立刻销毁。
//   F-P2-4 拒绝响应：end() 后短超时强制 destroy，避免长期占 maxConnections。
//   F-P3-5 凭证：requireAuth 时强制最短长度。

const http = require('http');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');

const AUTHORITY_RE = /^([A-Za-z0-9.-]{1,253}):([0-9]{1,5})$/;
const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// F-P3-5：凭证最短长度是硬下限，不随构造参数放宽。
const MIN_CREDENTIAL_LENGTH = 16;

const NON_PUBLIC_V4 = new net.BlockList();
for (const [base, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) NON_PUBLIC_V4.addSubnet(base, prefix, 'ipv4');

const FAKE_IP_V4 = new net.BlockList();
FAKE_IP_V4.addSubnet('198.18.0.0', 15, 'ipv4');

const STATUS_TEXT = {
  400: 'Bad Request',
  403: 'Forbidden',
  407: 'Proxy Authentication Required',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

const DEFAULTS = Object.freeze({
  allowedPorts: [443],
  trustFakeIp: false,
  requireAuth: true,
  minCredentialLength: MIN_CREDENTIAL_LENGTH,
  // R9-W1 ⑤（R9-H 遗留）：maxConnections 必须 >= maxQueuedLookups(32) + maxInflightLookups(2)，
  // 并为已建立隧道与拒绝 linger 连接留出余量。
  maxConnections: 64,
  // 并发隧道上限（连接结束即释放）。
  maxLeaseConnections: 512,
  // 整个租约的累计隧道数上限（只增不减，比并发上限大得多）。
  maxLeaseTotalConnections: 4096,
  maxConnectionBytes: 64 * 1024 * 1024,
  maxLeaseBytes: 512 * 1024 * 1024,
  maxHeaderBytes: 16 * 1024,
  connectTimeoutMs: 10000,
  idleTimeoutMs: 120000,
  maxConnectionDurationMs: 30 * 60 * 1000,
  leaseDurationMs: 60 * 60 * 1000,
  lookupTimeoutMs: 5000,
  maxInflightLookups: 2,
  maxQueuedLookups: 32,
  responseLingerMs: 2000,
  eventBufferSize: 256,
  closeGraceMs: 2000,
});

function normalizeHost(raw) {
  if (typeof raw !== 'string') return null;
  let h = raw.toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (!h || h.length > 253) return null;
  const labels = h.split('.');
  for (const label of labels) {
    if (!LABEL_RE.test(label)) return null;
  }
  return h;
}

// P1-4：严格 authority。拒 userinfo/方括号/无端口/非 ASCII/含糊端口；规范化只做一次。
function parseAuthority(raw) {
  if (typeof raw !== 'string') return null;
  const m = AUTHORITY_RE.exec(raw);
  if (!m) return null;
  const portStr = m[2];
  if (String(Number(portStr)) !== portStr) return null;
  const port = Number(portStr);
  if (port < 1 || port > 65535) return null;
  const host = normalizeHost(m[1]);
  if (!host) return null;
  if (net.isIP(host) !== 0) return null;
  return { host, port };
}

// P2-2：产品禁用通配符；登记域名必须是小写精确域名。
function validateAllowedDomain(domain) {
  if (typeof domain !== 'string' || domain.length > 253 || !/^[a-z0-9.-]+$/.test(domain)) {
    throw new TypeError('invalid allowed domain');
  }
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    throw new TypeError('invalid allowed domain');
  }
  const labels = domain.split('.');
  if (labels.length < 2) throw new TypeError('invalid allowed domain');
  for (const label of labels) {
    if (!LABEL_RE.test(label)) throw new TypeError('invalid allowed domain');
  }
  if (/^[0-9]+$/.test(labels[labels.length - 1])) {
    throw new TypeError('invalid allowed domain');
  }
  if (net.isIP(domain) !== 0 || domain === 'localhost' || domain.endsWith('.local') || domain.endsWith('.internal')) {
    throw new TypeError('invalid allowed domain');
  }
  return domain;
}

// P1-1/P1-2：只放公网单播 IPv4，其余默认拒（fail-closed）。IPv6 整体拒。
// Fake-IP 198.18.0.0/15 默认拒；仅 trustFakeIp=true（裁定 D2，老板显式信任后由宿主传入）才放。
function isAllowedAddress(ip, { trustFakeIp = false } = {}) {
  if (typeof ip !== 'string' || net.isIP(ip) !== 4) return false;
  if (NON_PUBLIC_V4.check(ip, 'ipv4')) return false;
  if (trustFakeIp !== true && FAKE_IP_V4.check(ip, 'ipv4')) return false;
  return true;
}

function createDomainProxy(options = {}) {
  const {
    allowedDomains = [],
    allowedPorts = DEFAULTS.allowedPorts,
    trustFakeIp = false,
    requireAuth = true,
    credential = null,
    maxConnections = DEFAULTS.maxConnections,
    maxLeaseConnections = DEFAULTS.maxLeaseConnections,
    maxLeaseTotalConnections = DEFAULTS.maxLeaseTotalConnections,
    maxConnectionBytes = DEFAULTS.maxConnectionBytes,
    maxLeaseBytes = DEFAULTS.maxLeaseBytes,
    maxHeaderBytes = DEFAULTS.maxHeaderBytes,
    connectTimeoutMs = DEFAULTS.connectTimeoutMs,
    idleTimeoutMs = DEFAULTS.idleTimeoutMs,
    maxConnectionDurationMs = DEFAULTS.maxConnectionDurationMs,
    leaseDurationMs = DEFAULTS.leaseDurationMs,
    lookupTimeoutMs = DEFAULTS.lookupTimeoutMs,
    maxInflightLookups = DEFAULTS.maxInflightLookups,
    maxQueuedLookups = DEFAULTS.maxQueuedLookups,
    responseLingerMs = DEFAULTS.responseLingerMs,
    eventBufferSize = DEFAULTS.eventBufferSize,
    closeGraceMs = DEFAULTS.closeGraceMs,
    onEvent = null,
    lookup = dns.lookup,
    dial = (port, address, onConnect) => net.connect({ port, host: address }, onConnect),
    createServer = (opts, handler) => http.createServer(opts, handler),
    now = Date.now,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (t) => clearTimeout(t),
  } = options;

  const domainIndex = new Map();
  for (const d of allowedDomains) {
    const valid = validateAllowedDomain(d);
    if (!domainIndex.has(valid)) domainIndex.set(valid, domainIndex.size);
  }
  const portSet = new Set();
  for (const p of allowedPorts) {
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new TypeError('invalid allowed port');
    portSet.add(p);
  }
  if (!Number.isInteger(eventBufferSize) || eventBufferSize < 1) throw new TypeError('invalid eventBufferSize');
  if (!Number.isInteger(maxConnections) || maxConnections < 1) throw new TypeError('invalid maxConnections');
  if (!Number.isInteger(maxInflightLookups) || maxInflightLookups < 1) throw new TypeError('invalid maxInflightLookups');
  if (!Number.isInteger(maxQueuedLookups) || maxQueuedLookups < 0) throw new TypeError('invalid maxQueuedLookups');
  if (!Number.isInteger(maxLeaseTotalConnections) || maxLeaseTotalConnections < 1) throw new TypeError('invalid maxLeaseTotalConnections');
  if (!Number.isInteger(maxLeaseConnections) || maxLeaseConnections < 1) throw new TypeError('invalid maxLeaseConnections');
  if (!Number.isInteger(responseLingerMs) || responseLingerMs < 0) throw new TypeError('invalid responseLingerMs');

  // F-P3-5：requireAuth 时凭证不得是弱短串；空串仍回落随机（保持旧行为）。
  if (requireAuth && credential != null && credential !== '') {
    if (typeof credential !== 'string' || credential.length < MIN_CREDENTIAL_LENGTH) {
      throw new TypeError(`proxy credential must be a string of at least ${MIN_CREDENTIAL_LENGTH} chars`);
    }
  }

  const leaseCredential = requireAuth
    ? (typeof credential === 'string' && credential.length > 0 ? credential : crypto.randomBytes(24).toString('base64url'))
    : null;
  const expectedAuth = leaseCredential
    ? 'Basic ' + Buffer.from('my-agent:' + leaseCredential).toString('base64')
    : null;

  let generation = 0;
  let revoked = false;
  let closed = false;
  let closePromise = null;
  let listening = false;
  let leaseStart = now();
  let activeLookups = 0;
  let activeConnections = 0;
  let leaseConnections = 0;
  let leaseBytes = 0;
  const lookupQueue = [];
  const sockets = new Set();
  const timers = new Set();
  const counters = Object.create(null);
  const ring = new Array(eventBufferSize);
  let ringLen = 0;
  let ringNext = 0;
  let seq = 0;

  // P2-1：日志只有固定原因码、域名枚举 ID、代次、计数、耗时；未知主机一律 unknown。
  function record(reason, { domainId = 'unknown', port = 0, allowed = false } = {}) {
    const ev = { seq: ++seq, gen: generation, reason, domainId, port, allowed, atMs: now() - leaseStart };
    counters[reason] = (counters[reason] || 0) + 1;
    ring[ringNext] = ev;
    ringNext = (ringNext + 1) % eventBufferSize;
    if (ringLen < eventBufferSize) ringLen += 1;
    if (typeof onEvent === 'function') {
      try { onEvent({ ...ev }); } catch (_) { /* 宿主回调出错不影响代理 */ }
    }
  }

  function schedule(fn, ms) {
    const t = setTimer(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  }
  function cancel(t) {
    if (t != null) { timers.delete(t); clearTimer(t); }
  }
  function trackSocket(s) {
    if (sockets.has(s)) return;
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  }

  function checkAuth(header) {
    if (typeof header !== 'string' || !expectedAuth) return false;
    const a = Buffer.from(header);
    const b = Buffer.from(expectedAuth);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // P3：用 end() 保证响应完整送达，不 write 后立即 destroy。
  // F-P2-4：end() 后短超时强制 destroy——恶意客户端不关连接时不能长期占 maxConnections。
  function respond(sock, status, extraHeader) {
    if (!sock || sock.destroyed) return;
    const line = `HTTP/1.1 ${status} ${STATUS_TEXT[status] || 'Error'}\r\nConnection: close\r\n${extraHeader ? extraHeader + '\r\n' : ''}\r\n`;
    try {
      sock.end(line);
    } catch (_) {
      sock.destroy();
      return;
    }
    const linger = schedule(() => {
      try { sock.destroy(); } catch (_) {}
    }, responseLingerMs);
    sock.once('close', () => cancel(linger));
  }

  // F-P2-2：有界排队 —— 只有真的没名额才排队，队列满才 503。
  // I-P1-1：排队任务在真正开始前就失效（客户端关闭 / teardown）时必须立刻出队，
  // 否则 lookupQueue.length 会把队列容量永久占住，后续合法连接全被 503 dns_busy。
  // 只清未开始的任务；已 started 的解析仍必须等真实 DNS 回调才释放在途名额（F-P2-2）。
  function compactLookupQueue() {
    for (let i = lookupQueue.length - 1; i >= 0; i -= 1) {
      const task = lookupQueue[i];
      if (task.dropped || task.started || task.completed) lookupQueue.splice(i, 1);
    }
  }
  function dropQueuedTask(task) {
    if (task.started) return;
    const i = lookupQueue.indexOf(task);
    if (i >= 0) lookupQueue.splice(i, 1);
  }

  function drainLookupQueue() {
    compactLookupQueue();
    while (activeLookups < maxInflightLookups && lookupQueue.length > 0) {
      const task = lookupQueue.shift();
      if (task.dropped || task.started) continue;
      task.start();
    }
  }

  function revoke(reason) {
    if (revoked) return;
    revoked = true;
    generation += 1;
    record(reason);
    for (const t of [...timers]) cancel(t);
    for (const s of [...sockets]) {
      try { s.destroy(); } catch (_) {}
    }
    sockets.clear();
    lookupQueue.length = 0;
  }

  const server = createServer({ maxHeaderSize: maxHeaderBytes, allowHalfOpen: true }, (req, res) => {
    if (revoked) {
      record('revoked_rejected');
      if (req.socket && !req.socket.destroyed) req.socket.destroy();
      return;
    }
    // 明文 HTTP 一律拒；不解析、不记录 req.url（可能含路径/查询串/userinfo）。
    record('plain_http_blocked');
    res.writeHead(403, { 'X-MyAgent-Proxy': 'blocked', Connection: 'close' });
    res.end('Blocked by my-agent domain proxy');
  });
  server.maxConnections = maxConnections;
  server.on('connection', (sock) => {
    trackSocket(sock);
    // F-P2-7：撤销后端口保持监听以防被抢占，同时对新连接短限时强断（既防空连占坑，又不抢在客户端写 CONNECT 前触发 EPIPE）。
    if (revoked) {
      const drop = schedule(() => {
        if (!sock.destroyed) {
          record('revoked_rejected');
          try { sock.destroy(); } catch (_) {}
        }
      }, 50);
      sock.once('close', () => cancel(drop));
    }
  });
  server.on('error', () => record('server_error'));
  server.on('clientError', (err, sock) => {
    record(err && err.code === 'HPE_HEADER_OVERFLOW' ? 'header_too_large' : 'bad_request');
    if (sock && !sock.destroyed && sock.writable) {
      try { sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch (_) { sock.destroy(); }
    } else if (sock) {
      sock.destroy();
    }
  });

  server.on('connect', (req, clientSocket, head) => {
    const state = {
      upstream: null,
      established: false,
      finished: false,
      connectTimer: null,
      idleTimer: null,
      totalTimer: null,
      clientEnded: false,
      upstreamEnded: false,
      release: null,
    };
    // F-P2-2：解析任务（排队/进行/已完成）。排队期间不占在途名额，也不启动超时。
    const task = { dropped: false, started: false, completed: false, timedOut: false, timer: null, start: null };
    // P0-3：第一行挂 error 监听，解析/拨号期间客户端 RST 不会打崩宿主。
    clientSocket.on('error', () => {
      if (state.established && !state.finished) { teardown('client_error'); return; }
      if (state.upstream) state.upstream.destroy();
    });
    trackSocket(clientSocket);
    const gen = generation;
    const alive = () => !revoked && generation === gen && !clientSocket.destroyed;
    if (!alive()) {
      if (revoked) record('revoked_rejected');
      clientSocket.destroy();
      return;
    }

    if (requireAuth && !checkAuth(req.headers['proxy-authorization'])) {
      record('auth_failed');
      respond(clientSocket, 407, 'Proxy-Authenticate: Basic realm="my-agent"');
      return;
    }
    const auth = parseAuthority(req.url);
    if (!auth) {
      record('bad_authority');
      respond(clientSocket, 400);
      return;
    }
    const port = auth.port;
    const domainId = domainIndex.has(auth.host) ? domainIndex.get(auth.host) : 'unknown';
    if (domainId === 'unknown' || !portSet.has(port)) {
      record('blocked_allowlist', { domainId, port });
      respond(clientSocket, 403);
      return;
    }
    // F-P2-1：先判定再计数，被拒连接绝不计入任何上限。
    if (activeConnections >= maxLeaseConnections) {
      record('conn_limit', { domainId, port });
      respond(clientSocket, 503);
      return;
    }
    if (leaseConnections >= maxLeaseTotalConnections) {
      record('conn_total_limit', { domainId, port });
      respond(clientSocket, 503);
      return;
    }
    // I-P2-1：maxQueuedLookups=0 语义是「不排队」——只有真的需要等待时才应用队列上限，
    // 空闲时永远可以立即解析（旧实现 0 >= 0 会把全部合法 CONNECT 都 503 dns_busy）。
    // I-P1-1：先清掉已失效的排队者，准入按「还活着的排队数」判断，而不是数组长度。
    compactLookupQueue();
    drainLookupQueue();
    const canStartNow = activeLookups < maxInflightLookups && lookupQueue.length === 0;
    if (!canStartNow && lookupQueue.length >= maxQueuedLookups) {
      record('dns_busy', { domainId, port });
      respond(clientSocket, 503);
      return;
    }

    activeConnections += 1;
    leaseConnections += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeConnections -= 1;
    };
    state.release = release;
    clientSocket.once('close', release);

    let connBytes = 0;
    const cancelTimers = () => {
      cancel(state.connectTimer);
      cancel(state.idleTimer);
      cancel(state.totalTimer);
    };
    const teardown = (reason) => {
      if (state.finished) return;
      state.finished = true;
      task.dropped = true;
      // I-P1-1：还没开始的排队任务立即出队，把队列容量还给后续连接。
      dropQueuedTask(task);
      cancelTimers();
      if (reason) record(reason, { domainId, port });
      if (state.upstream) state.upstream.destroy();
      clientSocket.destroy();
    };

    const onClientClose = () => {
      // 未建立（排队/解析/拨号中）就断开：丢掉解析任务；已建立的彻底关闭走 teardown。
      if (state.finished) return;
      if (state.established) { teardown(null); return; }
      state.finished = true;
      task.dropped = true;
      dropQueuedTask(task);
      cancelTimers();
      if (state.upstream) state.upstream.destroy();
    };
    clientSocket.once('close', onClientClose);
    // I-P1-1：服务端 allowHalfOpen=true 时，客户端在建立前发 FIN 只会触发 'end'、不会立刻 'close'，
    // 排在队列里的任务就会一直占着容量（R9-I 的复现路径用 destroy() 关闭，实测走的就是 FIN）。
    // 建立前收到 'end' 视为放弃：出队、取消超时、销毁本地半开 socket；已建立时交给下面的 FIN 转发逻辑。
    clientSocket.once('end', () => {
      if (state.established) return;
      onClientClose();
      try { clientSocket.destroy(); } catch (_) {}
    });

    const bumpIdle = () => {
      cancel(state.idleTimer);
      state.idleTimer = schedule(() => teardown('idle_timeout'), idleTimeoutMs);
    };

    // F-P2-2：解析任务。排队期间不占在途名额，也不启动超时；真正发起解析时才开始计时。
    const onLookupDone = (err, addresses) => {
      if (task.completed) return;
      task.completed = true;
      cancel(task.timer);
      // 只有真实回调到达才释放名额（libuv 线程池里的 getaddrinfo 此时才真的结束）。
      activeLookups -= 1;
      drainLookupQueue();
      // 超时已经回过客户端：迟到回调只负责还名额，绝不拨号。
      if (task.timedOut) return;
      // P0-2：每个异步回调入口检查代次；撤销后绝不拨号。
      if (!alive()) return;
      if (err || !Array.isArray(addresses) || addresses.length === 0) {
        record('dns_failed', { domainId, port });
        respond(clientSocket, 502);
        return;
      }
      // P1-2：all:true 整组校验，任一不合格整组拒。
      for (const entry of addresses) {
        const addr = entry && entry.address;
        const ipVer = typeof addr === 'string' ? net.isIP(addr) : 0;
        if (ipVer === 6) {
          record('ipv6_rejected', { domainId, port });
          respond(clientSocket, 403);
          return;
        }
        if (ipVer !== 4) {
          record('dns_failed', { domainId, port });
          respond(clientSocket, 502);
          return;
        }
        if (!isAllowedAddress(addr, { trustFakeIp })) {
          const reason = trustFakeIp !== true && FAKE_IP_V4.check(addr, 'ipv4') ? 'fake_ip_untrusted' : 'private_ip';
          record(reason, { domainId, port });
          respond(clientSocket, 403);
          return;
        }
      }
      const address = addresses[0].address;

      state.connectTimer = schedule(() => {
        if (state.established || state.finished) return;
        state.finished = true;
        record('connect_timeout', { domainId, port });
        if (state.upstream) state.upstream.destroy();
        if (alive()) respond(clientSocket, 504);
        else clientSocket.destroy();
      }, connectTimeoutMs);

      const onUpConnect = () => {
        const up = state.upstream;
        if (!up) return;
        if (state.finished) { up.destroy(); return; }
        cancel(state.connectTimer);
        if (!alive()) { teardown(null); return; }
        if (head && head.length) {
          if (connBytes + head.length > maxConnectionBytes || leaseBytes + head.length > maxLeaseBytes) {
            teardown('byte_limit');
            return;
          }
        }
        state.established = true;
        record('ok', { domainId, port, allowed: true });
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) {
          connBytes += head.length;
          leaseBytes += head.length;
          up.write(head);
        }
        state.totalTimer = schedule(() => teardown('total_timeout'), maxConnectionDurationMs);
        bumpIdle();
        const count = (chunk) => {
          if (state.finished) return;
          connBytes += chunk.length;
          leaseBytes += chunk.length;
          if (connBytes > maxConnectionBytes || leaseBytes > maxLeaseBytes) {
            teardown('byte_limit');
            return;
          }
          bumpIdle();
        };
        clientSocket.on('data', count);
        up.on('data', count);

        // F-P2-3：半关闭只转发 FIN。两个方向都结束 → conclude（只 end 不 destroy，避免丢缓冲）。
        const conclude = () => {
          if (state.finished) return;
          state.finished = true;
          cancelTimers();
          state.release();
          try { clientSocket.end(); } catch (_) {}
          try { up.end(); } catch (_) {}
        };
        const onClientEnd = () => {
          if (state.finished || state.clientEnded) return;
          state.clientEnded = true;
          try { up.end(); } catch (_) {}
          if (state.upstreamEnded) conclude();
        };
        const onUpstreamEnd = () => {
          if (state.finished || state.upstreamEnded) return;
          state.upstreamEnded = true;
          try { clientSocket.end(); } catch (_) {}
          if (state.clientEnded) conclude();
        };
        clientSocket.on('end', onClientEnd);
        up.on('end', onUpstreamEnd);
        clientSocket.pipe(up, { end: false });
        up.pipe(clientSocket, { end: false });
      };

      // 只按数值地址拨号，绝不二次按域名解析。兼容同步或异步触发 onUpConnect 的自定义 dial。
      let syncedConnect = false;
      let up = null;
      try {
        up = dial(port, address, () => {
          if (!state.upstream) { syncedConnect = true; return; }
          onUpConnect();
        });
      } catch (_) {
        up = null;
      }
      if (!up) {
        state.finished = true;
        cancel(state.connectTimer);
        record('connect_error', { domainId, port });
        if (alive()) respond(clientSocket, 502);
        else clientSocket.destroy();
        return;
      }
      state.upstream = up;
      trackSocket(up);
      up.on('error', () => {
        if (state.finished) return;
        if (!state.established) {
          state.finished = true;
          cancel(state.connectTimer);
          record('connect_error', { domainId, port });
          if (alive()) respond(clientSocket, 502);
          else clientSocket.destroy();
          up.destroy();
        } else {
          teardown('upstream_error');
        }
      });
      if (syncedConnect) onUpConnect();
    };

    task.start = () => {
      task.started = true;
      activeLookups += 1;
      task.timer = schedule(() => {
        if (task.completed) return;
        task.timedOut = true;
        // 只回复客户端；名额等真实回调到达才还（F-P2-2）。
        if (!alive()) return;
        record('dns_timeout', { domainId, port });
        respond(clientSocket, 504);
      }, lookupTimeoutMs);
      try {
        lookup(auth.host, { all: true, family: 4 }, onLookupDone);
      } catch (syncErr) {
        onLookupDone(syncErr || new Error('lookup threw'));
      }
    };

    const queuedAhead = activeLookups >= maxInflightLookups || lookupQueue.length > 0;
    lookupQueue.push(task);
    if (queuedAhead) record('lookup_queued', { domainId, port });
    drainLookupQueue();

  });

  return {
    get generation() { return generation; },
    get credential() { return leaseCredential; },
    get port() { return listening ? server.address().port : null; },
    get boundAddress() { return listening ? server.address().address : null; },
    get revoked() { return revoked; },
    getEvents() {
      const out = [];
      const start = ringLen < eventBufferSize ? 0 : ringNext;
      for (let i = 0; i < ringLen; i += 1) out.push({ ...ring[(start + i) % eventBufferSize] });
      return out;
    },
    getCounters() { return { ...counters }; },
    getDomainMap() {
      const m = Object.create(null);
      for (const [d, id] of domainIndex.entries()) m[id] = d;
      return m;
    },
    listen() {
      return new Promise((resolve, reject) => {
        if (revoked || closed) { reject(new Error('proxy lease revoked')); return; }
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          listening = true;
          leaseStart = now();
          schedule(() => revoke('lease_expired'), leaseDurationMs);
          resolve(server.address().port);
        });
      });
    },
    revoke() { revoke('lease_revoked'); },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      revoke('lease_closed');
      try { server.closeAllConnections?.(); } catch (_) {}
      try { server.closeIdleConnections?.(); } catch (_) {}
      // P0-2：close 限时 resolve，不等隧道自然结束。
      closePromise = new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const grace = schedule(finish, closeGraceMs);
        try {
          server.close(() => { cancel(grace); finish(); });
        } catch (_) {
          cancel(grace);
          finish();
        }
      });
      return closePromise;
    },
  };
}

module.exports = {
  DEFAULTS,
  parseAuthority,
  normalizeHost,
  validateAllowedDomain,
  isAllowedAddress,
  createDomainProxy,
};
