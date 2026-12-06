'use strict';

const assert = require('assert');
const { createApp } = require('../src');

const app = createApp();
const admin = { id: 'u-admin', role: 'admin' };

const created = app.handleRequest({ method: 'POST', path: '/docs', body: { title: '说明', body: '内容' }, actor: admin });
assert.strictEqual(created.status, 201);
const id = created.data.id;

const got = app.handleRequest({ method: 'GET', path: '/docs/' + id, actor: admin });
assert.strictEqual(got.status, 200);
assert.strictEqual(got.data.title, '说明');

const updated = app.handleRequest({ method: 'PUT', path: '/docs/' + id, body: { title: '新版' }, actor: admin });
assert.strictEqual(updated.status, 200);
assert.strictEqual(updated.data.title, '新版');

const deleted = app.handleRequest({ method: 'DELETE', path: '/docs/' + id, actor: admin });
assert.strictEqual(deleted.status, 200);

console.log('basic ok');
