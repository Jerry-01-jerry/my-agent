# ledger-cli（合成测试项目）

一个极简本地记账工具（仅用于 bakeoff 负责人出计划对比）。

## 目录结构
- `src/ledger.js`：解析记账记录、按分类汇总金额、CLI 参数入口
- `src/format.js`：金额与表格格式化工具
- `test/run.js`：单元测试入口（`npm test`）

## 已知问题与待办
1. `summarizeByCategory` 直接累加浮点数，存在 `0.1 + 0.2 = 0.30000000000000004` 精度误差。
2. 尚未支持 `--month YYYY-MM` 筛选。
3. 尚未支持导出 CSV。
