'use strict';
const { validateSchedule } = require('./engine/allocator');
const { checkAllConflicts } = require('./engine/conflict-checker');
const { buildWeekGrid } = require('./engine/grid-builder');
const { renderSummary } = require('./formatters/summary');
module.exports = { validateSchedule, checkAllConflicts, buildWeekGrid, renderSummary };
