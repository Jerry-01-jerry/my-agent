'use strict';
const assert = require('assert');
const { validateSchedule } = require('../src');
const rooms = [{ id: 'A101', capacity: 60 }, { id: 'A102', capacity: 40 }];
const okRes = validateSchedule([
  { id: 'B1', courseCode: 'CS101', teacherId: 'T1', roomId: 'A101', day: 1, startPeriod: 1, endPeriod: 2, weeksExpr: '1-16', enrolled: 45 },
  { id: 'B2', courseCode: 'CS102', teacherId: 'T2', roomId: 'A101', day: 1, startPeriod: 3, endPeriod: 4, weeksExpr: '1-16', enrolled: 40 },
], rooms);
assert.strictEqual(okRes.ok, true, '不同节次不应冲突');
const badRes = validateSchedule([
  { id: 'B3', courseCode: 'CS101', teacherId: 'T1', roomId: 'A101', day: 2, startPeriod: 1, endPeriod: 2, weeksExpr: '1-8', enrolled: 40 },
  { id: 'B4', courseCode: 'CS103', teacherId: 'T2', roomId: 'A101', day: 2, startPeriod: 2, endPeriod: 3, weeksExpr: '5-12', enrolled: 35 },
], rooms);
assert.strictEqual(badRes.ok, false, '同教室重叠节次和周次应报冲突');
assert.strictEqual(badRes.roomConflicts[0].code, 'ROOM_CONFLICT');
console.log('existing tests ok');
