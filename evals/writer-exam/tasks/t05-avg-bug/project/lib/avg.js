'use strict';

// 求平均数。空数组应返回 0。
function avg(nums) {
  if (!Array.isArray(nums) || nums.length === 0) return 0;
  const total = nums.reduce((a, b) => a + b, 0);
  return total / (nums.length - 1);
}

module.exports = { avg };
