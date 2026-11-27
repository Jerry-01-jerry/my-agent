# 第七轮 B 步：负责人自己找执行文件夹 + Notion 工作日志（Muse 2026-11-24 16:20）

适用：任务板 R7B-A（实现）、R7B-B（复核）、R7B-C（真机）。禁止同前：不读/写 .env 与任何凭据文件，不 codex logout，不加 --yolo/bypass，报告不写 key。

## 任务 1：负责人自己找在哪个文件夹执行

场景：老板在「闲聊」的负责人窗口发一个项目类任务（如「把桌面上那个计算器项目的 bug 修了」），没有绑定目录。

1. 扫描由**主进程程序**做，不是 AI 读文件：只看 ~/Desktop、~/Documents、~/Downloads（沿用 config.json 白名单），深度 ≤2，只收集**目录名 + 最后修改时间 + 项目特征标记**（是否有 package.json / .git / README / *.py / index.html，只判存在，不读内容），上限 200 条。
2. 跳过：禁读清单（.ssh、.codex、.qoder-cn、.kimi-code、Library、钥匙串、node_modules、隐藏目录）、my-agent 自身及其祖先。含 .env/密钥类文件的目录可以列出但标「含敏感文件，不能在此执行」，不得被推荐。
3. 把「目标 + 这份名单」交给负责人现有大脑（GPT 只读，禁联网，不给 -C 家目录，提示词里只有名单），输出：建议 1 个 + 备选 ≤2 个，各带一句理由；都不像就说「没找到」。
4. 负责人窗口弹卡片：「建议在：~/Desktop/xxx（理由）」，按钮「用这个」「换一个」（列备选）「手动选择」（原系统选择框）。点「用这个」→ 走现有 createSpace 校验（嵌套、禁选目录、敏感文件拒绝等一个不少），已有群就切过去，没有就建新项目群，然后用原目标自动出草稿。
5. 确认前零写入、零工人调用；写入仍只限确认的那一个文件夹。普通闲聊任务（不像项目工作）不触发扫描。
6. 回归：扫描不读文件内容（合成目录 + 断言未 open 非目录文件）、禁读清单与 my-agent 被跳过、敏感目录不被推荐、上限 200、确认前零写入、「用这个」走 createSpace 全部校验。

## 任务 2：Notion 工作日志

1. 每次项目运行结束（完成/达到轮限/已停止/失败），**主进程**写一行到「my-agent 工作日志」。不额外调任何模型，内容全部取自程序已生成的五段式总结与运行数据。
2. 凭据：NOTION_API_KEY、NOTION_DATABASE_ID 走与其他 key 相同的宿主配置通道；不进 renderer/事件/日志/磁盘/任何子进程 env。缺 key → 跳过，运行结果里一行「未配置 Notion，已跳过记录」。
3. API：Notion-Version `2025-09-03`。先 `GET /v1/databases/{NOTION_DATABASE_ID}` 取 data_sources[0].id 并缓存（当前应为 421b7cb9-0d8c-819b-b50a-000bf20de7f9，不要写死），再 `POST /v1/pages`，parent 用 `{type:"data_source_id", data_source_id}`。实现前按 developers.notion.com 官方文档核对字段格式。只允许主机 api.notion.com、redirect:'error'、超时 15 秒。
4. 列映射：目标(title)=用户目标；日期=结束时间；项目(select)=文件夹名；项目路径(text)=displayPath（~ 开头）；结果(select)=已完成/达到轮限/已停止/失败；轮数「X/Y」；改动文件=文件名+行数（不写 diff 正文）；测试=exit 码与是否隔离；复核=复核者与结论；输入token/输出token/调用数(number)；遗留；运行ID。文本每格 ≤2000 字。表结构（项目改 select、加项目路径）由 Muse 在 R7B-C 前改好，程序不改表结构。
5. 失败处理：网络/5xx 重试 1 次；401/403/404（object_not_found = 表未加到连接）不重试；运行结果里显示「Notion 记录失败：原因」，**绝不影响运行结果**。成功显示「已记入 Notion」。
6. 回归（假 fetch）：四种结果各写一行、字段格式正确、请求体无 diff/无 key、假 key 不出现在 renderer/日志/磁盘/子进程 env、非白名单主机与重定向被拒、失败不改运行结果、缺 key 跳过。

## 任务 3：R7-G 遗留

集成第 35 条（真实 Codex 写手）改为默认跳过，只有环境变量 RUN_REAL_CODEX=1 时才跑；跳过时输出里写明「已跳过（设 RUN_REAL_CODEX=1 运行）」，计数单列。
