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

// C7（bug #13）：隔离引导/交付动画状态路径，防止任何测试写入老板真实的 ~/.my-agent/
if (!process.env.MY_AGENT_ONBOARDING_STATE_PATH) {
  process.env.MY_AGENT_ONBOARDING_STATE_PATH = path.join(fixtureDir, 'ui-onboarding.json');
}
if (!process.env.MY_AGENT_OUTRO_STATE_PATH) {
  process.env.MY_AGENT_OUTRO_STATE_PATH = path.join(fixtureDir, 'ui-outro.json');
}
// S5F-B：用量记账默认写盘，测试一律指向临时账本，绝不碰老板真实的 balance-estimates.json
if (!process.env.MY_AGENT_BALANCE_PATH) {
  process.env.MY_AGENT_BALANCE_PATH = path.join(fixtureDir, 'balance-estimates.json');
}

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
