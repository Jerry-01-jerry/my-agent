'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { verifyS2 } = require('./verify-s2.cjs');
if (require.main === module) {
  const providers = require('../providers');
  const rl = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stdout });
  verifyS2({ verifyTier: true, config: providers.loadHostReviewerConfig(), getProvider: providers.getProvider,
    confirm: async prompt => (await rl.question(prompt + ' [y/N] ')).trim().toLowerCase() === 'y',
    onProgress: evidence => {
      const log = path.join(__dirname, '../docs/real-run-s4.log');
      fs.writeFileSync(log, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 }); console.log(log);
    },
  }).catch(err => { console.error(err.message); process.exitCode = 1; }).finally(() => rl.close());
}
