'use strict';

const crypto = require('crypto');

const DEFAULT_SECRET = 'dev-hmac-secret-key';
const DEFAULT_TTL_SEC = 24 * 3600;

function signToken(payload, opts = {}) {
  const secret = (opts && opts.secret) || DEFAULT_SECRET;
  const ttlSec = opts && opts.ttlSec !== undefined ? Number(opts.ttlSec) : DEFAULT_TTL_SEC;
  const nowSec = opts && opts.nowSec !== undefined ? Number(opts.nowSec) : Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: nowSec, exp: nowSec + ttlSec };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return encoded + '.' + sig;
}

function verifyToken(token, opts = {}) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const secret = (opts && opts.secret) || DEFAULT_SECRET;
  const nowSec = opts && opts.nowSec !== undefined ? Number(opts.nowSec) : Math.floor(Date.now() / 1000);
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (typeof data.exp !== 'number' || nowSec >= data.exp) return null;
    return data;
  } catch (_) {
    return null;
  }
}

module.exports = { signToken, verifyToken };
