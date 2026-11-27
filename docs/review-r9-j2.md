# R9-J2 小复核：R9-G2 沙盒生成器与探针加固

执行者：WorkBuddy · Kimi-K3.1-Pro　日期：2026-11-26

## 起因

R9-J 发现探针空输出崩溃（J-P1-1）、`PROJECT_DIR` 缺少可信副本根约束（J-P1-2），以及路径归一化、日志断言两项 P2。R9-G2 修复后，需要在 WorkBuddy 外层沙盒中复核：脚本是否不再崩溃、是否打印汇总，以及依赖 `sandbox-exec` 的负例是否会被误判 PASS。

## 查了什么

按行要求，只读 R9-J 第 4–5 节、R9-G2 交付、`gen-profile.js` 与 `probe-qoder.js`；静态核对四项修复、参数绕过和断言路径，并且只运行一次指定离线探针。未改代码。

## 1. 四项逐条判定

| 条目 | 判定 | 证据与理由 |
|---|---|---|
| **J-P1-1** | **部分关闭** | `spawnSyncWrapped` / `parseJsonSubproc` 已统一处理非零退出、信号、超时、空输出和非法 JSON（`probe-qoder.js:93-150`），`SELF-1` 有五项自测（`:336-363`），Layer 1 也排除 `sandbox_apply` 假阳性（`:920-934`）。但本轮实跑仍在 `GEN-7` 的未捕获 `fs.rmdirSync`（`:598`）处进入顶层 `PROBE FATAL`（`:1795-1797`），没有打印汇总，故“不崩溃、可完整降级复核”尚未关闭。 |
| **J-P1-2** | **已关闭（实现层面）** | 两个生成入口都强制 `appDataRoot` / `copiesRoot` / `projectDir`（`gen-profile.js:262-280,453-470,516-533`）；逐级拒符号链接并比对 native realpath（`:128-162`）；`PROJECT_DIR` 必须是 `copiesRoot` 的直接叶子子目录，明确拒自身、深层及相似前缀（`:317-336`）；属主/模式固定校验（`:164-179`），生产入口没有布尔绕过。`GEN-5` 覆盖 17 个负例与 2 个正例（`probe-qoder.js:443-550`）。本轮动态复验被上述 `:598` 中断，未完整跑到 `GEN-7` 汇总。 |
| **J-P2-3** | **已关闭（实现层面）** | overlap 已统一走 realpath、大小写折叠和 NFC/NFD（`gen-profile.js:58-92,205-215`），`.qoder-cn` 判定也使用该逻辑（`:241-249`）；启动前复验 dev/ino/uid/mode（`:348-379`）。对应测试为 `GEN-6` / `GEN-7`（`probe-qoder.js:552-643`），但本轮同样在 `GEN-7` 首个替换步骤中断。 |
| **J-P2-5** | **已关闭（原要求），另有新 P2** | 日志查询返回成功状态与按 PID 分组结果（`probe-qoder.js:240-279`）；`V10-4` 要求查询成功、3/3 PID 覆盖且零功能性拒绝（`:871-900`）；`piLogHit` / `sysctlLogHit` / `psLogHit` 和 `defLogHit` 已进入 PASS 条件（`:1146-1190`）。新发现的嵌套沙盒审计假绿路径见下文 J2-P2-1。 |

## 2. 重点核查

### PROJECT_DIR 与参数默认值

未发现相似前缀、`copiesRoot` 自身、叶子/祖先符号链接、大小写或 NFC/NFD 变体可绕过直接叶子校验：所有路径先经逐级 `lstat` 与 canonical realpath，再做严格的 `dirname` / `relative` 比较（`gen-profile.js:128-162,282-336`）。`appDataRoot`、`copiesRoot` 无默认值，旧 `requireMode0700` / `requireOwnerSelf` 开关已不在生产入口；额外传入布尔字段也不会改变固定模式清单。test-runner 的 `realHome` 虽默认取 `process.env.HOME`（`:517`），但仍须通过同一套可信根和叶子副本校验，不能跳过 J-P1-2。

### 子进程包装与失败断言

JSON 子进程结果均已通过 `parseJsonSubproc`，包括 status、process-info、沙盒内 Node、NET-6、TR-3/4；解析失败会进入 `ok=false` 的 FAIL 分支。ACP 流式响应仍在局部 `try/catch` 中逐行解析（`probe-qoder.js:180-199`），未复用该包装器，但非法输出只会令 `gotResponse=false`，不会形成 PASS。Layer 1、Layer 2、NET-6 和 TR 负例均要求正向对照或具体输出，单纯的嵌套沙盒 exit 71 不会让这些用例通过。

### ENV-1

ENV-1 以退出码、信号、超时及 stderr 中的 `sandbox_apply` 联合判定（`probe-qoder.js:318-334`）；已知 WorkBuddy 嵌套错误签名会 fail-closed，不会误报环境可用。字符串匹配若被无关警告触发只会误拒、不会放宽。本轮因 `:598` 提前终止，ENV-1 虽先执行并写入内存结果，但没有实际打印，故不能把“ENV-1 已报嵌套沙盒”写成本轮实测结论。

## 3. 唯一一次实跑结果

命令：`node scripts/sandbox/probe-qoder.js`；退出码 **1**，无 signal，未联网、零模型调用。

```text
PROBE FATAL: Error: [safe-delete] broker denied delete:
path=/Users/a1/Library/Application Support/my-agent-probe/run-mwx4w1wt/copies/copy-race
    at Object.rmdirSync (.../node-safe-delete-shim.cjs:695:9)
    at main (/Users/a1/Desktop/my-agent/scripts/sandbox/probe-qoder.js:598:8)
```

脚本没有崩溃于旧 `:674` 裸解析，但仍被新的未捕获 fixture 删除错误中断；**没有汇总、没有任何 `[PASS]` 行**。因此本轮没有依赖 `sandbox-exec` 的负例被判 PASS，但原因是结果输出前已终止，不能据此宣称负例复验完成，也不能给出 58 项的通过数。

## 4. 必须修与以后修

**无新 P0。**

- **J2-P1-1（P1，接线前修）：探针仍会在 WorkBuddy 外层环境中无汇总退出。**根因是 `GEN-7` 用未捕获的 `fs.rmdirSync` 构造 symlink-race（`probe-qoder.js:598`），被 WorkBuddy safe-delete shim 拒绝，顶层直接 `process.exit(1)`。修法：将每个探针阶段的 fixture/执行错误隔离为该阶段 FAIL 并保留诊断，确保继续到汇总；嵌套环境可用 rename 独立 fixture 构造 inode/symlink 替换，或明确记为未执行/失败，严禁记 PASS。增加“删除/替换 fixture 被拒仍不中断汇总”的自测，并在真实 WorkBuddy 外层环境复跑一次。
- **J2-P2-1（P2，以后修）：`V10-4` 可把嵌套沙盒拒绝当成有效 PID 覆盖。**`coveredV10Pids` 只要求目标 PID 有任意 deny（`probe-qoder.js:873-897`）；`forbidden-sandbox-reinit` 也能满足覆盖，而 `functionalDenies=0` 仍可能让该单项 PASS。修法：排除 `sandbox_apply` / `forbidden-sandbox-reinit` 作为功能运行证据，并要求 V10-1、V10-2、V10-3 本身成功后才接受零功能性拒绝。

## 5. 实际读取与执行记录

实际读取：`tasks/BOARD.md` 本行及规则、`docs/review-r9-j.md` 第 4–5 节、`docs/handoff-r9-g2.md`、`scripts/sandbox/gen-profile.js`、`scripts/sandbox/probe-qoder.js`。未读其他项目文件、`.env` 或任何凭证。

实际执行的 shell 命令仅有上述一次 `node scripts/sandbox/probe-qoder.js`。按本行“其他命令不跑”的限制，未运行 `npm test` 或 `npm run test:integration`。除新增本交付文件和把 R9-J2 行状态改为“待验收”外，未修改任何文件。
