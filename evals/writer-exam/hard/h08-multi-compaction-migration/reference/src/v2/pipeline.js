'use strict';

const fs = require('fs');

const BUILDING_MAP = {
  OLD_LAB_A: 'SCI-1',
  OLD_LAB_B: 'SCI-2',
  DORM_N1: 'NORTH-1',
  LIB_MAIN: 'LIBRARY',
};

function mapBuilding(code) {
  return Object.prototype.hasOwnProperty.call(BUILDING_MAP, code) ? BUILDING_MAP[code] : String(code);
}

function rateForHour(hour) {
  return hour >= 8 && hour < 22 ? 75 : 30;
}

function runV2FromLines(lines) {
  const seen = new Set();
  const byBuilding = new Map();
  let validCount = 0;
  let skippedCount = 0;
  let duplicateCount = 0;

  for (const rawLine of lines) {
    const line = String(rawLine || '').trim();
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_) {
      skippedCount += 1;
      continue;
    }
    if (!rec || rec.status !== 'ok' || typeof rec.kwh !== 'number' || !Number.isFinite(rec.kwh) || rec.kwh <= 0) {
      skippedCount += 1;
      continue;
    }
    const rid = String(rec.readingId || '');
    if (rid && seen.has(rid)) {
      duplicateCount += 1;
      continue;
    }
    if (rid) seen.add(rid);
    validCount += 1;

    const building = mapBuilding(rec.building);
    const rate = rateForHour(Number(rec.hour));
    const entry = byBuilding.get(building) || { building, totalKwh: 0, baseCents: 0 };
    entry.totalKwh += rec.kwh;
    entry.baseCents += Math.round(rec.kwh * rate);
    byBuilding.set(building, entry);
  }

  const buildings = [...byBuilding.values()].map((b) => {
    const totalKwh = Number(b.totalKwh.toFixed(2));
    const surchargeCents = totalKwh > 500 ? Math.round((totalKwh - 500) * 20) : 0;
    const totalCents = b.baseCents + surchargeCents;
    return {
      building: b.building,
      totalKwh,
      baseCents: b.baseCents,
      surchargeCents,
      totalCents,
    };
  }).sort((a, b) => (b.totalCents - a.totalCents) || (a.building < b.building ? -1 : a.building > b.building ? 1 : 0));

  const grandTotalCents = buildings.reduce((sum, b) => sum + b.totalCents, 0);
  return {
    version: 2,
    validCount,
    skippedCount,
    duplicateCount,
    grandTotalCents,
    buildings,
  };
}

function runV2File(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  return runV2FromLines(lines);
}

module.exports = { runV2FromLines, runV2File, BUILDING_MAP, mapBuilding, rateForHour };
