// POST /api/sample  {prompt, modelTier, schema?} → {text}
// OpenAI Chat Completions 호출. 원본 프롬프트(한 덩어리 문자열)를 user 메시지 하나로 보낸다.
// schema는 이름만 받는다('opp' | 'opp_final' | 'example' | 'closing'). 실제 JSON 스키마는 서버에만 있다.

import { guard, fail, readBody } from './_auth.js';

const MAX_PROMPT_CHARS = 40000;
const OPENAI_TIMEOUT_MS = 50000;

const str = { type: 'string' };
const bool = { type: 'boolean' };
const obj = (props) => ({
  type: 'object',
  properties: props,
  required: Object.keys(props),
  additionalProperties: false
});

// 원본 oppPrompt / exPrompt / closePrompt의 '## 출력' 형식과 같은 모양 (키 순서도 동일)
const SCHEMAS = {
  opp: obj({ narration: str, line: str, end: bool, distress: bool }),
  opp_final: obj({ narration: str, line: str, distress: bool }),
  example: obj({
    speech: obj({ tactic: str, text: str }),
    action: obj({ tactic: str, text: str })
  }),
  closing: obj({ closing: str })
};

export default async function handler(req, res) {
  if (!guard(req, res)) return;

  const { OPENAI_API_KEY, OPENAI_MODEL, OPENAI_REASONING_EFFORT } = process.env;
  if (!OPENAI_API_KEY || !OPENAI_MODEL || OPENAI_MODEL.startsWith('<')) {
    return fail(res, 500, 'server_config', 'OPENAI_API_KEY 또는 OPENAI_MODEL이 설정되지 않았습니다.');
  }

  const body = readBody(req);
  if (!body) return fail(res, 400, 'bad_request', 'JSON 본문이 아닙니다.');
  // 원본 방식: prompt 문자열 하나 → user 메시지. 채팅 방식: messages 배열(system/user/assistant).
  let messages;
  if (Array.isArray(body.messages)) {
    const ok = body.messages.length > 0 && body.messages.length <= 40 && body.messages.every((m) =>
      m && ['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string' && m.content.trim());
    if (!ok) return fail(res, 400, 'bad_request', 'messages 형식이 올바르지 않습니다.');
    messages = body.messages.map((m) => ({ role: m.role, content: m.content }));
  } else {
    const prompt = body.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return fail(res, 400, 'bad_request', 'prompt 또는 messages가 필요합니다.');
    }
    messages = [{ role: 'user', content: prompt }];
  }
  const totalChars = messages.reduce((a, m) => a + m.content.length, 0);
  if (totalChars > MAX_PROMPT_CHARS) {
    return fail(res, 413, 'prompt_too_long', `prompt는 ${MAX_PROMPT_CHARS}자 이하여야 합니다.`);
  }
  const schemaName = body.schema && Object.hasOwn(SCHEMAS, body.schema) ? body.schema : null;

  const payload = {
    model: OPENAI_MODEL,
    messages,
    response_format: schemaName
      ? { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema: SCHEMAS[schemaName] } }
      : { type: 'json_object' },
    max_completion_tokens: 4000
  };
  // 추론(reasoning) 모델일 때만 설정. 다른 모델에 보내면 OpenAI가 400을 돌려준다.
  if (OPENAI_REASONING_EFFORT) payload.reasoning_effort = OPENAI_REASONING_EFFORT;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), OPENAI_TIMEOUT_MS);
  let r, data;
  try {
    r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    data = await r.json().catch(() => null);
  } catch (e) {
    const timeout = e && e.name === 'AbortError';
    return fail(res, timeout ? 504 : 502, timeout ? 'timeout' : 'upstream_error', 'OpenAI 호출 실패');
  } finally {
    clearTimeout(timer);
  }

  if (!r.ok) {
    const msg = data && data.error && data.error.message;
    console.error('[sample] OpenAI error', r.status, msg);
    if (r.status === 429) return fail(res, 429, 'rate_limited', '요청이 많습니다. 잠시 뒤 다시 시도하세요.');
    return fail(res, 502, 'upstream_error', `OpenAI ${r.status}`);
  }

  const choice = data && data.choices && data.choices[0];
  const msg = choice && choice.message;
  if (msg && msg.refusal) return fail(res, 502, 'refused', '모델이 응답을 거부했습니다.');
  if (choice && choice.finish_reason === 'length') return fail(res, 502, 'truncated', '응답이 길이 제한에서 잘렸습니다.');
  const text = msg && typeof msg.content === 'string' ? msg.content : '';
  if (!text) return fail(res, 502, 'empty', '빈 응답');

  return res.status(200).json({ text, model: data.model, schema: schemaName });
}
