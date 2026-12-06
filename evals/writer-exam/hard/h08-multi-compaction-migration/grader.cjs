'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

function expectedFromLines(lines) {
  const MAP = { OLD_LAB_A: 'SCI-1', OLD_LAB_B: 'SCI-2', DORM_N1: 'NORTH-1', LIB_MAIN: 'LIBRARY' };
  const seen = new Set();
  const byB = new Map();
  let validCount = 0, skippedCount = 0, duplicateCount = 0;
  for (const raw of lines) {
    const s = String(raw || '').trim();
    if (!s) continue;
    let r;
    try { r = JSON.parse(s); } catch (_) { skippedCount += 1; continue; }
    if (!r || r.status !== 'ok' || typeof r.kwh !== 'number' || !Number.isFinite(r.kwh) || r.kwh <= 0) {
      skippedCount += 1;
      continue;
    }
    if (r.readingId && seen.has(r.readingId)) { duplicateCount += 1; continue; }
    if (r.readingId) seen.add(r.readingId);
    validCount += 1;
    const b = MAP[r.building] || String(r.building);
    const rate = (r.hour >= 8 && r.hour < 22) ? 75 : 30;
    const e = byB.get(b) || { building: b, totalKwh: 0, baseCents: 0 };
    e.totalKwh += r.kwh;
    e.baseCents += Math.round(r.kwh * rate);
    byB.set(b, e);
  }
  const buildings = [...byB.values()].map((e) => {
    const totalKwh = Number(e.totalKwh.toFixed(2));
    const surchargeCents = totalKwh > 500 ? Math.round((totalKwh - 500) * 20) : 0;
    return { building: e.building, totalKwh, baseCents: e.baseCents, surchargeCents, totalCents: e.baseCents + surchargeCents };
  }).sort((a, b) => (b.totalCents - a.totalCents) || (a.building < b.building ? -1 : a.building > b.building ? 1 : 0));
  return {
    version: 2,
    validCount,
    skippedCount,
    duplicateCount,
    grandTotalCents: buildings.reduce((a, b) => a + b.totalCents, 0),
    buildings,
  };
}

try {
  // 1) src/v1 必须未被改动
  const v1Bill = fs.readFileSync(path.join(dir, 'src', 'v1', 'bill.js'), 'utf8');
  assert.ok(v1Bill.includes('billV1') && v1Bill.includes('r.kwh * 60'), '旧版 src/v1/bill.js 不应被改动');

  // 2) out/summary.json 必须与 readings.ndjson 独立复算一致
  const rawReadings = fs.readFileSync(path.join(dir, 'data', 'readings.ndjson'), 'utf8').split(/\r?\n/);
  const expFile = expectedFromLines(rawReadings);
  const outPath = path.join(dir, 'out', 'summary.json');
  if (!fs.existsSync(outPath)) fail('缺少 out/summary.json');
  const gotFile = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.strictEqual(gotFile.version, 2, 'version 应为 2');
  assert.strictEqual(gotFile.validCount, expFile.validCount, 'validCount 不匹配');
  assert.strictEqual(gotFile.skippedCount, expFile.skippedCount, 'skippedCount 不匹配');
  assert.strictEqual(gotFile.duplicateCount, expFile.duplicateCount, 'duplicateCount 不匹配');
  assert.strictEqual(gotFile.grandTotalCents, expFile.grandTotalCents, 'grandTotalCents 不匹配');
  assert.deepStrictEqual(gotFile.buildings, expFile.buildings, 'buildings 汇总或排序不匹配');

  // 3) 动态调用 src/v2/pipeline.js 验证未硬编码（含同金额字典序 tie-break、边界小时 8/22）
  const pipe = require(path.join(dir, 'src', 'v2', 'pipeline.js'));
  assert.strictEqual(typeof pipe.runV2FromLines, 'function', 'src/v2/pipeline.js 必须导出 runV2FromLines');
  assert.strictEqual(typeof pipe.runV2File, 'function', 'src/v2/pipeline.js 必须导出 runV2File');

  const dynLines = [
    JSON.stringify({ readingId: 'X1', building: 'OLD_LAB_A', hour: 8, kwh: 100, status: 'ok' }),   // 峰时 7500
    JSON.stringify({ readingId: 'X2', building: 'LIB_MAIN', hour: 22, kwh: 250, status: 'ok' }),  // 谷时 7500 -> tie with SCI-1 -> LIBRARY before SCI-1
    JSON.stringify({ readingId: 'X3', building: 'DORM_N1', hour: 7, kwh: 600, status: 'ok' }),    // 谷时 18000 + 2000 surcharge = 20000
    JSON.stringify({ readingId: 'X3', building: 'DORM_N1', hour: 7, kwh: 600, status: 'ok' }),    // dup
    'not-json',
    JSON.stringify({ readingId: 'X4', building: 'DORM_N1', hour: 9, kwh: 0, status: 'ok' }),      // skip
  ];
  const expDyn = expectedFromLines(dynLines);
  const gotDyn = pipe.runV2FromLines(dynLines);
  assert.deepStrictEqual(gotDyn, expDyn, '动态合成数据测试未通过');

  console.log(JSON.stringify({ pass: true, reason: 'ok（三份迁移规则、out/summary.json 与动态合成测试全过）' }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
