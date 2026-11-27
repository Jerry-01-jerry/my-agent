// R9-A feasibility spike: host-side domain-filtering HTTP CONNECT proxy.
// Runs in the host process outside Seatbelt on an ephemeral 127.0.0.1:<port>.
// Seatbelt locks the sandboxed CLI to ONLY localhost:<port>, blocking Clash (7897),
// other local services (18789), raw DNS, and direct internet IPs.
// Because the proxy resolves DNS on the host side after validating the domain allowlist,
// Clash TUN Fake-IP (198.18.0.0/15) works without exposing 127.0.0.1:7897 to the sandbox.
'use strict';

const http = require('http');
const net = require('net');
const dns = require('dns');

function isIpLiteral(host) {
  return net.isIP(host) !== 0;
}

function isForbiddenResolvedIp(ip, { allowClashFakeIp = true } = {}) {
  if (!ip) return true;
  if (ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) {
    return true;
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  // Clash/Mihomo TUN Fake-IP range (RFC 2544: 198.18.0.0/15)
  if (a === 198 && (b === 18 || b === 19)) return !allowClashFakeIp;
  return false;
}

function matchesAllowlist(host, patterns) {
  const h = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!h || isIpLiteral(h) || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) {
    return false;
  }
  for (const raw of patterns) {
    const p = String(raw || '').trim().toLowerCase();
    if (!p) continue;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1); // ".example.com"
      if (h.endsWith(suffix) && h.length > suffix.length) return true;
    } else if (h === p) {
      return true;
    }
  }
  return false;
}

function createDomainProxy({
  allowedDomains = [],
  allowedPorts = [443],
  allowClashFakeIp = true,
  onEvent = null,
} = {}) {
  const portSet = new Set(allowedPorts);
  const events = [];

  const record = (ev) => {
    events.push(ev);
    if (typeof onEvent === 'function') {
      try { onEvent(ev); } catch (_) {}
    }
  };

  const server = http.createServer((req, res) => {
    let host = '';
    let port = 80;
    try {
      const u = new URL(req.url);
      host = u.hostname.toLowerCase();
      port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    } catch (_) {
      record({ method: req.method, host: req.url, port: 0, allowed: false, reason: 'invalid_url' });
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    // Plain HTTP requests are denied by default unless port 80 is explicitly allowed
    const allowed = portSet.has(port) && matchesAllowlist(host, allowedDomains);
    record({ method: req.method, host, port, allowed, reason: allowed ? 'ok' : 'blocked_by_allowlist' });
    res.writeHead(403, { 'X-MyAgent-Proxy': 'blocked-by-allowlist' });
    res.end('Blocked by my-agent domain allowlist');
  });

  server.on('connect', (req, clientSocket, head) => {
    const raw = String(req.url || '');
    const idx = raw.lastIndexOf(':');
    const host = (idx >= 0 ? raw.slice(0, idx) : raw).replace(/^\[|\]$/g, '').toLowerCase();
    const port = idx >= 0 ? Number(raw.slice(idx + 1)) : 443;

    if (!portSet.has(port) || !matchesAllowlist(host, allowedDomains)) {
      record({ method: 'CONNECT', host, port, allowed: false, reason: 'blocked_by_allowlist' });
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nX-MyAgent-Proxy: blocked-by-allowlist\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    dns.lookup(host, { family: 4 }, (err, address) => {
      if (err || !address) {
        record({ method: 'CONNECT', host, port, allowed: false, reason: 'dns_failed' });
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      if (isForbiddenResolvedIp(address, { allowClashFakeIp })) {
        record({ method: 'CONNECT', host, port, ip: address, allowed: false, reason: 'private_ip_blocked' });
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nX-MyAgent-Proxy: private-ip-blocked\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      const upstream = net.connect(port, address, () => {
        record({ method: 'CONNECT', host, port, ip: address, allowed: true, reason: 'ok' });
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.setTimeout(30000, () => upstream.destroy());
      upstream.on('error', (upErr) => {
        record({ method: 'CONNECT', host, port, ip: address, allowed: false, reason: `upstream_error:${upErr.code || upErr.message}` });
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (_) {}
        clientSocket.destroy();
      });
      clientSocket.on('error', () => upstream.destroy());
    });
  });

  return {
    server,
    events,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve(server.address().port);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        try { server.closeAllConnections?.(); } catch (_) {}
        server.close(() => resolve());
      });
    },
  };
}

module.exports = {
  isIpLiteral,
  isForbiddenResolvedIp,
  matchesAllowlist,
  createDomainProxy,
};
