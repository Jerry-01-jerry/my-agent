# C5 交付说明：3D 办公室 + 圆桌会议室（`ui/office3d/`）

## 起因
第十三阶段 `C5`（15:50 从线 C 移交线 D，仅新建 `ui/office3d/` 下文件，不改 `main.js`，接入一行留给线 C）要求参照 `docs/ui-mockups/office3d/` 落成可离线运行的 3D 办公室与圆桌会议室视图：
1. Three.js 及扩展模块必须本地打包、零外部 CDN 依赖；
2. 成员动作由真实运行状态（写代码 / 跑测试 / 复核 / 空闲 / 休息）驱动，不伪造假忙动画；
3. 收到 A2 圆桌事件时，参与成员进入圆桌会议室围坐讨论，会议结束后平滑回到各自工位或休闲区；
4. 设置中可关闭 3D 办公室（持久化关闭状态、默认不再弹窗、已开窗口立即暂停渲染循环以节省资源）。

## 改了什么

### 1. 本地 Three.js 依赖与 3D 模型资产（`ui/office3d/vendor/`、`ui/office3d/models/`）
- `ui/office3d/vendor/three.module.min.js`：从原型提取本地 Three.js r160 ESM 模块（零 CDN）。
- `ui/office3d/vendor/OrbitControls.js`：本地 ESM，裸模块导入已改写为 `./three.module.min.js`。
- `ui/office3d/vendor/BufferGeometryUtils.js`：本地 ESM，裸模块导入已改写为 `./three.module.min.js`。
- `ui/office3d/vendor/GLTFLoader.js`：本地 ESM，相对依赖已指向 `./three.module.min.js` 与 `./BufferGeometryUtils.js`。
- `ui/office3d/models/gpt.glb`：从 `docs/ui-mockups/office3d/` 迁入的负责人 3D 模型（其余成员未放 GLB 时自动回退至原型 Q 版占位模型）。

### 2. 主进程状态存储、A2 圆桌事件适配器与 IPC（`ui/office3d/state.js`、`ui/office3d/preload.js`、`ui/office3d/index.js`）
- `ui/office3d/state.js`：
  - 纯 Node 状态管理 `createOffice3dStore()`：默认所有成员为 `idle`（不伪造工作状态），支持 `writing` / `testing` / `reviewing` / `roundtable` / `idle` / `resting` 六种状态及常见别名归一化（`normalizeMemberStatus`）。
  - 开关持久化：`setEnabled(bool)` 原子写入 `~/.my-agent/ui-office3d.json`（`0o600` 权限）。
  - A2 圆桌事件适配器 `applyRoundtableEvent(evt)`：支持 `roundtable:start` / `roundtable:phase`（`blind_draft` 盲写方案、`cross_critique` 互批讨论、`leader_decide` 负责人定案、`reproduce` 复现验证）/ `roundtable:speak` / `roundtable:end`。开会期间记住成员原状态，若会议期间外部更新了状态则延迟到会议结束后生效，会议结束自动平滑复位。
  - `register(ipcMain, opts)`：注册 `office3d:get-state`、`office3d:set-enabled`、`office3d:update-member`、`office3d:roundtable-event`、`office3d:update-hud`、`office3d:action`、`office3d:read-model`（仅放行白名单 `*.glb`，拦截路径穿越），状态变化自动通过 `office3d:state` 广播到已打开的 3D 窗口。
- `ui/office3d/preload.js`：最小 `contextBridge` 暴露 `window.office3dApi`（`getState`、`setEnabled`、`sendAction`、`readModel`、`onState`），兼容 `contextIsolation: true`、`sandbox: true`。
- `ui/office3d/index.js`：导出 `register`、`createOffice3dStore`、`openOffice3dWindow`（当 `enabled === false` 且未传 `force: true` 时拒绝建窗并返回 `{ ok: false, disabled: true }`）、`getOffice3dHtmlPath`、`getOffice3dPreloadPath` 及全部常量。

### 3. 3D 办公室 + 圆桌会议室前端视图（`ui/office3d/index.html`、`ui/office3d/office3d.css`、`ui/office3d/scene.js`）
- `ui/office3d/index.html`、`ui/office3d/office3d.css`：延续原型浅灰白工作室（`#f6f6f7`）与右侧状态栏（`#fbfbfc`），新增顶部圆桌阶段横幅、右侧渲染开关按钮以及关闭态轻量占位卡片；零外部 CDN 与字体请求。
- `ui/office3d/scene.js`：
  - 右侧 2×3 工位区（6 位成员各自专属工位 + 动态 Canvas 屏幕：写代码滚动屏、跑测试进度屏、复核 diff 屏、负责人总结屏、空闲熄屏）。
  - 左侧 3 功能格：咖啡吧（后格）+ **圆桌会议室**（中格：圆形会议桌 + 中央状态光环 + 6 席环绕圆椅 + 会议室实时阶段浮标）+ 休息沙发角（前格：沙发 + 懒人沙发）。
  - 优先通过 `office3dApi.readModel()` 加载 `gpt.glb`（规避 Electron `file://` fetch 限制），缺失时静默保留 Q 版占位角色并按真实状态做差异化动作。
  - 当 `state.enabled === false` 时立即 `cancelAnimationFrame` 停止渲染循环并展示关闭占位卡片。

### 4. 专项测试（`test/c5-office3d.js`）
- 新建 `test/c5-office3d.js`（首行 `require('./_isolate-env')`，含 `require.main` 直跑入口与计数输出），覆盖：本地 Three.js 与 GLB 完整性及零 CDN 校验、成员真实状态归一化与事件驱动、A2 圆桌事件流与状态复位、设置开关 `0o600` 持久化与窗口门禁、IPC 广播与模型白名单安全读取。

## 线 C 接入方式（`main.js` 一行接入）

```js
const office3d = require('./ui/office3d');
const office3dRuntime = office3d.register(ipcMain, {
  getTargets: () => [officeWin && !officeWin.isDestroyed() ? officeWin.webContents : null].filter(Boolean),
  onAction: (payload) => { /* 例如点击右侧待确认项跳转主窗口对应卡片 */ },
});
```

收到真实成员事件或 A2 圆桌事件时透传：

```js
// 成员状态变化（writing / testing / reviewing / idle / resting）
office3dRuntime.store.applyMemberEvent({ memberId: 'gemini', status: 'writing', taskText: '正在写模块' });

// A2 圆桌事件（roundtable:start / roundtable:phase / roundtable:speak / roundtable:end）
office3dRuntime.store.applyRoundtableEvent({
  type: 'roundtable:start',
  roundtableId: 'rt-1',
  topic: '方案分歧讨论',
  phase: 'blind_draft',
  participants: ['leader', 'gemini', 'claude'],
});
```

设置页开关直接复用同一 IPC 通道：
- 读取：`ipcRenderer.invoke('office3d:get-state')` → `res.state.enabled`
- 切换：`ipcRenderer.invoke('office3d:set-enabled', { enabled: false })`

## 测试结果
- 运行环境：Node `v24.22.1`（线 D 沙箱不启动 Electron GUI 与全量 `npm test`，仅运行语法检查与 C5 专项单测）。
- 语法检查：
  - `node --check ui/office3d/state.js ui/office3d/preload.js ui/office3d/index.js test/c5-office3d.js` → 退出码 `0`
  - `node --input-type=module --check` 校验 `ui/office3d/scene.js` 及 `ui/office3d/vendor/*.js` → 全部通过（退出码 `0`）
- 专项单测：`node test/c5-office3d.js` → **`5 passed, 0 failed`**。

## 遗留
1. `main.js` 接线、设置页开关 UI 联动与 A2 圆桌真实事件转发留给线 C / 线 A 交付后接通（接口契约见上文）。
2. 目前仅 `leader`（`gpt.glb`）配有 GLB 模型，其余 5 位成员使用原型 Q 版占位模型；后续把 `gemini.glb` / `claude.glb` / `deepseek.glb` / `kimi.glb` / `zhipu.glb` 放入 `ui/office3d/models/` 即可自动替换，无需改代码。
3. Electron 窗口内 WebGL 实机渲染需在宿主桌面环境下启动 App 目检。
