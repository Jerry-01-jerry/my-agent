# 比试交付：修「正在分给 X…」状态行回复后不消失

## 问题原因

渲染进程 `index.html` 里，主进程在选完 provider 后会推一条 `routing` 状态事件，
`onStatus` 回调据此调用 `addStep('正在分给 ' + label(status.provider) + '…')` 在对话里插一行提示。

`addStep` 只负责创建 `.step` 节点并插入 DOM，没有保存这个节点的引用；
而 `ask()` 在请求结束（`finally` 块）里只清理了 `pendingEl`、`activeRequestId` 等状态，
从没有处理这条「正在分给 X…」节点。

于是这条状态行在回答完成后一直留着，用户看到的是「正在分给 X…」还挂在上面，
像还在分派一样。问题纯粹在前端显示层，主进程 / 路由 / 模型调用逻辑没有变化。

## 改了什么

只改 `bakeoff/deepseek/index.html`，共 4 处、全部是前端显示逻辑：

1. 新增一个状态变量 `routingStepEl`，用于记住「正在分给 X…」这个节点的引用。
2. `addStep()` 补 `return div;`，让调用方能拿到刚创建的那一行节点。
3. `onStatus` 里 `routing` 分支改成 `routingStepEl = addStep(...)`，保存引用。
4. `ask()` 的 `finally` 块里，在清状态之前把这个节点文案从
   `正在分给 X…` 改成 `已分给 X`，然后置空引用。

选择「改成『已分给 X』」而不是「直接删掉」的理由：删掉会让「这一轮分给了谁」的信息
在带工具调用/回退的复杂回复里丢失；而改文案只动这一行的文字，别的提示行
（回退、notice、工具步骤）以及下面的 `reply-meta`（「X 回复 · 总调度分给 X」）都不受影响。

## 怎么验证

- 语法：把 `<script>` 块抽出来跑 `node --check`，无语法错误。
- 行为（手动复现路径）：
  1. 启动 `npm start`，在自动模式下发一条消息。
  2. 回答出来前会先看到一行「正在分给 X…」。
  3. 回答完整出来后，这行应变成「已分给 X」，不再显示「正在」。
  4. 换手动选某个 provider、以及触发回退（如选一个没配 key 的 GPT）再发，
     同样在结束后该行变成「已分给 X」，回退和报错提示行不受影响。
- 回归：本改动不碰 `main.js` / `router.js` / `providers/` / `preload.js`，
  不影响 `window.api.chat` 的返回值和状态事件 payload，现有单测与集成测试不受影响。
