Node 版本：复审终端 `v22.23.2`；老板真跑环境 `v24.22.1`（`docs/real-run-s6.log:3`）

# S6 审查报告（B3 工具箱 + B4 终端 CLI + B6 外部软件）

**结论：P1 × 2、P2 × 2。** 网页与 3 页 PPT 已实际生成，PPT 的 ZIP、XML 和页数独立校验通过；但 CLI 的交付状态不可信，外部软件在正式设置页无法开启，本次真跑也没有覆盖交付所承诺的外部软件链路。

## P1

### P1-1：验证命令连续失败，CLI 仍合并文件、写 `SUCCESS` 并以成功退出

真跑工具轨迹第 9、11、13 次调用均失败：第一次是内联检查，后两次均为 `node selfcheck.js`（`docs/real-run-s6.log:21-25`）。但日志顶部仍写 `状态：SUCCESS`，摘要称“两个产物都已生成并验证”（`docs/real-run-s6.log:2,27`）。复审再次运行成品中的 `selfcheck.js`，结果为 **12 项 PASS、1 项 FAIL，退出码 1**；唯一失败项是 `pptx >20KB`。

问题不在于这份 PPT 已损坏：独立读取 `demo.pptx` 得到 13,127 字节、3 个 slide，ZIP CRC 与全部 XML/rels 解析均通过。问题是 **CLI 完全不把验证退出码纳入交付判定**：

- 写手已经保存真实命令结果 `commandRuns`（`workers/api-writer.js:1123-1130,2000`），但模型只要停止调用工具，循环就结束并最终返回 `ok: true`，不检查是否有验收命令失败（`workers/api-writer.js:2259-2263,2427-2434`）。
- CLI 随后只凭 `loopRes.ok` 进入合并，并无条件写 `status: 'SUCCESS'`（`cli/my-agent.js:731-732,828-865`）；入口也只在 `res.ok === false` 时设置非零退出码（`cli/my-agent.js:987-990`）。
- 日志的 `formatToolTraceLines` 只保留 `FAIL:ERR`，丢弃 `commandRuns` 中已有的真实退出码、stdout/stderr（`cli/my-agent.js:426-439`），所以用户无法从日志判断失败原因，模型末尾文字反而成了“验证通过”的依据。

这会把“测试只认退出码”变成反向行为：自检已经用退出码 1 明确报警，CLI 仍能成功合并并让自动化调用方收到 0。应将验收命令的结构化结果接入交付门控；验收失败时标 `FAILED`、让 CLI 非零退出，且日志保留命令、真实退出码及脱敏错误输出。至少不能用模型自述覆盖非零退出码。

### P1-2：外部软件 IPC 与设置页字段错配，所有软件开关均被禁用

正式设置页读取 `item.canToggle` 决定按钮是否可用（`ui/settings/settings.js:815-820`），但 B6 实际返回的字段叫 `toggleable`，没有 `canToggle`（`ipc/external.js:493-508`）。复审直接用真实 manager 检查 Codex、Qoder、CodeBuddy：三者都有 `toggleable: true`，都没有 `canToggle`。因此界面会把它们全部渲染成禁用按钮，**用户连已支持的 Codex 也无法开启**。

Qoder / CodeBuddy 的确认链还有第二组错配：

- 服务端/catalog 使用 `requiresConsent`、`consentMessage`（`ipc/external-catalog.json:73-107`），页面却判断 `requiresConfirmation`、读取 `confirmationNotice`（`ui/settings/settings.js:823-828`），不会主动弹出确认卡。
- 即使只修 `canToggle`，页面直接调用开启后会收到 `needsConsent`，但当前代码忽略该返回值；弹窗确认按钮又发送 `confirmed: true`，而服务端只认 `consentAccepted: true`（`ui/settings/settings.js:312-318,831-833`；`ipc/external.js:557-574`），仍无法完成首次开启。

C2 测试只检查 `externalList()` 能返回，没有使用真实返回结构点击开关或走完确认流程（`test/c2-hud-settings.js:168-189`），所以没有暴露此问题。应统一 IPC/UI 字段，并补“真实 `external:list` → 点击 Codex 开启”和“Qoder 弹卡 → 确认 → 开启”的端到端测试。

## P2

### P2-1：临时 `selfcheck.js` 被当成正式成品写进用户目录

本次需求只要求 `index.html` 和 `demo.pptx`，但最终合并清单还包含 `selfcheck.js`（`docs/real-run-s6.log:10`），该文件确实仍存在于 `/tmp/my-agent-s6-demo`。它是写手自建的临时检查脚本，不是用户所需网页或 PPT 的运行依赖；而且脚本本身仍以退出码 1 失败。

日志显示写手曾尝试删除它，但因 `OPERATION_NOT_APPROVED` 失败（`docs/real-run-s6.log:26`）；CLI 随后按整个沙箱目录计算差异并把所有新增文件一起合并，没有临时文件隔离或交付过滤（`cli/my-agent.js:217-235,731-732,828-830`）。结果是用户每遇到类似收尾方式，都要手工分辨并清理辅助文件。自检脚本应放系统临时目录，或在合并前清理并确保其不进入正式变更清单；删除写手本轮新建的临时文件也不应与删除用户已有文件混为同一审批语义。

### P2-2：交付所给 S6 命令没有执行其承诺的外部软件检测，B6 真跑证据仍为空

`docs/handoff-b4.md:3-9` 明确称同一条 S6 真跑命令会“附带检测本机外部软件状态”，但实际命令只是普通的非交互 `cli/my-agent.js -p ... --log ...`。该入口没有外部检测参数或调用；仓库中唯一的 CLI 检测入口是交互 REPL 的 `/external`（`cli/my-agent.js:944-955`），本次非交互运行不会经过它。

最终 `docs/real-run-s6.log` 只有 DeepSeek 网页/PPT 工具轨迹，没有任何外部软件检测表或 Codex 外部写手结果；`docs/handoff-b6.md:3-30,90-92` 另行要求的 `docs/real-run-b6.log` 也不存在。因此按交付命令照做的用户看不到承诺的检测输出，S6 也不能据此宣称 B6 已真跑通过。应让 S6 真跑命令实际调用 `detectExternalSoftware` 并写入检测表，同时完成 B6 要求的 Codex 外部写手空目录用例；失败则如实记录，不应由 B4 文案预先写成已附带完成。
