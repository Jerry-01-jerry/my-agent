# R9-H 交付：修 R9-F 复核的代理部分

执行者：DeepSeek / DSH（DeepSeek V4.1 Flash，开思考）。依赖 R9-F = 完成。
只改 `workers/sandbox/domain-proxy.js`、`test/r9-proxy.js`，新增本文件。零外网、零模型调用、未读任何凭证。

## 起因

R9-F（`docs/review-r9-f.md`）对 R9-D/R9-E 做只读复核，代理部分给出 5 条必修（F-P2-1…F-P2-4、F-P3-5）和 4 条「测试本身没测到」：

- F-P2-1：`maxLeaseConnections` 名字是「连接数上限」，实现却只加不减（旧 `domain-proxy.js` 准入处 `leaseConnections += 1`，全文件无递减），把并发上限用成了租约累计上限；R9-F 的 E1 实测 `maxLeaseConnections: 3` 顺序开 5 条得 200/200/200/503/503。更糟的是计数发生在判定之前，`dns_busy` 这类被拒连接也被计入。
- F-P2-2：解析超时一到就 `inflightLookups -= 1`，但 libuv 线程池里的 `getaddrinfo` 还在跑，名额被提前放走 → 实际在途解析可能超过 `maxInflightLookups`；在途满时直接 503，客户端毫无排队机会（R9-C 的 P1-4④ 要求有界排队）。
- F-P2-3：`stream.pipeline(clientSocket, up)` 在客户端半关闭（发 FIN 但仍等响应）时回调，`teardown` 立刻销毁两端，上游响应全丢；R9-F 的 E2 实测只收到 `200 Connection Established`。旧测试用 `PassThrough` 假上游，压根没有 FIN 语义，掩盖了这条。
- F-P2-4：`respond()` 只 `end()` 不设兜底，恶意客户端收到 403 后不关连接，就一直占着 `maxConnections`（默认 32）。
- F-P3-5：`credential` 传多短都收，认证强度由调用方随手决定。
- 测试侧：`REPRO P0-3` 只打印不 assert；`CLOCK` 用例靠 `sleep(2)` 等续期事件，偶发失败；`listen()` 只绑 `127.0.0.1` 这件事从没被断言；默认 `lookup`/`dial` 两条生产路径从未被执行过。

本行按「先写失败的回归测试，再改实现」做。改测试后、改实现前的实测：`node test/r9-proxy.js` = **37/49 通过，12 失败**，其中 11 条是新增/改写用例（另 1 条是 CLOCK 改写后的续期断言），失败原因分别是：排队用例收到 `503 Service Unavailable`、超时用例名额被提前释放（`2 !== 1`）、`maxLeaseTotalConnections`/`responseLingerMs`/`minCredentialLength` 未定义、`proxy.boundAddress` 为 `undefined`、默认 lookup 未按 `{all:true,family:4}` 调用、客户端不读时上游没被暂停、半关闭后只剩 200。这就是本行要修的行为证据。

## 改了什么

### `workers/sandbox/domain-proxy.js`（530 → 650 行；导出接口不变）

**① F-P2-1 连接数改成并发 + 另设累计上限**（`domain-proxy.js:356-380`、`:63`）

- 根因：`leaseConnections` 只加不减，且「先加再判」，被拒连接也算进上限。
- 修法：新增 `let activeConnections = 0`（并发）与 `leaseConnections`（租约累计）。准入顺序改为「先判后加」——`activeConnections >= maxLeaseConnections` → `conn_limit`；`leaseConnections >= maxLeaseTotalConnections`（新键，默认 4096）→ 新原因码 `conn_total_limit`；两条都过才 `activeConnections += 1; leaseConnections += 1`。`clientSocket.once('close', release)` 用幂等 `release()` 只减并发数；半关闭收尾 `conclude()` 里也调一次（幂等），避免槽位卡住。被拒连接一律不计数。
- 语义变更（接线行注意）：`maxLeaseConnections` 现在是**并发**上限（默认 512 不变），累计上限是新键 `maxLeaseTotalConnections`。
- 回归测试：`LIMIT 并发连接数（F-P2-1）：顺序开 6 条、每条用完就关，不得累计成 conn_limit`（`test/r9-proxy.js:1142`）、`LIMIT 并发上限语义：占满即 503 conn_limit，关一条立即释放名额`（`:1157`）、`LIMIT 租约累计上限：maxLeaseTotalConnections 单独计数，被拒连接不累加`（`:1179`）。

**② F-P2-2 解析名额只在真实回调释放 + 有界排队**（`:270-277`、`:416-431`、`:563-581`、`:73`）

- 根因：解析超时定时器里直接 `inflightLookups -= 1`；在途满即 503。
- 修法：每条连接一个解析任务 `task = { dropped, started, completed, timedOut, timer, start }`。准入后 `lookupQueue.push(task)`，`drainLookupQueue()` 只在 `activeLookups < maxInflightLookups` 时出队启动；`task.start()` 才开始 `activeLookups += 1` 并起 `lookupTimeoutMs` 计时（排队期间既不占名额也不计时，否则慢解析会把排队者一起判超时）。超时只置 `timedOut = true` 并回 504，名额不动；真实回调进来先 `completed = true; cancel(timer); activeLookups -= 1; drainLookupQueue();`，若 `timedOut` 则直接 return（迟到回调不拨号，P0-2 的代次检查依旧在其后）。队列满 `maxQueuedLookups`（新键，默认 32）才 503 `dns_busy`。排队时记新事件 `lookup_queued`（每条排队任务一次，立即启动的不记）。连接在排队/解析中关闭 → `task.dropped = true`，出队时跳过；`revoke()` 清空队列。
- 回归测试：`LIMIT 在途解析上限改为有界排队（F-P1-4④）：队列内不 503`（`:676`，原来断言「立刻 503」的旧用例已改写）、`LIMIT 解析队列有上限：队满才 503 dns_busy，且被拒连接不占名额`（`:701`，新增）、`LIMIT 解析超时只回复客户端，名额等真实回调才释放（F-P2-2）`（`:727`，原来把旧行为当期望的用例已改写）。

**③ F-P2-3 半关闭只转发 FIN**（`:291`、`:500-522`）

- 根因：双向 `stream.pipeline` 的完成回调等价于「这一侧读完了」，旧代码把它当成「整条隧道结束」，客户端一发 FIN 就 `teardown` 掉两端。
- 修法：`http.createServer({ maxHeaderSize, allowHalfOpen: true })`（`:291`，已实测 http.Server 会把该选项传到 CONNECT 的 socket，`socket.allowHalfOpen === true`）；隧道改成 `clientSocket.pipe(up, { end: false })` / `up.pipe(clientSocket, { end: false })`；两个方向各自监听 `'end'`：客户端结束 → `up.end()`（只转发 FIN），上游结束 → `clientSocket.end()`；两边都结束才 `conclude()`——置 `finished`、清计时器、`release()`，**只 `end()` 不 `destroy()`**，让内核把缓冲发完。真正的错误/超时仍走 `teardown()`（destroy 两端），`upstream_error`/`client_error` 原因码不变。
- 回归测试：`TCP 真上游：客户端半关闭后仍收到上游响应（F-P2-3 / 复核 E2）`（`:1380`，本机真 TCP 上游；客户端 `end()` 后上游隔 150ms 才写 `RESPONSE-AFTER-CLIENT-FIN`，断言客户端收到、上游收到 `REQUEST`、`idle_timeout`/`upstream_error` 均为 0）。

**④ F-P2-4 拒绝响应后短超时强制销毁**（`:254-267`、`:74`）

- 根因：`respond()` 只 `end()`，对端不关就一直占 `maxConnections`。
- 修法：`end()` 成功后起 `responseLingerMs`（新键，默认 2000）定时 `destroy()`，socket `'close'` 时取消该定时器（正常客户端读完就关，不白等）。
- 回归测试：`LIMIT 拒绝响应后短超时强制销毁（F-P2-4）：不让拒绝连接长期占 maxConnections`（`:1202`，用注入的 `createServer` 拿到 server，轮询 `server.getConnections()` 必须在一个 linger 周期内归零，同时断言客户端那侧没关——证明是本端强制销毁，不是等对端）。

**⑤ F-P3-5 凭证最短长度**（`:22`、`:58`、`:186-190`）

- 根因：`credential` 无任何长度校验。
- 修法：`MIN_CREDENTIAL_LENGTH = 16` 为模块级硬常量（不随构造参数放宽，`DEFAULTS.minCredentialLength` 只是对外声明）。`requireAuth` 时：非空且非字符串，或长度 < 16 → `TypeError(/credential/)`；空串仍回落随机 24 字节 base64url（保持旧行为）。
- 回归测试：`AUTH 凭证最短长度强制（F-P3-5）`（`:1228`）。

**⑥ 顺手补的测试缺口（都在 `test/r9-proxy.js`）**

| 缺口 | 处理 | 行 |
| --- | --- | --- |
| `listen()` 只绑回环从未被断言 | 新增只读 getter `boundAddress`（`domain-proxy.js:592`，附加、不破坏导出），断言 `'127.0.0.1'`；再对真实局域网网卡地址反连，必须连不上（`198.18.0.0/15` TUN、`169.254/16` 跳过，说明见下） | `:1239` |
| 默认 `lookup` 从未被执行 | 不传 `lookup`，monkeypatch `dns.lookup` 只接管目标域名（其余委派原函数），断言以 `(host, {all:true, family:4})` 调一次、并按解析出的数值地址拨号 | `:1270` |
| 默认 `lookup` 返回形状没人验证 | 真 `dns.lookup('localhost', {all:true, family:4})` 取形状（数组、`address`/`family`），再让代理用它解析 → 必须判 `private_ip`，证明形状被真正消费而不是 `dns_failed` | `:1297` |
| 假上游掩盖真实 FIN/背压/RST | 新增 `makeRealUpstream`/`makeRealDial`/`mkRealProxy`：本机 `127.0.0.1:0` 真 TCP 回显服务做上游 | `:89`、`:110` |
| `REPRO P0-3` 只打印 | 加 `assert.ok(reproduced, ...)`（旧原型确实复现，见下「实测」） | `:257` |
| `CLOCK` 靠 `sleep(2)` | 改为推进假时钟后写一字节、`waitFor` 等续期事件生效，不再 sleep | `:997` |

### `test/r9-proxy.js`（1076 → 1439 行，37 → 49 用例）

- 基础设施：`connectClient(port, extra)` 支持 `allowHalfOpen`；新增 `os`/`http`/`crypto` 引用；`makeRealUpstream` 用 `net.createServer({ allowHalfOpen: true }, ...)`——**这一条是实测踩出来的**：不加 `allowHalfOpen`，本机上游客自己在收到 FIN 后就 `end()` 掉写端，看起来像「代理丢响应」，其实是上游先自尽。
- 三个改写用例（原先把 bug 当期望）：在途解析排队、解析超时名额、CLOCK 续期。
- 十二个新增用例：见上表与 ①–⑤ 的回归测试名。
- 大载荷/背压用例用 8 MB（`crypto.randomBytes`）而不是 512 KB：实测 1 MB 时 macOS 回环窗口能整段吞下，上游根本不会 `pause`，4 MB 起才稳定触发；断言 `est.up.isPaused()` 后 `resume()`，逐字节比对回显。
- 所有用例只连 `127.0.0.1`；唯一的真实 DNS 调用是 `localhost`；`dns.lookup` 的 monkeypatch 在 `finally` 还原。

## 接口与兼容

- `module.exports` 仍是 `{ DEFAULTS, parseAuthority, normalizeHost, validateAllowedDomain, isAllowedAddress, createDomainProxy }`，一个不多一个不少（R9-G 探针可照旧引用）。
- `DEFAULTS` 新增四个键：`minCredentialLength: 16`、`maxLeaseTotalConnections: 4096`、`maxQueuedLookups: 32`、`responseLingerMs: 2000`；`maxLeaseConnections` 仍在，语义改为并发。
- 返回对象新增只读 getter `boundAddress`（`null` / `'127.0.0.1'`）。
- 新日志原因码：`conn_total_limit`、`lookup_queued`；其余原因码不变。
- 行为变更（接线行必须知道）：`maxLeaseConnections` 不再是「租约内累计连接数」；超过累计上限现在报 `conn_total_limit` 而不是 `conn_limit`；凭证短于 16 字符会直接抛错。

## 实测结果

环境：node v24.22.1，macOS，仓库 `/Users/a1/Desktop/my-agent`。

| 命令 | 改测试后、改实现前 | 改实现后 |
| --- | --- | --- |
| `node test/r9-proxy.js` | 37/49 通过，12 失败（`r9-proxy: 37/49 通过，12 失败`） | **49/49 通过**，连跑 3 轮均 49/49 |
| `npm test` | — | **193 passed, 0 failed** |
| `npm run test:integration` | — | **41 passed, 0 failed, 7 skipped** |

- 集成测试注意：本会话 shell 里 `ELECTRON_RUN_AS_NODE=1`，`electron test/integration.js` 会退化成纯 node 跑，在 `test/integration.js:14 app.setPath` 处 `TypeError: Cannot read properties of undefined (reading 'setPath')`。这是环境变量导致的既有现象、与本行改动无关；用 `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 跑即上面 41/41 + 7 跳过。
- `REPRO P0-3` 现在带 assert 且通过：旧原型 `scripts/sandbox/domain-proxy.js` 在解析期客户端 RST 仍产生 1 次未捕获 `ECONNRESET`（`reproduced === true`），说明这条 P0 没有被「测试写法」抹掉。
- 零外网：除 `dns.lookup('localhost')` 外没有真实解析；上游全是本机回显服务；没有模型调用；没读 `.env`、`~/.codex` 或任何凭证文件。

## 留给接线行（R9-G 及之后）

1. 生成 profile/代理配置时，`maxLeaseConnections` 按**并发**填，累计上限用 `maxLeaseTotalConnections`；日志面板要认新原因码 `conn_total_limit`、`lookup_queued`。
2. 凭证由宿主生成，长度必须 ≥ 16（随机 24 字节 base64url 已满足），否则构造即抛 `TypeError`。
3. `responseLingerMs` 默认 2s：拒绝响应发出后 2s 强制断开，面板上「拒绝即结束」的语义要以服务端为准，不要依赖客户端自觉关闭。
4. 半关闭现在是正常路径：隧道两端任一方向 FIN 只转发 FIN，另一端可以继续回数据；只有两端都结束才释放并发槽位。若接线时在隧道外面再包一层 stream，需要自己保留 `end: false` 语义，别退回到 `pipeline` 双向销毁。
5. 排队是「每连接一个任务、队满 503」：`maxQueuedLookups` 默认 32，配合 `maxInflightLookups` 默认 2，单实例最坏会有 34 条 CONNECT 同时在册，`server.maxConnections`（默认 32）会先一步拒掉一部分——接线时这两个数要一起看。
