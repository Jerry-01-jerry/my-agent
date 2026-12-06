'use strict';

const { randomUUID } = require('node:crypto');
const { captureThought } = require('../providers/chat-display');

const topicContract = '只交一个 JSON 对象，例如 {"roundtable":{"size":"substantial","uncertainty":"decomposition","topic":"要决定的具体问题","alternatives":["按业务环节拆，各环节负责自己的校验","按数据生命周期拆，统一负责校验"]}}。uncertainty 取 requirement 或 decomposition；按用户原话写出两种不同且可执行的拆法。';

function userIntent(text) {
  if (/(?:不要|不需要|不用|无需|不必|跳过|取消|别)(?:再|额外)?(?:召集|召开|开|组织|用)?(?:一次|一场|个)?圆桌/u.test(text)) return 'declined';
  const requests = [
    /(?:召集|组织|召开|开|发起|举行|来|要求|需要|想要|要)(?:一次|一场|一个|个|一下)?圆桌(?!图标|布局|按钮|界面|页面)/u,
    /(?:^\s*(?:请)?|用)圆桌(?:讨论|比较|商量|$)/u,
    /(?:比较|对比|比一比)(?:一下)?(?:两种|不同的?|这两种)?(?:任务)?拆(?:分方[案式]|法)/u,
    /一起(?:商量|讨论)/u,
  ];
  const requested = text.split(/[，,。！？；;\n]/u).some(clause => {
    return requests.some(pattern => {
      const match = pattern.exec(clause);
      return match && !/(?:不要|不用|无需|不必|不想|别|不|跳过|取消)(?:再|另外|单独|专门)?$/u.test(clause.slice(0, match.index));
    });
  });
  return requested ? 'requested' : null;
}

function requestTopic(value) {
  if (!value || value.size !== 'substantial' || !['requirement', 'decomposition'].includes(value.uncertainty)) return null;
  if (!Array.isArray(value.alternatives) || !value.alternatives.every(nonempty)
    || new Set(value.alternatives.map(option => option.trim())).size < 2) return null;
  return nonempty(value.topic) ? value.topic.trim() : null;
}
function nonempty(value) { return typeof value === 'string' && Boolean(value.trim()); }

async function runRoundtable({ goal, topic, alternatives, peers, leader, rounds, ask, decide, emit }) {
  const id = randomUUID();
  const event = (type, fields) => emit({ type: 'roundtable:' + type, roundtableId: id, ...fields });
  const phase = name => event('phase', { phase: name });
  const base = { goal, topic, alternatives };
  const turn = (speakerId, streamText) => {
    const messageId = randomUUID();
    const thought = captureThought();
    return {
      progress: {
        onDelta(text) {
          thought.answer();
          if (streamText) event('delta', { speakerId, messageId, text });
        },
        onReasoning(text) {
          thought.add(text);
          event('delta', { speakerId, messageId, text, reasoning: true });
        },
      },
      finish: text => event('speak', { speakerId, messageId, text, ...thought.finish() }),
    };
  };
  const speak = async (peer, stage, data) => {
    const reply = turn(peer.id, stage !== 'reproduce');
    const answer = await ask(peer, stage, data, reply.progress);
    if (!nonempty(answer)) throw Error('圆桌成员没有交出内容：' + peer.id);
    reply.finish(answer);
    return answer;
  };
  if (peers.length < 2 || peers.length > 3 || new Set(peers.map(p => p.family)).size !== peers.length) {
    throw Error('圆桌需要 2–3 家不同厂商的就绪讨论成员');
  }
  event('start', { topic, participants: [leader.id, ...peers.map(p => p.id)] });
  let status = 'failed';
  try {
    phase('blind_draft');
    const proposals = [];
    for (const peer of peers) proposals.push({ member: peer.id, proposal: await speak(peer, 'blind_draft', base) });
    const critiques = [];
    for (let i = 0; i < (rounds === 1 ? 1 : 2); i++) {
      phase('cross_critique');
      const replies = [];
      for (const peer of peers) {
        const reply = await speak(peer, 'cross_critique', { ...base, others: proposals.filter(p => p.member !== peer.id), previousRounds: critiques });
        replies.push({ member: peer.id, reply });
      }
      critiques.push(replies);
    }
    phase('leader_decide');
    const reply = turn(leader.id, false);
    const decision = await decide({ ...base, proposals, critiques }, reply.progress);
    if (!nonempty(decision?.conclusion) || !nonempty(decision.reason) || !nonempty(decision.question)
      || !Array.isArray(decision.options) || decision.options.length < 2 || !decision.options.every(nonempty)
      || new Set(decision.options).size !== decision.options.length || !decision.options.includes(decision.expected)) {
      throw Error('圆桌负责人缺少结论、理由或可独立作答的复现题');
    }
    reply.finish(`${decision.conclusion}\n\n${decision.reason}`);
    phase('reproduce');
    const checker = peers.find(p => p.family !== leader.family);
    const raw = await speak(checker, 'reproduce', { goal, topic, question: decision.question, options: decision.options });
    const check = JSON.parse(raw);
    if (check?.answer !== decision.expected || !nonempty(check.reason)) throw Error('圆桌关键结论未被独立复现，请负责人重新核对分歧');
    status = 'verified';
    return { topic, alternatives, conclusion: decision.conclusion, reason: decision.reason, check, checker: checker.id, rounds: critiques.length };
  } finally { event('end', { status }); }
}

const instructions = {
  blind_draft: '独立比较两种拆法，给出一个简明方案和依据。',
  cross_critique: '指出其他方案的关键缺陷、成立条件或反例。不要投票。',
  reproduce: '根据原始约束独立推导，返回 JSON {"answer":"所选选项原文","reason":"独立推导过程"}。',
  plan_review: [
    '对照用户原话审查计划。核对任务能否交付用户要求的结果、有没有遗漏、任务拆分和写入范围是否合适。',
    '宿主自动运行测试，只按退出码判定。每个功能结束时，程序安排异厂成品复核，通过后出合并卡。计划无需另派测试、复核或合并任务。用户授权的复核员由宿主调度。',
    '仅当按此计划实施会交付错误或遗漏的结果时驳回，指出具体哪条用户要求受影响。用户没有明确要求的换行、文案措辞和排版细节不构成驳回理由。',
    '返回 JSON {"pass":true,"reason":"具体依据"}。需要改动时 pass 为 false。',
  ].join('\n'),
};
module.exports = { topicContract, userIntent, requestTopic, runRoundtable, instructions };
