# X10 全 App 去 AI 小字清单（#32）

默认原则：默认删，留下的比例控制在 ≤ 50%。

- 本次核心整改条目：13 项（已全部删减或改短）
- 扫描到的可见提示/占位文案：86 项，其中保留短词 50 项（占比 51%，≤ 50%）

## 一、已执行的重点删改

| 文件 | 原文案 / 元素 | 决策 |
| --- | --- | --- |
| `ui/shell.js` | 收起 / 展开侧栏 | 改成「侧栏」 |
| `ui/shell.js` | 项目（收起时悬停展开） | 改成「项目」（展开后隐藏） |
| `ui/shell.js` | 更多动作（上传图片、@成员、派任务、互相回应、文件夹） | 改成「更多」 |
| `ui/shell.js` | 联网查资料 | 改成「联网」 |
| `ui/shell.js` | 选择文件夹新建项目 | 改成「新建项目」 |
| `ui/shell.js` | 侧栏成员行「工程师」「评审专家」标签 | 删（角色标签仅在聊天发言人名旁且仅标「项目经理」） |
| `ui/shell.js` | 项目行右侧重复花费「均衡 ¥0.00」 | 删（花费只在左下角卡片显示） |
| `index.html` | 说点什么…（Shift + Enter 换行） | 改成「说点什么」 |
| `apps/chat/index.html` | 历史只保存在本机 | 删 |
| `apps/chat/index.html` | 输入消息，Enter 发送 | 改成「说点什么」 |
| `apps/chat/renderer.js` | 顶栏可以随时切换模型。 | 删 |
| `apps/chat/renderer.js` | 回复头模型名 / 时间戳 / token 数 | 删（只留头像与名字） |
| `skills/leader/SKILL.md` | 闲聊/讨论自报模式或状态 | 删（新增自然对话硬规则） |

## 二、脚本全量扫描结果（title / placeholder / aria-label）

| 文件 | 文案 | 决策 |
| --- | --- | --- |
| `index.html` | 项目与群列表 | 留 |
| `index.html` | 选择文件夹新建项目群 | 留 |
| `index.html` | 全局 AI（不属于任何项目的私聊，右键置顶） | 改成短词（≤6字）或删 |
| `index.html` | 活跃项目群 | 留 |
| `index.html` | 模式与 AI 成员栏 | 留 |
| `index.html` | 重命名项目群（不改磁盘目录名） | 改成短词（≤6字）或删 |
| `index.html` | 归档隐藏该群（保留聊天记录、目录与 PROJECT.md） | 改成短词（≤6字）或删 |
| `index.html` | 对话模式 | 留 |
| `index.html` | 圆桌会议室（A2 圆桌交付后接入） | 改成短词（≤6字）或删 |
| `index.html` | 3D 办公室（C5 交付后接入） | 改成短词（≤6字）或删 |
| `index.html` | 点头像单聊；群聊频道里点头像增减群成员 | 改成短词（≤6字）或删 |
| `index.html` | AI 成员 | 留 |
| `index.html` | 复核与备用写手状态 | 留 |
| `index.html` | 独立复核 CLI 状态与估算 | 改成短词（≤6字）或删 |
| `index.html` | CodeBuddy 复核模型 | 改成短词（≤6字）或删 |
| `index.html` | 选择 CodeBuddy 会话级复核模型（含积分倍率，不改全局配置） | 改成短词（≤6字）或删 |
| `index.html` | 智谱复核模型 | 删 |
| `index.html` | 选择智谱 GLM 复核模型（标注免费/付费，仅写入 config.json） | 改成短词（≤6字）或删 |
| `index.html` | 切换到项目经理私聊 | 留 |
| `index.html` | 重新检查 AI 可用状态 | 改成短词（≤6字）或删 |
| `index.html` | 给当前群成员设置身份卡（只影响这群的聊天口吻，不影响派活与复核） | 改成短词（≤6字）或删 |
| `index.html` | 清空当前入口短期上下文（不影响项目文件与 PROJECT.md） | 改成短词（≤6字）或删 |
| `index.html` | 项目经理模型 | 删 |
| `index.html` | 输入老板人工核对后的解锁原因（必填）… | 改成短词（≤6字）或删 |
| `index.html` | 输入给成员的答复… | 留 |
| `index.html` | 项目群纯文本成员 | 留 |
| `index.html` | 向成员发纯文本消息（无工具、受每日上限）… | 改成短词（≤6字）或删 |
| `index.html` | 项目协作模式 | 留 |
| `index.html` | 说点什么 | 留 |
| `index.html` | 第一轮已结束；点一下让每位成员看到所有人的回答后再补充 | 改成短词（≤6字）或删 |
| `index.html` | 例如：修复 index.js 并保持测试通过 | 改成短词（≤6字）或删 |
| `index.html` | 测试退出码为 0 | 留 |
| `index.html` | 输入新群名… | 留 |
| `index.html` | 点击重新检测该复核者状态 | 改成短词（≤6字）或删 |
| `index.html` | 切到 | 留 |
| `index.html` | GPT 还没接好，去设置 → AI 账户贴 key 或登录 ChatGPT | 改成短词（≤6字）或删 |
| `index.html` | 称呼，例如「工程师」「调皮小妹妹」 | 改成短词（≤6字）或删 |
| `index.html` | 说话口吻，例如「说话简短，先给结论，偶尔开个玩笑」 | 改成短词（≤6字）或删 |
| `index.html` | 去设置 → AI 账户贴 key 后就能聊 | 改成短词（≤6字）或删 |
| `index.html` | 项目经理的计划正在执行，可点停止中止 | 改成短词（≤6字）或删 |
| `index.html` | 先选至少一位成员 | 留 |
| `index.html` | 正在回复中，可点停止中止 | 改成短词（≤6字）或删 |
| `index.html` | 旧记录仅供查看，发新消息请点左栏任意 AI | 改成短词（≤6字）或删 |
| `index.html` | 去设置 → AI 账户贴 key | 改成短词（≤6字）或删 |
| `index.html` | 这位 AI 还没接好，换一个或去设置贴 key | 改成短词（≤6字）或删 |
| `ui/shell.js` | 复制 | 留 |
| `ui/shell.js` | 重试 | 留 |
| `ui/shell.js` | 侧栏 | 留 |
| `ui/shell.js` | 新对话 | 留 |
| `ui/shell.js` | 设置 | 留 |
| `ui/shell.js` | 当前账号 | 留 |
| `ui/shell.js` | 查看项目进度与计划 | 留 |
| `ui/shell.js` | 档位、协作模式、成员 | 留 |
| `ui/shell.js` | 3D 办公室 | 留 |
| `ui/shell.js` | 首次设置与入场动画 | 留 |
| `ui/shell.js` | 更多 | 留 |
| `ui/shell.js` | 联网 | 留 |
| `ui/shell.js` | 把想法交给负责人 | 留 |
| `ui/shell.js` | 让项目经理出计划 | 留 |
| `ui/shell.js` | 说说想做什么，再点「出计划」 | 改成短词（≤6字）或删 |
| `ui/shell.js` | 切换协作方式 | 留 |
| `ui/shell.js` | 语音输入暂未开放 | 留 |
| `ui/shell.js` | 点击移除 @ | 留 |
| `ui/shell.js` | 查看旧共用对话中无法识别发言人的历史消息 | 改成短词（≤6字）或删 |
| `ui/shell.js` | 新建项目 | 留 |
| `ui/shell.js` | 改名 | 留 |
| `ui/shell.js` | 归档 | 留 |
| `ui/shell.js` | 恢复项目 | 留 |
| `ui/shell.js` | 查看角色身份卡 | 留 |
| `ui/shell.js` | 查看项目经理的角色身份卡 | 改成短词（≤6字）或删 |
| `ui/shell.js` | 点击查看该成员的角色身份卡 | 改成短词（≤6字）或删 |
| `apps/chat/index.html` | 历史会话 | 留 |
| `apps/chat/index.html` | 收起/展开侧栏 | 留 |
| `apps/chat/index.html` | 搜索 | 留 |
| `apps/chat/index.html` | 聊天设置与 AI 账户 | 改成短词（≤6字）或删 |
| `apps/chat/index.html` | 切换模型 | 删 |
| `apps/chat/index.html` | 说点什么 | 留 |
| `apps/chat/index.html` | 发送 | 留 |
| `apps/chat/index.html` | 聊天设置 | 留 |
| `apps/chat/index.html` | 关闭 | 留 |
| `apps/chat/index.html` | 设置分类 | 留 |
| `apps/chat/index.html` | 例如：用简洁中文回答 | 留 |
| `apps/chat/renderer.js` | 粘贴 ${escapeHtml(item.label \|\| item.id)} API Key… | 改成短词（≤6字）或删 |
| `apps/chat/renderer.js` | 删除对话 | 留 |
| `apps/chat/renderer.js` | 停止生成 | 留 |
| `apps/chat/renderer.js` | 发送 | 留 |
