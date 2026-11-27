# Kimi 第二轮交付（D 行）

## 改动文件

- `index.html`
  - 渲染 `agent-status` 的 `notice`，直接显示 `status.reason`，覆盖“本次未联网，无法核实实时信息。”。
  - `providerAvailable` 改用 `availability`：`ready / unknown` 可选择，仅 `unavailable` 置灰。
  - 黄条、输入框和发送按钮改用整体 provider 可用状态，不再只检查 `hasKey`。
  - GPT（`authKind: cli`）不可用时提示在终端运行 `codex login`；`CLI_NOT_FOUND` 额外提示先安装 Codex CLI，不引用 `keyEnv`。
  - 增加 `CLI_NOT_FOUND / CLI_FAILED / TOOLS_UNSUPPORTED` 的回退标签和错误文案。
  - 清理 `showError` 中主进程已不再返回的 `HTTP 401 / HTTP 402 / HTTP 429` 分支，并区分 API key 与 Codex CLI 的 `AUTH` 提示。

## 验证

- 内联 JavaScript 语法检查：通过。
- `npm test`：**26 passed, 0 failed**。
- `npm run test:integration`：**11 passed, 0 failed**。
- 未读取或修改 `.env`，未读取任何登录凭证文件。
