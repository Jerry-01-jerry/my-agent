#!/usr/bin/env node
'use strict';
const fs = require('fs');
const { loadBookingsFromCsv } = require('../src/parsers/import-loader');
const { checkAllConflicts } = require('../src/engine/conflict-checker');
const { renderSummary } = require('../src/formatters/summary');
const file = process.argv[2];
if (!file) { console.error('用法: node bin/schedule.js <bookings.csv>'); process.exit(2); }
const bookings = loadBookingsFromCsv(fs.readFileSync(file, 'utf8'));
const report = checkAllConflicts(bookings);
console.log(renderSummary(report));
if (!report.ok) process.exit(1);
