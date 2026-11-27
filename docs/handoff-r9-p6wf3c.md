# R9-P6WF3c 交付：defaultIsProcessAlive 小修（R3-P2-1 + R3-P3-1）

## 起因
`docs/review-r9-l6ar3.md` 的两条发现：
- **R3-P2-1**：`defaultIsProcessAlive` 在 `ps` 没跑起来（被拒 / 不存在 / 2 秒超时，`status === null`）时判死，与注释「保守判活」方向相反；且函数未导出，生产默认实现零测试。
- **R3-P3-1**：`ps -o lstart=` 输出随 locale 变化，未固定 `LC_ALL`。

## 改了什么
- `workers/qoder-writer.js`
  - 根因：`r.status !== 0 && !raw` 把 spawn 失败 / 超时（status 为 null、stdout 空）也当成「查不到进程」。
  - 修法：`defaultIsProcessAlive({ pid, startedAt, spawn = spawnSync })` 支持注入 spawn；`r.error` 或 `r.status === null`（及无返回）一律判活；只有 status 为非 0 整数且输出为空才判死；spawn 加 `env: { ...process.env, LC_ALL: 'C' }`；`defaultIsProcessAlive` 加入 `module.exports`。
- `test/r9-session-qoder.js`
  - 新增回归 `R9P6WF3-1`：用注入的假 spawn 覆盖 活进程判活（并断言 `LC_ALL=C`）、不存在 pid（ESRCH）判死、ps 查不到（status 1、空输出）判死、spawn 报错判活、超时（status null）判活。

## 验证（先红后绿）
- 先写测试、改代码前：`node test/r9-session-qoder.js` → **16 passed, 1 failed**（`defaultIsProcessAlive 必须导出`）。
- 改代码后：`node test/r9-session-qoder.js` → **17 passed, 0 failed**。
- `npm test`：**395 passed, 0 failed**（基线 394 + 新增 1）。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**42 passed, 0 failed, 7 skipped**（与基线一致）。
- 真实模型调用 0 次；未改 run.js、main.js、launcher.js、.sb、acp.js、session-store.js、test/unit.js；其余 P2/P3 未动。

## 其他
- 实际模型：Claude Sonnet 5.5（经 Antigravity，新开对话）。
- 用时：约 2 分钟（01:49 – 01:52）。
- 注：测试用 pid 1 走到 ps 分支（非 root 下 `kill(0)` 返回 EPERM；root 下成功，同样进入 ps 分支）。
