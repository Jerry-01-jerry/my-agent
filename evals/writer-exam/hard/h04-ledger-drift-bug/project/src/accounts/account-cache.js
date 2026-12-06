'use strict';
class AccountCache {
  constructor() { this.map = new Map(); }
  get(code) { return this.map.has(code) ? this.map.get(code) : null; }
  set(code, val) { this.map.set(code, { ...val }); }
  invalidate(code) { if (code) this.map.delete(code); else this.map.clear(); }
}
module.exports = { AccountCache };
