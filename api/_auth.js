// 공통: 연구 코드·연구자 키 확인, JSON 오류 응답. (파일명이 _로 시작하면 Vercel이 API 경로로 노출하지 않는다)
import { timingSafeEqual } from 'node:crypto';

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function fail(res, status, error, message) {
  res.status(status).json({ error, message });
}

export function readBody(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return null; }
  }
  return body && typeof body === 'object' ? body : null;
}

// POST + 연구 코드 확인. 통과하면 true, 아니면 응답을 보내고 false.
export function guard(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    fail(res, 405, 'method_not_allowed', 'POST만 허용됩니다.');
    return false;
  }
  const { STUDY_CODE } = process.env;
  if (!STUDY_CODE) {
    fail(res, 500, 'server_config', 'STUDY_CODE가 서버에 설정되지 않았습니다.');
    return false;
  }
  if (!safeEqual(req.headers['x-study-code'] || '', STUDY_CODE)) {
    fail(res, 401, 'unauthorized', '연구 코드가 없거나 맞지 않습니다.');
    return false;
  }
  return true;
}

export function isResearcher(req) {
  const { RESEARCHER_KEY } = process.env;
  const key = req.headers['x-researcher-key'];
  return !!(RESEARCHER_KEY && key && safeEqual(key, RESEARCHER_KEY));
}
