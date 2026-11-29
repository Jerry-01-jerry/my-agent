'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const entries = [
  'r9-l9rf', 'r10-contract', 'r10-budget', 'r10-intent', 'r10-select', 'r10-alternatives', 'r10-group', 'project', 'leader',
  'r11-role-dependencies', 'r11-role-plan', 'r11-role-scope', 'r11-role-tests', 'r11-role-recovery', 'r11-role-integration',
  'round7a', 'round7b', 'round7c', 'round7d', 'round7e', 'round7g', 'round7i',
  'round8a', 'round8a4', 'round8e2', 'round9k',
];

function observeFallback(projectEnv, fakeEnv, providerEnv) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { fileURLToPath } = require('node:url');
  const readFileSync = fs.readFileSync;
  let fallbackReads = 0;

  fs.readFileSync = function (file, ...options) {
    const filename = file instanceof URL ? fileURLToPath(file) : file;
    if (typeof filename === 'string' && path.resolve(filename) === projectEnv) {
      fallbackReads++;
      return readFileSync.call(this, fakeEnv, ...options);
    }
    return readFileSync.call(this, file, ...options);
  };

  process.once('beforeExit', () => {
    // Exercise the fallback even for entries whose cases never load providers.
    const fixtureVisible = Boolean(require(providerEnv).get('R9_ISOLATION_PROBE'));
    const inheritedVisible = Object.hasOwn(process.env, 'NOTION_DATABASE_ID');
    console.log('R9 isolation probe ' + JSON.stringify({
      fallbackReads, fixtureVisible, inheritedVisible,
    }));
  });
}

function checkDirectEntries() {
  const root = fs.realpathSync(path.join(__dirname, '..'));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r9-isolation-')));
  try {
    const fakeEnv = path.join(tmp, '.env');
    const preload = path.join(tmp, 'probe.cjs');
    fs.writeFileSync(fakeEnv, 'R9_ISOLATION_PROBE=synthetic\n');
    const paths = [path.join(root, '.env'), fakeEnv, path.join(root, 'providers', 'env.js')];
    fs.writeFileSync(preload, `(${observeFallback.toString()})(...${JSON.stringify(paths)});\n`);
    const home = path.join(tmp, 'home');
    const scratch = path.join(tmp, 'scratch');
    fs.mkdirSync(path.join(home, 'Desktop'), { recursive: true });
    fs.mkdirSync(scratch);

    const failures = [];
    for (const entry of entries) {
      const child = spawnSync(process.execPath, [
        '--require', preload, path.join(root, 'test', entry + '.js'),
      ], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: scratch,
          NOTION_DATABASE_ID: 'synthetic-inherited-id',
        },
        encoding: 'utf8',
        timeout: 120_000,
      });
      const probe = child.stdout?.match(/^R9 isolation probe (.+)$/m);
      const observed = probe && JSON.parse(probe[1]);
      const contractSummary = !entry.startsWith('r10-') || /^[1-9]\d* passed, 0 failed$/m.test(child.stdout);
      if (child.status !== 0 || !observed || observed.fallbackReads !== 0 ||
          observed.fixtureVisible || observed.inheritedVisible || !contractSummary) {
        const testOutput = child.status !== 0 || !contractSummary ? child.stdout : '';
        failures.push(`${entry}: exit=${child.status}, probe=${probe?.[1] ?? 'missing'}\n` +
          [child.error, child.stderr, testOutput].filter(Boolean).join('\n'));
      }
    }
    assert.equal(failures.length, 0, failures.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  checkDirectEntries();
  console.log('1 passed, 0 failed');
} catch (error) {
  console.error(error.message);
  console.log('0 passed, 1 failed');
  process.exitCode = 1;
}
