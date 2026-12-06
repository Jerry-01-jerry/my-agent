#!/usr/bin/env node
'use strict';
const fs = require('fs');

const file = process.argv[2];
if (!file) {
  console.error('用法: node bin/count.js <文件> [--chars]');
  process.exit(2);
}
const text = fs.readFileSync(file, 'utf8');
const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
console.log(`lines: ${lines}`);
