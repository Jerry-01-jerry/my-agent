'use strict';

class AuditLogger {
  constructor() {
    this.entries = [];
  }
  record(entry) {
    this.entries.push({ ...entry });
  }
  list() {
    return this.entries.map((e) => ({ ...e }));
  }
}

module.exports = { AuditLogger };
