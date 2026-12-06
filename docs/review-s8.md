Node 版本：复审终端 `v22.23.2`；老板真跑环境 `v24.22.1`（`docs/real-run-s8.log:1`）

# S8 审查（3D 办公室 + 聊天 App + 打包）

**结论：P1 4 条、P2 1 条。** 真跑日志中的 14 项检查全部通过，但 3D 测试直接调用状态 store，聊天测试注入假 Key 且绕过界面切换路径，C6F 只验证配置持久化；均未覆盖下面的生产与打包链路。

## P1

### P1-1：C6 全局排除 `*.md`，最新版 Harness 包没有负责人 Skill，项目执行必失败

Harness 的打包白名单虽包含 `skills/**/*`，随后又用 `!**/*.md` 排除了全部 Markdown（`package.json:68-78`）。复审直接读取最新版 `build/dist/mac-arm64/my-agent.app/Contents/Resources/app.asar`，结果为：**`skills` 下文件数 0，`skills/leader/SKILL.md` 不存在**。

该文件不是可选文档：项目运行前会调用 `loadLeaderSkill()`，文件缺失返回 `SKILL_MISSING`（`project/run.js:725-755`），派发入口检查失败后直接返回（`project/run.js:7437-7439`）；autonomy v2 调用负责人前也会直接失败（`project/run.js:4817-4820`）。因此 DMG 虽能启动、配置也能落盘，核心项目规划/派发仍不可用。

同一排除规则也存在于 CLI 打包脚本（`build/make-cli-package.js:41-42`），当前 `build/dist-cli/stage/skills/` 没有任何文件，导致 `load_skill` 无法列出或读取随包说明书（`workers/harness-tools.js:1348-1406`）。应显式保留运行时所需的 `skills/**/SKILL.md` 及关联资产，并从解包后的 ASAR、临时目录安装的 CLI 各跑一条真实核心流程，而不只检查启动和 `--stub`。

### P1-2：打包后的聊天 App 没有可用凭据来源，干净机器无法配置或调用任何模型

聊天 App 的可用性检测走 `availabilityOf()`（`apps/chat/service.js:41-75`），该函数只检查环境变量/`.env`（`providers/index.js:87-96`）；发送时又走普通 `provider.chat`，没有注入 `hostConfig`（`apps/chat/service.js:219-229`）。例如 DeepSeek、Kimi 的 `chat()` 都只通过 `env.get()` 取 Key（`providers/deepseek.js:78-89`；`providers/kimi.js:122-155`），不会读取主应用 B2 的 safeStorage 凭据。

同时，聊天 App 的设置只有默认厂商和系统提示词，没有 API Key 配置入口（`apps/chat/store.js:11-14`；`apps/chat/renderer.js:458-474`），C6 又明确排除了所有 `.env`（`build/electron-builder-chat.yml:51-52`）。`docs/handoff-b5.md:52-55` 也把接入宿主密钥源列为“后续可接”，但 C6 并未完成。

结果是全新安装 DMG 的用户只会看到所有模型未配置，且没有界面可补 Key；只有手工设置进程环境变量的开发者才能使用。这与独立可分发聊天 App 的核心目标冲突。应在主进程接入同一凭据仓库并在发送时使用 `loadHostReviewerConfig`/安全的 `projectChat` 通道，或提供独立的密钥设置界面；补“无环境变量、仅 safeStorage 有 Key”的打包后发送测试。

### P1-3：C5 只注册了 3D 状态 store，真实成员事件、圆桌事件和 HUD 数据均未接入

主进程仅创建 `office3dRuntime` 并注册窗口（`main.js:3648-3676`）。全仓库生产代码没有任何 `office3dRuntime.store.applyMemberEvent()` 或 `applyRoundtableEvent()` 调用；这两个方法的生产调用只存在于 store 自身，其他调用均在专项测试中。`updateHud()` 同样没有生产调用方，注册时也没有传 `onAction`（`main.js:3648-3652`）。

因此真实写代码、测试、复核、限流和 A2 圆桌流程不会驱动 3D 场景，成员会一直停留在默认 `idle`（`ui/office3d/state.js:56-63,155-174`），会议不会开始，额度和待确认项也一直为空。界面虽然显示“成员动作由真实事件驱动”（`ui/office3d/index.html:35`），实际只是静态场景。

`test/c5-office3d.js:73-147` 手工调用 store 写入理想事件，只验证状态机本身，不验证事件来源。应在主进程订阅真实 group/leader/project/roundtable 事件并做唯一适配，补从真实事件发射器到 3D 窗口状态的集成测试。

### P1-4：B5 界面切换厂商后仍沿用旧厂商模型，核心的“随时切换模型”会请求错误模型

界面 `selectProvider()` 在已有会话中只更新 `providerId`，没有清空或更新 `model`（`apps/chat/renderer.js:171-179`）。发送时，服务发现 `conv.providerId === effectiveProviderId`，便优先沿用 `conv.model`（`apps/chat/service.js:175-188`）。由于界面已经提前把厂商改成新值，旧厂商的模型名现在会被误认为新厂商的有效模型。

复审按界面完全相同的两步顺序做了最小复现：第一轮 DeepSeek 使用 `deepseek-flash`；随后只执行 `updateConversation(..., { providerId: 'kimi' })`，第二轮实际调用参数为 **`provider: kimi, model: deepseek-flash`**。真实 API 通常会返回模型不存在或请求失败。

`test/b5-chat-app.js:124-153` 直接在 service 层把 `providerId` 从 DeepSeek 改为 Kimi，没有经过 renderer 的预先 `updateConversation`，所以掩盖了该问题。应在切换厂商时原子地重置为新厂商默认模型，或让 service 根据“切换前的厂商”判断旧模型不可复用，并增加 renderer → IPC → service 的切换回归测试。

## P2

### P2-1：3D 窗口内开关与设置页使用两份状态，窗口内关闭在重启后会被覆盖

3D 窗口的“关闭/开启”直接调用 `office3d:set-enabled`（`ui/office3d/scene.js:1179-1209`），只更新 `ui-office3d.json`，不会同步 C2 的 `settingsStore.officeEnabled`。但下次启动时，主进程又无条件执行 `office3dRuntime.store.setEnabled(initialSettings.officeEnabled)`（`main.js:3828-3833`），用设置页中的旧值覆盖 3D 窗口保存的状态。

因此专项测试中的“新建 store 后能读回持久化值”在独立 store 层成立（`test/c5-office3d.js:151-178`），但经过真实主进程启动序列后并不成立。老板在 3D 窗口关闭渲染，重启应用后可能又被重新开启，设置页也显示相反状态。应只保留一个权威设置源，由 `settingsStore` 统一持久化并广播给 3D runtime，或让两个入口都调用同一设置更新事务。
