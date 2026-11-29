# R11-DR · R11-D 只读复核

复核人：Claude Sonnet 5.5（Medium，新对话）。未跑 git、未读 .env、未改 project/ test/ workers/。

## 结论

**通过，无 P0/P1。** 亲跑 26/0；亲手做的 4 条变异全被抓。

## 亲跑

`node -r ./test/_isolate-env.js test/r11-role-tests.js` → exit 0，**26 passed, 0 failed**。

## 亲手变异（`/tmp/r11dr` 副本，仓库不动；锚点在源码里用脚本断言存在）

| # | 变异（project/role-tests.js） | exit | passed/failed | 变红的测试 |
|---|---|---|---|---|
| 基线 | 无 | 0 | 26 / 0 | — |
| M1 | `implementationParties` 里 `resolved.writers` → `.slice(0, 1)`（只比第一个写手） | 1 | 25 / 1 | 变异：只比第一个写手的厂商 |
| M2 | `resolveVendor` 中 `unknown` 直接返回 ok | 1 | 24 / 2 | unknown 与未核实厂商不能通过…；变异锚点失效项 |
| M3 | 删去 `INTERNAL_PATH` 与 `UNLISTED_IMPORT` 两处拒收（接受内部导入） | 1 | 24 / 2 | 实现内部路径…全部拒收；变异：接受导入实现内部路径 |
| M4 | 工具集非空校验改为 `false &&`（带工具也放行） | 1 | 24 / 2 | 带工具、带历史…一律拒收；变异：工具集非空也当盲测请求放行 |
| 还原 | 还原 | 0 | 26 / 0 | — |

> 过程注记：第一次 `/tmp` 副本漏拷 `scripts/`，出现 18 failed（缺 `scripts/sandbox/gen-profile`），属副本问题；补拷后重跑，上表为有效结果。

## 逐条核对

- 请求只含接口包、工具集为空：`createTestRequest` 非空工具直接 `TOOLS_NOT_EMPTY`，请求体固定 `tools: []`（M4 证实有测试守）。✔
- 静态白名单拒收内部导入：语法树遍历，`INTERNAL_PATH` / `UNLISTED_IMPORT`（M3 证实）。✔
- 三角色两两异厂、unknown 不放行：按模型家族比较，三家以上才排班（M1、M2 证实）。✔
- 只用 C2 归属表：`require('./role-scope')`，`attributeTestArtifact` 吃 `buildScopeTable` 的表，未另写。✔
- 无真实模型调用：adapter 无 fetch/http/spawn，桩未装弹抛 `STUB_NOT_ARMED`。✔
- 只动 4 个文件：按近两小时改动文件，R11-D 的 4 个文件齐全，其余为 R11-E 与 tasks 文件；无 git，无法做差异级核对。⚠（见 P3）

## 问题

- **P0**：无。
- **P1**：无。
- **P2**：无。
- **P3-1**：交付文件里的变异用「probe 对真实实现为 false」的元断言写在 `test/r11-role-tests.js` 内，M2 的锚点是字符串匹配，源码改写措辞会让该条变成「锚点不存在」而非行为失败；可接受，但 G 接入时留意。
- **P3-2**：「只动 4 个文件」只能靠修改时间间接核对，建议验收人用 git 差异再确认一次。
- **P3-3**：`npm test` / 集成未复跑（本行只要求亲跑 r11 测试），沿用交付文件的 614/0 与 44+7 说法，未经我独立确认。
