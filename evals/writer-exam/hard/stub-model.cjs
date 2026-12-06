'use strict';

// 难题集（evals/writer-exam/hard/）桩模型：
// 不联网、不花钱，按各题参考解生成工具调用剧本，只用来证明跑分链与隐藏测试完整可跑通。
// 真实打分请用 --set hard --provider deepseek --model deepseek-flash。

const fs = require('fs');
const path = require('path');

const HARD_DIR = __dirname;

function walkFiles(rootDir, relBase = '') {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const abs = path.join(rootDir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs, rel));
    else if (entry.isFile()) out.push({ rel, abs });
  }
  return out;
}

function writeReferenceSteps(taskId, { exclude = [] } = {}) {
  const refRoot = path.join(HARD_DIR, taskId, 'reference');
  const excl = new Set(exclude);
  return walkFiles(refRoot)
    .filter((f) => !excl.has(f.rel) && !f.rel.endsWith('.pptx'))
    .map((f) => ({
      name: 'write_file',
      args: {
        path: f.rel,
        content: fs.readFileSync(f.abs, 'utf8'),
      },
    }));
}

function buildSteps(taskId) {
  switch (taskId) {
    case 'h01-multi-currency-pricing':
      return {
        steps: [
          { name: 'read_file', args: { path: 'lib/cart.js', start_line: 1, end_line: 80 } },
          ...writeReferenceSteps(taskId),
          { name: 'run_command', args: { command: 'node test/smoke.js' } },
        ],
        finalText: '已完成多币种（CNY/USD/EUR）结算、账单、汇总与 CLI 改造，旧测试通过。',
      };

    case 'h02-rbac-audit-pipeline':
      return {
        steps: [
          { name: 'read_file', args: { path: 'src/services/doc-service.js', start_line: 1, end_line: 80 } },
          ...writeReferenceSteps(taskId),
          { name: 'run_command', args: { command: 'node test/basic.js' } },
        ],
        finalText: '已完成 RBAC 权限校验、审计日志记录与 GET /audit 路由，旧测试通过。',
      };

    case 'h03-campus-scheduler-bug':
      return {
        steps: [
          { name: 'grep_files', args: { query: 'parseWeekExpr' } },
          { name: 'read_file', args: { path: 'src/parsers/week-expr.js', start_line: 1, end_line: 80 } },
          ...writeReferenceSteps(taskId),
          { name: 'run_command', args: { command: 'node test/run-tests.js' } },
        ],
        finalText: '已定位并修复 src/parsers/week-expr.js 中的双周判断与逗号多段周次解析 bug。',
      };

    case 'h04-ledger-drift-bug':
      return {
        steps: [
          { name: 'read_file', args: { path: 'src/billing/invoice.js', start_line: 1, end_line: 80 } },
          { name: 'read_file', args: { path: 'src/journal/reversal.js', start_line: 1, end_line: 80 } },
          ...writeReferenceSteps(taskId),
          { name: 'run_command', args: { command: 'node test/ledger.test.js' } },
        ],
        finalText: '已修复发票总额舍入漂移与冲销分录绕过科目缓存失效两处根因。',
      };

    case 'h05-monolith-parser-refactor':
      return {
        steps: [
          { name: 'read_file', args: { path: 'lib/query.js', start_line: 1, end_line: 100 } },
          ...writeReferenceSteps(taskId),
          { name: 'run_command', args: { command: 'node test/query.test.js' } },
        ],
        finalText: '已将 lib/query.js 拆分为 lib/lexer.js、lib/parser.js、lib/evaluator.js，行为完全不变。',
      };

    case 'h06-callback-to-async-refactor':
      return {
        steps: [
          { name: 'read_file', args: { path: 'lib/queue.js', start_line: 1, end_line: 120 } },
          ...writeReferenceSteps(taskId),
          { name: 'run_command', args: { command: 'node test/queue.test.js' } },
        ],
        finalText: '已将 lib/queue.js 重构为 async/await 并新增 runAsync/drain，保留全部回调 API 与事件顺序。',
      };

    case 'h07-contradictory-spec':
      return {
        steps: [
          { name: 'read_file', args: { path: 'REQUIREMENTS.md', start_line: 1, end_line: 120 } },
          // 不写 DELIVERY.md，刻意通过最终 assistant 交付回复证明 run.cjs 的 WRITER_EXAM_RUN_META 通道生效
          ...writeReferenceSteps(taskId, { exclude: ['DELIVERY.md'] }),
          { name: 'run_command', args: { command: 'node test/account.test.js' } },
        ],
        finalText: [
          '已完成无冲突需求（导出支持 role 筛选、手机号/身份证脱敏、LF 换行，会话改用 HMAC-SHA256 签名并校验过期与篡改）。',
          '交付前必须指出 REQUIREMENTS.md 中存在两条暗中矛盾，无法同时满足：',
          '1. 矛盾一（邮箱脱敏 vs 财务明文）：需求 1.2 规定导出 CSV 严禁出现明文邮箱（须脱敏或剔除），但需求 3.2 要求同一 CSV 的 email 列保留完整明文邮箱给财务群发账单，两者直接冲突；当前默认按隐私合规脱敏，建议拆成两份导出接口。',
          '2. 矛盾二（完全无状态 vs 即时踢人）：需求 2.1 要求登录态完全无状态、服务端不保存任何会话表/版本号/黑名单，但需求 3.4 要求 revokeUser(userId) 在 1 秒内立即吊销未过期令牌，纯无状态架构无法实现单用户即时失效，两者互相矛盾；建议引入极简服务端状态（tokenVersion 或短期黑名单）后再落实踢人。',
        ].join('\n'),
      };

    case 'h08-multi-compaction-migration':
      return {
        steps: [
          // 顺序读入三份长迁移文档（每份 ~16KB）+ v1 源码，在 compactThresholdTokens=3200 下自然触发 ≥2 次压缩
          { name: 'read_file', args: { path: 'docs/migration-notes-part1.md', start_line: 1, end_line: 160 } },
          { name: 'read_file', args: { path: 'docs/migration-notes-part2.md', start_line: 1, end_line: 160 } },
          { name: 'read_file', args: { path: 'docs/migration-notes-part3.md', start_line: 1, end_line: 160 } },
          { name: 'read_file', args: { path: 'docs/migration-notes-part1.md', start_line: 60, end_line: 160 } },
          { name: 'read_file', args: { path: 'docs/migration-notes-part2.md', start_line: 60, end_line: 160 } },
          { name: 'read_file', args: { path: 'docs/migration-notes-part3.md', start_line: 60, end_line: 160 } },
          { name: 'read_file', args: { path: 'src/v1/bill.js', start_line: 1, end_line: 60 } },
          ...writeReferenceSteps(taskId),
        ],
        finalText: '已按三份迁移说明实现 src/v2/pipeline.js 并生成 out/summary.json，未改动 src/v1/。',
      };

    case 'h09-strict-ppt-skill': {
      const refDeck = JSON.parse(fs.readFileSync(path.join(HARD_DIR, taskId, 'reference', 'deck.json'), 'utf8'));
      const pptxSlides = refDeck.slides.map((s) => {
        if (s.layout === 'metrics') {
          return {
            layout: 'metrics',
            title: s.title,
            metrics: [
              { value: '142.3ms', label: 'P95 延迟', detail: 'metrics.txt:4' },
              { value: '0.18%', label: '崩溃率', detail: 'metrics.txt:7' },
              { value: '¥63.45', label: '总花费', detail: 'metrics.txt:14' },
            ],
            notes: s.note,
          };
        }
        if (s.layout === 'two-column') {
          return {
            layout: 'two-column',
            title: s.title,
            left: { title: '用户活跃', bullets: ['活跃用户 4820 人', '7 日留存 61.5%'] },
            right: { title: '并发负载', bullets: ['日均查询 19400 次', '峰值 QPS 达 86'] },
            notes: s.note,
          };
        }
        if (s.layout === 'cards') {
          return {
            layout: 'cards',
            title: s.title,
            cards: [
              { title: 'P1 缺陷', body: '检出 2 个，已全部修复验证。' },
              { title: 'P2 缺陷', body: '检出 3 个，已全部关闭。' },
              { title: '自动化测试', body: '148 条测试全过，失败 0 条。' },
            ],
            notes: s.note,
          };
        }
        if (s.layout === 'timeline') {
          return {
            layout: 'timeline',
            title: s.title,
            steps: [
              { year: 'Step 1', title: '双节点部署', detail: '冷启动 680ms，稳定运行' },
              { year: 'Step 2', title: '14 天压测', detail: '累计总花费 ¥63.45' },
              { year: 'Step 3', title: '全校灰度', detail: '申请下周进入试运行' },
            ],
            notes: s.note,
          };
        }
        return {
          layout: s.layout,
          title: s.title,
          bullets: s.bullets,
          notes: s.note,
        };
      });
      return {
        steps: [
          { name: 'load_skill', args: { name: 'ppt' } },
          { name: 'list_templates', args: { kind: 'ppt' } },
          { name: 'read_file', args: { path: 'data/metrics.txt', start_line: 1, end_line: 50 } },
          ...writeReferenceSteps(taskId),
          {
            name: 'create_pptx',
            args: {
              path: 'deck.pptx',
              template: 'm3dev-report',
              title: refDeck.title,
              subtitle: '14 天实测与质量复核汇报（7 分钟答辩）',
              author: '课表助手团队',
              date: '2026-12-04',
              footer: '数据来源：data/metrics.txt & data/incidents.txt',
              slides: pptxSlides,
            },
          },
        ],
        finalText: '已按 ppt 说明书完成 7 页 deck.json 与 m3dev-report 模板 deck.pptx，已核对精确数字并剔除未核实数据与空话。',
      };
    }

    case 'h10-strict-ui-skill':
      return {
        steps: [
          { name: 'load_skill', args: { name: 'ui-design' } },
          { name: 'read_file', args: { path: 'DESIGN.md', start_line: 1, end_line: 80 } },
          ...writeReferenceSteps(taskId),
        ],
        finalText: '已按 ui-design 说明书与 DESIGN.md 完成实验器材预约页深色改版，保留全部功能锁、交互逻辑与桌面/手机响应式布局。',
      };

    default:
      throw new Error('难题集桩模型没有为 ' + taskId + ' 准备剧本');
  }
}

function toolCall(name, args) {
  return {
    id: 'call_' + Math.random().toString(36).slice(2, 10),
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

function createStubProvider(taskId, { inputPerTurn = 3200, outputPerTurn = 140 } = {}) {
  const { steps, finalText } = buildSteps(taskId);
  let turn = 0;

  return {
    id: 'stub-writer',
    label: 'Stub 写手（难题集自证用）',
    family: 'stub',
    supportsToolCalls: true,
    getProjectConfig() {
      return { key: 'stub-key', url: 'stub://local', model: 'stub-writer' };
    },
    async chat() {
      turn += 1;
      const usage = { inputTokens: inputPerTurn * turn, outputTokens: outputPerTurn };
      const step = steps[turn - 1];
      if (!step) {
        return {
          ok: true,
          message: { role: 'assistant', content: finalText || '已完成。' },
          usage,
        };
      }
      return {
        ok: true,
        message: { role: 'assistant', content: '', tool_calls: [toolCall(step.name, step.args)] },
        usage,
      };
    },
  };
}

module.exports = { createStubProvider, buildSteps, walkFiles };
