'use strict';

const modes = Object.freeze(['auto', 'group', 'independent']);
const tiers = Object.freeze(['best', 'balanced', 'budget']);
const lineTiers = { best: 'best', balanced: 'default', budget: 'economy' };

function qualityTier(value) {
  if (value === 'economy') return 'budget';
  return tiers.includes(value) ? value : 'balanced';
}

// Classify planned actions, including plain-language requests used by older planners.
function planReviewReason(tier, { goal, tasks, risks = [] }) {
  if (tier === 'budget') return null;
  if (tier === 'best') return '最好档：逐份审查负责人计划';
  if (tasks.length > 5) return '均衡档：子任务超过 5 项';
  if (risks.some(r => ['delete', 'spend'].includes(r)) || tasks.some(t => t.deletes?.length || t.deletePaths?.length || t.requiresPayment === true)) {
    return '均衡档：计划涉及删除或支出';
  }
  const planned = [goal, ...tasks.flatMap(t => [t.title, t.instruction])].filter(Boolean).join('\n');
  const actions = planned.replace(/(?:禁止|不得|不可|不能|不许|不要|无需|不涉及|不)(?:删除|移除|付费|花钱|付款|购买)/g, '');
  if (/删除|移除.{0,16}文件|购买|付费调用|产生费用|花钱|付款|充值|订购|\b(?:delete|purchase|spend|charge)\b/i.test(actions)) return '均衡档：计划涉及删除或支出';
  return null;
}
module.exports = { modes, tiers, lineTiers, qualityTier, planReviewReason };
