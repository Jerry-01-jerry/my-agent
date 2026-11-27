// 中文文案小测（2 道，对应 Skill「中文闲聊/文案：豆包 → DeepSeek」）。
// 豆包与 DeepSeek Flash 各做一次，原文全部保存供 Muse 盲评（不自动判分）。

const COPYWRITING_CASES = [
  {
    id: 'T1',
    name: '英文技术说明翻成通顺中文',
    description: '将一段合成的英文技术文档翻译为自然、准确、通顺的中文，保留必要术语、不漏要点。',
    messages: [
      {
        role: 'system',
        content: '你是资深技术编辑。请只输出翻译后的中文正文，不要附带额外前言或解释。',
      },
      {
        role: 'user',
        content: [
          '请把下面这段英文技术说明翻译成自然、准确、通顺的中文，保留必要的技术术语，不要添油加醋或遗漏要点：',
          '',
          'Offline-First Job Queue: Crash Recovery & Idempotency',
          '',
          'When a worker process terminates unexpectedly mid-execution, any job still marked "in_flight" is not immediately retried. Instead, the coordinator waits for its lease to expire (default: 45 seconds) before moving the record back to "pending" with an incremented attempt counter. Downstream handlers must therefore be idempotent: every job carries a deterministic idempotency key derived from its payload hash, and storage writes should perform an upsert keyed on that token rather than blind insertion. Once a job exceeds three failed attempts, it is quarantined in the dead-letter queue along with the sanitized failure reason so operators can inspect and replay it manually without blocking healthy traffic.',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'T2',
    name: '合成运行结果改写成 3 句话中文总结',
    description: '将一段合成的项目运行结果改写成面向用户的 3 句话简洁中文总结。',
    messages: [
      {
        role: 'system',
        content: '你是面向产品负责人与终端用户的项目助手。回答清晰简洁、不堆术语。',
      },
      {
        role: 'user',
        content: [
          '请把下面这段合成的项目运行结果改写成恰恰 3 句话给用户的中文总结：',
          '- 第 1 句：说明本次完成了什么；',
          '- 第 2 句：说明验证结果、轮数与耗时/开销；',
          '- 第 3 句：说明当前状态以及需要注意的遗留项或下一步建议。',
          '只输出这 3 句话（不要加标题或项目符号）。',
          '',
          '【合成运行结果】',
          '项目：invoice-helper',
          '目标：修复跨月账单统计漏算月末最后一天的问题，并补充 CSV 导出功能',
          '结果：completed（2/3 轮完成）',
          '改动文件：src/report.js、src/csv-export.js、test/report.test.js',
          '第 1 轮：程序测试 exit=0，独立复核（DeepSeek Pro）判定 fail，指出 CSV 字段含英文逗号时未加双引号转义',
          '第 2 轮：写手补齐 CSV 转义与单测，程序测试 exit=0（18 项全部通过，耗时 420ms），独立复核判定 pass',
          '总耗时：1 分 48 秒；累计调用 4 次；总估算花费约 ¥0.12',
          '遗留提示：历史版本遗留的 --legacy-csv 参数已标记弃用但暂未移除，建议下个版本确认无旧脚本依赖后再清理。',
        ].join('\n'),
      },
    ],
  },
];

module.exports = { COPYWRITING_CASES };
