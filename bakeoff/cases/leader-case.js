// 负责人对比题（L1）：同一个合成项目、同一个目标，GPT（Codex 只读）与 DeepSeek Pro 各出一份计划。
// 只出计划、绝不派发；原文全部保存供 Muse 人工评审。
const path = require('path');

const LEADER_CASE = {
  id: 'L1',
  name: '负责人出计划对比（GPT Codex 只读 vs DeepSeek Pro）',
  fixtureDir: path.join(__dirname, 'leader-project'),
  goal: '修复 ledger-cli 按分类汇总时的浮点精度误差（如 0.1 + 0.2 出现长小数），新增按月份筛选（--month YYYY-MM）和导出 CSV 功能，并补齐对应单元测试。',
  defaultTestCommand: 'npm test',
  readyIds: ['openai', 'deepseek', 'kimi', 'gemini', 'doubao'],
};

module.exports = { LEADER_CASE };
