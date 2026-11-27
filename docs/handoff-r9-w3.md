# R9-W3 交付：Fake-IP / TUN 检测 + 老板一次性信任

执行者：DSH · DeepSeek V4.1 Flash（标准模式 · High，新开对话）｜2026-11-26

## 起因

R9-F 复核的 D2 / F-P1-4③：老板本机开着 Clash 的 TUN + Fake-IP 模式时，`registry.npmjs.org` 之类域名会被解析到 `198.18.0.0/15`。R9-E 的代理（`workers/sandbox/domain-proxy.js:131-138`）按「非公网地址一律拒绝」处理，`DEFAULTS.trustFakeIp` 又是 `false`（`:56`），所以在这台机器上 Qoder 沙盒写手**根本连不上 npm**——这是「不做则老板本机不可用」的洞。

两难在于：放开 Fake-IP 就等于允许代理连 198.18/15 这个**本机虚拟网段**，而 TUN 网段里的地址由本机代理软件决定，不是公网目标。所以不能给一个「一直开着」的布尔开关，只能给**一次性信任**：

- 默认不信任 → 代理继续拒绝 Fake-IP（fail-closed，行为与今天一致）；
- 老板点一次确认 → 记下**当时的网络指纹**（换网、换 IP、DNS 变了就不是同一个网络了）；
- 指纹一变 → 自动撤销，必须重新确认；网变干净（不再是 Fake-IP）也撤销——信任的对象是「这台机器此刻确实处在 Fake-IP 环境」这个事实，不是网络本身。

本行只交付模块 + 测试，**不接界面、不接 `project/run.js`**：开关 UI 与接线由 R9-W4 做。

## 改了什么

### `workers/sandbox/tun-detect.js`（新，纯 Node、零第三方依赖、零界面依赖、零模型调用）

导出：`FAKE_IP_CIDR`、`DEFAULT_PROBE_HOSTS`、`DEFAULT_PROBE_TIMEOUT_MS`、`DEFAULT_MAX_TRUST_MS`、`MAX_TRUST_MS_HARD_CAP`、`REASONS`、`isFakeIpAddress`、`classifyAddress`、`detectFakeIp`、`collectNetworkFingerprint`、`checkTrustRecord`、`createTrustGate`、`applyTrustToLauncherSpec`、`formatTrustStatus`、`shortDigest`。

| 问题 | 实现 | 关键约束 | 回归测试 |
|---|---|---|---|
| ① 判定「本机是否在 Fake-IP」 | `detectFakeIp({ resolve4, probeHosts, probeTimeoutMs, probeNonexistent, randomLabel })`：并行探正常域名 + 一个随机 `.invalid` 名。任一解析落进 `198.18.0.0/15` → `verdict:'fake_ip'`；否则只要有一个正常域名解析成功 → `clean`；全失败 → `unknown`（fail-closed，绝不因为「查不出来」就放行）。返回 `{verdict, fakeIpDetected, cidr, probes, partial, tunHint, elapsedMs, checkedAt}`。 | 判据只看地址是否落在 Fake-IP 网段，不看 hostname；`.invalid` 随机名回 Fake-IP 是 Clash 的强特征（R9W3-6）。混合结果（一个 Fake-IP 一个公网）**保守判 fake_ip**，因为只要有一条走 TUN，代理就得允许这一段（R9W3-5）。 | R9W3-1/2/3/4/5/6 |
| ② 探针不能被一个卡死的解析器拖死 | `raceWithTimeout(promise, timeoutMs, label)`；`probes` 逐条记 `{host, ok, addresses, error}`，解析器返回非数组只记 error 不抛。 | 超时 → 该探针失败，整体落 `unknown`，且**不得挂住进程**（R9W3-7 断言在 200ms 内返回）。非法 `probeHosts`（空表、IP 字面量、通配、带协议）直接抛 `INVALID_PROBE_HOSTS`，不做静默兜底（R9W3-9）。 | R9W3-7/8/9 |
| ③ 「网络指纹」要稳、要有意义 | `collectNetworkFingerprint({ networkInterfaces, dnsServers, platform })`：非回环 IPv4（`iface|addr/mask`）+ utun 类接口的 IPv4 地址集（**只取地址，不取 utunN 编号**）+ 去重排序后的 DNS 服务器 + platform，拼固定键序 canonical JSON 后 sha256。 | 刻意**排除**：MAC（随机化/换 WiFi 就变）、IPv6 临时地址（隐私地址定期轮换）、SSID、主机名。接口枚举顺序、地址数组顺序都先排序，保证同网同配置恒等。 | R9W3-10/11 |
| ④ 默认不信任 | `createTrustGate(options)` 起手 `trustRecord = null`，`evaluate()` 无记录时返回 `{allowed:false, trustFakeIp:false, reason:'not_granted'}`。 | `trustFakeIp` 在拒绝分支里**恒为字面 `false`**（不是 undefined、不是原样透传），下游 `domain-proxy` 只认 `=== true`。 | R9W3-12 |
| ⑤ 信任必须老板亲口确认 | `grant({ confirm })` 要求 `confirm === true` **字面量**（`'yes'`/`1`/truthy 一律拒，抛 `TRUST_REQUIRES_CONFIRMATION`），且当前检测必须是 `fake_ip`（clean/unknown 时抛 `TRUST_NOT_APPLICABLE`——信任只对 Fake-IP 有意义）。成功后记录 `{ version, id, digest, grantedAt, expiresAt, verdict:'fake_ip', cidr, evidence:[{host, classes}], tunHint, fingerprint:{platform, dnsServers, ipv4, utun} }`。 | 有效期默认 12h（`DEFAULT_MAX_TRUST_MS`），下限 60s，硬上限 7d（`MAX_TRUST_MS_HARD_CAP`，参数超限就夹到上限而不是接受）。 | R9W3-13/14/15 |
| ⑥ 指纹变了自动撤销、且撤销是黏性的 | `evaluate()` 每次重算指纹 + 重新检测；`checkTrustRecord` 比 digest，不一致 → `revokeInternal(FINGERPRINT_CHANGED)` 并**永久置 `revokedReason`**，之后无论如何都返回 `revoked`，必须重新 `grant`。 | 撤销只派发一次 `onRevoke` 事件（幂等），`revoke()` 可外部调用，`peek()`/`exportTrust()` 返回**深拷贝**，改返回值不影响闸门状态。 | R9W3-16/18/25 |
| ⑦ 到期与网络变化的语义要分清 | 到期 → `expired`，**不撤销**记录（老板再点一次即可续，不用从头走流程）。网变干净（指纹没变但检测成 `clean`）→ `fake_ip_not_detected` 并撤销。检测 `unknown`（DNS 瞬时故障）→ **只拒本次、不撤销**，DNS 恢复后自动可用，不折磨老板。 | 三种「不可用」的原因分三档：可自愈（unknown）、需再确认（expired）、需重新授权（fingerprint_changed / revoked）。 | R9W3-17/19/20 |
| ⑧ 落盘/恢复不能成为提权路径 | `exportTrust()` / `importTrust(record, {confirm})`：导入也要 `confirm === true`，且必须**对着当前网络重新检测 + 重算指纹**，digest 不匹配或记录结构不对 → `invalid_trust_record` 丢弃。 | 记录里带 32 hex 随机 `id`，只用于日志关联；返回值/文案里不出现 `id` 与完整 sha256（R9W3-27 断言 32/64 hex 都不出现）。 | R9W3-21/22 |
| ⑨ 与启动器的接口 | `applyTrustToLauncherSpec(spec, decision)`：`spec.trustFakeIp === true` 但 decision 未放行 → 抛 `TRUST_NOT_GRANTED`；显式 `false` 优先（调用方可以主动收紧）；未写则按 decision 填。返回冻结副本，不改入参。`buildLauncherSpec(spec)` 是「评估 + 应用」的一步式封装。 | decision **不是授权边界**：它只是「此刻能不能用」的判断，最终值仍由启动器 `launcher.js:1191/1242` 落到 `trustFakeIp === true` 上；W4 必须在**每次启动前**重新 `evaluate()`，不能把上次结果缓存复用。 | R9W3-23/24 |
| ⑩ 无副作用 | 模块导入期不联网、不读文件、不 spawn；检测只调注入的 `resolve4`。R9W3-26 直接对源码做断言（无 `child_process`、无 `fs.`、无 `require('dns')` 之外的网络调用、无导入期执行）。 | 纯函数式注入：`createTrustGate({ resolve4, networkInterfaces, dnsServers, platform, now, maxTrustMs })` 全部可替换，测试因此零外网。 | R9W3-26 |

拒绝原因码（`REASONS`，给 W4 做文案映射用）：`trusted` / `not_granted` / `revoked` / `network_fingerprint_changed` / `expired` / `fake_ip_not_detected` / `detection_unknown` / `invalid_trust_record`。`formatTrustStatus(decision)` 出中文一句话，供确认卡直接用。

### `test/r9-tun.js`（新）

27 条用例 R9W3-1..27，全部注入假解析器 / 假网卡 / 假 DNS / 假时钟，**零外网**。结构照 `test/r9-gate.js`：`module.exports = { runRound9TunTests }`，`require.main === module` 时自带 runner，可 `node test/r9-tun.js` 单跑。

**修 bug 1（实现侧，代价最大的一条）**：`raceWithTimeout` 里的超时定时器原本 `timer.unref()`。后果是「假解析器返回一个永不 resolve 的 Promise」时，事件循环里再没有任何 ref 句柄，Node 会在 `await` 中途**直接退出，退出码 0**——`node test/r9-tun.js` 只打印前 6 条就无声结束，看起来像"跑完了"。根因是 unref 把唯一的存活句柄摘掉了，不是测试写错。
修法：去掉 `unref()` 并加注释说明（定时器寿命上限就是 `timeoutMs`，结算即 `clearTimeout`，不会拖住进程）。回归：R9W3-7（解析超时 → `unknown` 且 200ms 内返回），并靠"27 条全部打印"本身兜底。

**修 bug 2（测试自身）**：R9W3-27 断言文案里不出现具体 Fake-IP 地址，用的 `198\.18\.0\.\d` 会命中文案中**本该出现**的网段 `198.18.0.0/15`，导致必然失败。修法：先把 `FAKE_IP_CIDR` 整串剔除再匹配具体地址，并追加「不得输出 64 hex 摘要 / 32 hex 记录 id」两条断言。回归：R9W3-27。

### `test/unit.js`

只加一行（改前重读，避免与 R9-W1/W2 对同一文件的并发改动冲突）：

```js
await require('./r9-tun').runRound9TunTests(test);
```

## 验证

### 红测（证明测试不是空转）

实现写完后对 `workers/sandbox/tun-detect.js` 做了三次变异，每次先 `cp` 备份、跑完恢复，恢复后 sha256 = `ba88396e8353c5c94381aadcb124106e8263f3ec07e6db67948b6e892f0fd8cc`：

| 变异 | 结果 | 抓到的用例 |
|---|---|---|
| A 去掉 `checkTrustRecord` 里的 digest 比较 | 24 通过 / 3 失败 | R9W3-16、21、22 |
| B `denied()` 里返回 `trustFakeIp: true` | 25 通过 / 2 失败 | R9W3-12、16 |
| C 撤销不黏（`revokedReason = null` 复位） | 23 通过 / 4 失败 | R9W3-16、18、24、27 |

### 跑数

- `node test/r9-tun.js`：**27 通过，0 失败**（连跑 2 次一致）。
- `npm test`：**258 通过，0 失败**（含本行 27 条）。
- `node test/r9-proxy.js`：**54/54 通过**（代理行为未受影响）。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**41 通过，0 失败，7 项跳过**（与基线一致）。
- 全程零真实模型调用、零外网：DNS 解析器、网卡表、DNS 服务器列表、时钟全部注入。

## 给 R9-W4 的接线契约

```js
const { createTrustGate, applyTrustToLauncherSpec, formatTrustStatus, REASONS } = require('./workers/sandbox/tun-detect');

// 1) 宿主侧单例，落盘用 exportTrust()/importTrust()（导入仍需 confirm）
const gate = createTrustGate({ /* 生产环境全部用默认实现，测试才注入 */ });

// 2) 每次启动前都重新评估，绝不缓存上一次的结果
const decision = await gate.evaluate();          // { allowed, trustFakeIp, reason, record, detection, fingerprintDigest }
const cardLine = formatTrustStatus(decision);    // 直接进确认卡

// 3) 老板点「信任这一次」时
if (ownerClicked) await gate.grant({ confirm: true });   // 非 true 字面量必抛

// 4) 把结论交给启动器（prepare 的 spec 里 trustFakeIp 走这里）
const spec = gate.buildLauncherSpec({ /* launcher 原始 spec */ });
//   或 applyTrustToLauncherSpec(spec, decision)

// 5) 指纹变化/撤销要能提示老板
gate.onRevoke(({ reason }) => { /* 弹确认卡，按 REASONS 映射文案 */ });
```

三条必须遵守：

1. **decision 不是授权边界**，它只是「此刻可用性」的快照；真正的放行点还是 `workers/sandbox/launcher.js:1191/1242` 的 `trustFakeIp === true`。W4 不要在 UI 层把 decision 当成长期状态存起来。
2. **开关默认关闭**，且文案要写清「信任的是一台机器此刻的 Fake-IP 环境，换网/改 DNS 会自动失效」，避免老板以为点了就永久放开 198.18/15。
3. `grant` 必须在**已经检测到 fake_ip** 时调用，否则抛 `TRUST_NOT_APPLICABLE`——不要在 clean 网络上先手点开关。

## 已知边界（留给 W4 / 后续复核）

1. 本行**不改界面**：没有开关、没有确认卡、没有落盘路径。`exportTrust()` 的返回值怎么存（config.json？`app.getPath('userData')` 下单独文件？）由 W4 定；建议单独文件 + `0600`，不要塞进 `config.json` 与其它设置混在一起。
2. **到期不自动续**：12h 到期后老板要再点一次。这是有意的（一次性信任），如果真机上觉得烦，调 `maxTrustMs` 而不是去掉到期。
3. **DNS 瞬时故障不撤销**（`detection_unknown` 只拒本次）——代价是这一段沙盒写手会用不了网，但不会把老板的确认作废。
4. 指纹只认「非回环 IPv4 + utun 地址集 + DNS + platform」。**只换 WiFi 但拿到同一网段同一 DNS 时指纹不变**（认不出换了物理网络）；换 IP、换 DNS、utun 起落都会变。这是稳定性与敏感度的取舍：宁可少报，不要天天弹"网络变了"。
5. 检测依赖真实 DNS 走系统解析器；如果老板机器上 DNS 被指向一个「黑洞」但 TUN 仍生效，会落 `unknown`（拒绝但保留记录），此时界面要提示「网络检测失败」而不是「已撤销」。
6. `FAKE_IP_CIDR` 只覆盖 `198.18.0.0/15`（Clash 默认）。若将来要支持别的 Fake-IP 段（如某些工具用 `240.0.0.0/4`），需要把 CIDR 变成参数并让 `domain-proxy.js` 的 `isAllowedAddress` 同步——本行没做，因为会改动 R9-E 已验收的模块。
