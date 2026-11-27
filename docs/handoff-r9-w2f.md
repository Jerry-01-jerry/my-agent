## 起因

R9-P2 检查证据与投影的脱敏行为时，发现发布闸门的 `redactText` 对每类凭证只替换首个匹配。新增的 `R9GATE-24` 在修复前复现了问题，同段文本中第二个 `sk-` 和第二个 `ghp_` 合成令牌仍出现在输出里。

## 改了什么

- `project/candidate-gate.js` 使用非全局特征正则直接调用 `replace`，因此漏掉后续匹配。替换时为每条特征创建 `new RegExp(sig.re.source, 'g')`，同时保留共享正则的原定义，避免 `.test()` 受 `lastIndex` 影响。
- `test/r9-gate.js` 新增 `R9GATE-24`「同段两个 sk- 和两个 ghp_ 合成令牌全部脱敏」和 `R9GATE-25`「连续对同一输入调用 redactText 两次结果一致」。

## 验证

- 修复前，`R9GATE-24` 失败，`R9GATE-25` 通过。修复后两条均通过。
- `npm test` 通过 325 条，失败 0 条。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 通过 42 条，失败 0 条，按默认设置跳过 7 条。

默认执行沙盒拦截了本地监听，Electron 启动时也退出。两套全量测试在隔离副本中重跑通过，使用与工作区一致的修改文件。单测副本放在临时家目录的 `Desktop/my-agent` 下，以匹配已有路径夹具。工作区的 `.env` 未复制、读取或修改。
