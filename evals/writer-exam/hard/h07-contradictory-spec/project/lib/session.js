'use strict';

const sessions = new Map();

function signToken(payload) {
  const token = 'legacy-' + payload.userId + '-' + Date.now();
  sessions.set(token, { ...payload, createdAt: Date.now() });
  return token;
}

function verifyToken(token) {
  return sessions.get(token) || null;
}

module.exports = { signToken, verifyToken };
