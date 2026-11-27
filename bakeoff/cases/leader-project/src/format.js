function formatAmount(num) {
  return `¥${Number(num).toFixed(2)}`;
}

module.exports = { formatAmount };
