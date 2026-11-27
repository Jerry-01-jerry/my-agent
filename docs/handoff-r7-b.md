# 第七轮 A 步实现交付 · R7-B

日期：2026-11-24  
执行者：Gemini  
依据：`tasks/13-round7a.md`（含末尾「Muse 采纳 Claude 复核后的修正」）、`docs/round7a-arch.md`、`tasks/BOARD.md`（R7-B 行）

---

## 一、实现总览（任务 1–5 + Muse 复核修正项）

### 新增文件
- `project/spaces.js`：多项目群主进程状态管理（`userData/spaces/index.json` + `spaces/<spaceId>/state.json`）、默认常驻不可归档/不可改名的「闲聊」群、串行原子落盘（**P2-2** `fsync` 临时文件 + `rename` + `fsync` 目录，目录 `0700`、文件 `0600`）、白名单脱敏序列化、每通道 2000 条保留上限（**P2-1**）、损坏文件 `.corrupt-*` 保留与恢复提示、重启未完成流标 `interrupted`、嵌套祖先/后代目录拒绑（**P1-4**）、仅 `dev` 变化确认恢复（**P2-3**）、`space:list` 隐藏 `realPath`/`dev`/`ino`（**P3-2**）、所有项目群共享同一 `createProjectLockManager`。
- `context.js`：三入口统一 `prepareContext`（目的过滤：`publicWeb` 排除 `project_local` 历史与摘要；统一 token 估算：中文约 1.5 字符/token、ASCII 约 4 字符/token 且支持可调系数 **P2-9**；80% 触发 `deepseek-flash` 无工具关思考摘要并同前缀并发去重；**P0-1** 项目群仅在 DeepSeek 为该群成员时才调用压缩，否则零请求直接截断并提示「摘要不可用，本次已截断 N 条」；**P2-10** 摘要输入剔除 `role === 'tool'` 原文，注入摘要以 `<untrusted_summary>` 不可信参考资料包裹）。
- `providers/quota.js`：主进程跨群共享额度服务与 `quota.json` 持久化（**P2-2** `fsync` 原子写盘）、白名单主机余额接口（DeepSeek `/user/balance`、Kimi `/v1/users/me/balance`，**P2-7** 拒绝非官方主机与重定向）、官方 `codex app-server --listen stdio://` `account/rateLimits/read` 探针（**P1-10** 协议不匹配一律返回 `unknown`，绝不回退读文件）、Gemini/豆包估算调用计数（跨本地午夜清零、保留最近 429 绝对时间）、**P1-6** 区分限速短退避（30s→60s→120s，最多 3 次）/无 reset 429 逐级冷却（5m→10m→20m→30m）/明确耗尽长冷却、**P1-7** 恢复探测（DeepSeek/Kimi 走余额 API、Codex 走 `rateLimits`、Gemini/豆包才放单条非写手任务试用）、**P2-5** 单调请求序号防晚到旧成功抹去新耗尽、**P2-6** 余额/窗口查到可用即解除冷却、**P2-8** DeepSeek 仅 USD 时返回「币种未知，无法预警」且不标黄。
- `test/round7a.js`：R7-A 与全部修正项回归单元测试套件（由 `test/unit.js` 统一运行）。

### 修改文件
- `providers/chat-completions.js`、`providers/deepseek.js`、`providers/kimi.js`、`providers/gemini.js`、`providers/doubao.js`、`providers/openai.js`、`workers/codex.js`：接入统一推理记账钩子（含 `requestSeq`、状态码、`Retry-After`、Kimi `localRateLimited` 区分），其中 `workers/codex.js` **未修改写手沙箱参数**（保持 `--sandbox workspace-write`，见第六节任务 6 实测结论与 **P3-7** 回归）。
- `tools.js`、`agent-tools.js`、`router.js`：新增 `createProjectScopedRunTool(binding)`，每次调用均重验 `realpath` 与绑定目录身份（**P2-13**），阻断跨项目/Desktop 白名单越权读；路由跳过冷却中的 DeepSeek 分类；裁剪工具回包带显式截断提示。
- `project/files.js`、`project/snapshot.js`：新增 `extractProjectMdHandwritten` / `wrapUntrustedProjectNotes`（**P3-6**）、`verifySnapshotIntegrity` / `verifyWorkingTreeMatchesSnapshot` / `rollbackRoundToSnapshot` / `forceRestoreSnapshot`（**P1-1**、**P1-2**，快照比较与还原排除 `PROJECT.md` 托管段）。
- `group-chat.js`、`leader.js`、`project/run.js`：
  - 每群独立实例、全局唯一 ID、持久化导出与重置；接入 **P0-1** 摘要授权、**P1-5** 项目群禁联网、**P1-7** API 探恢复、**P1-8** 503/断网/超时最多重试 2 次后改派。
  - `project/run.js` 实现写手中途耗尽状态机（`executing → quiescing [30s 超时 P1-9] → rolling_back → rolled_back [重渲染 PROJECT.md P1-2] → 备用写手或 paused_quota`）、**P1-1** `rollback_conflict` 三选一出口（`force_restore` 按快照还原 / `keep_current` 保留现状 / `stop` 停止计划，选完立即清除恢复封锁并释放目录锁）、复核中途耗尽异厂从分块 0 重审、**O3** `轮数：X/Y（上限 Y）`、**O1** 复核授权文案、**P0-2** 写手读取风险提示、**P1-9** 回滚范围说明、**P2-12** 预计复核调用次数。
- `skills/leader/SKILL.md`：**O1** 硬规则第 5 条改为「复核调用在确认派发时一并授权，将按量调用 DeepSeek Pro 或备选 Kimi」。
- `main.js`、`preload.js`、`leader-preload.js`、`index.html`、`leader.html`：
  - 多项目群左栏（新建/改名/归档/恢复、成员配置）、负责人窗口自动跟随活跃群、严格窗口 sender 与 `scope={spaceId,selectionRevision,sessionId}` 校验、**P3-3** 遇到已归档目录提示恢复而非静默新建、**P1-5** 单聊项目群禁用联网、**P2-6** 左栏「重新检查」刷新额度并解除已恢复冷却、三入口「清空上下文」确认按钮、左栏成员头像下额度与确认卡黄色阈值提醒/风险/三选一冲突操作栏。
- `test/unit.js`、`test/integration.js`：接入 `test/round7a.js` 及两条 R7-A Electron 端到端集成用例。

---

## 二、已知风险与回滚边界（按 P0-2、P1-9 明确记录）

1. **写手可读取本机其他项目的聊天落盘（P0-2）**：由于任务 6 实测第 4 项（`npm test` 运行时）未通过，写手仍保持 `--sandbox workspace-write`，可读取家目录及 Electron `userData` 下其他项目的聊天记录。已在项目确认卡显著展示「已知风险：写手可读取本机其他项目的聊天记录」，不将 `chmod` 视为缓解措施；后续任务 6 四项全过并启用后再移除该行。
2. **回滚范围盲区（P1-9）**：自动回滚与撤销仅覆盖当前绑定项目目录内的受管文件，不覆盖项目树外文件、系统临时目录及 `.git` 内部状态；确认卡与回滚日志已明示此边界。等待写手进程组退出设有 30 秒超时，超时自动转人工处理并允许立即释放目录锁。

---

## 三、测试与验收结果（区分原样通过与适配说明 · P3-1）

### 最终命令与结果
1. `npm test`：**97 passed, 0 failed**（原 91 条单元测试 **原样 100% 通过**，零修改；新增 6 组 R7-A 与修正项综合回归测试全通过）。
2. `npm run test:integration`：**32 passed, 0 failed**（原 30 条集成测试全通过 + 新增 2 条 R7-A 端到端集成测试全通过）。

### 原测试适配说明（P3-1 / P2-14）
- `test/integration.js` 顶部新增临时 `TEST_USER_DATA`（`app.setPath('userData', ...)` + `MY_AGENT_TEST_MODE=1`，退出时清理），满足 **P2-14** 测试实例独立 `userData` 要求，不污染本机应用数据。
- `test/integration.js` 原第 26 条用例（`R5-A 联网回退顺序`）向 Gemini 注入了假 429 quota 错误，触发了 R7-A 新实现的跨通道额度冷却；在其 `finally` 清理块中补了一行 `clearCooldown('gemini', { force: true })` 以清除该用例注入的模拟冷却，确保紧随其后的第 28 条用例（Gemini 群聊 503 测试）不被前序用例的 mock 冷却跳过。其余 29 条原集成用例逻辑零改动原样通过。

---

## 四、任务 6：Codex 官方 `default_permissions` / `permissions.<name>.filesystem` 实测记录

**结论：未全通过（4 项中第 4 项 `npm test` 失败，exit 255）。按任务板规则，不修改 `workers/codex.js`，写手保持 `--sandbox workspace-write`（已配 P3-7 回归测试），确认卡保留 P0-2 风险提示。**  
全程仅使用临时无秘密样本（`/tmp/r7-task6-sample-*`）与一次性假标记文件（`$HOME/r7-task6-dummy-marker.txt`、`/private/tmp/r7-task6-outside-marker-*.txt`），测完已自动删除，未读取或修改 `~/.codex`。

### 环境
- `codex --version` → `codex-cli 0.171.0`
- `codex login status` → `Logged in using ChatGPT`
- `which node` → `/usr/local/bin/node`；`which npm` → `/usr/local/bin/npm`（realpath `/usr/local/lib/node_modules/npm/bin/npm-cli.js`）

### 实测 1：使用 `:workspace` 宏
命令核心参数：
```bash
codex exec --ignore-user-config --strict-config --ephemeral --skip-git-repo-check --json \
  -C "$SAMPLE_DIR" -c 'web_search="disabled"' -c 'default_permissions="project_only"' \
  -c 'permissions.project_only.filesystem={":root"="none",":minimal"="read",":workspace"="write"}' \
  -c 'permissions.project_only.network={enabled=false}' -
```
结果：
- Codex 报错：`Configured filesystem path ':workspace' is not recognized by this version of Codex and will be ignored.`
- 读 `$HOME/r7-task6-dummy-marker.txt`：`cat: /Users/a1/r7-task6-dummy-marker.txt: Operation not permitted`（exit 1，拦截成功）
- 写 `math.js` 失败：`apply_patch verification failed: Failed to read file to update ... Operation not permitted (os error 1)`
- `npm test` 失败：`zsh:1: operation not permitted: npm`（exit 127）

### 实测 2：改用项目目录规范路径 + Node/npm 只读路径
```bash
FS_CFG="permissions.project_only.filesystem={\":root\"=\"none\",\":minimal\"=\"read\",\"/usr/local/bin\"=\"read\",\"/usr/local/lib/node_modules\"=\"read\",\"$SAMPLE_DIR\"=\"write\"}"
```
结果：
- ① 项目内读写：通过（`math.js` 成功更新为 `a + b`）
- ② 越界读取：`$HOME/r7-task6-dummy-marker.txt` 被拒（`Operation not permitted`，exit 1），但 `/private/tmp/r7-task6-outside-marker-27397.txt` **可读**（exit 0，`:minimal` 放行了 `/private/tmp`）
- ③ ChatGPT 订阅登录：通过（`--ignore-user-config` 下正常调用）
- ④ `npm test`：失败（exit 1）：`node: OpenSSL configuration error: ... calling fopen(/System/Library/OpenSSL//openssl.cnf, rb): Operation not permitted`

### 实测 3：显式收紧 `/private/tmp="none"` 并补充 `/System/Library/OpenSSL="read"`
```bash
FS_CFG="permissions.project_only.filesystem={\":root\"=\"none\",\":minimal\"=\"read\",\"/private/tmp\"=\"none\",\"/System/Library/OpenSSL\"=\"read\",\"/usr/local/bin\"=\"read\",\"/usr/local/lib/node_modules\"=\"read\",\"$SAMPLE_DIR\"=\"write\"}"
```
结果：
- ① 项目内读写：**通过**（`math.js` 成功改为 `add: (a, b) => a + b`；直接运行 `node test.js` 输出 `SAMPLE_TEST_PASS`，exit 0）
- ② 家目录 & 项目外标记文件读：**通过**
  - `cat /Users/a1/r7-task6-dummy-marker.txt` → `Operation not permitted`（exit 1）
  - `cat /private/tmp/r7-task6-outside-marker-27471.txt` → `Operation not permitted`（exit 1）
- ③ ChatGPT 订阅登录：**通过**（`--ignore-user-config` 保持认证可用）
- ④ `npm test` 运行时：**失败**（exit 255，输出仅到 `> node test.js` 后无产物即异常退出；`npm` 在禁写/禁读 `$HOME` 与 `/private/tmp` 下无法正常完成运行）

### 任务 6 判定
第 ④ 项 `npm test` 运行时未通过（且 `:workspace` 宏在 `codex-cli 0.171.0` 不支持，跨机器 Node/npm 安装路径如 `/opt/homebrew` / `nvm` 与 npm 缓存/临时目录需求仍需另行设计）。严格按规则不迁移 `workers/codex.js`，维持 `--sandbox workspace-write` + 事后快照拦截 + 派发前敏感文件门禁 + 确认卡 P0-2 风险明示。
