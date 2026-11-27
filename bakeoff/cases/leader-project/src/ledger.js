// 合成记账逻辑（含浮点累加精度误差，缺月份筛选与 CSV 导出）
const { formatAmount } = require('./format');

function summarizeByCategory(entries) {
  const totals = {};
  for (const item of entries || []) {
    const cat = item.category || 'uncategorized';
    totals[cat] = (totals[cat] || 0) + Number(item.amount || 0);
  }
  return totals;
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--summary') out.summary = true;
  }
  return out;
}

function renderSummary(entries) {
  const totals = summarizeByCategory(entries);
  return Object.entries(totals)
    .map(([cat, amt]) => `${cat}: ${formatAmount(amt)}`)
    .join('\n');
}

module.exports = { summarizeByCategory, parseCliArgs, renderSummary };
