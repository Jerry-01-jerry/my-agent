'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Keep the production parser and precedence, as the unit runner does.
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-direct-env-'));
process.once('exit', () => fs.rmSync(fixtureDir, { recursive: true, force: true }));
const fixtureProviders = path.join(fixtureDir, 'providers');
fs.mkdirSync(fixtureProviders);
fs.writeFileSync(path.join(fixtureDir, '.env'), '');
const fixtureEnvModule = path.join(fixtureProviders, 'env.js');
fs.copyFileSync(path.join(__dirname, '..', 'providers', 'env.js'), fixtureEnvModule);
const { get, hasKey } = require(fixtureEnvModule);
Object.assign(require('../providers/env'), { get, hasKey });

for (const name of [
  'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'MOONSHOT_API_KEY', 'GEMINI_API_KEY', 'DOUBAO_API_KEY',
  'ZHIPU_API_KEY', 'ZHIPU_MODEL', 'ZHIPU_BASE_URL',
  'NOTION_API_KEY', 'NOTION_DATABASE_ID',
  'AUTOCLAW_GATEWAY_TOKEN', 'AUTOCLAW_GATEWAY_PORT', 'AUTOCLAW_GATEWAY_MODEL', 'AUTOCLAW_GATEWAY_AGENT_ID',
  'KIRO_CLI_BIN', 'DSH_CLI_BIN',
  'DEEPSEEK_BASE_URL', 'DEEPSEEK_MODEL', 'GEMINI_INTERACTIONS_URL',
  'OPENAI_TRANSPORT', 'CODEX_BIN',
]) {
  delete process.env[name];
}
