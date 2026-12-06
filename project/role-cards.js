'use strict';

const fs = require('node:fs');
const path = require('node:path');

const positions = {
  leader: ['负责人', '听懂需求、发任务单、判断交付是否满足需求。', '用户原话、决定记录、交付物和测试、复核、花费结论。', '只读规划和交付判定。', '目标与验收标准明确的任务单，或交付判定。', '写文件、替成员设计修法或批准红线。'],
  writer: ['写手', '完成分给你的那一块。', '任务单、获准的私有副本与相关验收反馈。', '本次获准的副本工具。', '任务单指定的产物、验证结果与待确认项。', '操作其他成员的文件，替用户发布或扩大授权。'],
  tester: ['测试员', '从公开接口独立构造可执行验收测试。', '接口包、验收标准、公开入口和获准测试路径。', '盲测文本通道，由宿主执行测试。', '可运行的测试文件及对应验收项。', '查看实现或修改实现，决定发布。'],
  reviewer: ['复核员', '按任务单逐项验收，每项给出证据。', '冻结的交付物、验收条目与宿主测试结果。', '本次获准的只读复核通道。', '逐项证据和结论，审美取舍标为请用户看。', '代替写手改动、推翻测试退出码或批准合并。'],
};

function buildRoleCard(role, task = {}) {
  const [roleLabel, duty, canSee, canUse, mustDeliver, outOfScope] = positions[role] || positions.writer;
  return { role, roleLabel, duty, canSee, canUse, mustDeliver, outOfScope,
    taskBlock: task.title || task.goal || '等待本次分工',
    acceptance: task.acceptanceText || (task.acceptanceIds || []).join('、') || '以本次任务单的验收标准为准',
    styleNote: task.styleChoice || '沿用用户已定风格',
  };
}

function roleCardText(c) {
  const lines = ['【角色身份卡 · ' + c.roleLabel + '】', '职责：' + c.duty, '能看到什么：' + c.canSee,
    '能用什么工具：' + c.canUse, '交出什么：' + c.mustDeliver, '不归你管：' + c.outOfScope,
    '这次的活：' + c.taskBlock, '验收：' + c.acceptance, '风格：' + c.styleNote];
  return lines.join('\n');
}

function formatRoleCardForPrompt({ role, task = {} }) {
  const lines = [roleCardText(buildRoleCard(role, task))];
  if (role === 'writer' && (/界面|视觉|网页|排版|配色/.test(task.title || task.goal || '') ||
      task.writeScope?.some(file => /\.(?:css|html|jsx|tsx|vue|svelte)$/i.test(file)))) {
    lines.push(fs.readFileSync(path.join(__dirname, '../skills/library/ui-design/SKILL.md'), 'utf8'));
  }
  return lines.join('\n').trimEnd();
}

function leaderOutcome(round, budget) {
  return {
    deliveries: (round?.tasks || []).filter(t => t.capability === 'text' && t.status === 'succeeded')
      .map(t => ({ id: t.id, text: String(t.text || t.resultText || '').slice(0, 2000) })),
    files: (round?.diff?.files || []).map(f => f.path),
    test: round?.testResult?.ran ? round.testResult.exitCode === 0 : null,
    review: round?.reviewResult?.ok ? round.reviewResult.verdict : null,
    spend: budget?.spendTotalsByUnit || {},
  };
}

function deliveryJudgment(value, outcomes) {
  if (!Array.isArray(outcomes) || !outcomes.length || !value || typeof value !== 'object' ||
      Object.keys(value).some(k => !['verdict', 'reason'].includes(k)) ||
      !['met','unmet','needs_owner'].includes(value.verdict) || typeof value.reason !== 'string' ||
      !value.reason.trim() || value.reason.length > 1000) return null;
  if (value.verdict === 'met' && !outcomes.every(o => o.test === true && o.review === 'pass')) return null;
  return { verdict: value.verdict, reason: value.reason.trim() };
}

module.exports = { deliveryJudgment, buildRoleCard, roleCardText, formatRoleCardForPrompt, leaderOutcome };
