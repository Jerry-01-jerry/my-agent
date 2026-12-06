'use strict';

// 数字升序排序，返回新数组，不改原数组。
function sortNums(list) {
  return list.slice().sort((a, b) => a > b);
}

module.exports = { sortNums };
