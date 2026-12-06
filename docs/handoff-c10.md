# C10 交付：设置页自定义服务接入厂商预设（#21）+ 闲聊空白页去调试文案（#23）+ C1/C4 旧测试同步

## 起因

1. **`docs/bugs-boss.md` 第 21 条（界面接线部分）**：D4 已在 `providers/custom-presets.js` 与 `ipc/keys.js` 提供 `keys:presets` 厂商预设频道、国内/海外端点与人话报错，但设置页「AI 账户 → 自定义服务」仍停留在四个空白手填输入框（名称/地址/模型/声明厂商），用户每次接入 MiniMax、千问、智谱、硅基流动、OpenRouter 仍需自己查地址并填写看不懂的「声明厂商」。
2. **`docs/bugs-boss.md` 第 23 条**：Muse 审看 C9 截图时发现闲聊空白页仍有开发期调试文案「窗口通了，桥也通了。下面输入一句话，回车发我。」（`index.html` `#log` 静态子节点在 C8 拆单聊线程后未被清除，导致与 `renderFullSingleMessages` 的「直接说想聊什么。」同时出现）。
3. **C8 遗留旧测试断言**：C8 已按老板要求将全 App 角色显示名改为「项目经理 / 工程师 / 测试工程师 / 评审专家」并删掉输入框顶上多余的「由 X 回答」行，旧专项测试 `test/c1-shell.js` 与 `test/c4-cards.js` 仍断言旧角色名和旧提示行。

---

## 改了什么

### 1. `preload.js`、`ui/settings/preload.js`、`ui/shell.js`
- **根因**：主窗口设置浮层经由 `ui/settings/settings.js` → `postMessage` → `ui/shell.js` → `window.settingsBridge`（`preload.js`）调用主进程 `ipc/keys.js`，此前三条桥接只暴露了 `keysGuide`，未透传 D4 新增的 `keys:presets` 频道。
- **修法**：在 `preload.js`（线 C 独占，`settingsBridge` 新增 1 行 `keysPresets: () => ipcRenderer.invoke('keys:presets')`，不动 `window.api`）、`ui/settings/preload.js` 与 `ui/shell.js`（`__settingsRpc` map）统一透传 `keysPresets`。
- **回归测试**：`test/c10-custom-presets-ui.js` (`C10-E2`)。

### 2. `ui/settings/settings.js`、`ui/settings/settings.css`
- **根因**：自定义服务表单写死四个空白输入框（含「声明厂商」），未消费 `keys:presets` 数据，也不区分常见预设与手动「其他」模式。
- **修法**：
  - `loadKeysAndBalance()` 调用 `api.keysPresets()`（带存在性守卫以兼容不含该桩方法的旧设置页测试），加载 MiniMax、千问（阿里云百炼）、智谱 GLM、硅基流动（SiliconFlow）、OpenRouter 预设表。
  - 「＋ 添加自定义服务」抽屉改为先选厂商（5 家预设 + 「其他（手动填写）」）：
    - 选常见厂商（如 MiniMax）→ 自动填入只读接口地址（`#cp-url-auto`）、模型下拉选择（`#cp-model-select`），用户只需贴 API Key；
    - 拥有国内/海外多端点的厂商（MiniMax/千问/智谱/硅基流动）提供胶囊切换按钮（`#cp-endpoint-switch`），点击即实时切换地址（如 `https://api.minimaxi.com/v1` ↔ `https://api.minimax.io/v1`）；单一端点厂商（OpenRouter）自动隐藏切换；
    - 彻底移除「声明厂商」输入框（`#cp-vendor`），预设直接带官方 `declaredVendor`，「其他」模式按域名自动推断常见厂商，非官方自定义域名自动归为 `other`（标记 `自定义（厂商未核实）`）；
    - 仅选「其他（手动填写）」时才显示手填名称、接口地址与模型输入框（`#cp-manual-fields`）；
    - 提交失败时直接展示 D4 返回的 `res.detail` 人话报错；
    - 既有已手动保存的自定义服务（如用户已加好的 `minimax`）原样展示（同时兼容 `vendorVerified` 与 `verifiedVendor` 字段，纯 `textContent` 安全渲染），绝不丢、绝不修改。
- **回归测试**：`test/c10-custom-presets-ui.js` (`C10-U1`, `C10-U2`, `C10-E2`)、`test/s5f-c-settings-balance.js`、`test/s6f-c-settings-external.js`。

### 3. `index.html`
- **根因**：`#log` 内静态写死了旧调试节点 `<div class="msg ai" data-welcome="true">窗口通了，桥也通了。下面输入一句话，回车发我。</div>`，启动后 `activateSingleThread` 创建 `.single-thread` 子容器，导致静态旧节点残留在闲聊空白页顶部。
- **修法**：删除 `#log` 内该静态调试节点，启动后由 `renderFullSingleMessages` 仅展示一句「直接说想聊什么。」。
- **回归测试**：`test/c10-custom-presets-ui.js` (`C10-E1`)、`npm run test:integration`。

### 4. `test/c1-shell.js`、`test/c4-cards.js`
- **根因**：C8 将角色显示名改为「项目经理 / 工程师 / 测试工程师 / 评审专家」、去掉输入框正常态「由 X 回答」提示行、并将顶部重叠头像排改为仅列已配置就绪 AI，上述两份旧测试断言未同步。
- **修法**：
  - `test/c1-shell.js`：`inject()` 同步清掉 `#provider-hint`；`C1-3` 对齐 4 个就绪 AI 头像数；`C1-6` 改为断言正常态隐藏 `#v32-comp-hint` 且不再出现「由 智谱 GLM 回答」；`C1-9` 改为断言顶栏含「项目经理」且正常态隐藏提示行。
  - `test/c4-cards.js`：`C4-U3` 角色身份卡断言同步为「项目经理」「工程师」及「不从私聊绕过项目经理」。
- **回归测试**：`npx electron test/c1-shell.js` (9/0)、`node test/c4-cards.js` (3/0)、`npx electron test/c4-cards.js` (6/0)。

### 5. `test/c10-custom-presets-ui.js`（新增）、`docs/bugs-boss.md`
- 新增 C10 专项测试（Node + 真实 Electron 主窗口隔离 `userData`），覆盖厂商预设加载、选 MiniMax 自动填国内地址、切海外地址、选「其他」显示手填框、无「声明厂商」框、D4 人话报错、既有 `minimax` 不丢不改以及 #23 闲聊空白页验证；并输出真窗口验收截图。
- `docs/bugs-boss.md` 第 21、23 条状态更新为已修。

---

## 真窗口验收截图

- [c10-minimax-preset.png](file:///Users/a1/Desktop/my-agent/docs/c10-assets/c10-minimax-preset.png)：真 Electron 主窗口打开设置浮层 → 经由真实 `keys:presets` IPC 加载预设 → 展开「＋ 添加自定义服务」选 **MiniMax** 后，自动填入 `https://api.minimaxi.com/v1`、展示「国内 / 海外」切换、模型下拉默认 `MiniMax-M4（推荐）`、无「声明厂商」输入框，上方已手动配置的 `MiniMax（已有手动配置）` 完好保留。

---

## 测试结果（全部串行运行）

- `node test/c10-custom-presets-ui.js`：**2 passed, 0 failed**
- `C10_SHOT_DIR=docs/c10-assets npx electron test/c10-custom-presets-ui.js`：**4 passed, 0 failed**
- `npx electron test/c1-shell.js`：**9 passed, 0 failed**
- `node test/c4-cards.js`：**3 passed, 0 failed**
- `npx electron test/c4-cards.js`：**6 passed, 0 failed**
- `node test/s5f-c-settings-balance.js`：**2 passed, 0 failed**
- `node test/s6f-c-settings-external.js`：**3 passed, 0 failed**
- `npx electron test/c8-fixes.js`：**9 passed, 0 failed**
- `npm test`：**974 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**

未改动 `providers/`、`project/`，未运行任何 `git` 命令。
