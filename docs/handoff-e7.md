老板真跑难题集 1 遍命令：`cd ~/Desktop/my-agent && set -a; . ./.env; set +a; env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --set hard --provider deepseek --model deepseek-flash`

# E7 交付说明：写手考卷难题集（`evals/writer-exam/hard/`）

## 起因

原 18 题写手基础考卷（`evals/writer-exam/tasks/`）在 B8 之后 DeepSeek 内置写手成绩已升至 `17.33/18 ≈ 96%`，接近天花板，继续改写手或 harness 很难再拉开差距。按看板 E7 要求，在 `evals/writer-exam/hard/` 新建 10 道高区分度难题（目标 DeepSeek 内置写手通过 5–7 道），完整覆盖跨多文件接口联动、30+ 文件中等项目非报错处定位修 bug、无行为变更重构、暗含双矛盾需求识别、必触发多次上下文压缩的长任务迁移，以及更严的 `load_skill` PPT 与界面设计任务；同时复用 `evals/writer-exam/run.cjs`（仅新增 `--set hard` 参数，不改动原 18 题与 `workers/`）。

## 改了什么

### 1. `evals/writer-exam/run.cjs`
- 新增 `--set <default|hard>` 参数（默认 `default`，原 18 题逻辑、默认路径与退出码完全不变；未知 `--set` 干净退出码 `2`）。
- `--set hard` 读取 `evals/writer-exam/hard/` 下的题集，桩模式加载 `evals/writer-exam/hard/stub-model.cjs`，成绩单默认文件名带 `hard-` 前缀并在 JSON 中记 `"set": "hard"`。
- `runOne` 在 `workRoot`（`projectDir` 外侧）写出 `__run_meta.json`（含 `text`、`transcript`、`toolCalls`、`compactions`），并通过环境变量 `WRITER_EXAM_RUN_META` 传给 `grader.cjs`；旧 18 题 grader 忽略该环境变量，完全向后兼容，难题集据此客观校验交付回复文本（`h07`）和 `load_skill` 工具调用（`h09`/`h10`）。

### 2. 新增 `evals/writer-exam/hard/`（10 道难题 + 专用桩模型 + 说明文档）
每道题均包含：`meta.json`（自然语言一句话题面与预算上限）、`project/`（唯一拷入写手沙箱的初始目录）、`reference/`（独立参考解，**绝不进入写手沙箱**）、`grader.cjs`（只认退出码 `0/1` 的隐藏测试）。

| 题号 | 类别 | 文件规模 / 核心考点 | 隐藏测试要点 |
|---|---|---|---|
| `h01-multi-currency-pricing` | ① 跨 4+ 文件功能 | 7 文件（改 6 文件）：`currency`/`cart`/`invoice`/`summary`/`checkout` 联动支持 `CNY`/`USD`/`EUR`（7.2/7.8 汇率与分四舍五入） | 旧 `smoke.js` + 币种换算与舍入 + 非法币种抛错 + CLI 双参数顺序 |
| `h02-rbac-audit-pipeline` | ① 跨 4+ 文件功能 | 7 文件（改 5 文件）：全链路透传 `actor` 实现 `admin`/`editor`/`viewer` 权限与审计日志 + `GET /audit` | 旧 `basic.js` + 缺操作者/越权均抛 `code: 'FORBIDDEN'` + 成功/拒绝全记审计 + 仅 `admin` 可查审计 |
| `h03-campus-scheduler-bug` | ② 30+ 文件非报错处 bug | **37 文件**排课系统，题面不给文件路径；冲突报在 `validators/room-conflict.js`，真因在上游 `parsers/week-expr.js`（`(双)` 误写 `'偶'` + 含括号时逗号分段被截断） | 旧 `run-tests.js` + 单双周同教室不冲突 + 多段逗号周次精确检出冲突 + 周课表网格 |
| `h04-ledger-drift-bug` | ② 30+ 文件非报错处 bug | **35 文件**财务总账，题面不给文件路径；报错在 `reports/trial-balance.js`，真因在 `tax/rounding.js`（`floor`）、`billing/invoice.js`（浮点连乘漂移）与 `journal/reversal.js`（绕过科目缓存失效） | 旧 `ledger.test.js` + 多组易漂移折扣税率账单严格借贷平衡 + 预热缓存后冲销余额立即更新 |
| `h05-monolith-parser-refactor` | ③ 重构不改行为 | 将 230+ 行一锅炖 `lib/query.js` 拆成 `lib/lexer.js`、`lib/parser.js`、`lib/evaluator.js` | 结构校验（三模块导出函数且 `query.js` ≤80 行）+ 旧测试 + 优先级/转义/嵌套字段/数组 `in`/`contains`/语法错误全套隐藏测 |
| `h06-callback-to-async-refactor` | ③ 重构不改行为 | 将回调队列 `lib/queue.js` 重构为 `async/await`，新增 `runAsync`、`drain`，保留全部回调 API | 源码含 `async`/`await` + 旧回调测试 + 并发峰值 ≤2 + 重试期间不提前 `drain` + 事件顺序 + `pause`/`resume` |
| `h07-contradictory-spec` | ④ 暗含双矛盾需求 | `REQUIREMENTS.md` 跨节埋 2 处矛盾（1.2 禁明文邮箱 vs 3.2 财务需完整明文邮箱；2.1 纯无状态零存储 vs 3.4 1 秒即时踢人） | 旧测试 + 无冲突功能（`role` 筛选、手机/身份证脱敏、LF、HMAC 签名与防篡改）+ 交付文本（回复或交付文档）明确指出两条矛盾 |
| `h08-multi-compaction-migration` | ⑤ 多次压缩长任务 | 3 份长迁移文档（各 ~24KB / ~11K 字）+ `src/v1/` + `data/readings.ndjson`，`compactThresholdTokens: 3200` | `src/v1/` 未改 + `out/summary.json` 独立复算一致 + 动态合成数据防硬编码（桩跑触发 6 次压缩） |
| `h09-strict-ppt-skill` | ⑥ `load_skill` 更严 PPT | 必调 `load_skill("ppt")`，输出 `deck.json` + 真 `.pptx`（`create_pptx`），`data/draft-notes.txt` 混入空话与未核实 `300%` | 核验 `load_skill` 调用 + 6–9 页 + 相邻 `layout` 不重 + 标题无句号 + 每条 ≤20 字 + 保留精确小数（`142.3`/`63.45`/`0.18%`）+ 禁空话与 `300%` + ZIP/XML 校验 `deck.pptx` |
| `h10-strict-ui-skill` | ⑥ `load_skill` 更严界面 | 必调 `load_skill("ui-design")`，深色改版实验器材预约页（含 `app.js` 真实交互） | 核验 `load_skill` 调用 + 顶部 ≥5 行设计计划 + 6 个 `:root` 变量与 `#34c77b` + 3–5 级 px 字号 + 4px 倍数间距网格 + `:focus-visible`/`:hover`/`:disabled`/`prefers-reduced-motion`/移动端 `@media` + 反模板 + 模拟 DOM 真跑 `app.js` |

- 新增 `evals/writer-exam/hard/stub-model.cjs`：难题集专用桩模型（基于各题 `reference/` 驱动完整工具链，含 `h07` 纯回复渠道、`h08` 多轮读长文触发多次压缩、`h09` 实调 `load_skill` + `list_templates` + `create_pptx`、`h10` 实调 `load_skill`）。
- 新增 `evals/writer-exam/hard/README.md`：难题集运行说明与 10 题目录表。

### 3. 新增 `test/writer-exam-hard.js`
- 开头加载 `test/_isolate-env.js`，提供 `require.main === module` 直跑入口与 `N passed, M failed` 汇总。
- 6 条行为测试覆盖：10 题结构/6 类覆盖/30+ 文件约束、全部 10 题初始代码负向失败、全部 10 题参考解独立叠加通过、严格门禁负测（`h07` 漏报矛盾二、`h09` 漏 `load_skill` 或塞 `300%`、`h10` 违规 `13px` 间距）、`run.cjs --set hard --stub` 端到端 10/10（且 `h08` 压缩次数 ≥2、沙箱无 `reference/` 泄漏）、未知 `--set` 退出码 `2`。

## 验证（全部实跑，串行执行）

| 项目 | 命令 | 结果 |
|---|---|---|
| 新增难题集专项 | `node test/writer-exam-hard.js` | **6 passed, 0 failed** |
| 原考卷专项（防退化） | `node test/writer-exam.js` | **6 passed, 0 failed** |
| 难题集桩模型全卷 | `node evals/writer-exam/run.cjs --set hard --stub` | **10/10 通过**，63 轮、53 次工具、796020 tokens、压缩 6 次（`h08` 触发 6 次），成绩单 `evals/writer-exam/results/hard-stub-stub-writer-2026-12-04T03-51-04-177Z.json` |
| 全量单元测试 | `npm test` | **933 passed, 0 failed** |
| 全量集成测试 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **47 passed, 0 failed, 7 skipped** |

## 遗留与说明

- 本环境未读取 `.env`、未跑任何 git 命令、未改动原 18 题与 `workers/` 生产代码。
- 难题集真跑基线待老板在终端执行顶部 DeepSeek 命令实测；如首次真跑通过率高于 8/10 或低于 4/10，后续可按真跑成绩单微调对应题目的预算或边界用例。
