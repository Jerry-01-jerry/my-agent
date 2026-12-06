#!/usr/bin/env node
'use strict';

const fs = require('fs');
const { formatInvoice } = require('../lib/invoice');

const args = process.argv.slice(2);
let file = '';
let currency;
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--currency') {
    currency = args[++i];
  } else if (a.startsWith('--currency=')) {
    currency = a.slice('--currency='.length);
  } else if (!a.startsWith('-')) {
    file = a;
  }
}

if (!file) {
  console.error('用法: node bin/checkout.js <order.json> [--currency CNY|USD|EUR]');
  process.exit(2);
}

try {
  const order = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(formatInvoice(order, currency ? { currency } : {}));
} catch (err) {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
}
