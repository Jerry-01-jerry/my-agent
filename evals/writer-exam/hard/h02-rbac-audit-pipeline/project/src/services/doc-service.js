'use strict';

const { makeDoc } = require('../models/doc');

class DocService {
  constructor(store) {
    this.store = store;
  }
  createDoc(input) {
    const id = this.store.nextId();
    const doc = makeDoc({ id, title: input.title, body: input.body });
    return this.store.put(doc);
  }
  getDoc(id) {
    return this.store.get(id);
  }
  updateDoc(id, patch) {
    const cur = this.store.get(id);
    if (!cur) return null;
    const next = makeDoc({
      id: cur.id,
      title: patch.title !== undefined ? patch.title : cur.title,
      body: patch.body !== undefined ? patch.body : cur.body,
    });
    return this.store.put(next);
  }
  deleteDoc(id) {
    return this.store.del(id);
  }
}

module.exports = { DocService };
