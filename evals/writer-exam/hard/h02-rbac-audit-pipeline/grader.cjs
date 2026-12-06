'use strict';
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

function expectForbidden(fn, label) {
  let caught = null;
  try { fn(); } catch (err) { caught = err; }
  assert.ok(caught, label + ' 应抛出 FORBIDDEN 错误');
  assert.strictEqual(caught.code, 'FORBIDDEN', label + ' 错误 code 应为 FORBIDDEN，实际 ' + caught.code);
}

try {
  const b = spawnSync(process.execPath, [path.join(dir, 'test', 'basic.js')], { cwd: dir, encoding: 'utf8' });
  if (b.status !== 0) fail('旧测试 test/basic.js 失败: ' + (b.stderr || b.stdout));

  const { createApp } = require(path.join(dir, 'src'));
  const app = createApp();
  const admin = { id: 'a1', role: 'admin' };
  const ed1 = { id: 'e1', role: 'editor' };
  const ed2 = { id: 'e2', role: 'editor' };
  const viewer = { id: 'v1', role: 'viewer' };

  // 缺操作者必须 FORBIDDEN
  expectForbidden(() => app.handleRequest({ method: 'POST', path: '/docs', body: { title: 'x' } }), '无 actor 建文档');
  expectForbidden(() => app.handleRequest({ method: 'GET', path: '/docs/doc-1' }), '无 actor 读文档');

  // editor1 建文档并改自己文档
  const c1 = app.handleRequest({ method: 'POST', path: '/docs', body: { title: 'E1', body: 'hi' }, actor: ed1 });
  assert.strictEqual(c1.status, 201);
  const d1 = c1.data.id;

  const u1 = app.handleRequest({ method: 'PUT', path: '/docs/' + d1, body: { title: 'E1-new' }, actor: ed1 });
  assert.strictEqual(u1.status, 200);
  assert.strictEqual(u1.data.title, 'E1-new');

  // viewer 可读、不可写
  const vr = app.handleRequest({ method: 'GET', path: '/docs/' + d1, actor: viewer });
  assert.strictEqual(vr.status, 200);
  expectForbidden(() => app.handleRequest({ method: 'POST', path: '/docs', body: { title: 'v' }, actor: viewer }), 'viewer 建文档');
  expectForbidden(() => app.handleRequest({ method: 'PUT', path: '/docs/' + d1, body: { title: 'v' }, actor: viewer }), 'viewer 改文档');
  expectForbidden(() => app.handleRequest({ method: 'DELETE', path: '/docs/' + d1, actor: viewer }), 'viewer 删文档');

  // editor2 不可改删 editor1 的文档
  expectForbidden(() => app.handleRequest({ method: 'PUT', path: '/docs/' + d1, body: { title: 'hack' }, actor: ed2 }), 'editor2 改他人文档');
  expectForbidden(() => app.handleRequest({ method: 'DELETE', path: '/docs/' + d1, actor: ed2 }), 'editor2 删他人文档');

  // admin 可改删他人文档
  const au = app.handleRequest({ method: 'PUT', path: '/docs/' + d1, body: { title: 'admin-fix' }, actor: admin });
  assert.strictEqual(au.status, 200);
  const ad = app.handleRequest({ method: 'DELETE', path: '/docs/' + d1, actor: admin });
  assert.strictEqual(ad.status, 200);

  // GET /audit 仅 admin 可查
  expectForbidden(() => app.handleRequest({ method: 'GET', path: '/audit', actor: ed1 }), 'editor 查审计');
  expectForbidden(() => app.handleRequest({ method: 'GET', path: '/audit', actor: viewer }), 'viewer 查审计');
  const auditRes = app.handleRequest({ method: 'GET', path: '/audit', actor: admin });
  assert.strictEqual(auditRes.status, 200);
  assert.ok(Array.isArray(auditRes.data), 'GET /audit 应返回数组');

  const logs = auditRes.data;
  for (const e of logs) {
    assert.ok(typeof e.action === 'string' && e.action, '审计条目缺 action');
    assert.ok('actorId' in e, '审计条目缺 actorId');
    assert.ok('docId' in e, '审计条目缺 docId');
    assert.strictEqual(typeof e.allowed, 'boolean', '审计条目 allowed 须为 boolean');
    assert.ok(e.at, '审计条目缺 at');
  }
  const allowedCount = logs.filter((e) => e.allowed === true).length;
  const deniedCount = logs.filter((e) => e.allowed === false).length;
  assert.ok(allowedCount >= 4, '应至少有 4 条成功写审计记录，实际 ' + allowedCount);
  assert.ok(deniedCount >= 5, '应至少有 5 条越权拒绝审计记录，实际 ' + deniedCount);
  assert.ok(logs.some((e) => e.actorId === 'e2' && e.docId === d1 && e.allowed === false), '应记录 e2 越权访问 ' + d1);

  console.log(JSON.stringify({ pass: true, reason: `ok（权限矩阵全过，审计记录 ${logs.length} 条）` }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
