'use strict';

class MemoryStore {
  constructor() {
    this.map = new Map();
    this.seq = 0;
  }
  nextId() {
    this.seq += 1;
    return 'doc-' + this.seq;
  }
  put(doc) {
    this.map.set(doc.id, { ...doc });
    return this.get(doc.id);
  }
  get(id) {
    const d = this.map.get(String(id));
    return d ? { ...d } : null;
  }
  del(id) {
    return this.map.delete(String(id));
  }
  list() {
    return [...this.map.values()].map((d) => ({ ...d }));
  }
}

module.exports = { MemoryStore };
