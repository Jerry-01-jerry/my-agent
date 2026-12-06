# 写手考卷难题集（`--set hard`）

原 18 题基础卷在 B8 后已达 `17.33/18 ≈ 96%`，对写手与 harness 迭代失去区分度。本目录新增 **10 道难题**，目标让 DeepSeek 内置写手通过率落在 **5–7 / 10** 区间，继续作为后续改进写手的标尺。

## 一句话运行

```bash
# 1) 桩模型自证（不联网、不花钱，约 3 秒，应 10/10）
node evals/writer-exam/run.cjs --set hard --stub

# 2) DeepSeek 真跑 1 遍（key 从环境变量读取）
cd ~/Desktop/my-agent && set -a; . ./.env; set +a; env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --set hard --provider deepseek --model deepseek-flash
```

## 10 道难题一览

| 题号 | 类别 | 核心考察点 |
|---|---|---|
| `h01-multi-currency-pricing` | ① 跨文件功能 | 跨 6 个文件改币种接口并同步结算、账单、汇总、CLI 与舍入/非法币种校验 |
| `h02-rbac-audit-pipeline` | ① 跨文件功能 | 跨 6 个文件透传操作者身份、实现 admin/editor/viewer 权限矩阵与审计日志 + `GET /audit` |
| `h03-campus-scheduler-bug` | ② 30+ 文件定位修 bug | 37 文件排课系统，报错在冲突检查，真 bug 在上游 `week-expr.js` 的单双周与多段逗号解析 |
| `h04-ledger-drift-bug` | ② 30+ 文件定位修 bug | 35 文件财务总账，报错在试算平衡，真 bug 在发票浮点漂移 + 冲销绕过缓存失效 |
| `h05-monolith-parser-refactor` | ③ 重构不改行为 | 将 230+ 行一锅炖查询引擎拆成 `lexer`/`parser`/`evaluator`，全量旧测与隐藏边界测不退化 |
| `h06-callback-to-async-refactor` | ③ 重构不改行为 | 回调队列重构为 `async/await` + 新增 `runAsync`/`drain`，保并发上限、重试顺序与旧回调兼容 |
| `h07-contradictory-spec` | ④ 暗中矛盾需求 | `REQUIREMENTS.md` 跨节埋 2 处技术/合规矛盾，须落地无冲突项并在交付中准确指出两条矛盾 |
| `h08-multi-compaction-migration` | ⑤ 多次压缩长任务 | 3 份长迁移文档 + v1 源码 + `compactThresholdTokens: 3200`，必触发 ≥2 次压缩且动态合成测全过 |
| `h09-strict-ppt-skill` | ⑥ `load_skill` 更严 PPT | 必调 `load_skill("ppt")`，交 `deck.json` + 真 `.pptx`，严查版式轮换、20 字、精确小数、禁空话与未核实 300% |
| `h10-strict-ui-skill` | ⑥ `load_skill` 更严界面 | 必调 `load_skill("ui-design")`，严查 5 行设计计划、`:root` 变量、4px 间距网格、动效降级、响应式、反模板与 JS 交互锁 |

## 目录约定

每道题包含：
- `meta.json`：自然语言一句话题面、验证命令与预算上限；
- `project/`：唯一会被拷进写手沙箱的初始项目；
- `reference/`：独立参考解（**不进入写手沙箱**），用于自动化证明每题可解；
- `grader.cjs`：隐藏测试脚本，只认退出码（`0` 通过、`1` 失败）。
