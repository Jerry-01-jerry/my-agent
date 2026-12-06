'use strict';

// 去掉首尾空白，保留原始大小写。
function trimTitle(s) {
  return String(s == null ? '' : s).trim();
}

module.exports = { trimTitle };
