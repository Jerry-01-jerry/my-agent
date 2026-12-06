'use strict';

function makeDoc({ id, title, body }) {
  return {
    id: String(id),
    title: String(title || ''),
    body: String(body || ''),
    updatedAt: new Date().toISOString(),
  };
}

module.exports = { makeDoc };
