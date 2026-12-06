'use strict';
class LedgerStore {
  constructor() { this.entries = []; }
  append(entry) { this.entries.push(entry); }
  allEntries() { return this.entries.slice(); }
  findById(id) { return this.entries.find((e) => e.id === id) || null; }
}
module.exports = { LedgerStore };
