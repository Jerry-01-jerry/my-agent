// 兼容导出：老代码 require('./deepseek') 还在用 chat / getApiKey。
// 真正实现已经搬到 providers/deepseek.js，这里只做转发，避免两份逻辑漂移。
module.exports = require('./providers/deepseek');
