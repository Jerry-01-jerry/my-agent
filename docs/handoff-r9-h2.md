# R9-H2 交付：修 R9-I 复核的三条（I-P1-1 / I-P2-1 / I-P3-1）

执行者：DeepSeek / DSH（DeepSeek V4.1 Flash，开思考）。范围：`workers/sandbox/domain-proxy.js`、`test/r9-proxy.js`、本文件。
零外网、零模型调用、未读任何凭证或 `.env`。

## 起因

R9-I（WorkBuddy / Kimi-K3.1-Pro，异厂只读复核）判定 R9-H 的五项原问题（F-P2-1/2/3/4、F-P3-5）**全部关闭**，但在新改动里挖出三个问题：

- **I-P1-1（P1，接线前必修）**：排队中的连接关闭后，未开始的解析任务只被标 `task.dropped`，不从 `lookupQueue` 出队；准入又直接按 `lookupQueue.length` 判断，所以「排队者关闭后名额归还」不成立。`maxInflightLookups=1 / maxQueuedLookups=1` 时，A 占住在途、B 排队后关闭，B 的队列位永远不还，C 及之后所有合法连接在整个剩余租约内持续 `dns_busy`。
- **I-P2-1（P2）**：`maxQueuedLookups: 0` 被构造允许，但准入处 `lookupQueue.length >= maxQueuedLookups` 即 `0 >= 0`，即使 DNS 完全空闲也把每条合法 CONNECT 打回 `dns_busy`——配置语义自相矛盾。
- **I-P3-1（P3）**：LISTEN 反向用例硬依赖宿主有非回环 IPv4 物理网卡（纯回环环境必失败），且 Fake-IP 只按 `198.18.` 字符串前缀排除，漏掉同属 198.18.0.0/15 的 `198.19.*`。

本轮目标：三条都修，每条先写会在旧实现上失败的测试。

## 改了什么

### `workers/sandbox/domain-proxy.js`

**① I-P1-1 根因不是「忘了出队」，而是「出队代码根本不会被触发」。**
R9-I 的推演假设排队连接关闭会走 `onClientClose()`。实测不是：`http.createServer({ allowHalfOpen: true })` 下，客户端 `socket.destroy()`（R9-I 复现路径、也是队列等待者的常见关闭方式）到服务端只是一个 **FIN**，只触发 `'end'`，不触发 `'close'`——服务端半开 socket 还开着，`onClientClose` 只在 `'close'` 上注册，于是任务既不 dropped 也不出队。先用 20 行独立脚本（假 lookup、假 dial）复现：B 关闭 200ms 后 `lookup_queued` 仍为 1，C 收到 503。

修法（三层，缺一不可）：

1. `:434-441` 建立前（`!state.established`）收到 `'end'` 也视为放弃：调 `onClientClose()` 出队/取消超时，随后 `destroy()` 本地半开 socket 让 `'close'` 收敛。已建立时直接 return，交给原有的 FIN 转发（F-P2-3）逻辑。
2. `:273-283` 新增 `compactLookupQueue()`（倒序删除 `dropped || started || completed` 的项，只碰未开始的任务）与 `dropQueuedTask(task)`（`indexOf` + splice，`started` 直接返回）。`teardown` `:415-416`、`onClientClose` `:429`、`drainLookupQueue` `:286` 三处调用。
3. `:385-393` 准入改为「先压缩再判断」：`compactLookupQueue(); drainLookupQueue();` 之后用「还活着的排队数」判容量，而不是数组长度。

**已 started 的解析仍不提前减 `activeLookups`**：`onLookupDone` 里 `activeLookups -= 1` 只在真实回调到达时执行（`:454`），客户端提前关闭只是 `alive()` 变假、回调后不拨号。回归测试 `QUEUE 已开始的解析在客户端提前关闭后仍占名额，真实回调到达才前进（F-P2-2 不变）` 锁死这条。

**② I-P2-1**：`:382-393` 先算 `canStartNow = activeLookups < maxInflightLookups && lookupQueue.length === 0`，只有**需要等待**时才应用 `maxQueuedLookups`。`0` 于是表示「不排队」：空闲可立即解析，在途满时下一个立即 503 `dns_busy`。构造校验（`:181`）保持接受 0。

**③ I-P3-1** 的代理侧已无改动（`FAKE_IP_V4` 本来就是 `net.BlockList` 的 198.18.0.0/15，`isAllowedAddress` 覆盖 `198.19.*`）；问题在测试里，见下。

导出接口六项（`DEFAULTS / parseAuthority / normalizeHost / validateAllowedDomain / isAllowedAddress / createDomainProxy`）与全部构造参数名未变，R9-G 探针可继续引用。

### `test/r9-proxy.js`（1076 → 1611 行，49 → 54 用例）

- **`NON_TEST_NET_V4`**（`net.BlockList`，198.18.0.0/15 + 169.254.0.0/16）：LISTEN 反向用例改按网段排除，`198.19.*` 一并排除。
- **`SkipTest` / `skip()` / main 里的 SKIP 分支**：环境依赖用例找不到合适物理网卡时明确跳过并打印原因，计入 `跳过` 而不是通过或失败；`r9-proxy: N/M 通过，K 跳过，F 失败`。主断言 `boundAddress === '127.0.0.1'` 与网卡无关，永远执行。
- 新增 5 条（修前 4 条在旧实现上失败，1 条是撤销路径的常驻回归）：
  1. `QUEUE 排队者关闭后队列容量必须归还（I-P1-1）：C 能接替排队，B 不解析不拨号` —— A 占唯一在途、B 排队后关闭、C 必须排进队（不得 503、`dns_busy` 计 0）；A 回调后只启动 C（`pending.length` 恒 2、`D.calls` 恒 2）。
  2. `QUEUE 连续多个排队者关闭后新连接仍可排队（I-P1-1）` —— B、C 连续关闭后 D、E 都能排队，最终只有 A/D/E 三次解析与拨号。
  3. `QUEUE 已开始的解析在客户端提前关闭后仍占名额，真实回调到达才前进（F-P2-2 不变）`。
  4. `QUEUE 撤销后迟到 DNS 回调不拨号、不崩（I-P1-1 回归）` —— `revoke()` 后 `fireOk` 只还名额：`D.calls === 0`、排队者不再发起解析、无 `uncaughtException`。
  5. `QUEUE maxQueuedLookups=0 表示不排队（I-P2-1）` —— 0 是合法配置；空闲时立即解析且无 503；在途满时下一个立即 503 `dns_busy`、不进解析。
- **`TIMEOUT 空闲超时可配` 阈值放宽**：`idleTimeoutMs 80 → 120`、续期写 `30ms → 25ms`、观测 `200ms → 300ms`、首个 waitFor `1000 → 1500ms`。原因：本轮实测到一次 80ms 阈值在机器负载下抖动误报（修后 5 轮未再复现）。语义不变，只加余量。

## 实测

| 阶段 | 命令 | 结果 |
|---|---|---|
| 基线（未改任何文件） | `node test/r9-proxy.js` | 49/49，退出码 0 |
| 只加测试、未改实现 | `node test/r9-proxy.js` | **50/53，3 失败**（I-P1-1 两条 + I-P2-1 一条），退出码 1 |
| 实现改完（含第 5 条用例） | `node test/r9-proxy.js` | 54/54，退出码 0 |
| 稳定性 | 连跑 5 轮 | 54/54 × 5 |
| 反向验证（把四处修改逐条回退成旧行为，`/tmp/old-proxy.js`） | `node test/r9-proxy.js` | **50/54，恰好是 4 条新用例失败**，连跑 2 轮一致 |
| 单测 | `npm test` | 193 passed, 0 failed |
| 集成 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 41 passed, 0 failed, 7 skipped（与 R9-E/H 基线一致；不加 `env -u` 时 electron 退化在 `integration.js:14` 崩，属环境既有问题） |

反向验证用的回退点：`compactLookupQueue/dropQueuedTask` 及其三处调用、准入的 `canStartNow`、`'end'` 处理器。回退后只有新用例失败，说明它们不是「永远通过」。

## 给复核 / 接线行的提示

- 建议 R9-I 复核这一轮重点看：`'end'` 处理器会不会误伤「合法地早发 FIN」的客户端。当前判断是：CONNECT 建立前客户端 FIN 意味着它已无法再发送隧道数据，连接没有可用价值；且该分支只作用于 `!state.established`。
- `onClientClose` 在 `state.finished` 时直接返回，`'end'` 与 `'close'` 双触发由 `state.finished` 幂等挡住；出队本身也按 `indexOf` 幂等。
- R9-H 遗留仍未处理：`maxConnections`（32，server 级）< 排队 32 + 在途 2 的潜在错配，需在接线行把两数一起定。
- 本轮未动 `requireAuth`、未动日志原因码集合（只新增无日志的静默出队）。
