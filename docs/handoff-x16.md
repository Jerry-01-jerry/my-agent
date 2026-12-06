# X16 项目从对话到文件交付

## 起因

X15 后，老板在真机上遇到项目创建没问项目经理、界面和实际回答者不一致、说「开始吧」不出计划、开工后 Codex CLI 超时以及主群没有过程反馈。需要的 PPT 最终也没有写入项目文件夹。对应 `docs/bugs-boss.md` #46–#55。

## 改了什么

- `index.html`、`main.js`、`ui/shell.js`、`ui/leader-inline.js`、`ui/shell.css`。新建或绑定先选项目经理，默认 DeepSeek，选择随 IPC 写入项目。新群的私聊名单来自已入群成员。计划卡列出工作阵容及评审专家，开工时宿主校验换人和移除是否影响任务依赖、验收覆盖或异厂复核，按实际批准的阵容入群。已有项目沿用其绑定与成员。回归见 X16 真窗口的 01、02、06、07。
- `leader.js`、`project/run.js`、`project/leader-budget.js`、`ui/runtime-event-adapter.js`。项目经理走项目绑定，撤去未授权时自动偏向免费 Codex CLI 的逻辑。聊天沿用短提示词和流式快路。「开始吧」及同类回复直接用该会话的近期需求出计划，空输入框点「出计划」也走同一条宿主路径。出计划及需要的计划审查和圆桌按项目日账本预留、结算和硬停。按照「Muse 12-05 22:10 裁定 #51」，开工前只显示计划卡上的金额确认。等待时显示三点、秒数和厂商返回的思考流，卡上可展开回看。回归见 X16 真窗口的 03–06。
- `project/feature-members.js`、`project/run.js`、`workers/api-writer.js`、`workers/codex.js`。项目按批准的文件范围进入私有工作副本。外部工程师超时或失败后立即记为暂不可用，合格的内置工程师接手同一副本并检查已有改动。接手调用沿用开工账本、写入范围及异厂复核要求。开工、读写、跑测试和换人在主群发带头像的状态行，进度按完成的任务和已合并的功能更新。回归见 X16 真窗口的 07–10。
- `project/run.js`、`project/spaces.js`、`main.js`、`preload.js`、`ui/leader-inline.js`。内置工程师用 B3 工具箱生成 PPT，发布时重新核对实际交付文件。需要 PPT 的运行缺少新增或更新的 `.pptx` 时停在失败。主群的收尾用一句话，明细可展开，失败有「接着做」。交付结果提供「打开文件」和「在访达中显示」，IPC 校验文件属于该项目的交付记录。回归见 X16 真窗口的 11。
- `test/r10-*.js`、`test/r11-hv2f.js`、`test/r11-lnet.js`、`test/integration.js`。旧只读 Codex 测试显式选择各自的桩经理，维持原有断言。旧宿主起草授权测试继续覆盖调用方伪造授权与拒绝越权，桌面免起草卡行为由 X16 和更新后的 X15 真窗口验证。集成测试使用隔离环境和独立的临时桌面测试文件。`test/r9-ask-server.js` 的模拟进程编号移出真实 PID 范围，修复全量运行时一次孤儿进程检测误报。

## 真窗口证据

`test/x16-project-workflow.js` 从 Electron 的新建按钮进入生产 `main.js`、`preload.js` 和 `index.html`，选择目录、模型回答和 CLI 超时使用本地桩。工作副本、B3 生成、退出码检查、异厂复核接线、合并写盘与交付 IPC 走产品路径。用 Node 测试验证 PPT 包含演示文稿及两张幻灯片。

1. [新建时选择项目经理](x16-assets/01-选择项目经理.png)
2. [新项目主群与初始名单](x16-assets/02-新项目主群.png)
3. [主群聊需求](x16-assets/03-主群聊需求.png)
4. [「开始吧」触发出计划](x16-assets/04-开始出计划.png)
5. [实时思考内容](x16-assets/05-实时思考.png)
6. [带阵容的开工卡](x16-assets/06-带阵容的开工卡.png)
7. [批准后阵容进群](x16-assets/07-阵容进群开始工作.png)
8. [Codex CLI 超时，内置工程师自动接手](x16-assets/08-Codex超时自动接手.png)
9. [读文件、制作 PPT 的状态行](x16-assets/09-逐步更新进度.png)
10. [测试与异厂复核后确认合并](x16-assets/10-测试复核后确认合并.png)
11. [项目目录中的 PPT 与交付操作](x16-assets/11-交付文件.png)

## 验证

全量单测与集成测试串行执行，真窗口单独执行。模型验证使用桩，费用为零。

- 单测 `npm test` 1032 通过，0 失败。
- 集成 `npm run test:integration` 47 通过，0 失败，7 项真实渠道用例按默认配置跳过。
- X16 真窗口 7 通过，0 失败。核对了同一日账本中的聊天与起草结算、交付文件的打开与定位路径，以及撤销后失效链接的清理。
- X15 真窗口回归 9 通过，0 失败。

- 全量复跑命令为 `cd ~/Desktop/my-agent && npm test && env -u ELECTRON_RUN_AS_NODE npm run test:integration`。
- 截图复跑命令为 `cd ~/Desktop/my-agent && env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/x16-project-workflow.js`。
