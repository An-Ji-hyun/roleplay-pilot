// POST /api/db  {op, path, data}
//   op: 'get' | 'set' | 'update' | 'list' | 'owner'
// 원본이 쓰는 경로만 허용한다:
//   sessions/{uid}                 runs 색인 (그대로 저장)
//   sessions/{uid}/runs/{runId}    세션 전체 기록 (run JSON을 문자열로 저장해 구조를 그대로 보존)
//   sessions                       list (연구자만)
// 참가자는 자기 uid(X-User-Id 헤더) 경로만 읽고 쓴다. 다른 uid 읽기와 list는 RESEARCHER_KEY가 필요하다.

import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { guard, fail, readBody, isResearcher } from './_auth.js';

const MAX_DATA_CHARS = 900000; // Firestore 문서 한도(1 MiB) 아래로
const UID_RE = /^[A-Za-z0-9-]{8,64}$/;
const RUN_RE = /^[A-Za-z0-9_\-.~:@+]{1,200}$/; // 원본 runId에 쓰이는 문자

let db = null;
function firestore() {
  if (db) return db;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw Object.assign(new Error('FIREBASE_SERVICE_ACCOUNT 없음'), { config: true });
  const sa = JSON.parse(raw);
  if (!getApps().length) initializeApp({ credential: cert(sa) });
  db = getFirestore();
  return db;
}

function parsePath(path) {
  const p = String(path || '').split('/');
  if (p.length === 1 && p[0] === 'sessions') return { kind: 'collection' };
  if (p[0] !== 'sessions' || !UID_RE.test(p[1] || '')) return null;
  if (p.length === 2) return { kind: 'index', uid: p[1] };
  if (p.length === 4 && p[2] === 'runs' && RUN_RE.test(p[3])) return { kind: 'run', uid: p[1], runId: p[3] };
  return null;
}

// run 문서: 원본 run 객체를 JSON 문자열로 보관(중첩 배열 등 Firestore 제약을 피하고 구조를 그대로 유지).
// 콘솔에서 알아보기 쉽게 몇 가지 필드를 옆에 함께 적는다.
function encodeRun(data) {
  return {
    json: JSON.stringify(data),
    pid: data.pid ?? null,
    cond: data.cond ?? null,
    world: data.world ?? 'fantasy',
    screen: data.screen ?? null,
    createdAt: data.createdAt ?? null,
    updatedAt: data.updatedAt ?? null,
    finishedAt: data.finishedAt ?? null
  };
}
function decode(kind, raw) {
  if (kind === 'run' && raw && typeof raw.json === 'string') return JSON.parse(raw.json);
  return raw;
}

export default async function handler(req, res) {
  if (!guard(req, res)) return;
  const body = readBody(req);
  if (!body) return fail(res, 400, 'bad_request', 'JSON 본문이 아닙니다.');
  const { op, path, data } = body;
  const researcher = isResearcher(req);

  if (op === 'owner') return res.status(200).json({ owner: researcher });

  const target = parsePath(path);
  if (!target) return fail(res, 400, 'bad_path', '허용되지 않는 경로입니다.');

  const me = String(req.headers['x-user-id'] || '');
  const own = target.uid && UID_RE.test(me) && target.uid === me;

  if (op === 'list') {
    if (target.kind !== 'collection') return fail(res, 400, 'bad_path', 'list는 sessions에만 쓸 수 있습니다.');
    if (!researcher) return fail(res, 403, 'forbidden', '연구자 키가 필요합니다.');
  } else if (target.kind === 'collection') {
    return fail(res, 400, 'bad_path', '문서 경로가 필요합니다.');
  } else if (op === 'get') {
    if (!own && !researcher) return fail(res, 403, 'forbidden', '다른 참가자의 기록입니다.');
  } else if (op === 'set' || op === 'update') {
    if (!own) return fail(res, 403, 'forbidden', '자기 기록만 쓸 수 있습니다.');
    if (!data || typeof data !== 'object' || Array.isArray(data)) return fail(res, 400, 'bad_request', 'data는 객체여야 합니다.');
    if (JSON.stringify(data).length > MAX_DATA_CHARS) return fail(res, 413, 'too_large', '기록이 너무 큽니다.');
    if (op === 'update' && target.kind === 'run') return fail(res, 400, 'bad_request', 'run 문서는 set으로만 씁니다.');
  } else {
    return fail(res, 400, 'bad_op', '알 수 없는 op입니다.');
  }

  let fs;
  try { fs = firestore(); } catch (e) {
    console.error('[db] init', e.message);
    return fail(res, 500, 'server_config', 'Firestore 설정 오류');
  }

  try {
    if (op === 'list') {
      const snap = await fs.collection('sessions').get();
      return res.status(200).json({ docs: snap.docs.map((d) => ({ id: d.id, data: d.data() })) });
    }
    const ref = fs.doc(path);
    if (op === 'get') {
      const snap = await ref.get();
      return res.status(200).json({ exists: snap.exists, data: snap.exists ? decode(target.kind, snap.data()) : null });
    }
    if (op === 'set') {
      await ref.set(target.kind === 'run' ? encodeRun(data) : data);
      return res.status(200).json({ ok: true });
    }
    // update: 중첩 병합. 문서가 없으면 404 (원본이 catch해서 set으로 대체함)
    const ok = await fs.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      tx.set(ref, data, { merge: true });
      return true;
    });
    if (!ok) return fail(res, 404, 'not_found', '문서가 없습니다.');
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('[db]', op, path, e.message);
    return fail(res, 500, 'db_error', 'Firestore 요청 실패');
  }
}
