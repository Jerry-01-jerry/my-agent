# R7-C 复核交付（Qoder）

- 谁：Qoder（Qwen4-Max，高）
- 任务：复核 R7-B（第七轮 A 步：多群聊/一项目一群 + 上下文清理 + 额度耗尽换人 + 额度面板）。先复现再修，每个 bug 配一条回归测试。
- 依赖：R7-B 完成（Muse 11-24 12:20 验收）。
- 改动范围：仅 R7-B 改过的文件。本次实际改动 4 个文件：
  - `project/run.js`（R1）
  - `providers/quota.js`（Q6）
  - `project/spaces.js`（S12、S3）
  - `test/round7a.js`（4 条回归）
- 安全线遵守：未读/写 `.env`，未读任何凭证文件（`~/.codex`、`~/.kimi-code`、`~/.ssh` 等），未 `codex logout`，未用 `--yolo/bypass/dangerously`，未加 `DEEPSEEK_MODEL`。复现脚本只用合成假 key/假目录。

## 一、测试结果

- `npm test`：**101 passed, 0 failed**（含本次新增 4 条 R7-C 回归）。
- `npm run test:integration`：**32 passed, 0 failed**。

新增回归（`test/round7a.js`，对应 4 个 bug，先复现后修）：
- `R7-C R1：复核成功清冷却只按请求序号，较新耗尽不被抹掉`
- `R7-C Q6：短退避第 4 次连续 429 升级到 5 分钟阶梯`
- `R7-C S12：串行写盘失败被吞掉，不产生 unhandledRejection`
- `R7-C S3：已存在非归档绑定重选时仍校验嵌套目录`

## 二、发现并修复的 bug（先复现再修）

### R1 — 复核成功后无序号手动清冷却，抹掉复核期间记录的较新耗尽（P2-5 绕过）
- 位置：`project/run.js` `runIndependentReview`，原 633–635 行。
- 现象：复核通过后执行 `quotaService.clearCooldown(cand.id, { channel: cand.id })`，不带 `requestSeq`/`startedAt`。`clearCooldown`（`providers/quota.js:811`）在 `ref.seq === null` 时退回时间戳比较，`prev.observedAt <= now` 即放行，于是把复核进行期间另一路径记录的、序号更大的耗尽也一并清掉。
- 复现：fake `kimi.projectChat` 内先 `recordInferenceStart`（本请求，小序号）→ 再 `recordInferenceStart` + `recordInferenceOutcome(QUOTA/402)`（较新耗尽，大序号）→ 本请求 `recordInferenceOutcome(ok)`。钩子按序号正确地不清冷却，但随后手动 `clearCooldown` 把它抹掉，`isOnCooldown('kimi')` 变 false。
- 修复：删除该手动清冷却块。成功清冷却本就由推理钩子 `recordInferenceOutcome`（`providers/quota.js:881`，带请求发出时的单调序号）处理；复核请求经 `callProjectTextProvider → projectChat → chatCompletions`，`notifyInferenceStart/End` 必触发，删除安全。
- 回归断言：复核 `ok:true`、`reviewerProviderId:'kimi'`，且 `isOnCooldown('kimi') === true`。

### Q6 — 短退避封顶 3 次后永远停在 120 秒，不升级（P1-6 上限失效）
- 位置：`providers/quota.js` `recordInferenceOutcome` 429 分支（约 939–962 行）。
- 现象：`isShortRateLimit` 只看 `retryAfter<=120s` 或 RPM 提示，不看已退避次数；`attempt = Math.min(3, prevAttempts+1)` 封顶后，第 4 次连续短 429 仍判为短退避、`attempt` 恒为 3、冷却恒 120 秒，永不落入 5m→10m→20m→30m 阶梯，等于无上限循环。
- 复现：连续 4 次 `RATE_LIMIT/429/detail:'RPM exceeded'/retryAfterMs:10000`，每次把时钟推过 `retryAt`。第 4 次 `retryAt-now` 仍为 120000。
- 修复：先算 `prevShortAttempts`，并用 `prevShortAttempts < SHORT_BACKOFF_MAX_ATTEMPTS` 门控 `isShortRateLimit`。第 4 次（prev=3）落入下方逐级阶梯：`prev.escalationStep=-1 → nextStep=0 → 5 分钟`，`markExhausted` 默认 `isShortBackoff:false`、`rateLimitAttempts:0`，干净转入阶梯。
- 回归断言：第 1/2/3 次分别 30s/60s/120s，第 4 次 `retryAt-now === ESCALATING_429_STEPS_MS[0]`（5 分钟）。

### S12 — 串行原子写盘失败触发 unhandledRejection（可崩主进程）
- 位置：`project/spaces.js` `createSerializedWriter.enqueue`（70–96 行）。
- 现象：`task.finally(...)` 派生 promise 未吞拒绝；返回的 `task` 在 fire-and-forget 调用方（`scheduleSpacePersist`/`scheduleIndexCommit`，见 803/847/1193/1195 行）被忽略。`writeJsonAtomicSync` 抛错时产生未处理拒绝。
- 复现：把某群 `state.json` 占为目录 → `renameSync` 必失败（EISDIR）→ fire-and-forget `scheduleSpacePersist` + `flushAll` → 捕获到 unhandledRejection。
- 修复：`const guarded = task.catch(()=>{})`；`tails`/`pendingWrites`/`finally` 全挂在 `guarded` 上，返回 `guarded`（永不拒绝）。与既有 `flush()` 吞拒绝的设计一致；写盘失败由下次写入重试兜底，不向上传播。
- 回归断言：挂 `process.on('unhandledRejection')`，sabotage 后 fire-and-forget + `flushAll` + 等 30ms，`rejections.length === 0`。

### S3 — 已存在非归档绑定重选时跳过嵌套校验（P1-4 绕过）
- 位置：`project/spaces.js` `createSpace` 已存在分支（912–965 行）。
- 现象：嵌套检查只在 `if (existing.archived)` 内。目录在磁盘上被移进另一群目录后重选（同文件系统 rename，dev/ino 不变 → `findSpaceByFolderIdentity` 命中已存在非归档绑定），直接刷新 `binding.realPath` 为嵌套路径而不校验，允许嵌套绑定。
- 复现：建 X=`proj-x`、Y=`proj-y`（兄弟，均 ok）→ `fs.renameSync(dirY, dirX/proj-y)` → `createSpace({rawDir: dirX/proj-y})` 命中 Y 已存在绑定，修复前返回 `ok:true`。
- 修复：把 `findNestedActiveSpace(v.realPath, existing.spaceId)` 检查提到 `if (existing)` 顶部，覆盖归档与非归档两种重选；命中返回 `NESTED_PROJECT_DIR`。删除原归档分支内的重复检查。
- 回归断言：移动后重选 `ok:false`、`error:'NESTED_PROJECT_DIR'`。

## 三、9 项复核结论

- ① 项目间隔离：通过。A/B 唯一标记切群零串入（既有 R7-A 隔离用例）；嵌套拒绑新建/归档恢复/重选三路径现全覆盖（S3 修后）；`space:list` 不返回 `realPath/dev/ino`（`toPublicSpace` + 既有断言）。
- ② 压缩与禁联网：通过。无 DeepSeek 成员项目群压缩请求为 0（P0-1）；摘要剥 tool 原文 + `<untrusted_summary>` 包裹（P2-10）；`publicWeb` 过滤项目内容；项目群三入口禁联网（P1-5，既有集成用例）。
- ③ 耗尽判定：通过（修 R1、Q6 后）。503/OVERLOADED/网络/鉴权/取消/Kimi 本地滑窗均不标耗尽；短退避 3 次封顶后升级、逐级 429 有 30 分钟上限、无循环；单调序号防旧成功解冷却（P2-5，R1 修后复核路径不再绕过）；重启冷却保留（既有断言）。
- ④ 写手耗尽状态机：通过。`executing→quiescing(30s)→rolling_back→rolled_back→备用写手/paused_quota`；进程组退出前不还原；30s 超时转人工不启第二写手；轮前未提交改动不被覆盖；`rollback_conflict` 三选一后立即释锁；PROJECT.md 托管段排除与重渲染（既有 R7-A 回滚用例逐项断言）。
- ⑤ 复核换人：通过。异厂从分块 0 完整重审、零写手同厂调用、保留总调用数（既有断言 `totalSpentCalls=4`、Kimi 2 块、无 openai）。
- ⑥ 额度面板：通过。余额请求仅主进程、仅白名单主机（`api.deepseek.com`/`api.moonshot.cn`）、`redirect:'error'`；假 key 不进 renderer/事件/磁盘/日志/子进程 env（既有零泄漏断言）；产品代码无 `~/.codex` 路径（P1-10 静态断言）。
- ⑦ 新 IPC sender + scope：通过。`validateScope` 校验 spaceId/selectionRevision/sessionId，过期 scope 拒绝（既有集成用例）；`resolveAction` 防重放（`act.resolved` + runId/round/requestId/revision）。观察见下。
- ⑧ 落盘：通过。`state.json`/`quota.json` 零 key；半写文件 `.corrupt-*` 保留可恢复；写盘失败不崩主进程（S12 修后）。「闲聊迁移不丢旧消息」按 arch §2「旧版本聊天只在内存里，首次启动建闲聊」无旧盘消息可迁，重启持久化由既有用例覆盖。
- ⑨ 写手 argv：通过。仍为 `--sandbox workspace-write`（R7-B 任务 6 ④ npm test 失败，按规则未迁移；`buildCodexProjectArgv` 既有断言）。

## 四、剩余风险与观察（未改，记录供 Muse 判断）

- ⑦ `validateScope` 在 `selectionRevision`/`sessionId` 为 `undefined` 时跳过对应校验。当前 renderer 可信且恒带 revision，未构成可复现漏洞；若未来有非可信调用方，建议改为缺省即拒。本次未改（超出可复现 bug 范围）。
- ⑧ `sanitizeSingleMsgForDisk` 的 `fallback.error` 字段未脱敏，但实际取值恒为枚举错误码（非用户文本），无 key 泄漏路径，记为观察非 bug。
- 写手可读家目录与项目外文件（R6-C 实测剩余风险）仍在；R7-B 任务 6 已验证 permissions profile ①②③ 通过、④ 待放宽，迁移留待 R7-D 后单开一步，本轮未动写手 argv。