'use strict';

function isSocialTurn(text) {
  const plain = String(text || '').trim().replace(/[\p{P}\p{S}\s]+$/u, '').trim();
  return !plain || /^(?:你好(?:呀|啊|吗)?|您好|嗨|哈喽|早上好|早安|晚上好|晚安|谢谢(?:你|您)?|多谢|不客气|好的|好吧|嗯+|收到|在吗|在的|怎么了|有什么(?:我可以)?帮(?:你|您)?(?:的|的吗)?|hi|hey|hello|thanks|thank you|ok)(?:[，,。！!？?\s]+(?:在的|怎么了|有什么(?:我可以)?帮(?:你|您)?(?:的|的吗)?|需要我帮(?:你|您)?什么(?:吗)?))?$/iu.test(plain);
}

function sourcesForReply(sources, prompt, answer) {
  if (!Array.isArray(sources) || isSocialTurn(prompt) || isSocialTurn(answer)) return undefined;
  const valid = sources.filter(source => source && typeof source.url === 'string' && /^https?:\/\//i.test(source.url))
    .map(({ title, url }) => ({ title, url }));
  return valid.length ? valid : undefined;
}

function captureThought() {
  const started = Date.now();
  let reasoning = '';
  let thoughtMs;
  return {
    add(delta) { if (typeof delta === 'string') reasoning += delta; },
    answer() { thoughtMs ??= Date.now() - started; },
    finish(redact = text => text) {
      return reasoning ? { reasoning: redact(reasoning), thoughtMs: thoughtMs ?? Date.now() - started } : {};
    },
  };
}

module.exports = { isSocialTurn, sourcesForReply, captureThought };
