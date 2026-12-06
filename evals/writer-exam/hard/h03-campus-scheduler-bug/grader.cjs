'use strict';
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

try {
  const t = spawnSync(process.execPath, [path.join(dir, 'test', 'run-tests.js')], { cwd: dir, encoding: 'utf8' });
  if (t.status !== 0) fail('旧测试失败: ' + (t.stderr || t.stdout));

  const { checkAllConflicts, buildWeekGrid } = require(path.join(dir, 'src'));
  const { parseWeekExpr } = require(path.join(dir, 'src', 'parsers', 'week-expr.js'));

  // 1) 直接验证周次解析
  assert.deepStrictEqual(parseWeekExpr('1-8(单)'), [1, 3, 5, 7], '1-8(单) 解析错误');
  assert.deepStrictEqual(parseWeekExpr('1-8(双)'), [2, 4, 6, 8], '1-8(双) 解析错误');
  assert.deepStrictEqual(parseWeekExpr('1-5(单),8-12(双),15'), [1, 3, 5, 8, 10, 12, 15], '多段逗号周次解析错误');

  // 2) 单周课与双周课同教室同时段 -> 不冲突
  const noConf = checkAllConflicts([
    { id: 'O1', courseCode: 'MATH1', teacherId: 'T1', roomId: 'B201', day: 3, startPeriod: 1, endPeriod: 2, weeksExpr: '1-16(单)' },
    { id: 'E1', courseCode: 'MATH2', teacherId: 'T2', roomId: 'B201', day: 3, startPeriod: 1, endPeriod: 2, weeksExpr: '1-16(双)' },
  ]);
  assert.strictEqual(noConf.ok, true, '单周课与双周课同教室不应冲突，实际: ' + JSON.stringify(noConf.roomConflicts));

  // 3) 多段周次在第二段发生冲突 -> 必须检出且只报准确冲突周
  const multiConf = checkAllConflicts([
    { id: 'M1', courseCode: 'CS201', teacherId: 'T1', roomId: 'B201', day: 4, startPeriod: 3, endPeriod: 4, weeksExpr: '1-5(单),10-14(双)' },
    { id: 'M2', courseCode: 'CS202', teacherId: 'T2', roomId: 'B201', day: 4, startPeriod: 4, endPeriod: 5, weeksExpr: '12,14,16' },
  ]);
  assert.strictEqual(multiConf.ok, false, '多段周次第 12/14 周冲突必须检出');
  assert.deepStrictEqual(multiConf.roomConflicts[0].weeks, [12, 14], '冲突周次应为 [12, 14]，实际 ' + JSON.stringify(multiConf.roomConflicts[0].weeks));

  // 4) 第 2 周课表网格不应出现单周课 O1
  const w2 = buildWeekGrid(noConf.normalized, 2);
  const w2Ids = w2.flatMap((r) => r.bookings);
  assert.ok(w2Ids.includes('E1') && !w2Ids.includes('O1'), '第 2 周网格应只有双周课 E1');

  console.log(JSON.stringify({ pass: true, reason: 'ok（37 文件排课系统单双周与多段周次冲突修复并通过全部隐藏测试）' }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
