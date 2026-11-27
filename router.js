// 路由：决定这条用户消息交给谁。
// 手动选择优先于自动分类。自动分类用 DeepSeek 只做「分类」，不解题。
//
// 返回值：
//   { provider, reason, mode, routeError? }
//   provider = 'deepseek' | 'openai' | 'kimi' | 'gemini' | 'doubao'
//   mode     = 'chat' | 'web' | 'mixed'
//   reason   = 给界面看的一句话理由
//   routeError = 自动分类失败时的错误码（回退到 DeepSeek 时带上）
const { isValidId } = require('./providers');
const deepseek = require('./providers/deepseek');

// 明确的联网动作词。命中就走 GPT（Codex CLI）联网搜索，不经过分类器 ——
// 搜索是一个独立代码路径，要尽量可靠地触发。
// 只收明确操作词和「最新/今天/最近… + 新闻/动态/价格」这类强意图组合；
// 裸的「最新」「搜」「新闻稿」不收，否则「写个获取最新数据的函数」「读一下桌面上的新闻稿」会被误派去联网。
// 「消息队列」「动态规划」是编程术语，用负向前瞻排除，避免「今天写的消息队列代码」误伤。
// 弱意图（找出处、查论文等 research 类）交给分类器按类别表处理。
const WEB_PATTERN =
  /联网|搜索|搜一下|上网查|查一下最新|查最新|查公开资料|查官方|公开资料|官方来源|核实在线|最新(新闻(?!稿)|版本|价格|消息(?!队列)|资讯|动态(?!规划))|实时(数据|价格|行情)|(今天|今日|最近|刚刚|本周|这周|昨天).{0,8}(新闻(?!稿)|消息(?!队列)|动态(?!规划)|资讯|发布|大事|热点)|(天气|股价|汇率|比分|价格)怎么样|现在.{0,6}(价格|天气|汇率)/;

// 明确的本地文件意图：路径写法，或「读/看…桌面/文件」这类动作。
// 和联网词同时出现才是 mixed。
const LOCAL_PATTERN =
  /~\/|\/Users\/|\/home\/|本地文件|(读|看|打开|列出|整理).{0,15}(桌面|文稿|下载|文件)|(桌面|文稿|下载)(上|里|中)?(有|的|那个|这个)/;

// 是否命中本地文件意图。主进程用它判断 GPT（CLI 模式不支持工具）要不要回退 DeepSeek。
function detectLocal(text) {
  return LOCAL_PATTERN.test(text);
}

// 分类器只输出 category，provider 由下表固定映射 —— 不信任模型随手写的 provider。
// reason 用固定文案（docs/architecture.md §3）。
const CATEGORY_MAP = {
  mixed: { provider: 'deepseek', reason: '同时需要本地文件和公开网页。', mode: 'mixed' },
  live: { provider: 'openai', reason: '需要联网核实最新信息。', mode: 'web' },
  research: { provider: 'openai', reason: '需要检索公开资料并给出来源。', mode: 'web' },
  code: { provider: 'openai', reason: '这条请求需要编程或调试。', mode: 'chat' },
  complex: { provider: 'openai', reason: '这条请求需要多步推理。', mode: 'chat' },
  long: { provider: 'kimi', reason: '需要处理较长的文本。', mode: 'chat' },
  copy: { provider: 'doubao', reason: '这条请求适合中文短文案处理。', mode: 'chat' },
  daily: { provider: 'deepseek', reason: '这是一条日常请求。', mode: 'chat' },
};

const ROUTE_SYSTEM_PROMPT = [
  '你是分类器。把下面这条用户消息分到恰好一个类别，只返回一行 JSON，不要任何多余文字。',
  '格式：{"category":"<类别>","provider":"<模型>","reason":"一句话"}',
  '类别（category）只能是下面之一，对应推荐模型（provider）也写进去：',
  '- code：写、改、调试、评审代码 → openai',
  '- complex：多步推导、架构设计、复杂权衡 → openai',
  '- long：长文写作、总结长材料、整理多文档 → kimi',
  '- copy：起标题、短文案、口语润色 → doubao',
  '- live：查最新新闻、版本、价格、实时数据 → openai',
  '- research：找公开文档、论文、出处、引用 → openai',
  '- daily：简单问答、日常建议、看单个本地文件 → deepseek',
].join('\n');

// 调 DeepSeek 分类。只回 category，不求解。
async function classify(text) {
  const res = await deepseek.chat(
    [
      { role: 'system', content: ROUTE_SYSTEM_PROMPT },
      { role: 'user', content: text },
    ],
    { mode: 'route' }
  );
  if (!res.ok) return { ok: false, error: res.error };

  const content = (res.message.content || '').trim();
  let obj;
  try {
    // 有的模型会把 JSON 包在 ```json 代码块里，剥一层再 parse
    const cleaned = content
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/, '')
      .trim();
    obj = JSON.parse(cleaned);
  } catch (_) {
    return { ok: false, error: 'BAD_ROUTE_JSON' };
  }
  return { ok: true, category: obj.category };
}

async function autoSelect(text, opts = {}) {
  const web = WEB_PATTERN.test(text);
  const local = LOCAL_PATTERN.test(text);

  if (web && local) {
    return { ...CATEGORY_MAP.mixed };
  }
  if (web) {
    return { ...CATEGORY_MAP.live };
  }

  // DeepSeek 处于额度冷却时跳过分类器，避免无效调用已耗尽提供商
  if (opts && opts.quotaService && typeof opts.quotaService.isOnCooldown === 'function') {
    if (opts.quotaService.isOnCooldown('deepseek', 'deepseek')) {
      return {
        provider: 'deepseek',
        reason: 'DeepSeek 处于额度冷却，跳过自动分类。',
        mode: 'chat',
        routeError: 'QUOTA',
      };
    }
  }

  const cls = await classify(text);
  if (!cls.ok) {
    return {
      provider: 'deepseek',
      reason: '自动分派失败，交由 DeepSeek 处理。',
      mode: 'chat',
      routeError: cls.error,
    };
  }
  const mapped = CATEGORY_MAP[cls.category];
  if (!mapped) {
    return {
      provider: 'deepseek',
      reason: '自动分派失败，交由 DeepSeek 处理。',
      mode: 'chat',
      routeError: 'UNKNOWN_CATEGORY',
    };
  }
  // 命中本地文件意图但分类器判为联网类时，走混合拆分，不把本地任务送给联网执行者。
  if (mapped.mode === 'web' && local) {
    return { ...CATEGORY_MAP.mixed };
  }
  return { ...mapped };
}

async function selectProvider(userMessage, manualSelection = 'auto', opts = {}) {
  if (manualSelection && manualSelection !== 'auto') {
    if (!isValidId(manualSelection)) {
      return { provider: null, reason: '无效的选择。', mode: null, invalid: true };
    }
    // 手动模式不经过分类器，但明确的操作词仍要识别（§3）：
    // 混合任务直接给拆分提示；手动选 GPT 或 Gemini 命中联网词走 web；
    // 手动选其他家搜索则普通对话 + 未联网提示（主进程发 notice）。
    const web = WEB_PATTERN.test(userMessage);
    const local = LOCAL_PATTERN.test(userMessage);
    if (web && local) {
      return { ...CATEGORY_MAP.mixed };
    }
    if (web && (manualSelection === 'openai' || manualSelection === 'gemini')) {
      return { provider: manualSelection, reason: '手动选择。', mode: 'web' };
    }
    return {
      provider: manualSelection,
      reason: '手动选择。',
      mode: 'chat',
      ...(web ? { webRequested: true } : {}),
    };
  }
  return autoSelect(userMessage, opts);
}

module.exports = { selectProvider, CATEGORY_MAP, detectLocal };
