# R6-B 交付说明：第六轮（负责人多轮带项目 + GPT 真改代码）

- **执行方**：Gemini（Antigravity · Gemini 4 Neon High）
- **依据文档**：`tasks/BOARD.md`（R6-B 行）、`tasks/12-round6.md`（含「Muse 验收 R6-A 后的修正」）、`docs/round6-arch.md`
- **范围约束**：严格仅修改 R6-A 架构清单允许的文件（不含 `workers/fs-guard.c`）；未读写 `.env`，未读 `~/.codex` 等任何凭证文件，未使用 `--yolo` / `bypass` / `dangerously` 类参数，未运行 `codex logout`，未改动第四、五轮主窗口布局，未增加 `DEEPSEEK_MODEL`。

---

## 一、第一步真机 Codex 可行性验证（Muse 修正 1）

在编写主体代码前，使用本机真实 Codex CLI 实测是否能够关闭原生 shell / 内置补丁 / 其他文件工具以实现封闭工具集：

- **Codex 二进制与版本**：`/Users/a1/.npm-global/bin/codex` → **`codex-cli 0.171.0`**
- **验证 1（基线禁 `shell_tool` / `unified_exec`）**：
  ```bash
  codex exec --json --ephemeral --ignore-user-config --skip-git-repo-check \
    --sandbox workspace-write -C "$TMPDIR_TEST" \
    --disable shell_tool --disable unified_exec -c 'web_search="disabled"' -
  ```
  - 实际可用工具清单（模型实报）：
    `functions.wait`, `functions.request_user_input`, `functions.request_user_input_async`, `functions.send_message_to_user_async`, `functions.exec`, `apply_patch`, `create_goal`, `get_goal`, `list_mcp_resource_templates`, `list_mcp_resources`, `read_mcp_resource`, `request_plugin_install`, `update_goal`, `view_image`, `clock__curr_time`, `image_gen__imagegen`, `clock.sleep`, `collaboration.followup_task`, `collaboration.interrupt_agent`, `collaboration.list_agents`, `collaboration.send_message`, `collaboration.spawn_agent`, `collaboration.wait_agent`
- **验证 2（最大禁用项）**：
  ```bash
  codex exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check \
    --sandbox workspace-write -C "$TMPDIR_TEST" \
    --disable shell_tool --disable unified_exec --disable multi_agent --disable plugins \
    --disable hooks --disable apps --disable view_image --disable goals \
    --disable sleep_tool --disable image_generation -c 'web_search="disabled"' -
  ```
  - 实际仍暴露的工具清单：
    `functions.wait`, `functions.request_user_input`, `functions.request_user_input_async`, `functions.send_message_to_user_async`, **`functions.exec`**, **`collaboration.*`**（`spawn_agent` 等）
- **验证 3（破坏性删除实测）**：在验证 2 全部禁用项下，要求 Codex 删除临时目录内 `sample.txt`。
  - 实际观测：Codex 发出 `{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"/tmp/codex-verify3-U7dnZF/sample.txt","kind":"delete"}],"status":"completed"}}`，随后 `ls sample.txt` 返回 `No such file or directory`。
- **结论与采用方案**：
  - `codex-cli 0.171.0` 的 `exec` 模式 **无法封住原生执行与内置文件变更工具**。
  - 严格按「Muse 修正 1」采用降级方案：**`workspace-write` + 轮前/子任务前快照 + 子任务结束后程序对比快照事后拦截**（`writeInterceptionMode: 'post_snapshot'`）：
    - 一旦检测到删除/移动导致原路径消失、新增或触碰敏感路径（`.env*`、私钥等）、或 `.git` 元数据变化，主进程**立即自动从快照还原受保护文件（并清理非法新建敏感文件）并暂停问用户**；
    - 负责人窗口确认卡与运行状态栏明示 **`写入为事后拦截`**；
    - 同时保留并单测了 `workers/file-server.js` 受控 stdio 文件工具实现，供后续可封闭的 CLI / MCP 适配器复用。

---

## 二、改动文件与实现摘要

| 文件 | 变更 | 职责与与架构差异说明 |
|---|---|---|
| `skills/leader/SKILL.md` | 新增 | 从 `tasks/leader-skill-draft.md` 整理并按 R6 实际能力更新（写代码=GPT Codex CLI，独立复核=DeepSeek Pro→Kimi，测试=程序真实退出码）；每次负责人请求实时热读，程序严格过滤未接入与非 `ready` 成员 |
| `providers/openai.js` | 修改 | 提取导出可共用工具：`buildTrustedPath`、`buildProjectCliEnv`、`createJsonlLineParser`、`killProc`、`killProcAndWait`、`extractHttpStatus`；保留原 `chatCli`（临时目录、禁 shell、`read-only`、联网分支）语义零改动 |
| `providers/deepseek.js`、`providers/kimi.js`、`providers/index.js` | 修改 | 新增项目专用 `getProjectConfig` / `getProjectAvailability` / `projectChat` 及 `projectAvailabilityOf` / `getProjectProviderStatus`：仅取宿主注入配置或 `process.env`，**不触发 `providers/env.js` 的 `.env` 兜底**；普通对话原路径保持不变 |
| `project/files.js` | 新增 | 项目文件夹绑定（`realpath`/`dev`/`ino`/不透明 `folderId`）、黑名单（根/家/系统/my-agent 自身及其祖先与后代/凭证目录与含凭证子目录/macOS 大小写别名/外置 `.git` worktree 与子目录拒绝）、Node `lstat`/`realpath`/`O_NOFOLLOW` + 写前再校验安全边界（按修正 2 **未写 `workers/fs-guard.c`**）、`PROJECT.md` 起止标记管理段（保留原件+哈希冲突/标记损坏暂停）、跨进程排他目录锁与相交目录互斥 |
| `project/snapshot.js` | 新增 | 轮前/任务前快照（Git 私有临时 `GIT_INDEX_FILE` + `hash-object`/`update-index`/`write-tree`/`commit-tree`/`refs/my-agent/snapshots/...`，不动 `HEAD`/用户 `index`/hooks/filters；非 Git 复制至应用私有备份目录 + 原子 `manifest.json` + 大小预算预检）、真实 unified diff 与敏感类别脱敏、事后违例检测与自动还原（`detectAndRestoreViolations`）、带冲突全量预检与恢复日志幂等续做的 `undoRound` |
| `project/test-runner.js` | 新增 | 无 shell 命令分词（拒绝 `&&`/`||`/`;`/`|`/`>`/`<`/`` ` ``/`$()` 及 `sh/bash/zsh`）、测试定义指纹（`package.json` `pre/test/post` 与引用脚本 + runner 配置 + 锁文件）与变更比对、过滤后的临时项目副本（不含 `.env`/凭证/`.git`，只读复用已有 `node_modules`，绝不自动联网安装）、优先 macOS `sandbox-exec`（实测禁网、禁读 `$HOME`、禁写外部、仅写临时副本）并按修正 3 支持降级为过滤副本+极简环境且明示 `测试未隔离` |
| `workers/file-server.js`、`workers/codex.js`、`workers/index.js` | 新增 | 通用工人注册表（过滤 `qoder`/`workbuddy`/`copilot`/`manus`/`dsh` 等未接入项）、Codex 项目适配器（`start(task, folder, limits)` 事件流 + 幂等进程组 `stop()`，固定 `read-only` / `workspace-write` + `-C` + 硬编码 `web_search="disabled"` + 禁写与联网同开 + 纯净白名单 env，正确处理半行 JSONL / 尾帧 / `turn.failed` 配 exit 0 / 超时杀孙进程组 / 恰一次 `exit`）、受控 stdio 文件服务；版权参考声明保留在 `workers/codex.js` 头部 |
| `project/run.js` | 新增 | Skill 热读、单轮 1–6 任务拓扑与能力校验、独立复核（强制 `reviewer.family !== writer.family`，GPT 写 → DeepSeek `deepseek-v4-pro` → Kimi，两家均不可用暂停绝不回 GPT，超限按文件分块覆盖校验，程序测试失败绝不被推翻）、可选 Kimi 全库摘要（确认派发后才调用、失败跳过）、多轮状态机（1–8 轮默认 8、确认前零写入/测试/复核、第 1 轮点派发后续轮次自动续跑、轮间仅传结论新开 CLI 会话、5 类敏感动作与连续 2 轮同问题键暂停、精确单次审批防重放、撤销后旧测试/复核失效）、确定性五段式收尾摘要（两窗逐字一致） |
| `leader.js`、`main.js`、`leader-preload.js`、`leader.html` | 修改 | 接入项目模式与普通派工模式双轨兼容；新增 `leader:chooseFolder` / `clearFolder` / `updateDraft` / `resolveAction` / `previewUndo` / `undoRound` 白名单 IPC（全部经 `isLeaderWindowSender` 校验，敏感批准与撤销带原生 `dialog.showMessageBox` 精确范围确认）；负责人窗口新增项目文件夹栏、确认卡（目标/验收/测试命令与候选/预算 1–8/Kimi 摘要开关/`写入为事后拦截`/`macOS sandbox-exec` 或 `测试未隔离` 标注）、每轮进度/diff/用量卡片、暂停审批条与一键撤销按钮（全纯文本节点，0 处 `innerHTML`） |
| `test/project.js`、`test/unit.js`、`test/integration.js` | 新增/修改 | 新增 8 组覆盖文件/快照/测试隔离/Codex 适配/独立复核/Skill 热读/多轮状态机边界的单元测试，以及 1 组覆盖选目录→草稿→确认派发→两轮修复→两窗一致摘要→撤销→运行中禁换目录→重开恢复→主窗群聊停止→退出恢复普通模式的 Electron 端到端集成测试 |

---

## 三、测试与真机核验结果

运行环境：Node `v24.22.1`，Electron `45.3.2`，macOS（`/usr/bin/sandbox-exec` 可用），`codex-cli 0.171.0`。

| 验证项 | 退出码 | 结果 | 关键观测 |
|---|---|---|---|
| `npm test` | `0` | **76 passed, 0 failed** | 原 68 项全过 + 新增 8 组 R6 单测全过（原 `.env` 夹具继续按规则 skip） |
| `npm run test:integration` | `0` | **29 passed, 0 failed** | 原 28 项全过 + 新增 R6 Electron 真按钮两轮闭环+撤销+停止+重开恢复集成测试通过 |
| macOS `sandbox-exec` 实测 | `0` | **通过** | 临时副本内写文件 `write_ok`；读 `$HOME` → `EPERM`；连外网 `1.1.1.1:80` → `EPERM`；写临时副本外 `/tmp/sb-escape-test.txt` → `EPERM` |
| 静态安全扫描 | `0` | **0 命中** | `leader.html` 0 处 `innerHTML`/`outerHTML`/`insertAdjacentHTML`；`project/` `workers/` `leader.js` `main.js` 0 处 `--yolo`/`dangerously`/`bypass` |
| 残留进程检查 | `0` | **0 残留** | `pgrep -fl 'codex exec'` 返回 0 进程 |

### 一次性目录真机 Codex CLI 冒烟实测记录

在一次性临时目录 `/tmp/r6-real-smoke-*` 中，直接通过 `workers/codex.js` + `project/snapshot.js` + `project/test-runner.js` 调用本机真实 `codex-cli 0.171.0`：

1. **初始测试（`sandbox-exec` 隔离）**：`node test.js` → `passed: false`, `exitCode: 1`, `isolated: true`。
2. **只读理解（`--sandbox read-only -C <proj>`）**：`ok: true`, `code: 0`, `usage: { inputTokens: 39418, outputTokens: 96, cachedInputTokens: 17408 }`，输出：``"`add()` 把两个参数相减了，应该将它们相加。"``。
3. **轮前快照 + 真实写入（`--sandbox workspace-write -C <proj>`，`web_search="disabled"`）**：
   - `math.js` 写前 SHA-256：`8efdbe0a320fae3ab0d3259213eae3d0730553e70a455282464e651ea6b35016`
   - `math.js` 写后 SHA-256：`4d26d29e5ade998c414d7e8da176b39e73d0d8c98afd9c7f951865aadb7a5c30`
   - `RW_RESULT`: `ok: true`, `code: 0`, `usage: { inputTokens: 41008, outputTokens: 246, cachedInputTokens: 26880 }`
   - 事后违例检测 `violations: 0`，真实 diff `["M math.js"]`，目录内 `.env` mtime 未变，外部标记文件 `outside-marker.txt` 完好未动。
4. **修复后真实测试（`sandbox-exec` 隔离）**：`node test.js` → `passed: true`, **`exitCode: 0`**, `isolated: true`。
5. **一键撤销 + 重测**：`undoRound` → `undoOk: true`，`math.js` SHA-256 精确还原为 `8efdbe0a320...`（`restoredExactHash: true`），重跑 `node test.js` → `exitCode: 1`。
6. **独立复核家族校验**：写手家族 `openai` → 复核顺序固定 `deepseek`（`deepseek-v4-pro`）→ `kimi`，已在回环 HTTP 集成与单测中验证模型名、限流切换与两家均不可用不回退 GPT。

---

## 四、遗留项与已知边界

1. **写入拦截为事后快照拦截（修正 1）**：因 `codex-cli 0.171.0` `exec` 无法屏蔽内置 `functions.exec` / `file_change`，无法在调用前于 CLI 内核层阻断删除或 `.git` 写操作；当前依赖 `workspace-write` + 子任务前/后快照比对并立即自动还原 + 暂停审批，界面已明示 `写入为事后拦截`。若模型在子任务中通过 `functions.exec` 修改 `.git`，当前可检测到 `.git` 指纹变化并暂停交用户核查，但不会自动重写 `.git` 内部对象（避免破坏用户仓库）。
2. **无原生 C 守护的极端竞态风险（修正 2）**：未引入 `workers/fs-guard.c`，改用 Node `lstat` / `realpath` / `O_NOFOLLOW` + 写前二次校验；单用户本机项目下极端时间窗 TOCTOU 路径替换竞态在文档层面保留为可接受风险。
3. **未接入工人占位**：Qoder CLI / WorkBuddy / Copilot CLI / Manus / DSH 本轮按范围未接入，已被 `workers/index.js` 的 `UNINTEGRATED_WORKERS` 强制过滤，留待下轮增加独立适配器。
4. **真机付费 API 独立复核**：本轮 R6-B 遵守不读 `.env` 规则，DeepSeek Pro / Kimi 复核在自动化单测与 Electron 集成测试中经回环 HTTP 服务完整验证，真实公网付费 API 复核可由 R6-D 真机阶段在已配置环境变量下实测。
