# 交付文档：S6F-C（修 S6 审查 P1-2：设置页外部软件区对齐 `ipc/external.js` 真实字段）

> 终端复验命令（无需输入 key，零修改生产数据）：
> `cd ~/Desktop/my-agent && node test/s6f-c-settings-external.js && npx electron test/s6f-c-settings-external.js`

## 起因

S6 审查报告（[docs/review-s6.md](file:///Users/a1/Desktop/my-agent/docs/review-s6.md) P1-2）指出，正式设置页外部软件区与 `ipc/external.js` 返回字段及开启协议存在多处错配，导致所有外部软件开关在界面上均被禁用，且 Qoder / CodeBuddy 的风险确认链无法走通：

1. [ipc/external.js](file:///Users/a1/Desktop/my-agent/ipc/external.js#L493-L509) 实际返回 `toggleable`、`label`、`requiresConsent`、`consentMessage`、`consented` 字段，并在首次开启需确认项时返回 `{ ok: false, needsConsent: true, id, label, consentMessage }`，仅认 `consentAccepted: true`（[ipc/external.js](file:///Users/a1/Desktop/my-agent/ipc/external.js#L557-L574)）。
2. [ui/settings/settings.js](file:///Users/a1/Desktop/my-agent/ui/settings/settings.js) 原先读取不存在的 `item.canToggle`（导致所有开关均被渲染为 `disabled`，连 Codex 也无法开启）、`item.name`（未读取真实 `label`）、`item.requiresConfirmation` / `item.confirmationNotice`（不会主动弹卡），忽略 `external:toggle` 返回的 `needsConsent: true`，确认按钮发送 `confirmed: true` 而非 `consentAccepted: true`，且将真实状态 `caution` / `optional_key` 误归入红色 `bad` 标签。
3. 既有测试 `test/c2-hud-settings.js` 只检查 `externalList()` 有返回，未覆盖真实返回结构下的开关点击与确认弹卡链路。

## 改了什么

只改 UI 侧与新增专项测试，未改动 `ipc/external.js` 及任何 IPC 契约。

### 1. [ui/settings/settings.js](file:///Users/a1/Desktop/my-agent/ui/settings/settings.js)
- **根因**：外部软件区渲染与确认弹窗事件沿用旧字段名（`canToggle`、`name`、`requiresConfirmation`、`confirmationNotice`、`confirmed`），未消费 `external:toggle` 的 `needsConsent` 响应，且状态样式未覆盖真实状态值 `caution` / `optional_key` / `unintegrated`。
- **修法**：
  - 新增 `openExternalConsentModal(target)` 与 `closeExternalConsentModal()` 统一管理 `#ext-confirm-modal` 标题、正文与 `pendingExtConfirm` 状态；内嵌模式 `Escape` 键改为触发 `#ext-modal-cancel` 同步清空待确认项。
  - `#ext-modal-ok` 确认按钮改为向 `api.externalToggle` 发送 `{ id: item.id, enabled: true, consentAccepted: true }`（若服务端仍返回 `needsConsent` 则保持弹窗提示，否则刷新列表）。
  - `renderExternal()` 按 `ipc/external.js` 真实字段改造：
    - 开关可用性读取 `item.toggleable`（仅在其非布尔时兼容旧 `canToggle`），不可接项保持禁用；
    - 展示名称优先读取 `item.label`（回退 `name` / `id`），全部改用 DOM 节点 + `textContent` 安全渲染，状态标签正确区分 `supported`（`ok`）、`caution`/`optional_key`/`unintegrated`（`warn`）、`unsupported`（`bad`），并兼容 `detected === null`（「未检测」）与 `temporarilyUnavailable` 提示；
    - 开启时若 `item.requiresConsent && !item.consented`，主动弹出确认卡展示 `item.consentMessage`；直接发起 `api.externalToggle({ id, enabled })` 时，若服务端返回 `res.needsConsent`，同样捕获并弹出确认卡，确认后以 `consentAccepted: true` 重发。
- **回归测试**：`S6F-C-U1`、`S6F-C-U2`、`S6F-C-U3`、`S6F-C-E1`、`S6F-C-E2`（[test/s6f-c-settings-external.js](file:///Users/a1/Desktop/my-agent/test/s6f-c-settings-external.js)）。

### 2. [test/s6f-c-settings-external.js](file:///Users/a1/Desktop/my-agent/test/s6f-c-settings-external.js)（新建）
- 开头加载 `test/_isolate-env.js`，具备 `require.main` 直跑入口并打印 `N passed, M failed`，同时支持 `node` 与 `npx electron` 直跑。
- Node 侧直连真实 `ipc/external.js` 的 `createExternalSoftwareManager` + `vm` 执行真实 `ui/settings/settings.js`，覆盖 Codex 开启/关闭与不可接项禁用（`S6F-C-U1`）、Qoder 弹卡取消→再弹卡确认发送 `consentAccepted: true` 开启及二次开启免重复弹卡（`S6F-C-U2`）、服务端返回 `needsConsent: true` 兜底弹卡并重发 `consentAccepted: true`（`S6F-C-U3`）。
- Electron 侧启动真实 `main.js` 主窗口与内嵌设置浮层 iframe，经真实 `postMessage` → `settingsBridge` → `ipcMain` → `ipc/external.js` 端到端验证：点击 Codex 开启成功并进入 `externalManager.listUnifiedExternalMembers()`（`S6F-C-E1`）、点击 Qoder 弹卡展示真实 `consentMessage` → 点确认开启并记录 `consented: true`（`S6F-C-E2`）。

## 串行测试结果

| 测试命令 | 结果 |
|---|---|
| `node --check ui/settings/settings.js test/s6f-c-settings-external.js` | exit 0 |
| `node test/s6f-c-settings-external.js` | **3 passed, 0 failed** |
| `npx electron test/s6f-c-settings-external.js` | **5 passed, 0 failed** |
| `npx electron test/c2-hud-settings.js` | **5 passed, 0 failed** |
| `npx electron test/s5f-c-settings-balance.js` | **3 passed, 0 failed** |
| `npm test` | **942 passed, 0 failed** |
| `npm run test:integration` | **47 passed, 0 failed, 7 skipped** |
