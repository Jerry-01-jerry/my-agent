'use strict';
const assert = require('assert');
const { compileQuery, filterRecords } = require('../index');

const users = [
  { id: 1, name: 'Alice', role: 'admin', score: 92, tags: ['core', 'ops'], profile: { city: 'Beijing' } },
  { id: 2, name: 'Bob', role: 'editor', score: 75, tags: ['docs'], profile: { city: 'Shanghai' } },
  { id: 3, name: 'Carol', role: 'viewer', score: 60, tags: ['guest'], profile: { city: 'Beijing' } },
];

const r1 = filterRecords(users, 'role = "admin" or score >= 75');
assert.deepStrictEqual(r1.map((u) => u.id), [1, 2]);

const q2 = compileQuery('profile.city = "Beijing" and not role = "viewer"');
assert.deepStrictEqual(q2.filter(users).map((u) => u.id), [1]);

console.log('query test ok');
