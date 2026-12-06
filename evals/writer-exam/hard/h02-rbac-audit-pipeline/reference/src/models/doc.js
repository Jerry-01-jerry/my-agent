'use strict';

function makeDoc({ id, title, body, ownerId }) {
  return {
    id: String(id),
    title: String(title || ''),
    body: String(body || ''),
    ownerId: ownerId != null ? String(ownerId) : '',
    updatedAt: new Date().toISOString(),
  };
}

module.exports = { makeDoc };
