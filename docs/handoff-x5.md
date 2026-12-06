# X5 交付：重启恢复卡 ＋ 主群与成员私聊传图

> 宿主终端一键跑真窗口端到端＋截 2 张验收图（全桩数据、零付费模型调用）及全量回归命令（串行）：
> ```bash
> cd ~/Desktop/my-agent && env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/x5-restart-images.js
> cd ~/Desktop/my-agent && npm test
> cd ~/Desktop/my-agent && npm run test:integration
> ```
> 执行第一条命令后会生成两张真窗口截图：`docs/x5-assets/x5-restart-recovery.png` 与 `docs/x5-assets/x5-composer-images.png`。

## 起因

X3 ⓪ 对照业界 harness 梳理的 14 项能力中，Muse 裁定由界面线（X5）补齐两项高频用户能力：
1. **App 重启后未完成任务恢复**：此前 `project/role-recovery.js` 虽有 `reconcileOnRestart()`、写手在沙盒副本里也会落 `.my-agent-resume.json`，但 App 冷启动时没有自动扫描并在对应项目主群提示用户，导致重启后用户看不到上次未做完的任务与已花费用，也无法直接走 X1 的 `leader:resumeWriter` 续跑。
2. **主群与成员私聊传图**：X4 ③ 已在写手层支持 `images`（本地图片路径列表）与多模态输入，但主窗口输入框仅支持纯文字，用户无法在主群或成员私聊里粘贴、拖入或点 `+` 选参考图/报错截图。

## 改了什么

### 新增文件
- `ui/restart-recovery.js`
  - 新增纯 Node 重启扫描模块 `scanUnfinishedTasksOnRestart`、`scanResumeFilesInDir`、`reconcileProjectRecoveryStores`。
  - 对各活跃项目空间的候选账本（`<project>/.my-agent/role-recovery.json`、`userData/spaces/<spaceId>/role-recovery.json` 等）调用 `project/role-recovery.js` 的 `createRecoveryStore({ storePath }).reconcileOnRestart()`，将在途 `intended`/`sent` 调用记账并标记 `doNotResend: true`。
  - 在有限深度（≤ 3 层，跳过 `node_modules`/`.git`/符号链接，绝不碰 `.env`）内扫描副本里的 `.my-agent-resume.json`，组装为统一的 `restart_recovery` 条目（含 `taskTitle`、`spentYuan`、`budgetYuan`、`done`、`remaining`、`resume`、`reconcile`）。
- `ui/image-attachments.js`
  - 新增图片附件校验与落盘模块 `detectImageTypeFromBuffer`、`decodeBase64ImageInput`、`readImageFileAsAttachment`、`resolveAttachmentsDir`、`saveImagesToAttachments`。
  - 按文件头魔数严格校验 PNG / JPEG / WebP（防扩展名伪造），强制单张 ≤ 5MB、单条消息最多 4 张。
  - 发送时落盘到 `<projectRealPath>/.my-agent/attachments/`（闲聊无项目目录时退回 `userData/attachments/casual/`），返回本地绝对路径列表 `paths`（与 X4 ③ `images` 入参对齐）及缩略图元数据 `attachments`。
- `test/x5-restart-images.js`
  - 开头加载 `test/_isolate-env.js`，含 `require.main` 直跑入口与 `N passed, M failed` 计数。
  - 纯 Node 单元测试（4 项：`X5-U1`~`X5-U4`）：覆盖重启扫描（`.my-agent-resume.json` + `role-recovery.reconcileOnRestart`）、重启恢复卡文案与按钮校验、图片魔数/大小/数量校验与落盘、全链路静态接线检查。
  - 真 Electron 窗口端到端测试（4 项：`X5-E1`~`X5-E4`，全桩零付费调用）：覆盖项目主群弹出重启恢复卡并截 `docs/x5-assets/x5-restart-recovery.png`、点击「接着做」走 `leader:resumeWriter` IPC 与点击「先不管」走 `leader:dismissRestartRecovery`、主群 `+` 选图/粘贴/落盘/传路径给项目经理/气泡缩略图并截 `docs/x5-assets/x5-composer-images.png`、成员私聊传图落盘/传给成员（`chatOptions.images` + 消息内容）/气泡缩略图。

### 修改文件
- `ui/c4-cards.js`
  - 新增 `buildRestartRecoveryCardModel(ev)`：生成 `上次没做完：…，已花 ¥A。` 卡片文案，按钮固定为 `接着做` / `先不管`，不露出内部错误码。
  - 在 `summarizeEventToBubble` 增加 `case 'restart_recovery'`，在 `renderEventBubble` 与 `appendResumeActions` 支持 `.c4-restart-recovery-card` 标记与「先不管」按钮。
- `ui/runtime-event-adapter.js`
  - 将 `'restart_recovery'` 加入 C4 事件透传白名单。
- `preload.js`
  - 暴露 `leaderGetRestartRecovery`、`leaderDismissRestartRecovery`、`onRestartRecovery`、`attachmentsPickImages`、`attachmentsSaveImages`、`attachmentsStageNextSend`。
  - 在 `chat` 与 `groupSend` 包装层消费 `attachmentsStageNextSend` 暂存的 `images` 与 `attachments`，无需改动 `index.html` 即可让成员私聊与 `@成员` 群聊携带已落盘图片路径。
- `main.js`
  - 在 `initC2AndCrossLineModules()` 接入 `scanRestartRecovery`、`getRestartRecovery`、`dismissRestartRecovery`，注册 `leader:getRestartRecovery`、`leader:dismissRestartRecovery`、`attachments:pickImages`（支持 `__TEST_PICK_IMAGES_HOOK__` 测试钩子）、`attachments:saveImages` IPC。
  - 在 `app.whenReady()` 窗口 `did-finish-load` 时自动执行 `c2Services.scanRestartRecovery({ push: true })` 并推送 `leader:restartRecovery`。
  - 在 `leader:resumeWriter` 成功续跑后自动清理对应 `recoveryId`。
  - 在 `sanitizeLeaderIpcPayload`、`group:send`、`chat` 中校验并透传 `images`（最多 4 条本地路径）与 `attachments`，允许仅发图无文字，并将落盘路径持久化到单聊记录与外发用户消息及 `chatOptions.images` 中。
- `ui/leader-inline.js`
  - 订阅 `onRestartRecovery` 并在 `init()` / `loadLeaderState()` 拉取 `leaderGetRestartRecovery`，去重注入项目主群气泡列表。
  - `resumeWriterFromCard` 透传 `recoveryId` 到 `leader:resumeWriter`；`stopResumeCard` 对 `restart_recovery` 卡调用 `leaderDismissRestartRecovery`。
  - `sendToLeader` 支持接收并透传 `opts.images` / `opts.attachments`，并在 `renderLogEntries` 中为已发送的用户 `.msg.me` 气泡渲染 `.v32-msg-thumbs` 缩略图。
- `ui/shell.js` & `ui/shell.css`
  - 在 `#composer` 新增待发图片托盘 `#v32-img-tray` 与隐藏文件选择器，支持 **粘贴（`paste`）**、**拖放（`dragenter`/`dragover`/`dragleave`/`drop` + `.v32-drop-active` 高亮）**、**`+` 菜单「上传图片…」** 三种入口。
  - 前端即时校验 PNG/JPG/WebP、单张 ≤ 5MB、最多 4 张，超限给出人话提示；支持有图无字发送；发送时先调 `attachmentsSaveImages` 落盘到项目 `.my-agent/attachments/`，再分别路由到项目经理 / `@成员` 群聊 / 成员私聊，并在发出的 `.msg.me` 气泡中渲染 `.v32-msg-thumbs` 缩略图。
  - 在 `ui/shell.css` 补充 `.c4-restart-recovery-card`、`.v32-img-tray`、`.v32-img-thumb`、`.v32-drop-active`、`.v32-msg-thumbs` 样式。

## 测试与验证结果

| 测试项 | 命令 | 结果 | 说明 |
|---|---|---|---|
| 语法检查（9 个改动文件） | `node --check <files>` | 9/9 通过 | 全部无语法错误 |
| X5 纯 Node 专项测试 | `node test/x5-restart-images.js` | **4 passed, 0 failed** | 扫描恢复、恢复卡文案、图片校验落盘、接线静态检查全过 |
| X1 回归测试（纯 Node） | `node test/x1-resume-card.js` | **9 passed, 0 failed** | 确认对 X1 可续跑卡零回归 |
| 全量单元测试（沙箱内） | `npm test` | **975 passed, 27 failed** | 27 项失败均为本沙箱（macOS Seatbelt）禁止嵌套 `sandbox-exec`（`sandbox_apply: Operation not permitted`），非 X5 改动引起；X3/X4/W1 及所有非 `sandbox-exec` 用例全绿 |
| X5 真 Electron 窗口 + 2 张截图 | `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/x5-restart-images.js` | 沙箱内受限，待宿主终端补跑 | macOS Seatbelt 拦截 Chromium Mach 端口注册（`bootstrap_check_in ... Permission denied (1100)`），见顶部一键命令 |
| 全量集成测试 | `npm run test:integration` | 沙箱内受限，待宿主终端补跑 | 同上（Electron 需在宿主终端运行） |

## 遗留 / 需宿主终端补跑项
- Gemini 桌面版执行沙箱受 macOS Seatbelt 限制，无法在沙箱内嵌套调用 `sandbox-exec` 或拉起 Electron 窗口（`bootstrap_check_in: Permission denied (1100)`）。请在宿主终端串行执行文件顶部的 3 条命令，即可产出两张真窗口截图（`docs/x5-assets/x5-restart-recovery.png`、`docs/x5-assets/x5-composer-images.png`）并完成全量 `npm test` 与 `npm run test:integration` 验收。
