# X8 交付：三端重新打包（Harness 桌面 App DMG / 聊天 App DMG / 终端 CLI tgz）

- **执行者**：Gemini（Antigravity · Gemini 4 Neon · High）
- **日期**：2026-12-05
- **Node 版本**：`v24.22.1`
- **Electron / Builder 版本**：Electron `45.3.2` / `electron-builder 26.0.12`（macOS arm64，ad-hoc 补签通过 `codesign --verify --deep --strict`）
- **约束遵守**：未改任何产品代码，仅修补 2 处打包白名单漏项（见下）；零付费真调用；未读 `.env`；未执行任何 `git` 命令。

---

## 起因

自上次 C6/S8F-E 打包以来，项目陆续落地了 X1–X7（写手可续跑卡与后端、重启恢复卡、主群与成员私聊传图、聊天 App C8F/C9 手感同步、MiniMax 预设与定价、写手工具轮调用次数解耦、负责人按需 MCP 等），需要将 Harness 桌面 App、独立聊天 App 与终端 CLI 全部重新打包，并逐包核查 `skills/` 完整、零 `.env`/密钥、真启动不秒退且打包版能正常出负责人草稿。

---

## 改了什么（仅打包配置，零产品代码改动）

### 1. `build/electron-builder-chat.yml`
- **根因**：X1 在 `apps/chat/index.html` 中引入了主窗口公共手感资产 `../../ui/interact.css`、`../../ui/rubber-scroll.js`、`../../ui/tooltip.js`，且 `project/run.js` 引入了 `../ui/settings/state`，但聊天 App 打包白名单未包含这 4 个 `ui/` 文件，会导致打包版聊天 App 丢失弹性滚动/提示样式或模块引用缺项。
- **修法**：在 `files:` 白名单中增补 `ui/interact.css`、`ui/rubber-scroll.js`、`ui/tooltip.js`、`ui/settings/state.js`（仍不打包整个 `ui/`）。

### 2. `build/make-cli-package.js`
- **根因**：打包后对 CLI 临时安装目录运行 `test/s8f-e-leader-stub.js` 时报错 `Cannot find module '../ui/settings/state'`——A3 之后 `project/run.js` 会按需读取 `../ui/settings/state`（纯 Node 存储模块），而 CLI 白名单 `INCLUDE_FILES` 未包含该文件。
- **修法**：在 `INCLUDE_FILES` 中加入 `'ui/settings/state.js'`，重新打包后 CLI 临时安装并跑 `test/s8f-e-leader-stub.js` 全部通过（`7 passed, 0 failed`）。

---

## 产物清单（路径、大小、版本号、SHA-256）

| 产物 | 版本号 | 路径 | 大小 | SHA-256 |
| --- | --- | --- | --- | --- |
| Harness 桌面 App（DMG，macOS arm64） | `1.0.0` | `build/dist/my-agent-1.0.0-mac-arm64.dmg` | **117.02 MB**（122,700,578 B） | `f84864eaffae5985ba0dd41ec941ca20b44daf288fb3505af796b191c8e6d76d` |
| 独立聊天 App（DMG，macOS arm64） | `1.0.0` | `build/dist-chat/my-agent-chat-1.0.0-mac-arm64.dmg` | **114.68 MB**（120,254,288 B） | `ff3a4a99bca9395409b1a20a64b00d6999fe26822badd0b3d9c7e5ebb83d5073` |
| 终端 CLI（npm tgz） | `1.0.0` | `build/dist-cli/my-agent-cli-1.0.0.tgz` | **1.19 MB**（1,248,892 B / 1220 KB） | `8ad43d4e87a97390ce484bc802e7fba0db22c19af913aacd06ee8793dae3ee49` |

---

## 验收核查记录

### ① 包内容审计（`skills/` 全量保留 + 零 `.env` / 零密钥）
- **磁盘 `skills/**/*.md` 基准（共 9 份）**：
  `skills/leader/SKILL.md`、`skills/library/README.md`、`skills/library/THIRD-PARTY-NOTICES.md`、`skills/library/code/SKILL.md`、`skills/library/permission/SKILL.md`、`skills/library/ppt/SKILL.md`、`skills/library/report/SKILL.md`、`skills/library/review/SKILL.md`、`skills/library/ui-design/SKILL.md`（注：较 S8F-E 时期多出 E6 新增的 `THIRD-PARTY-NOTICES.md`，全部 7 份 `SKILL.md` 与 2 份说明均已打入）。
- **Harness `app.asar`**（276 项）：`skills/**/*.md` **9/9 全在**；`.env` / `secrets.json` **0 项**；全量文本正则扫 key（`sk-...` / `AIzaSy...` / `ghp_...`）**0 命中**；X1–X7 新增文件（`project/writer-resume.js`、`project/leader-mcp.js`、`ui/restart-recovery.js`、`ui/image-attachments.js`、`ui/interact.css`、`ui/rubber-scroll.js`、`ui/tooltip.js`）全在。
- **聊天 App `app.asar`**（228 项）：`skills/**/*.md` **9/9 全在**；`.env` / `secrets.json` **0 项**；全量文本扫 key **0 命中**；X1 前端手感资产（`ui/interact.css`、`ui/rubber-scroll.js`、`ui/tooltip.js`）与 `ui/settings/state.js` 全在。
- **终端 CLI `.tgz`**（167 项）：`package/skills/**/*.md` **9/9 全在**；`.env` / `secrets.json` **0 项**；`package/ui/settings/state.js` 已含。

### ② 启动不秒退 + 打包版出负责人草稿（S8F-E 口径，零真模型调用）
1. **Harness `.app` 启动冒烟**：
   - 使用 `env -u ELECTRON_RUN_AS_NODE` + 隔离 `--user-data-dir` 启动 `build/dist/mac-arm64/my-agent.app/Contents/MacOS/my-agent`，稳定运行 **5.5 秒** 不崩溃、无未捕获异常、无缺模块报错，正常响应 `SIGTERM` 退出。
2. **聊天 App `.app` 启动冒烟**：
   - 使用 `env -u ELECTRON_RUN_AS_NODE` + 隔离 `--user-data-dir` 启动 `build/dist-chat/mac-arm64/my-agent Chat.app/Contents/MacOS/my-agent Chat`（重打补齐 `ui/settings/state.js` 后复验），稳定运行 **5 秒以上** 不崩溃、无缺模块报错，正常退出。
3. **挂载 Harness DMG 跑 S8F-E 负责人草稿桩验**：
   - `hdiutil attach -nobrowse -readonly` 挂载 `build/dist/my-agent-1.0.0-mac-arm64.dmg`，直接用 DMG 内 `my-agent.app/Contents/MacOS/my-agent` 以 `ELECTRON_RUN_AS_NODE=1` 对 DMG 内 `app.asar` 执行 `test/s8f-e-leader-stub.js` → **`7 passed, 0 failed`**（负责人 `SKILL.md` 可读、技能库 6 本 SKILL 齐全、单本 SKILL 可读、绑定目录、负责人真实调桩模型出草稿、`project-draft-ready` 事件均通过）。
4. **临时离线安装 CLI `.tgz` 跑命令与 S8F-E 负责人草稿桩验**：
   - `npm i --prefix <tmp> --offline ./build/dist-cli/my-agent-cli-1.0.0.tgz` → `added 2 packages`。
   - `cli/my-agent.js --help` 正常输出帮助；`cli/my-agent.js -p "做一个显示今天日期的网页" --dir <tmp> --stub --yes` 正常合并写入 `index.html`。
   - `node test/s8f-e-leader-stub.js --root <tmp>/node_modules/my-agent-cli` → **`7 passed, 0 failed`**。

---

## 老板装好后点一圈的 5 步检查

1. **安装与首次打开（含 bugs-boss #5 复验）**：
   - 双击 `build/dist/my-agent-1.0.0-mac-arm64.dmg` 拖进 `/Applications` 并打开（若提示未公证，右键「打开」一次）；点击左下角齿轮 → **AI 账户**，贴入常用 API Key（或选 **自定义服务 → MiniMax** 预设自动填好国内/海外地址与 `MiniMax-M4` 模型只贴 Key），保存后回到主窗口，确认对应成员不再显示「未配置 key」且输入框已解锁。
2. **主群传图与成员私聊传图（X5 ②）**：
   - 在项目主群和任意成员私聊输入框，分别试一次粘贴截图 / 拖入图片 / 点 `+ → 上传图片…`（PNG/JPG/WebP，单张 ≤ 5MB，最多 4 张），确认输入框上方出现缩略图托盘，发出后气泡内显示缩略图，且图片已落盘到项目目录的 `.my-agent/attachments/`。
3. **新建小项目走一轮「出计划 → 批准 → 合并」（含 X2/X7 体验）**：
   - 绑定一个空测试目录，发一句小需求让负责人出计划（可同时看 3D 办公室里成员气泡与左下角花费浮层），批准后确认能顺利写入、测试通过并弹出合并卡；若任务中途撞上限，检查主群弹出的「工程师撞到了本任务的上限…」可续跑卡，点「接着做」可原地续跑。
4. **重启恢复卡（X5 ①）**：
   - 若项目副本中留有未完成的 `.my-agent-resume.json`（或任务未走完直接退出 App），重新打开 Harness 桌面 App 进入该项目主群，确认顶部自动弹出「上次没做完：…，已花 ¥A。接着做 / 先不管」恢复卡，点「先不管」会收起且不再重复弹、点「接着做」走续跑通道。
5. **独立聊天 App 与终端 CLI 快速抽查**：
   - 打开 `build/dist-chat/my-agent-chat-1.0.0-mac-arm64.dmg` 里的 **my-agent Chat.app**，发一条对话验证流式回复、多模型切换与触控板弹性滚动手感正常；在终端装一次 CLI（`npm i -g build/dist-cli/my-agent-cli-1.0.0.tgz`）跑 `my-agent --help` 确认命令就绪。
