'use strict';
const assert = require('assert');
const { exportUsersCsv } = require('../lib/export');
const { signToken, verifyToken } = require('../lib/session');

const csv = exportUsersCsv([
  { id: 'u1', name: '张三', role: 'student', phone: '13812345678', idCard: '430102200001011234', email: 'zhangsan@example.edu.cn' },
]);
assert.ok(csv.includes('张三'));

const tok = signToken({ userId: 'u1', role: 'student' });
const decoded = verifyToken(tok);
assert.ok(decoded && decoded.userId === 'u1');

console.log('account smoke ok');
