'use strict';

const path = require('node:path');
const { createPrivateDirectory, readPrivateFile, persistReplace } = require('./member-evidence');

function decisionJournal(root, binding) {
  const dir = path.join(root, 'member-decisions');
  createPrivateDirectory(dir);
  const key = require('node:crypto').createHash('sha256')
    .update(JSON.stringify([binding.spaceId, binding.bindingEpoch])).digest('hex');
  const file = path.join(dir, key + '.json');
  return {
    read() {
      try { return JSON.parse(readPrivateFile(file)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
    },
    save(rows) { persistReplace(file, JSON.stringify(rows) + '\n'); },
  };
}

function currentDecisions(rows) {
  const superseded = new Set(rows.filter(r => ['auto_approved','replanned'].includes(r.status)).map(r => r.replaces));
  return rows.filter(r => ['decided','auto_approved','replanned'].includes(r.status) && !superseded.has(r.id))
    .map(({ id, userWords, block }) => ({ id, userWords, block }));
}

function decisionPrompt({ words, memberId, tasks, records, goal, outcome }) {
  return [
    '这是成员私聊的需求裁决。仅输出一个 JSON 对象。',
    '核对原话、决定、涉及的所有任务、红线及已完成的交付。只动同一写手一块且无冲突可选 approve。',
    '有旧决定冲突选 conflict；涉及他人、范围不清或红线选 scope。指出冲突原话，给推荐及两种选择的代价。',
    '返回 {"decision":"approve|conflict|scope","taskId":"原任务ID","summary":"一句整理","priorId":0,"reason":"理由","recommendation":"推荐","keepCost":"保留代价","changeCost":"修改代价"}。priorId 为冲突记录编号，无则为 0。',
    JSON.stringify({ memberId, userWords: words, goal, tasks: tasks.map(t => ({ id: t.id, memberId: t.providerId,
      title: t.title, instruction: t.instruction, files: t.writeScope })), records, outcome }),
  ].join('\n');
}

function parseDecision(text, tasks, memberId, previous) {
  let v;
  try { v = JSON.parse(text); } catch { return null; }
  if (!v || !['approve','conflict','scope'].includes(v.decision) ||
      !['summary','reason','recommendation','keepCost','changeCost'].every(k => typeof v[k] === 'string' && v[k].trim()) ||
      !Number.isSafeInteger(v.priorId) || (v.priorId !== 0 && !previous.some(r => r.id === v.priorId))) return null;
  const task = tasks.find(t => t.id === v.taskId && t.providerId === memberId);
  if (!task || v.decision === 'scope') return { ...v, decision: 'scope', task };
  if (v.priorId && v.decision === 'approve') return { ...v, decision: 'conflict', task };
  return { ...v, task };
}
module.exports = { decisionJournal, currentDecisions, decisionPrompt, parseDecision };
