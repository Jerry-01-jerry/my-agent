#!/usr/bin/env node
'use strict';

const fs = require('fs');
const { formatInvoice } = require('../lib/invoice');

const file = process.argv[2];
if (!file) {
  console.error('用法: node bin/checkout.js <order.json>');
  process.exit(2);
}
const order = JSON.parse(fs.readFileSync(file, 'utf8'));
console.log(formatInvoice(order));
