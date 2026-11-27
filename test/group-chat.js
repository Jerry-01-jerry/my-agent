// 阶段① 群聊单元测试（纯逻辑 + 注入假 provider 调度 + 真实 providers/kimi.js 60s 滑动窗口）
// 可独立运行 `node test/group-chat.js`，也由 `test/unit.js` 统一调用。
const assert = require('assert');
const http = require('http');
const {
  filterAndOrderMembers,
  parseMentions,
  resolveRoundTargets,
  buildGroupMessages,
  formatMemberFailure,
  createGroupChat,
  TRUNCATION_MARKER,
} = require('../group-chat');
const kimi = require('../providers/kimi');
const { detectLocal } = require('../router');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeRegistry(handlers = {}, availabilityMap = {}) {
  const labels = {
    deepseek: 'DeepSeek',
    openai: 'GPT',
    kimi: 'Kimi',
    gemini: 'Gemini',
    doubao: '豆包',
  };
  const calls = [];
  const avail = {
    deepseek: { authKind: 'apiKey', available: true },
    openai: { authKind: 'cli', available: true },
    kimi: { authKind: 'apiKey', available: true },
    gemini: { authKind: 'apiKey', available: true },
    doubao: { authKind: 'apiKey', available: true },
    ...availabilityMap,
  };

  function makeProvider(id) {
    const prov = {
      id,
      label: labels[id],
      async chat(messages, options = {}) {
        const snapshotMsgs = JSON.parse(JSON.stringify(messages));
        calls.push({ id, messages: snapshotMsgs, options });
        if (handlers[id]) {
          return handlers[id](snapshotMsgs, options, calls);
        }
        const text = `${labels[id]} 回复`;
        if (options.onDelta) options.onDelta(text);
        return { ok: true, message: { role: 'assistant', content: text } };
      },
    };
    if (id === 'kimi') {
      prov.replayAssistant = kimi.replayAssistant;
    }
    return prov;
  }

  const map = {};
  for (const id of Object.keys(labels)) map[id] = makeProvider(id);

  return {
    calls,
    avail,
    getProvider: (id) => map[id] || null,
    availabilityOf: async (id) => avail[id] || { authKind: 'apiKey', available: false, error: 'NO_KEY' },
    getProviderStatus: async () =>
      Object.keys(labels).map((id) => {
        const a = avail[id] || { authKind: 'apiKey', available: false };
        return {
          id,
          label: labels[id],
          authKind: a.authKind || 'apiKey',
          availability: a.available === true ? 'ready' : a.available === false ? 'unavailable' : 'unknown',
          ...(a.error ? { error: a.error } : {}),
          hasKey: a.available === true,
        };
      }),
  };
}

function startKimiFakeServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch (_) {}
      requests.push({ body, headers: req.headers });
      handler(body, req, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port + '/chat/completions',
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function runGroupChatTests(test) {
  console.log('— 群聊（阶段①）：成员过滤、@ 解析与队列 —');

  await test('群聊：成员过滤只留 ready、按固定顺序排列并去重；空选拒绝', async () => {
    const ordered = filterAndOrderMembers(
      ['doubao', 'kimi', 'deepseek', 'kimi', 'unknown', 'openai'],
      ['openai', 'deepseek', 'doubao']
    );
    assert.deepStrictEqual(ordered, ['deepseek', 'openai', 'doubao']);

    const emptyRes = resolveRoundTargets({
      text: '大家好',
      selectedIds: [],
      readyIds: ['deepseek', 'kimi'],
    });
    assert.strictEqual(emptyRes.ok, false);
    assert.strictEqual(emptyRes.error, 'EMPTY_MEMBERS');

    const reg = makeFakeRegistry();
    const gc = createGroupChat({ ...reg, detectLocal });
    const sendEmpty = await gc.send({ text: '大家好', memberIds: [] });
    assert.strictEqual(sendEmpty.ok, false);
    assert.strictEqual(sendEmpty.error, 'EMPTY_MEMBERS');
    assert.strictEqual(reg.calls.length, 0);
  });

  await test('群聊：多个 @ 去重与固定顺序、大小写不敏感、中文紧跟动词、英文后接字母数字不匹配', async () => {
    const p1 = parseMentions('@Gemini @gpt @GEMINI @deepseek 一起评一下');
    assert.deepStrictEqual(p1.mentionedIds, ['deepseek', 'openai', 'gemini']);
    assert.deepStrictEqual(p1.unknownMentions, []);

    const p2 = parseMentions('@豆包帮我起个标题，再让@GPT写个函数');
    assert.deepStrictEqual(p2.mentionedIds, ['openai', 'doubao']);
    assert.deepStrictEqual(p2.unknownMentions, []);

    const p3 = parseMentions('@GPT4 和 @GPT_pro 以及 @deepseek2 看看');
    assert.deepStrictEqual(p3.mentionedIds, []);
    assert.deepStrictEqual(p3.unknownMentions, ['GPT4', 'GPT_pro', 'deepseek2']);

    const p4 = parseMentions('@openai @doubao');
    assert.deepStrictEqual(p4.mentionedIds, ['openai', 'doubao']);
    assert.deepStrictEqual(p4.unknownMentions, []);
  });

  await test('群聊：未知 @ 拒绝发送不触发全员；邮箱 @ 当普通字符；全部/部分无效目标处理', async () => {
    const reg = makeFakeRegistry({}, {
      gemini: { authKind: 'apiKey', available: false, error: 'NO_KEY' },
    });
    const gc = createGroupChat({ ...reg, detectLocal });

    // 未知 @（拼写错误）→ 拒绝，不触发全员
    const unk = await gc.send({ text: '@Kmi 帮我看看', memberIds: ['deepseek', 'openai', 'kimi'] });
    assert.strictEqual(unk.ok, false);
    assert.strictEqual(unk.error, 'INVALID_MENTION');
    assert.strictEqual(reg.calls.length, 0);

    // 已知但未勾选 / 不可用且全部目标无效 → 拒绝，不触发全员
    const unchecked = await gc.send({ text: '@Kimi 说说看', memberIds: ['deepseek', 'openai'] });
    assert.strictEqual(unchecked.ok, false);
    assert.strictEqual(unchecked.error, 'NO_VALID_TARGETS');
    assert.strictEqual(reg.calls.length, 0);

    const unavailable = await gc.send({ text: '@Gemini 说说看', memberIds: ['deepseek', 'gemini'] });
    assert.strictEqual(unavailable.ok, false);
    assert.strictEqual(unavailable.error, 'NO_VALID_TARGETS');
    assert.strictEqual(reg.calls.length, 0);

    // 邮箱地址里的 @ 视为普通字符 → 正常发给全部勾选成员
    const emailRun = await gc.send({ text: '联系 alice@gpt.com 讨论方案', memberIds: ['deepseek', 'kimi'] });
    assert.strictEqual(emailRun.ok, true);
    assert.deepStrictEqual(emailRun.queue, ['deepseek', 'kimi']);
    await emailRun.done;
    assert.deepStrictEqual(reg.calls.map((c) => c.id), ['deepseek', 'kimi']);

    // 部分有效 + 部分未勾选：只调有效目标并生成提示 notice
    const partial = await gc.send({ text: '@DeepSeek @Kimi 对比一下', memberIds: ['deepseek'] });
    assert.strictEqual(partial.ok, true);
    assert.deepStrictEqual(partial.queue, ['deepseek']);
    assert.ok(partial.warnings.length > 0);
    await partial.done;
    assert.strictEqual(reg.calls.length, 3);
    assert.strictEqual(reg.calls[2].id, 'deepseek');
    const state = gc.getState();
    assert.ok(state.messages.some((m) => m.kind === 'notice' && m.text.includes('Kimi')));
  });

  await test('群聊：模型回复里的 @ 不触发新调用；上一轮 @ 不影响继续讨论', async () => {
    const reg = makeFakeRegistry({
      deepseek: async () => ({ ok: true, message: { role: 'assistant', content: '我觉得 @Kimi @GPT 应该补充一下。' } }),
      openai: async () => ({ ok: true, message: { role: 'assistant', content: 'GPT 观点。' } }),
      kimi: async () => ({ ok: true, message: { role: 'assistant', content: 'Kimi 观点。' }, meta: { reasoning: '思考1' } }),
    });
    const gc = createGroupChat({ ...reg, detectLocal });

    // 未完成过一轮时不能继续
    const earlyCont = await gc.continueRound({ memberIds: ['deepseek', 'openai'] });
    assert.strictEqual(earlyCont.ok, false);
    assert.strictEqual(earlyCont.error, 'NO_TOPIC');

    // 第 1 轮只 @DeepSeek，DeepSeek 回复里带 @Kimi @GPT，但不会触发额外调用
    const r1 = await gc.send({ text: '@DeepSeek 先起个头', memberIds: ['deepseek', 'openai', 'kimi'] });
    assert.strictEqual(r1.ok, true);
    await r1.done;
    assert.deepStrictEqual(reg.calls.map((c) => c.id), ['deepseek']);

    // 第 2 轮「让大家互相回应」：不沿用上一轮 @，按固定顺序调全部勾选成员，且不插伪造 user 消息
    const r2 = await gc.continueRound({ memberIds: ['kimi', 'deepseek', 'openai'] });
    assert.strictEqual(r2.ok, true);
    assert.deepStrictEqual(r2.queue, ['deepseek', 'openai', 'kimi']);
    await r2.done;
    assert.deepStrictEqual(reg.calls.map((c) => c.id), ['deepseek', 'deepseek', 'openai', 'kimi']);

    const userMsgs = gc.getState().messages.filter((m) => m.kind === 'user');
    assert.strictEqual(userMsgs.length, 1, '继续讨论不得插入伪造的用户消息');
  });

  console.log('— 群聊（阶段①）：历史投影、Kimi 回灌与预算裁剪 —');

  await test('群聊：每家收到正确角色和署名历史，第一轮并行互不可见，尾部自己 assistant 后补 user 提示', async () => {
    const reg = makeFakeRegistry({
      deepseek: async () => ({ ok: true, message: { role: 'assistant', content: 'DS第一轮' } }),
      openai: async () => ({ ok: true, message: { role: 'assistant', content: 'GPT第一轮' } }),
    });
    const gc = createGroupChat({ ...reg, detectLocal });

    const r1 = await gc.send({ text: '方案 A 还是 B？', memberIds: ['deepseek', 'openai'] });
    await r1.done;

    // 同轮第 1 位 DeepSeek：system + user([用户] ... \n [本次轮到] DeepSeek)
    const dsCall1 = reg.calls[0].messages;
    assert.strictEqual(dsCall1[0].role, 'system');
    assert.ok(dsCall1[0].content.includes('DeepSeek'));
    assert.strictEqual(dsCall1.length, 2);
    assert.strictEqual(dsCall1[1].role, 'user');
    assert.ok(dsCall1[1].content.includes('[用户] 方案 A 还是 B？'));
    assert.ok(dsCall1[1].content.includes('[本次轮到] DeepSeek'));

    // 同轮第 2 位 GPT：R9-UI2 起第一轮并行，看不到 DeepSeek 同轮回答
    const gptCall1 = reg.calls[1].messages;
    assert.strictEqual(gptCall1.length, 2);
    assert.strictEqual(gptCall1[1].role, 'user');
    assert.ok(gptCall1[1].content.includes('[用户] 方案 A 还是 B？'));
    assert.strictEqual(gptCall1[1].content.includes('[DeepSeek] DS第一轮'), false, '第一轮并行时不得看到同轮他人回答');
    assert.ok(gptCall1[1].content.includes('[本次轮到] GPT'));
    assert.ok(gptCall1[0].content.includes('同时独立作答'), '并行轮 system 应说明同时独立作答');

    // 继续讨论：第 2 轮先 GPT（单选 GPT 测「尾部是自己 assistant 时补最后一条 user」）
    const r2 = await gc.continueRound({ memberIds: ['openai'] });
    await r2.done;
    const gptCall2 = reg.calls[2].messages;
    assert.strictEqual(gptCall2[0].role, 'system');
    assert.strictEqual(gptCall2[1].role, 'user');
    assert.ok(gptCall2[1].content.includes('[DeepSeek] DS第一轮'));
    assert.strictEqual(gptCall2[2].role, 'assistant');
    assert.strictEqual(gptCall2[2].content, 'GPT第一轮');
    assert.strictEqual(gptCall2[3].role, 'user');
    assert.ok(gptCall2[3].content.includes('原议题：方案 A 还是 B？'));
    assert.ok(gptCall2[3].content.includes('[本次轮到] GPT'));
  });

  await test('群聊：首位发言者 system 提示不提“前面的人”，后续发言与继续讨论保留前文衔接提示（R4-A）', async () => {
    const reg = makeFakeRegistry({
      deepseek: async () => ({ ok: true, message: { role: 'assistant', content: 'DS观点' } }),
      openai: async () => ({ ok: true, message: { role: 'assistant', content: 'GPT观点' } }),
    });
    const gc = createGroupChat({ ...reg, detectLocal });

    const r1 = await gc.send({ text: '推荐一部科幻片', memberIds: ['deepseek', 'openai'] });
    await r1.done;

    // 第 1 轮并行：两位都拿“同时独立作答”提示，不宣称是第一位、也不提别人的本轮内容
    const firstSys = reg.calls[0].messages[0].content;
    assert.ok(firstSys.includes('同时独立作答'), '并行轮应说明本轮同时独立作答');
    assert.strictEqual(firstSys.includes('第一位发言'), false, '并行轮不得自称第一位发言');
    assert.strictEqual(firstSys.includes('前面'), false, '并行轮提示词不得提“前面”');
    assert.strictEqual(firstSys.includes('别人'), false, '并行轮提示词不得提“别人”');
    assert.strictEqual(firstSys.includes('其他 AI 成员'), false, '并行轮提示词不得提“其他 AI 成员”');

    const secondSys = reg.calls[1].messages[0].content;
    assert.ok(secondSys.includes('同时独立作答'), '同轮第 2 位也是并行作答');
    assert.strictEqual(secondSys.includes('结合前面的讨论'), false, '并行轮不得要求结合本轮前面发言');

    // 继续讨论（同一议题）：即使排在队列第 1 位，前面已有历史讨论，仍保留衔接提示
    const r2 = await gc.continueRound({ memberIds: ['deepseek'] });
    await r2.done;
    const contSys = reg.calls[2].messages[0].content;
    assert.ok(contSys.includes('结合前面的讨论'));

    // 新一轮用户提问的第 1 位：明确是本轮第一位，不提“前面”或“别人”
    const r3 = await gc.send({ text: '换个话题，推荐一部喜剧片', memberIds: ['deepseek', 'openai'] });
    await r3.done;
    const newRoundFirstSys = reg.calls[3].messages[0].content;
    assert.ok(newRoundFirstSys.includes('同时独立作答'), '新话题第一轮同样是并行轮');
    assert.strictEqual(newRoundFirstSys.includes('前面'), false, '并行轮不得提“前面”');
    assert.strictEqual(newRoundFirstSys.includes('别人'), false, '并行轮不得提“别人”');
    const newRoundSecondSys = reg.calls[4].messages[0].content;
    assert.ok(newRoundSecondSys.includes('同时独立作答'));
  });

  await test('群聊：Kimi reasoning 仅对 Kimi 回灌，不泄漏给其他模型或快照；缺回灌字段降级为讨论材料', async () => {
    const events = [];
    let kimiTurn = 0;
    const reg = makeFakeRegistry({
      deepseek: async () => ({ ok: true, message: { role: 'assistant', content: 'DS观点' } }),
      kimi: async () => {
        kimiTurn++;
        if (kimiTurn === 1) {
          return {
            ok: true,
            message: { role: 'assistant', content: 'Kimi带推理回答' },
            meta: { reasoning: '秘密推理过程XYZ' },
          };
        }
        return {
          ok: true,
          message: { role: 'assistant', content: 'Kimi第二轮回答' },
          meta: { reasoning: '秘密推理过程2' },
        };
      },
    });
    const gc = createGroupChat({ ...reg, detectLocal, onEvent: (e) => events.push(e) });

    const r1 = await gc.send({ text: '聊聊架构', memberIds: ['deepseek', 'kimi'] });
    await r1.done;
    const r2 = await gc.continueRound({ memberIds: ['deepseek', 'kimi'] });
    await r2.done;

    // 第 2 轮 DeepSeek 收到的历史里：Kimi 发言是 [Kimi] 文本，且绝不含 reasoning_content
    const dsRound2 = reg.calls[2].messages;
    assert.strictEqual(JSON.stringify(dsRound2).includes('秘密推理过程XYZ'), false);
    assert.ok(dsRound2.some((m) => m.role === 'user' && m.content.includes('[Kimi] Kimi带推理回答')));

    // 第 2 轮 Kimi 收到的历史里：自己第 1 轮是带 reasoning_content 的 assistant
    const kimiRound2 = reg.calls[3].messages;
    const kimiSelf = kimiRound2.find((m) => m.role === 'assistant');
    assert.ok(kimiSelf, 'Kimi 应收到自己的 assistant 回灌');
    assert.strictEqual(kimiSelf.content, 'Kimi带推理回答');
    assert.strictEqual(kimiSelf.reasoning_content, '秘密推理过程XYZ');

    // 快照和事件不得暴露 reasoning_content
    assert.strictEqual(JSON.stringify(gc.getState()).includes('秘密推理过程XYZ'), false);
    assert.strictEqual(JSON.stringify(events).includes('秘密推理过程XYZ'), false);

    // 缺少必要回灌字段的旧 Kimi 段落 → 降级为 [Kimi] 讨论材料，不以缺 reasoning_content 的 assistant 发送
    const degraded = buildGroupMessages({
      targetId: 'kimi',
      messages: [
        { id: 'm1', seq: 1, runId: 'r1', kind: 'user', authorId: 'user', text: '旧问题', status: 'complete' },
        { id: 'm2', seq: 2, runId: 'r1', kind: 'reply', authorId: 'kimi', text: '无回灌旧回复', status: 'complete' },
      ],
      currentRunId: 'r2',
      isContinue: true,
      lastTopic: '旧问题',
      privateReplayMap: new Map(), // 缺失回灌映射
    });
    assert.strictEqual(degraded.some((m) => m.role === 'assistant'), false, '缺 reasoning_content 不得发不完整 assistant');
    assert.ok(degraded.some((m) => m.role === 'user' && m.content.includes('[Kimi] 无回灌旧回复')));
  });

  await test('群聊：预算裁剪优先裁完整旧轮、保留议题与新发言、本轮超长带截断标记，UI 保留原文；Kimi 回灌整段保留或丢弃', async () => {
    const msgs = [
      { id: 'm1', seq: 1, runId: 'r1', kind: 'user', authorId: 'user', text: '第一轮旧议题' + '甲'.repeat(120), status: 'complete' },
      { id: 'm2', seq: 2, runId: 'r1', kind: 'reply', authorId: 'deepseek', text: '第一轮旧回答' + '乙'.repeat(120), status: 'complete' },
      { id: 'm3', seq: 3, runId: 'r2', kind: 'user', authorId: 'user', text: '当前新议题', status: 'complete' },
      { id: 'm4', seq: 4, runId: 'r2', kind: 'reply', authorId: 'deepseek', text: '当前新发言', status: 'complete' },
    ];
    const trimmedOld = buildGroupMessages({
      targetId: 'openai',
      messages: msgs,
      currentRunId: 'r2',
      lastTopic: '当前新议题',
      historyBudget: 120,
    });
    const joinedOld = trimmedOld.slice(1).map((m) => m.content).join('\n');
    assert.strictEqual(joinedOld.includes('第一轮旧议题'), false, '应优先裁剪完整旧轮');
    assert.ok(joinedOld.includes('当前新议题'), '应保留本轮议题');
    assert.ok(joinedOld.includes('当前新发言'), '应保留本轮新发言');

    // 本轮自身超预算 → 裁剪超长正文并加截断标记，同时原对象不被修改
    const longTopic = '超长议题：' + 'A'.repeat(400);
    const longReply = '超长回答：' + 'B'.repeat(400);
    const currentMsgs = [
      { id: 'c1', seq: 1, runId: 'r3', kind: 'user', authorId: 'user', text: longTopic, status: 'complete' },
      { id: 'c2', seq: 2, runId: 'r3', kind: 'reply', authorId: 'deepseek', text: longReply, status: 'complete' },
    ];
    const trimmedCur = buildGroupMessages({
      targetId: 'openai',
      messages: currentMsgs,
      currentRunId: 'r3',
      lastTopic: longTopic,
      historyBudget: 180,
    });
    const joinedCur = trimmedCur.slice(1).map((m) => m.content).join('\n');
    assert.ok(joinedCur.includes(TRUNCATION_MARKER), '超长本轮应含明确截断标记');
    assert.ok(joinedCur.length <= 185, `裁剪后正文应在预算内，实际 ${joinedCur.length}`);
    assert.strictEqual(currentMsgs[0].text, longTopic, '界面/存储保留原文');

    // Kimi 回灌计入预算：reasoning 过大导致单段超预算时，整段丢弃而非截坏 reasoning_content
    const replayMap = new Map([
      ['k1', { role: 'assistant', content: '短正文', reasoning_content: '思'.repeat(300) }],
    ]);
    const kimiBudgeted = buildGroupMessages({
      targetId: 'kimi',
      messages: [
        { id: 'u1', seq: 1, runId: 'r1', kind: 'user', authorId: 'user', text: '议题', status: 'complete' },
        { id: 'k1', seq: 2, runId: 'r1', kind: 'reply', authorId: 'kimi', text: '短正文', status: 'complete' },
      ],
      currentRunId: 'r2',
      isContinue: true,
      lastTopic: '议题',
      privateReplayMap: replayMap,
      historyBudget: 150,
    });
    const kimiAssistants = kimiBudgeted.filter((m) => m.role === 'assistant');
    assert.strictEqual(kimiAssistants.length, 0, '超预算的 Kimi 回灌应整段丢弃，不得截坏 reasoning_content');
    assert.ok(kimiBudgeted[kimiBudgeted.length - 1].content.includes('原议题：议题'));
  });

  await test('群聊：连续 assistant 回灌的 [继续讨论] 分隔计入预算，正文不超配置预算（R3-C 回归）', async () => {
    const replayMap = new Map();
    const msgs = [{ id: 'u1', seq: 1, runId: 'r0', kind: 'user', authorId: 'user', text: '议题', status: 'complete' }];
    for (let i = 0; i < 6; i++) {
      const id = 'k' + i;
      msgs.push({ id, seq: 2 + i, runId: 'r' + (i + 1), kind: 'reply', authorId: 'kimi', text: '答'.repeat(20), status: 'complete' });
      replayMap.set(id, { role: 'assistant', content: '答'.repeat(20), reasoning_content: '思'.repeat(10) });
    }
    for (const budget of [220, 150, 100]) {
      const out = buildGroupMessages({
        targetId: 'kimi',
        messages: msgs,
        currentRunId: 'r7',
        isContinue: true,
        lastTopic: '议题',
        privateReplayMap: replayMap,
        historyBudget: budget,
      });
      const bodyLen = out.slice(1).reduce((s, m) => s + (m.content || '').length + (m.reasoning_content || '').length, 0);
      assert.ok(bodyLen <= budget, `budget=${budget} 时正文 ${bodyLen} 字符超预算（分隔符未计入）`);
      for (const m of out) {
        if (m.reasoning_content !== undefined) {
          assert.ok(
            [...replayMap.values()].some((r) => r.content === m.content && r.reasoning_content === m.reasoning_content),
            '保留的回灌段必须与原始映射完全一致，不得截坏'
          );
        }
      }
    }
  });

  await test('群聊：小预算裁剪优先保留议题、署名前缀不被截坏、截断标记完整（R3-C 回归）', async () => {
    const msgs = [
      { id: 'u1', seq: 1, runId: 'r1', kind: 'user', authorId: 'user', text: '核心议题ABC', status: 'complete' },
      ...['deepseek', 'openai', 'kimi', 'gemini'].map((a, i) => ({
        id: 'm' + i, seq: 2 + i, runId: 'r1', kind: 'reply', authorId: a, text: '长'.repeat(50), status: 'complete',
      })),
    ];
    const out = buildGroupMessages({ targetId: 'doubao', messages: msgs, currentRunId: 'r1', historyBudget: 60 });
    const joined = out.slice(1).map((m) => m.content).join('\n');
    assert.ok(joined.includes('核心议题ABC'), '议题应优先保留，实际: ' + JSON.stringify(joined));
    assert.ok(!/…(?!\[已截断\])/.test(joined), '截断标记必须完整，不得出现半截标记');
    assert.ok(!/\[[^\]]*…/.test(joined), '程序生成的署名不得被截断');
    const bodyLen = out.slice(1).reduce((s, m) => s + m.content.length, 0);
    assert.ok(bodyLen <= 60, '裁剪后正文应在预算内，实际 ' + bodyLen);

    // 中等预算：被裁剪的署名发言保留完整 [成员名] 前缀，正文带完整截断标记
    const out2 = buildGroupMessages({
      targetId: 'kimi',
      messages: [
        { id: 'u1', seq: 1, runId: 'r1', kind: 'user', authorId: 'user', text: '议题', status: 'complete' },
        { id: 'm1', seq: 2, runId: 'r1', kind: 'reply', authorId: 'deepseek', text: '回'.repeat(300), status: 'complete' },
      ],
      currentRunId: 'r1',
      historyBudget: 100,
    });
    const joined2 = out2.slice(1).map((m) => m.content).join('\n');
    assert.ok(joined2.includes('[DeepSeek] 回'), '裁剪后署名前缀应完整');
    assert.ok(joined2.includes(TRUNCATION_MARKER), '超长正文应带完整截断标记');
    const bodyLen2 = out2.slice(1).reduce((s, m) => s + m.content.length, 0);
    assert.ok(bodyLen2 <= 100, '裁剪后正文应在预算内，实际 ' + bodyLen2);
  });

  await test('群聊：出错/工具调用/失效成员继续队列，中断片段与 notice 不进后续模型历史；不传 tools 并提示本地文件切回单聊', async () => {
    const reg = makeFakeRegistry({
      deepseek: async (_msgs, opts) => {
        // 先流出一半内容，再返回 TIMEOUT
        if (opts.onDelta) opts.onDelta('半截出错片段_不可入史');
        return { ok: false, error: 'TIMEOUT', detail: 'timed out' };
      },
      openai: async () => ({
        // 即使未传 tools 仍异常返回 tool_calls → 记失败并继续
        ok: true,
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
      }),
      kimi: async () => ({ ok: false, error: 'RATE_LIMIT' }),
      gemini: async () => {
        // 轮到 Gemini 前动态失效会在 availabilityOf 拦截；这里放正常实现验证不被调用
        return { ok: true, message: { role: 'assistant', content: '不应被调到' } };
      },
      doubao: async () => ({ ok: true, message: { role: 'assistant', content: '豆包正常收尾' } }),
    });

    // R9-UI2：第一轮并行，可用性在发起前统一预检；Gemini 一开始就掉线 → 不调用
    reg.availabilityOf = async (id) => {
      if (id === 'gemini') return { authKind: 'apiKey', available: false, error: 'NO_KEY' };
      return { authKind: 'apiKey', available: true };
    };

    const gc = createGroupChat({ ...reg, detectLocal });
    const run = await gc.send({
      text: '帮我读一下 ~/Desktop/a.txt 顺便讨论',
      memberIds: ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'],
    });
    assert.strictEqual(run.ok, true);
    await run.done;

    // 校验所有被调用的 provider 均未传 tools
    for (const c of reg.calls) {
      assert.strictEqual(c.options.tools, undefined, `${c.id} 群聊不得传 tools`);
      assert.strictEqual(c.options.mode, 'chat');
    }
    // Gemini 已掉线，未调用其 chat（并行轮按固定顺序同时发起）
    assert.deepStrictEqual(reg.calls.map((c) => c.id).sort(), ['deepseek', 'doubao', 'kimi', 'openai']);
    assert.ok(
      gc.getState().messages.some((m) => m.kind === 'notice' && m.authorId === 'gemini' && m.errorCode === 'NO_KEY'),
      '掉线成员应有失败说明行'
    );

    // 豆包收到的历史里不得包含 DeepSeek 的半截失败片段或错误 notice
    const doubaoCall = reg.calls[reg.calls.length - 1].messages;
    const doubaoDump = JSON.stringify(doubaoCall);
    assert.strictEqual(doubaoDump.includes('半截出错片段_不可入史'), false, '失败流片段不得进入后续成员历史');
    assert.strictEqual(doubaoDump.includes('这轮没说上'), false, '错误 notice 不得进入模型历史');

    const state = gc.getState();
    assert.ok(state.messages.some((m) => m.kind === 'notice' && m.text.includes('切回单聊')));
    assert.ok(state.messages.some((m) => m.kind === 'notice' && m.text === formatMemberFailure('kimi', 'RATE_LIMIT')));
    assert.ok(state.messages.some((m) => m.kind === 'notice' && m.text === formatMemberFailure('deepseek', 'TIMEOUT')));
    assert.ok(state.messages.some((m) => m.kind === 'notice' && m.text === formatMemberFailure('openai', 'TOOLS_UNSUPPORTED')));
    assert.ok(state.messages.some((m) => m.kind === 'reply' && m.authorId === 'deepseek' && m.status === 'failed' && m.text === '半截出错片段_不可入史'));
    assert.ok(state.messages.some((m) => m.kind === 'reply' && m.authorId === 'doubao' && m.status === 'complete'));
  });

  await test('R5 群聊：503 OVERLOADED 与 429 QUOTA 失败说明行保留 errorStatus/errorDetail 且脱敏不含 key', async () => {
    assert.ok(formatMemberFailure('gemini', 'OVERLOADED').includes('繁忙，稍后再试'));
    assert.ok(formatMemberFailure('gemini', 'QUOTA').includes('额度不足'));

    const reg = makeFakeRegistry({
      gemini: async () => ({
        ok: false,
        error: 'OVERLOADED',
        status: 503,
        detail: 'This model is currently experiencing high demand at https://api.example.com?key=AIzaSySecret1234567890',
      }),
      deepseek: async () => ({
        ok: false,
        error: 'QUOTA',
        status: 429,
        detail: 'You exceeded your current quota for Bearer sk-secret1234567890',
      }),
    });
    const gc = createGroupChat({ ...reg, detectLocal });
    const run = await gc.send({ text: '聊聊', memberIds: ['deepseek', 'gemini'] });
    await run.done;
    const notices = gc.getState().messages.filter((m) => m.kind === 'notice');
    const gNotice = notices.find((m) => m.authorId === 'gemini');
    const dNotice = notices.find((m) => m.authorId === 'deepseek');
    assert.ok(gNotice && gNotice.text.includes('繁忙，稍后再试'));
    assert.strictEqual(gNotice.errorStatus, 503);
    assert.ok(gNotice.errorDetail.includes('high demand'));
    assert.strictEqual(gNotice.errorDetail.includes('AIzaSySecret'), false);
    assert.strictEqual(gNotice.errorDetail.includes('?key='), false);

    assert.ok(dNotice && dNotice.text.includes('额度不足'));
    assert.strictEqual(dNotice.errorStatus, 429);
    assert.ok(dNotice.errorDetail.includes('exceeded your current quota'));
    assert.strictEqual(dNotice.errorDetail.includes('sk-secret'), false);
  });

  console.log('— 群聊（阶段①）：并发防重入、停止取消与 Kimi 60s 滑窗 —');

  await test('群聊：双击仅一轮（预检期即占槽返回 BUSY）；继续仅一轮不自动循环', async () => {
    const precheckGate = deferred();
    const reg = makeFakeRegistry();
    const origStatus = reg.getProviderStatus;
    let firstPrecheck = true;
    reg.getProviderStatus = async () => {
      if (firstPrecheck) {
        firstPrecheck = false;
        await precheckGate.promise;
      }
      return origStatus();
    };

    const gc = createGroupChat({ ...reg, detectLocal });
    const p1 = gc.send({ text: '第一条', memberIds: ['deepseek'] });
    // 预检尚未完成时立刻双击
    const r2 = await gc.send({ text: '重复双击', memberIds: ['deepseek'] });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.error, 'BUSY');

    precheckGate.resolve();
    const r1 = await p1;
    assert.strictEqual(r1.ok, true);
    await r1.done;
    assert.strictEqual(reg.calls.length, 1);

    // 继续仅跑一轮并释放运行槽
    const cont = await gc.continueRound({ memberIds: ['deepseek', 'openai'] });
    assert.strictEqual(cont.ok, true);
    await cont.done;
    assert.strictEqual(reg.calls.length, 3);
    assert.strictEqual(gc.getState().activeRun, null);
    assert.strictEqual(gc.getState().completedRounds, 2);
  });

  await test('群聊：停止发生在预检期 → 零调用、返回 CANCELLED 并释放槽', async () => {
    const precheckGate = deferred();
    const reg = makeFakeRegistry();
    reg.getProviderStatus = async () => {
      await precheckGate.promise;
      return [{ id: 'deepseek', label: 'DeepSeek', authKind: 'apiKey', availability: 'ready', hasKey: true }];
    };
    const gc = createGroupChat({ ...reg, detectLocal });

    const p = gc.send({ text: '预检时停止', memberIds: ['deepseek'] });
    const stopRes = gc.stop();
    assert.strictEqual(stopRes.ok, true);
    assert.strictEqual(stopRes.stopped, true);

    precheckGate.resolve();
    const res = await p;
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'CANCELLED');
    assert.strictEqual(reg.calls.length, 0);
    assert.strictEqual(gc.getState().activeRun, null);
    assert.strictEqual(gc.getState().completedRounds, 0);
  });

  await test('群聊：停止发生在流中与结算前 → 中止所有在途 signal、拦截迟到流与迟到结算、退栈前保持占用', async () => {
    const chatStarted = deferred();
    const finishGate = deferred();
    let capturedOnDelta = null;
    let capturedSignal = null;

    const lateSignals = {};
    const reg = makeFakeRegistry({
      deepseek: async (_msgs, opts) => {
        capturedOnDelta = opts.onDelta;
        capturedSignal = opts.signal;
        lateSignals.deepseek = opts.signal;
        if (opts.onDelta) opts.onDelta('已流出前半段');
        chatStarted.resolve();
        await finishGate.promise;
        // 模拟停止后仍迟到的 chunk 和迟到的成功返回
        if (opts.onDelta) opts.onDelta('【迟到脏字】');
        return { ok: true, message: { role: 'assistant', content: '迟到的完整回答' } };
      },
      // R9-UI2：第一轮并行，GPT 也会同时进场；停止时必须一起中止
      openai: async (_msgs, opts) => {
        lateSignals.openai = opts.signal;
        await finishGate.promise;
        return { ok: true, message: { role: 'assistant', content: 'GPT 迟到回答' } };
      },
    });

    const gc = createGroupChat({ ...reg, detectLocal });
    const started = await gc.send({ text: '流中停止测试', memberIds: ['deepseek', 'openai'] });
    assert.strictEqual(started.ok, true);

    // 等待 DeepSeek 已进入流中并吐出第一段 chunk
    await chatStarted.promise;
    assert.ok(capturedSignal && capturedOnDelta);

    const stopRes = gc.stop({ runId: started.runId });
    assert.strictEqual(stopRes.ok, true);
    assert.strictEqual(stopRes.stopped, true);
    assert.strictEqual(capturedSignal.aborted, true, '停止必须触发 AbortController.abort()');

    // 在途调用退栈前保持内部占用，新请求返回 BUSY
    const overlap = await gc.send({ text: '抢跑请求', memberIds: ['deepseek'] });
    assert.strictEqual(overlap.ok, false);
    assert.strictEqual(overlap.error, 'BUSY');

    // 放行在途调用（会触发迟到 chunk 与迟到成功返回）
    finishGate.resolve();
    await started.done;

    // 校验：两家都已进场且一起被中止，迟到 chunk 与迟到结算未污染消息
    assert.deepStrictEqual(reg.calls.map((c) => c.id).sort(), ['deepseek', 'openai']);
    assert.strictEqual(lateSignals.openai.aborted, true, '并行轮里其他成员也必须被中止');
    const dsMsg = gc.getState().messages.find((m) => m.kind === 'reply' && m.authorId === 'deepseek');
    const gptMsg = gc.getState().messages.find((m) => m.kind === 'reply' && m.authorId === 'openai');
    assert.strictEqual(dsMsg.status, 'cancelled');
    assert.strictEqual(gptMsg.status, 'cancelled');
    assert.strictEqual(dsMsg.text, '已流出前半段');
    assert.strictEqual(dsMsg.text.includes('迟到'), false);
    assert.strictEqual(gc.getState().activeRun, null, '退栈完成后应释放运行槽');

    // 新一轮可以正常启动，且不会把上一轮已取消的片段放进历史
    const nextRun = await gc.send({ text: '新话题', memberIds: ['openai'] });
    assert.strictEqual(nextRun.ok, true);
    await nextRun.done;
    const gptMsgs = JSON.stringify(reg.calls[reg.calls.length - 1].messages);
    assert.strictEqual(gptMsgs.includes('已流出前半段'), false, '取消片段不得进入后续历史');
    assert.strictEqual(gptMsgs.includes('迟到的完整回答'), false, '迟到结算不得进入后续历史');
  });

  await test('群聊：Kimi 60 秒滑动窗口（单聊计入配额、群聊第 4 次本地限流跳过并继续、过窗恢复）', async () => {
    const savedKey = process.env.MOONSHOT_API_KEY;
    const savedUrl = process.env.MOONSHOT_BASE_URL;
    const srv = await startKimiFakeServer((body, req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '思考' } }] }) + '\n\n' +
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'Kimi OK' }, finish_reason: 'stop' }] }) + '\n\n' +
        'data: [DONE]\n\n'
      );
    });

    let fakeNow = 1_000_000;
    kimi.resetRateWindow();
    kimi.setClock(() => fakeNow);
    process.env.MOONSHOT_API_KEY = 'kimi-test-key';
    process.env.MOONSHOT_BASE_URL = srv.url;

    try {
      // 1) 旧单聊调用 1 次（不传 enforceRateLimit）：成功并计入 60s 窗口
      const singleRes = await kimi.chat([{ role: 'user', content: '单聊1' }]);
      assert.strictEqual(singleRes.ok, true);
      assert.strictEqual(kimi.getRateWindowCount(), 1);
      assert.strictEqual(srv.requests.length, 1);

      // 2) 接入群聊：第 2 次、第 3 次（窗口内总计 3 次）成功
      const reg = makeFakeRegistry();
      const origGet = reg.getProvider;
      reg.getProvider = (id) => (id === 'kimi' ? kimi : origGet(id));
      const gc = createGroupChat({ ...reg, detectLocal });

      fakeNow += 1000;
      const r1 = await gc.send({ text: '问1', memberIds: ['kimi', 'doubao'] });
      await r1.done;
      assert.strictEqual(srv.requests.length, 2);

      fakeNow += 1000;
      const r2 = await gc.continueRound({ memberIds: ['kimi', 'doubao'] });
      await r2.done;
      assert.strictEqual(srv.requests.length, 3);
      assert.strictEqual(kimi.getRateWindowCount(), 3);

      // 3) 60s 内第 4 次群聊调用 → 本地限流跳过，不发 HTTP 请求，但豆包继续完成
      fakeNow += 1000;
      const r3 = await gc.continueRound({ memberIds: ['kimi', 'doubao'] });
      await r3.done;
      assert.strictEqual(srv.requests.length, 3, '第 4 次群聊调用应在本地被拦截，不打到服务端');
      const notices = gc.getState().messages.filter((m) => m.kind === 'notice' && m.authorId === 'kimi' && m.errorCode === 'RATE_LIMIT');
      assert.strictEqual(notices.length, 1);
      assert.strictEqual(notices[0].text, 'Kimi 这轮没说上：限流');
      // 豆包依然完成 3 轮回复
      const doubaoReplies = gc.getState().messages.filter((m) => m.kind === 'reply' && m.authorId === 'doubao' && m.status === 'complete');
      assert.strictEqual(doubaoReplies.length, 3);

      // 4) 旧单聊仍按原规则发起（不被本地限流挡住），但仍计入窗口
      const singleRes2 = await kimi.chat([{ role: 'user', content: '单聊不受本地挡' }]);
      assert.strictEqual(singleRes2.ok, true);
      assert.strictEqual(srv.requests.length, 4);

      // 5) 时钟推进 60 秒过窗后，群聊调用恢复成功
      fakeNow += kimi.RATE_WINDOW_MS + 1;
      assert.strictEqual(kimi.getRateWindowCount(), 0);
      const r4 = await gc.continueRound({ memberIds: ['kimi'] });
      await r4.done;
      assert.strictEqual(srv.requests.length, 5, '过 60s 窗口后应恢复正常请求');

      // 6) 失败/取消的请求在启动时同样计入窗口（这里通过触发 500 验证失败也计数）
      fakeNow += kimi.RATE_WINDOW_MS + 1;
      assert.strictEqual(kimi.getRateWindowCount(), 0);
      const failSrv = await startKimiFakeServer((_b, _req, res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":{"message":"err"}}');
      });
      process.env.MOONSHOT_BASE_URL = failSrv.url;
      try {
        const f1 = await kimi.chat([{ role: 'user', content: '失败1' }], { enforceRateLimit: true });
        assert.strictEqual(f1.ok, false);
        assert.strictEqual(f1.error, 'HTTP');
        assert.strictEqual(kimi.getRateWindowCount(), 1, '失败请求也应计入 60s 滑窗');
      } finally {
        await failSrv.close();
      }
    } finally {
      kimi.setClock(null);
      kimi.resetRateWindow();
      if (savedKey === undefined) delete process.env.MOONSHOT_API_KEY;
      else process.env.MOONSHOT_API_KEY = savedKey;
      if (savedUrl === undefined) delete process.env.MOONSHOT_BASE_URL;
      else process.env.MOONSHOT_BASE_URL = savedUrl;
      await srv.close();
    }
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const runTest = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log('  ok  ' + name);
    } catch (err) {
      failed++;
      console.log('FAIL  ' + name + '\n      ' + (err && err.message));
    }
  };
  runGroupChatTests(runTest)
    .then(() => {
      console.log(`\n${passed} passed, ${failed} failed`);
      process.exit(failed ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runGroupChatTests };
