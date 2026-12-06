#!/usr/bin/env node
'use strict';

const name = process.argv[2] || 'world';
process.stdout.write(`hello, ${name}`);
