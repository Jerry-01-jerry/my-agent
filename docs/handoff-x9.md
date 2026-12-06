# Handoff: X9 项目经理随便选

## 宿主验证与截图命令

```bash
cd ~/Desktop/my-agent && node test/x9-leader-picker.js && npx electron scripts/capture-x9.js
```

> 截图产物：`docs/x9-assets/leader-picker.png`、`docs/x9-assets/settings-default-leader.png`。

## 起因

老板真机反馈「项目经理一直都是 GPT 我根本选不了」。查代码发现三处根因：
1. `index.html` 的 `#space-leader-select` 写死了 3 个静态 `<option>`（`auto`、`openai`、`deepseek`），缺少 Kimi、豆包、智谱、千问、Gemini 以及自定义服务；且后端 `project/spaces.js` 和 `leader.js` 校验拦截了 `zhipu`、`qwen` 与自定义 providerId。
2. 前后端 `auto` 默认顺序均写死优先外部软件 GPT Codex CLI（`openai`），即使只配置了 DeepSeek/Kimi 也会先显示/尝试 GPT。
3. 切换入口藏在主群右上角 `…` 弹层里，设置页的 `#sel-default-leader` 也是静态写死选项。

## 改了什么

1. **动态项目经理列表与后端全成员放行**：
   - `providers/index.js`：`availabilityOf` 与 `projectAvailabilityOf` 补充支持智谱（`zhipu`）与自定义 OpenAI 兼容服务（`customOpenAICompatProviders`）。
   - `project/spaces.js`：`normalizeLeaderBinding` 与 `setSpaceLeader` 通过 `isValidLeaderProvider` 放行全部已配 API 成员与自定义服务；`activeRun` 排期不再硬编码 `'openai'`。
   - `leader.js` / `project/run.js` / `main.js`：放行智谱、千问及自定义服务作为项目经理；`lookupProjectLeader` 与 `resolveEffectiveProjectLeader` 接入 `getApiWriterProvider` 与设置页全局默认 `defaultLeader`。
2. **默认顺序改为「DeepSeek → Kimi → 其他已配 API」，外部软件放最后**：
   - `leader.js`（`getLeaderProviderStatus` / `resolveLeaderRuntime`）与 `project/run.js`（`invokeProjectLeader`）：`auto` 默认按 `DeepSeek → Kimi → 豆包 → 智谱 → 千问 → Gemini → 自定义服务` 解析，全部未配时才退回外部软件 `GPT Codex CLI`。
   - `index.html`（`buildLeaderPickerOptions` / `rebuildSpaceLeaderSelect`）与 `ui/leader-inline.js`（`resolveLeaderProviderId`）：动态按同一顺序生成下拉项，未配 key 的成员置灰并标注 `（未配 key）`，`GPT Codex CLI（外部软件）` 放最后；主群项目经理头像与名字严格同步实际生效成员。
3. **顺手切换入口**：
   - `ui/leader-inline.js` + `ui/shell.js`（`openLeaderPickerPopover`）：在主群点击项目经理的头像或名字直接弹出切换菜单，与 `…` 弹层共用同一动态列表并同步禁用状态。
   - `ui/settings/index.html` + `ui/settings/settings.js`（`renderDefaultLeaderSelect`）：设置页「协作 → 默认项目经理」动态渲染全部内置与自定义服务，未配 key 置灰，设置后对所有新项目生效。

## 测试结果

- `node --check` 覆盖全部 8 个修改文件：全部通过。
- `node test/x9-leader-picker.js`：**5 passed, 0 failed**（覆盖：仅配 DeepSeek+Kimi 时默认 DeepSeek → 切 Kimi 后下次由 Kimi 回复；API 在前/Codex CLI 标「外部软件」在后；全局默认 `defaultLeader`；智谱/千问/自定义 `minimax` 切换；前端动态选择器与点击弹层检查）。
- 宿主机可运行上方命令完成 Electron 实机截图验收（沙盒环境无 GUI，未在沙盒运行 Electron）。
