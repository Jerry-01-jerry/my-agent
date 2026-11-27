# R9-P2 交付

## 起因

二期 L1 冻结了事件契约，但「事件日志如何被读成两个视图」和「`*Ref` 与 `host.logRef` 如何被安全读取」还没有实现。群聊和任务窗目前各自算自己的状态，事实已经落盘、气泡漏写时无人补齐，视图一旦缓存丢失就只能重建出近似结果；「查看依据」也没有统一入口，无从判断一次读取是否越过了作用域边界。

本行按 `docs/round9-phase2-arch.md` §4–§4.3 与 §6 L2 行补齐 L2：新增证据存储（内容寻址记录 + 日志源 + 鉴权读取）和投影（任务视图、群聊视图、气泡模板与补写）。不改 `project/member-events.js`，不接 `run.js`，不动界面。

## 改了什么

- `project/member-evidence.js`（新，487 行）。`openEvidenceStore({dataDir, spaceId, now, secrets})` 在宿主私有目录下建 `spaces/<spaceId>/records/`（0700）与 `evidence/`，返回 `putRecord / readEvidence / registerSource / appendSourceLines / setRetention / readRegistry / close`。记录写成 `records/<sha256>.json`（0600，`O_NOFOLLOW`，`nlink===1`，属主与普通文件身份校验），内容为 `{schemaVersion, kind, version, scope, payload}` 且不含时间戳，因此同内容必得同散列。`putRecord` 落盘前校验种类、版本、作用域形态与 payload 字段白名单；同名文件字节不一致时按内容自重写，篡改用例因此可复位。`readEvidence({eventId, kind, context, events})` 先核验窗口身份（`context.authorized`）、空间、绑定纪元与运行作用域，再取事件自身的 `host.logRef` 或对应的 `host[kind+'Ref']`，逐项比对归属后只返回白名单字段并脱敏；无权与不存在对外返回同一个冻结对象 `{ok:false, reason:'unavailable'}`。已授权但源被删略、到期或丢失时返回带 `reason` 的墓碑；散列、种类、版本、作用域不符或路径是符号链接时返回 `{ok:false, reason:'invalid'}`。日志源登记表 `evidence-sources.json`（0600，临时文件 + rename）记录 `sourceType / bindingEpoch / runId / retention / lineCount`，`sourceId` 必须整串匹配 `^[a-z0-9-]{1,64}$`，`record` 为 1 基安全整数，路径从不来自调用方。
- `project/member-views.js`（新，412 行）。纯函数投影：`buildViews(events, {throughSeq})` 返回 `{lastSeq, task, chat}`，另有 `buildTaskView / buildChatView / statusOf / renderBubble / missingBubbles / appendMissingBubbles / BUBBLE_RULES`。输入按 `host.seq` 排序、按 `eventId` 与 `seq` 双去重、`throughSeq` 截断，不改入参。任务视图把运行级事实按 `runId` 归到该运行的任务上（先到先暂存、任务建好后回放），状态由标记的最大 `seq` 决定，依次判开放问题、已回答待恢复、暂停，再落到发布、撤销、结束、失败、取消、交付、复核的终态；用量按单位汇总非空 `amount`，`released` 单列，`quality==='unknown'` 单独计数。群聊视图只读 `bubble.rendered`，按 `bubbleId` 与 `factEventId` 各去重一次，文案逐字取自已落盘事件。气泡模板是 13 条动作的冻结表，`renderBubble` 只用事件字段拼文案，按码点截断到 64 KiB，`missingBubbles` 找没有同 `factEventId` 气泡的事实，`appendMissingBubbles` 以 `causationId=factEventId` 逐条补写并返回 `{appended, pending}`。
- `test/r9-member-views.js`（新，746 行）。18 条回归，覆盖两次回放深相等、缓存丢失后回放到同一 `seq`、按 `seq/eventId` 去重、状态按 `seq` 推进、一问一答同线程、气泡漏写补齐与重复补写只留一条、超长文案按码点截断、金额汇总、引用缺失时视图仍可复原、内容寻址与私有权限、篡改与符号链接被拒、种类/版本/作用域校验、三种墓碑、同群正确行与跨群/跨运行的同一结果、无日志指针的内联依据、`sourceId` 规则与单写者、凭证不落明文。
- `test/unit.js` 增加一行，在 `runMemberNoteTests` 之后调用 `runMemberViewTests`。

## 验证结果

先写测试再实现：首跑全红（0 通过），实现后同一专项运行 18 条全绿。修红过程中发现并修掉三处自身缺陷：夹具漏传 `action` 导致 `INVALID_EVENT`；把顶层 `causationId` 断言到 `host` 上；超长文案用例的输入本身超过 L1 的 64 KiB 上限（改为「字段合规、模板拼接后越界」）。

| 命令 | 结果 |
|---|---|
| `node test/r9-member-views.js` | 18 通过，0 失败 |
| `npm test` | 323 通过，0 失败 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 42 通过，0 失败，7 个真机用例按默认配置跳过 |

本机 shell 里 `ELECTRON_RUN_AS_NODE=1` 会让 `electron` 以纯 node 运行，`app` 为 `undefined`，故集成测试按上一行的写法去掉该变量运行；这与 R9-P1F 的记录一致。工作区的 `.env`、登录凭证文件未读取或复制，真实模型调用为零，外部网络调用为零。

## 冻结说明

- **记录**。`records/<sha256>.json` 的文件名是 `canonicalize({schemaVersion, kind, version, scope, payload})` 的 SHA-256。种类封闭为 `tree / diff / findings / checkpoint / snapshot`，每种只允许固定字段（如 `tree` 必填 `summary`，可选 `fileCount`、`extensions`）。`version` 为 ≥1 的安全整数。`payload` 的值只能是字符串（≤64 KiB）、安全整数、布尔、`null` 或字符串数组。作用域与事件的 `spaceId`、`bindingEpoch` 必须相等，记录里非 `null` 的定位字段必须与事件同名字段相等，因此跨运行必然读不到。
- **依据读取**。`readEvidence` 只接受事件 ID 与允许的依据类型，从不接收路径。`kind === 'log'` 读 `host.logRef` 指向的源行；`host.logRef` 为 `null` 的宿主事件返回随事件持久化的内联依据，字段为 `host` 去掉 `eventId / seq / recordedAt / logRef / verifiedFamily`。其余种类读 `host[kind+'Ref']`，引用里的 `kind` 必须与请求的种类相符。源行字段按源类型白名单（`runtime-log: message, level, at`；`test-output: command, exitCode, at, tail`；`transcript: speaker, text, at`）。返回的字段一律脱敏：宿主秘密按字面量整串替换，凭证签名按类别替换，两者都全局替换（L1 的 `redactText` 只替换首个匹配，故此处自带实现）。
- **墓碑**。`retention` 取 `live / redacted / expired`。已授权但文件缺失或 `record` 超出登记行数返回 `{ok:false, tombstone:true, reason:'missing'}`，`retention` 非 `live` 返回同形的 `redacted` / `expired`。调用方凭事件 ID 与序号继续显示原事件，不因依据消失而丢行。
- **投影**。两个视图可只凭事件重建，全流程无外部调用与网络。任务视图的水位停在最后一条事实，气泡只推进群聊视图，因此补写气泡不改变任务视图。`bubble.rendered` 的文案只由冻结模板生成，已落盘的气泡在回放时逐字重放而不重新渲染。视图按 `eventId` 与 `seq` 双去重，同一条事实即使被补写两次也只显示一条。比较与回执仍由 L1 负责，本行不重复实现 JCS、SHA-256 与凭证扫描（记录散列复用 L1 导出的 `canonicalize`）。
- **未接线**。本行不改 `project/member-events.js`、`project/run.js` 与界面，新增模块除测试入口外没有生产调用点；验收后可另行接线。
