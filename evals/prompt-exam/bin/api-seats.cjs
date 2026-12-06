'use strict';

const path = require('node:path');
const registryPath = path.resolve(__dirname, '../api-candidates.json');
const configPath = path.resolve(__dirname, '../promptfoo-api.yaml');
const seats = new Map([
  ['kimi-api', { keyEnv: 'MOONSHOT_API_KEY', url: 'https://api.moonshot.ai/v1/chat/completions', body: { reasoning_effort: 'low', max_tokens: 16000 } }],
  ['doubao-api', { keyEnv: 'DOUBAO_API_KEY', url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', body: { thinking: { type: 'disabled' } } }],
  ['gemini-api', { keyEnv: 'GEMINI_API_KEY', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', body: {} }],
  ['qwen-api', { keyEnv: 'QWEN_API_KEY', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', body: {} }],
  ['zhipu-api', { keyEnv: 'ZHIPU_API_KEY', url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', body: {} }],
]);

module.exports = { seats, registryPath, configPath };
