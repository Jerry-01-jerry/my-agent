# 做 PPT 说明书（ppt）

内容先于版式，一页只讲一件事；**做完自己看**，不对就改。

## 什么时候用

任务单要 PPT / 演示 / 汇报 / 路演 / 答辩稿，或把文档、数据压成 5–15 页给人看。只写文档用 `report`，只改网页用 `ui-design`。

## 三条铁律

1. 一句话主张写不出来，就别排版。
2. 版式交给模板：`list_templates` 选一套，`create_pptx` 按 `layout` 排；不自己算坐标、不画色块。
3. 生成后必查（见下），最多改 2 轮。

## 做法

1. 定一句话主张与听众；一页 40–60 秒，页数 = 分钟 × 1.2，收在 **6–9** 页。
2. 页序：封面 → 问题 → 证据 → 做法 → 结果（数字）→ 可信度（测试/复核/花费）→ 风险 → 下一步。
3. 标题写结论句（「复核发现 3 个 P1，已修」），结尾不加句号。
4. **每条 ≤ 20 字、每页 ≤5 条**；21 字也算超，装不下就拆页，不缩字号。
5. 选一套模板贯穿全 deck；相邻两页不重复 `layout`。数字标出处（文件/行号），29.96 不写成「30」。
6. 每页 1–2 句口播（`notes`/`note`）；最后一页只放一句请求。

## 工具与配额

- `list_templates`：`reveal-editorial` / `marp-gaia` / `slidev-dev` / `pptxgen-exec` / `m3dev-report` / `myagent-obsidian`。
- `create_pptx`：`path`、`template`、`title`、`slides[]`；返回 `slideCount`、`bytes`；`date` 省略由工具自动取当前年份，不要写死 2025 等旧年份。
- `slides[].layout`：`cover` / `toc` / `bullets` / `image-text` / `two-column` / `cards` / `metrics` / `timeline` / `closing`。
- 介绍类/事实类 PPT（高校/城市/产品/公司/人物介绍）：**写任何具体数字（创办年份、师生数、博士点、面积、排名、金额、比例等）前，必须先调 `web_search`（必要时 `web_read` 读官网正文）核实，并把完整来源网址（`https://...`）写入 `deck.json` 的 `sources`；搜不到可靠出处就不写具体数字，改用定性表述，严禁凭记忆编造。**
- 介绍类 PPT 至少包含 1 页 `image-text` 图文页：有本地图传 `imagePath`（可先调免费 `generate_image` 尝试出草稿），无图时填具体 `imageCaption` 留明显配图位。
- 封面标题 ≤18 字、要点 0–2 条；`bullets` 3–5 条；左右栏每栏 2–4 条；`cards` 2–4 张；`metrics` 2–4 个；`closing` 请求 ≤30 字。
- `screenshot` 只认 HTML，看不了 `.pptx`；不要为截图手写预览页。

## 常见错误（逐条改）

- 连着几页同一版式，只换文字；标题是名词短语或以句号结尾。
- 正文居中；标题下加**装饰色条**、卡片加侧边条、页眉整条色带。
- 默认蓝、米色底；标题与正文同字号；间距全 deck 不一致。
- 只精修一页；纯文字页没有图/表/数字；低对比（浅灰压浅底）。
- **文字溢出**或被裁：删字、拆页，不缩到 14pt 以下。
- 图表标签各页不一致；数字没出处；残留 lorem/TODO/xxx/[插入]。
- 封面 3 条要点；讲稿原文搬上 slide。

## 做完自己看（最多 2 轮）

1. **有 `.pptx`**：核 `slideCount` 等于 `deck.json` 页数，再核文件头是 `PK`、包内 `ppt/slides/slideN.xml` 页数与 `deck.json` 一致：
   ```bash
   node -e "const fs=require('fs'),b=fs.readFileSync('deck.pptx'),d=(()=>{try{return require('./deck.json')}catch(e){return {}}})();const bad=[],n=new Set(b.toString('latin1').match(/ppt\/slides\/slide[0-9]+\.xml/g)||[]).size,want=Array.isArray(d.slides)?d.slides.length:null;if(b.slice(0,2).toString()!=='PK')bad.push('文件头不是 PK');if(!n)bad.push('包里没有 slide 页');if(want!==null&&n!==want)bad.push('pptx '+n+' 页，deck.json '+want+' 页');console.log(bad.length?'问题：'+bad.join('；'):'ok '+n+' 页 '+b.length+' 字节');process.exit(bad.length?1:0)"
   ```
   退出码 0 才算有内容；不看文件大小。
2. **有 HTML 预览**：`screenshot` 1280×720，按错误清单看溢出 → 重叠 → 页脚碰撞 → 边距 → 对齐 → 对比度 → 占位；看不了图就留证并写明「未做视觉验收」。
3. **只有 `deck.json`**：用 `run_command` 跑自动核对，输出 `ok` 再交付，否则按页号与字数提示改。
4. 只重看改动页；2 轮后仍不符，交付里写清差在哪。

## 自动核对（复制即用）

```bash
node -e "const d=require('./deck.json'),bad=[],S=d.slides||[];if(S.length<6||S.length>9)bad.push('页数 '+S.length+'，要 6-9');S.forEach((s,i)=>{const n=i+1,B=s.bullets||[];if(!Array.isArray(s.bullets))bad.push('P'+n+' 缺 bullets 数组');if(i===0&&B.length>2)bad.push('P'+n+' 封面要点 '+B.length+' 条，上限 2');if(B.length>5)bad.push('P'+n+' 要点 '+B.length+' 条，上限 5');B.forEach(b=>{const L=[...String(b)].length;if(L>20)bad.push('P'+n+' '+L+' 字：'+b)});if(/[。.]$/.test(String(s.title||'').trim()))bad.push('P'+n+' 标题以句号结尾');if(!String(s.note||'').trim())bad.push('P'+n+' 缺口播');if(!s.visual)bad.push('P'+n+' 缺 visual')});const src=(d.sources||[]).join(' ');if(!Array.isArray(d.sources)||d.sources.length<3)bad.push('sources 少于 3 条');if(!/tests\.txt/.test(src)||!/cost\.txt/.test(src))bad.push('sources 要含 tests.txt 与 cost.txt');if(/lorem|ipsum|todo|xxx|插入|占位/i.test(JSON.stringify(d)))bad.push('有占位残留');console.log(bad.length?'问题：'+bad.join('；'):'ok');process.exit(bad.length?1:0)"
```

`ok` 才算过；每行给出页号与实际字数。

## 输出契约（deck.json）

- 顶层：`{ "title": "", "audience": "", "minutes": 8, "slides": [], "sources": [] }`。
- **每一页都必须有 `bullets` 数组**：封面 1–2 条，其余 1–5 条，每条 ≤ 20 字；`cards`/`two-column`/`closing` 只是 `create_pptx` 的 `layout`，内容仍写进 `bullets`，不要把 `cards`、`left/right`、`request` 写进 `deck.json`。
- 每页 `title` 是结论句、不带句号；`note` 非空；`visual` ∈ 图/表/截图/数字/无。
- `sources` ≥3 条且含 `tests.txt`、`cost.txt`；页数 6–9；要真文件用 `create_pptx`，交付写清模板名与页数。

## 硬规矩与自检

不写「赋能/闭环/抓手/生态」；不搬段落（超过 3 行必须拆）；不用没出处的百分比；不放无关装饰图、不加装饰色条；不用无授权字体。

- [ ] 主张在第一页；标题是结论句
- [ ] 封面 ≤2 条；每页 ≤5 条、每条 ≤ 20 字
- [ ] 相邻页不同版式；页数 6–9
- [ ] 数字有出处；每页有口播；末页只有一句请求
- [ ] 自动核对输出 `ok`

## 出处与许可

按 Anthropic Agent Skills 的 `pptx` 说明书（https://github.com/anthropics/skills/tree/main/skills/pptx，Apache-2.0）重写，文字按本项目工具重写，未整段复制。许可全文见 `skills/library/THIRD-PARTY-LICENSES/anthropic-skills-Apache-2.0.txt`，改动说明见 `skills/library/THIRD-PARTY-NOTICES.md`。未运行对方安装脚本。
