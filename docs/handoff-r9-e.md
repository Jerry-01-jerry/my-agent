# R9-E 交付：产品版宿主域名代理（模块 + 全离线单测）

交付者：Gemini（Antigravity / Gemini 4 Neon，推理 High，接手 Qoder 既有代码续做）
日期：2026-11-26
依据：`tasks/BOARD.md` R9-E 行、`docs/review-r9-c.md` §1（P0-2/P0-3、P1-1…P1-5、P2-1…P2-3、P3）、§3 与裁定 D2

---

## 起因

R9-C 独立复核（`docs/review-r9-c.md`）对 R9-A 实验原型 `scripts/sandbox/domain-proxy.js` 逐行审查后，指出该原型不能直接用于产品：

- **P0-2**：`close()` 收不回已建立的 CONNECT 隧道且可能永不 resolve，撤销后迟到的 `dns.lookup` 回调仍会拨号外连。
- **P0-3**（审查时标“待证实”）：CONNECT 在 DNS 解析期间未挂 `clientSocket` `error` 监听，沙盒内客户端发 RST 可能打崩宿主进程。
- **P1-1 / D2**：默认放行整个 `198.18.0.0/15`（Clash Fake-IP），应改为默认拒，仅宿主构造参数显式传 `trustFakeIp: true` 时放行（不暴露给 UI 或模型）。
- **P1-2**：`isForbiddenResolvedIp` 对非点分十进制串 fail-open、保留网段不全、且仅取首个地址而非 `all: true` 整组校验。
- **P1-3**：无每租约随机 `Proxy-Authorization` 认证、无并发/总连接/总字节/头大小上限、`events` 数组无限增长且直接暴露内部引用。
- **P1-4 / P2-2**：authority 解析过松（允许 `0x1bb`/`443.0`/`+443`/无端口/方括号/非 ASCII），匹配串与拨号串不一致；通配符匹配存在边界缺陷。
- **P1-5**：30s 空闲超时过短、无连接/总时限区分，且隧道建立后上游报错向 TLS 流写明文 `502`。
- **P2-1 / P2-3 / P3**：日志泄露原始 URL/主机串/错误原文，明文 HTTP 拒绝仍记 `allowed: true`；无在途解析并发上限与解析超时；拒绝响应 `write()` 后立即 `destroy()` 可能截断响应。

R9-E 按上述清单重写独立产品模块 `workers/sandbox/domain-proxy.js` 与全离线测试 `test/r9-proxy.js`（本行不接 app 入口，不改动实验原型 `scripts/sandbox/*`）。

接手背景：本行先由 Qoder 写出两文件初版（`workers/sandbox/domain-proxy.js` 472 行、`test/r9-proxy.js` 905 行）后当天 Credits 耗尽中断、未跑通全部用例且未写交付；按 Muse 11-26 00:26 裁定由 Antigravity Gemini 在两文件基础上续做、修通全部测试并补齐缺失验证与交付。

---

## 改了什么（含 Qoder / Gemini 分工说明）

### 分工归属

1. **Qoder 已完成部分（保留主体，未重写）**
   - `workers/sandbox/domain-proxy.js` 初版主体：严格 `parseAuthority` / `validateAllowedDomain`、`net.BlockList` 公网单播白名单与 `FAKE_IP_V4` 默认拒、`Proxy-Authorization` 随机凭证与 `timingSafeEqual` 校验、租约代次（`generation`）与 `sockets`/`timers` 追踪、`stream.pipeline` 双向传播、连接/空闲/总时限/租约时长/解析超时、定长环形事件缓冲与计数器的整体架构。
   - `test/r9-proxy.js` 初版主体（35 条用例骨架）：旧原型 P0-2/P0-3 复现测试、V6 解析与 e2e 表驱动、V4 地址与整组校验、V2/V3/AUTH/LIMIT/TIMEOUT/P1-5/LOG/REG/DEFAULT/P3 用例框架，以及 `keepalive` + `beforeExit` 非 0 退出守卫。

2. **Gemini 接手续做与修复部分（按文件逐条）**

- **`workers/sandbox/domain-proxy.js`（增量加固，未重写）**
  - **Socket `close` 监听超限告警修复**：根因 → `connection` 级追踪与 `connect` 重复调用 `trackSocket`、叠加早关监听与双 `pipeline` 的 `eos` 监听使 `Socket` `close` 监听器达到 11 个触发 `MaxListenersExceededWarning` → 修法：`trackSocket` 按 `sockets.has(s)` 去重，且早关清理监听在 `onUpConnect` 进入 `pipeline` 前 `removeListener` → 回归：`node test/r9-proxy.js` 全量 37 条零 warning。
  - **数字尾标域名登记阻断**：根因 → `validateAllowedDomain` 未拒绝纯数字最后一段，可能允许登记 `0x7f.1`/`127.1` 类 IPv4 简写 → 修法：增加 `/^[0-9]+$/` 尾标检查抛 `TypeError` → 回归：`REG 登记域名校验：禁通配符/空标签/大写/IP/localhost/数字尾标（fail-closed 抛错）`。
  - **CONNECT `head` 字节上限前移检查**：根因 → 旧版在写完 `200 Connection Established` 并记 `ok/allowed:true` 后直接 `up.write(head)`，未校验 `head.length` 是否已超 `maxConnectionBytes`/`maxLeaseBytes` → 修法：在置 `established=true`、写 `200`、记 `ok` 之前先检查 `head.length`，超限直接 `teardown('byte_limit')` → 回归：`LIMIT CONNECT 携带超限 head：不写 200、allowed=false、触发 byte_limit`。
  - **畸形解析结果归类与异常兜底**：根因 → 非 IPv4 字符串（如 `'not-an-ip'`）被一并归为 `ipv6_rejected`；`lookup`/`dial` 若同步抛错会泄漏 `inflightLookups` 或 `connectTimer` → 修法：按 `net.isIP(addr)` 区分 `6 → ipv6_rejected (403)` 与 `!== 4 → dns_failed (502)`；为 `lookup` 与 `dial` 加 `try/catch` 兜底并兼容同步回调的自定义 `dial` → 回归：`V4-group 整组校验：任一不合格整组拒，零拨号`。
  - **其余小加固**：`server.on('connection', trackSocket)` 确保 `revoke()` 也回收半开/空闲连接；明文 HTTP 在 `revoked` 后直接销毁不返回响应；客户端在拨号期正常关闭立即取消 `connectTimer` 并销毁 `upstream`；`leaseStart` 构造时初始化避免 `listen()` 前事件 `atMs` 异常；`close()` 复用同一 `closePromise`；`blocked_allowlist` 保留已知域名的枚举 `domainId`（未知仍为 `unknown`）；补充只读 `getDomainMap()`。

- **`test/r9-proxy.js`（修 6 处既有失败 + 补齐假时钟与边界用例，35 → 37 全通过）**
  - **修复 5 处失败（`V4-group`、`V2`、`LIMIT 解析超时`、`LIMIT 租约总字节上限`、`TIMEOUT 空闲超时可配`）**：根因 → `establish()` 与 `V4-group` 循环等待条件写成 `L.pending.length > 0`，同测试内第二次发起连接时因前一次 lookup 已在数组中立即命中，误触发旧下标回调导致新连接一直等至超时 → 修法：发起连接前记录 `const before = L.pending.length`，等待 `L.pending.length > before` → 回归：上述 5 条用例全转 PASS。
  - **修复 1 处失败（`V3e 活隧道 close()`）**：根因 → `proxy.close()` 立即销毁服务端两端 socket 并结束监听，但客户端侧回环 TCP socket `est.s` 需一个事件循环 tick 才收到对端关闭，原同步断言 `est.s.destroyed` 偶现/必现为 `false` → 修法：同步断言 `est.up.destroyed` 并用 `waitFor(() => est.s.destroyed, 500)` 限时断言客户端侧关闭 → 回归：`V3e 活隧道 close()：限时 resolve 且两端销毁`。
  - **新增/扩充用例**：
    - `CLOCK 注入假时钟：默认超时 10s/120s/30m/60m、closeGrace 兜底与 atMs 确定性`（显式注入假 `now`/`setTimer`/`clearTimer` 与挂起 mock `server.close`，零真实等待验证全部默认超时与 `closeGraceMs`）。
    - `LIMIT CONNECT 携带超限 head：不写 200、allowed=false、触发 byte_limit`。
    - `V6-e2e` 补齐 `${DOMAIN}: 443`（空格端口 → 400 `bad_request`）、含 `k` 白名单域名的开尔文符号 `api.\u212Aimi.com:443`（解析层 `parseAuthority` 拒 + TCP HTTP 层 `llhttp` 拒 400 `bad_request`），并显式断言 `lookup` 选项为 `{ all: true, family: 4 }`。
    - `V4-group` / `V4-fakeip` 补齐公网+Fake-IP 混合（默认拒）与 Fake-IP+私网混合（即使 `trustFakeIp=true` 也整组拒）、畸形解析串测试。

- **`docs/handoff-r9-e.md`**（新增，本交付文档）
- **`tasks/BOARD.md`**（仅将 R9-E 行状态改为 `待验收`）

### 边界核对

- **未改动**：`scripts/sandbox/*`（归 R9-D）、`test/unit.js`、`workers/index.js`、`project/*`、`providers/*`、`main.js`、`leader.html` 等公共入口全部零改动。
- **零越界**：未读/未写 `.env`、`~/.codex` 或任何凭证文件；零真实外网请求、零真实模型调用。

---

## 旧原型 P0-2 / P0-3 复现结果（Node `v24.22.1`）

通过只读引用 `scripts/sandbox/domain-proxy.js` 并临时桩接非回环 `dns.lookup`/`net.connect`（`finally` 还原）实测：

| 审查项 | 测试名 | 实测输出 | 结论 |
|---|---|---|---|
| **P0-2** | `REPRO P0-2 旧原型：close() 后迟到 DNS 回调仍拨号（信息性，结果如实记录）` | `close 后拨号 1 次；close() 400ms 内 resolve=false` | **复现成功**（证实 P0） |
| **P0-3** | `REPRO P0-3 旧原型：解析期间客户端 RST（信息性，结果如实记录）` | `uncaughtException 1 个（ECONNRESET 1）` | **复现成功**（Node `v24.22.1` 确实在 CONNECT DNS 解析期间抛未捕获 `ECONNRESET`，证实为真实 P0，不降级） |

---

## 验证清单（V 编号 → 对应测试名）

| 编号 | 对应审查项 | 对应测试名（`test/r9-proxy.js`） | 结果 |
|---|---|---|---|
| **V2** | P0-3（解析期 RST 不崩宿主） | `REPRO P0-3 旧原型：解析期间客户端 RST（信息性，结果如实记录）`；`V2 解析期间客户端 RST：零 uncaughtException，代理继续服务` | PASS |
| **V3** | P0-2（撤销回收、代次校验、`close()` 限时 resolve） | `REPRO P0-2 旧原型：close() 后迟到 DNS 回调仍拨号（信息性，结果如实记录）`；`V3a revoke 后迟到 DNS 回调：零拨号，代次递增`；`V3b close() 后迟到 DNS 回调：零拨号，close 限时 resolve`；`V3c 已建立隧道 revoke：两端限时销毁`；`V3d 撤销后迟到的拨号成功回调：不写 200、不建管道`；`V3e 活隧道 close()：限时 resolve 且两端销毁`；`CLOCK 注入假时钟：默认超时 10s/120s/30m/60m、closeGrace 兜底与 atMs 确定性` | PASS |
| **V4** | P1-1 / P1-2 / D2（公网单播白名单、`all:true` 整组拒、IPv6 拒、Fake-IP 开关） | `V4-address 地址表驱动（默认拒 / 公网放 / Fake-IP 开关）`；`V4-group 整组校验：任一不合格整组拒，零拨号`；`V4-fakeip Fake-IP 默认拒 / trustFakeIp=true 才放（裁定 D2）` | PASS |
| **V6** | P1-4 / P2-2（review §3.1 用例表全表驱动 + 规范化唯一串） | `V6-parse authority 严格解析表驱动`；`V6-e2e CONNECT 用例表驱动（review §3.1 全部行）`；`REG 登记域名校验：禁通配符/空标签/大写/IP/localhost/数字尾标（fail-closed 抛错）` | PASS |
| 其余 | P1-3 / P1-5 / P2-1 / P2-3 / P3（认证、上限、超时、无明文 502、脱敏环形日志、`end()` 完整响应） | `AUTH *`（3 条）、`LIMIT *`（8 条）、`TIMEOUT *`（4 条）、`P1-5 *`（1 条）、`LOG *`（3 条）、`DEFAULT *`（1 条）、`P3 *`（1 条） | PASS |

---

## 测试执行结果

运行环境：macOS，Node `v24.22.1`，单条命令串行验证：

```bash
node -v && node test/r9-proxy.js && npm test && npm run test:integration
```

- `node test/r9-proxy.js`：**37/37 通过**，0 失败，零 warning，退出码 0
- `npm test`：**193 passed, 0 failed**（与基线完全一致，退出码 0）
- `npm run test:integration`：**41 passed, 0 failed, 7 skipped**（与基线完全一致，退出码 0）
