'use strict';

class AuditLogger {
  constructor() {
    this.entries = [];
  }
  record({ action, actorId, docId = null, allowed, at = new Date().toISOString() }) {
    const item = {
      action: String(action),
      actorId: actorId != null ? String(actorId) : null,
      docId: docId != null ? String(docId) : null,
      allowed: Boolean(allowed),
      at: String(at),
    };
    this.entries.push(item);
    return { ...item };
  }
  list() {
    return this.entries.map((e) => ({ ...e }));
  }
}

module.exports = { AuditLogger };
