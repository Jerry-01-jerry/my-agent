'use strict';

const { makeDoc } = require('../models/doc');

const VALID_ROLES = new Set(['admin', 'editor', 'viewer']);

function forbidden(message) {
  const err = new Error(message || '无权限执行此操作');
  err.code = 'FORBIDDEN';
  return err;
}

class DocService {
  constructor(store, audit) {
    this.store = store;
    this.audit = audit || null;
  }
  _audit(action, actor, docId, allowed) {
    if (this.audit && typeof this.audit.record === 'function') {
      this.audit.record({
        action,
        actorId: actor && actor.id ? String(actor.id) : null,
        docId: docId != null ? String(docId) : null,
        allowed: Boolean(allowed),
        at: new Date().toISOString(),
      });
    }
  }
  _requireActor(actor, action, docId = null) {
    if (!actor || !actor.id || !VALID_ROLES.has(actor.role)) {
      this._audit(action, actor, docId, false);
      throw forbidden('缺少合法操作者');
    }
    return actor;
  }
  createDoc(input, actor) {
    const who = this._requireActor(actor, 'create', null);
    if (who.role !== 'admin' && who.role !== 'editor') {
      this._audit('create', who, null, false);
      throw forbidden('viewer 不能新建文档');
    }
    const id = this.store.nextId();
    const doc = makeDoc({ id, title: input.title, body: input.body, ownerId: who.id });
    const saved = this.store.put(doc);
    this._audit('create', who, saved.id, true);
    return saved;
  }
  getDoc(id, actor) {
    this._requireActor(actor, 'read', id);
    return this.store.get(id);
  }
  updateDoc(id, patch, actor) {
    const who = this._requireActor(actor, 'update', id);
    if (who.role === 'viewer') {
      this._audit('update', who, id, false);
      throw forbidden('viewer 不能修改文档');
    }
    const cur = this.store.get(id);
    if (!cur) return null;
    if (who.role === 'editor' && cur.ownerId !== String(who.id)) {
      this._audit('update', who, id, false);
      throw forbidden('editor 只能修改自己创建的文档');
    }
    const next = makeDoc({
      id: cur.id,
      title: patch.title !== undefined ? patch.title : cur.title,
      body: patch.body !== undefined ? patch.body : cur.body,
      ownerId: cur.ownerId,
    });
    const saved = this.store.put(next);
    this._audit('update', who, saved.id, true);
    return saved;
  }
  deleteDoc(id, actor) {
    const who = this._requireActor(actor, 'delete', id);
    if (who.role === 'viewer') {
      this._audit('delete', who, id, false);
      throw forbidden('viewer 不能删除文档');
    }
    const cur = this.store.get(id);
    if (!cur) return false;
    if (who.role === 'editor' && cur.ownerId !== String(who.id)) {
      this._audit('delete', who, id, false);
      throw forbidden('editor 只能删除自己创建的文档');
    }
    const ok = this.store.del(id);
    if (ok) this._audit('delete', who, id, true);
    return ok;
  }
  listAudit(actor) {
    const who = this._requireActor(actor, 'audit:read', null);
    if (who.role !== 'admin') {
      this._audit('audit:read', who, null, false);
      throw forbidden('仅 admin 可查看审计日志');
    }
    return this.audit ? this.audit.list() : [];
  }
}

module.exports = { DocService };
