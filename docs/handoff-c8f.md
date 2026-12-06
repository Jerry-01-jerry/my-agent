# C8F 交付文档：弹性滚动惯性识别与快速回弹修复

## 起因

2026-12-04 19:06 老板真机试用反馈：「上下滑的手感回弹非常慢」。
排查 `ui/rubber-scroll.js` 并在真实 Electron 窗口重放 Mac 触控板手势（主动拖动后松手触发约 720ms 衰减惯性 `wheel` 流）确认根因：
1. 原实现未区分「手指仍在主动拖动」与「松手后的触控板惯性」，只要边界上还有 `wheel` 事件到达就不停累加 `rawPull` 并重置 95ms `snapTimer`；
2. 结果松手后惯性继续把列表往外拉（`24.49px → 38.12px`），等整段惯性结束再加 95ms 延迟 + 300ms 回弹，实测「松手到完全弹回」耗时高达 **1,102 ms**；
3. 中段快甩以惯性撞到顶/底时同样把整段惯性吃满，产生 **18.05 px** 过冲并在 **923 ms** 后才归位。

---

## 改了什么（按文件逐条：根因 → 修法 → 回归测试）

### 1. `ui/rubber-scroll.js`
- **根因**：边界 `wheel` 处理未跟踪手势衰减序列，Mac 触控板松手后的持续惯性事件反复延长拉伸并不断重置回弹计时器；最大拉伸 46px、回弹 300ms 也偏软偏慢。
- **修法**：
  1. 新增 `classifyWheelMomentum(st, dy, ts)`：全程（含中段正常滚动）跟踪相邻 `wheel` 的 `dt`、方向与 `|deltaY|`，连续 2 帧单调衰减（`absDy < lastAbsDelta * 0.985` 且 `dt <= 60ms`）即判定松手进入惯性（`inMomentum = true`），方向反转立即结束旧拉伸，仅在间隔 > 140ms 或显著加速（用户重新放上手指滑）时退出惯性。
  2. 边界拖动松手进入惯性后不再累加拉伸，立即触发回弹；剩余惯性尾流全部忽略不重置回弹。
  3. 中段快甩以惯性撞到顶/底时，通过 `computeMomentumOvershoot()` 只给一次轻量过冲（严格 **≤ 12px**，持续 45ms），随即立刻回弹。
  4. 参数对照 macOS 原生「设置」与访达列表调优：`MAX_PULL_PX = 36`（30–40px）、`STIFFNESS = 115`、`SNAP_BACK_MS = 220`（200–250ms）、无惯性停指兜底 `SNAP_BACK_DELAY_MS = 50`。
  5. 所有复用 `ui/rubber-scroll.js` 的滚动容器（主窗口 `#log` / `#group-log` / `#leader-log` / `#v32-project-tree` / `#member-collab-panel` / `#v32-popover` / `.v32-plan-details` / `.c4-role-card`、设置浮层 `#main` / `#nav`、HUD `#panel`）一并生效。
- **回归测试**：`test/c8f-rubber-scroll.js`（`C8F-U1`–`U4`、`C8F-E1`–`E2`）、`test/c8-fixes.js`。

---

## 真窗口实测对比（松手到完全弹回，目标 ≤ 400 ms）

在 1280×800 真实 Electron 主窗口 `#log` 上用同一套 Mac 触控板手势（8 帧主动拖动 + 45 帧 / 720ms 衰减惯性流，以及中段快甩惯性撞顶）测量改前改后：

| 指标 | 改前 | 改后 | 目标 |
|---|---:|---:|---:|
| 场景 A：松手到完全弹回耗时（`releaseToRestMs`） | 1,102 ms | **265 ms** | ≤ 400 ms |
| 场景 A：松手后惯性额外拉伸（释放 → 峰值） | 24.49 → 38.12 px (+13.63 px) | **20.34 → 22.00 px (+1.66 px)** | 惯性不再外拉 |
| 场景 B：中段快甩惯性撞顶最大过冲（`maxOvershootPx`） | 18.05 px | **6.25 px** | ≤ 12 px |
| 场景 B：惯性撞顶到完全回位耗时（`overshootReturnMs`） | 923 ms | **303 ms** | ≤ 400 ms |

---

## 测试验证结果（全部串行执行）

- `node test/c8f-rubber-scroll.js`：**4 passed, 0 failed**
- `npx electron test/c8f-rubber-scroll.js`：**6 passed, 0 failed**
- `npx electron test/c8-fixes.js`：**9 passed, 0 failed**
- `npx electron test/c9-interact.js`：**8 passed, 0 failed**
- `npm test`：**946 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**
