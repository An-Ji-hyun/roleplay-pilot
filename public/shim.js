/* window.claude 대체 shim
 * 원본(index.html)은 window.claude.use('sample'|'db'|'user'|'downloads')만 쓴다.
 * 이 파일이 원본 스크립트보다 먼저 로드되어 같은 모양의 객체를 서버 API(/api/*)로 연결한다.
 * use()는 Promise로 객체를 돌려주고, 쓸 수 없으면 null을 돌려준다.
 */
(function () {
  'use strict';

  var LS_CODE = 'rp_study_code';
  var LS_UID = 'rp_uid';

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 저장 불가 무시 */ } }

  // ?code=... 또는 #code=... 에서 값 읽기
  function urlParam(name) {
    try {
      var q = new URLSearchParams(location.search).get(name);
      if (q) return q;
      return new URLSearchParams(location.hash.replace(/^#/, '')).get(name);
    } catch (e) { return null; }
  }

  // 연구 코드: 링크에 있으면 저장해 두고, 없으면 저장된 값을 쓴다.
  var codeFromUrl = urlParam('code');
  if (codeFromUrl) lsSet(LS_CODE, codeFromUrl);
  function studyCode() { return lsGet(LS_CODE) || ''; }

  // 연구자 키: ?rk=... 로 한 번 열면 저장하고, 주소창에서는 지운다(화면 공유·링크 복사 때 노출 방지).
  var LS_RK = 'rp_rk';
  var rkFromUrl = urlParam('rk');
  if (rkFromUrl) {
    lsSet(LS_RK, rkFromUrl);
    try {
      var u = new URL(location.href);
      u.searchParams.delete('rk');
      var hp = new URLSearchParams(u.hash.replace(/^#/, ''));
      if (hp.has('rk')) { hp.delete('rk'); u.hash = hp.toString(); }
      history.replaceState(null, '', u.toString());
    } catch (e) { /* 무시 */ }
  }
  function researcherKey() { return lsGet(LS_RK) || ''; }

  // 브라우저별 고정 id
  function uid() {
    var id = lsGet(LS_UID);
    if (!id) {
      id = (crypto && crypto.randomUUID) ? crypto.randomUUID()
        : 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      lsSet(LS_UID, id);
    }
    return id;
  }

  // 원본이 이해하는 오류 코드: not_granted, rate_limited (그 밖은 일반 오류)
  function apiError(status, body) {
    var code = status === 429 ? 'rate_limited'
      : (status === 401 || status === 403) ? 'not_granted'
      : (body && body.error) || 'error';
    var err = new Error((body && body.message) || ('HTTP ' + status));
    err.code = code;
    err.status = status;
    return err;
  }

  async function post(path, payload) {
    var res;
    var headers = { 'Content-Type': 'application/json', 'X-Study-Code': studyCode(), 'X-User-Id': uid() };
    if (researcherKey()) headers['X-Researcher-Key'] = researcherKey();
    try {
      res = await fetch(path, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload)
      });
    } catch (e) {
      var ne = new Error('network'); ne.code = 'network'; throw ne;
    }
    var body = null;
    try { body = await res.json(); } catch (e) { /* JSON 아님 */ }
    if (!res.ok) throw apiError(res.status, body);
    return body;
  }

  /* ── 프롬프트 끝의 '## 출력' 부분을 보고 응답 형식(스키마 이름)을 고른다 ── */
  function pickSchema(prompt) {
    var i = prompt.lastIndexOf('## 출력');
    var tail = i >= 0 ? prompt.slice(i) : prompt.slice(-800);
    if (tail.indexOf('"speech"') >= 0) return 'example';   // 예시 답변
    if (tail.indexOf('"closing"') >= 0) return 'closing';  // 마무리 서술 (현재 호출 안 됨)
    if (tail.indexOf('"line"') >= 0) {
      return tail.indexOf('"end"') >= 0 ? 'opp' : 'opp_final'; // 상대 응답 / 마지막 턴
    }
    return null; // 알 수 없으면 서버가 JSON 객체 모드로만 요청
  }

  /* ── 응답 텍스트에서 JSON 꺼내기: 코드펜스 제거 → 그대로 파싱 → 첫 {...} 파싱 ── */
  function extractJSON(text) {
    var t = String(text == null ? '' : text).trim();
    var fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) t = fence[1].trim();
    try { return JSON.parse(t); } catch (e) { /* 아래로 */ }
    var start = t.indexOf('{');
    while (start >= 0) {
      var depth = 0, inStr = false, esc = false;
      for (var j = start; j < t.length; j++) {
        var ch = t[j];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            try { return JSON.parse(t.slice(start, j + 1)); } catch (e) { break; }
          }
        }
      }
      start = t.indexOf('{', start + 1);
    }
    var err = new Error('bad_json'); err.code = 'bad'; throw err;
  }

  var sample = {
    // SAMPLE.json(prompt, {modelTier, cache}) → 파싱된 JSON 값. 실패하면 throw.
    // prompt: 문자열(원본 방식) 또는 {messages:[{role,content}]}(채팅 형식, 배포판의 상대 응답)
    json: async function (prompt, opts) {
      opts = opts || {};
      var body = { modelTier: opts.modelTier || 'quick' };
      if (prompt && typeof prompt === 'object' && Array.isArray(prompt.messages)) {
        body.messages = prompt.messages;
        body.schema = pickSchema(String((prompt.messages[0] || {}).content || '')); // system에 '## 출력'이 있음
      } else {
        body.prompt = String(prompt);
        body.schema = pickSchema(body.prompt);
      }
      var r = await post('/api/sample', body);
      return extractJSON(r && r.text);
    }
  };

  // Firestore (서버 /api/db 경유). 원본이 쓰는 모양만 구현한다.
  function dbCall(op, path, data) { return post('/api/db', { op: op, path: path, data: data }); }
  var db = {
    doc: function (path) {
      return {
        get: async function () {
          var r = await dbCall('get', path);
          return { exists: !!r.exists, data: function () { return r.data; } };
        },
        set: async function (obj) { await dbCall('set', path, obj); },
        update: async function (partial) { await dbCall('update', path, partial); } // 문서가 없으면 throw
      };
    },
    collection: function (path) {
      return {
        get: async function () {
          var r = await dbCall('list', path);
          return { docs: (r.docs || []).map(function (d) { return { id: d.id, data: function () { return d.data; } }; }) };
        }
      };
    }
  };

  var user = {
    id: async function () { return uid(); },
    isOwner: async function () {
      if (!researcherKey()) return false;
      try { return !!(await post('/api/db', { op: 'owner' })).owner; } catch (e) { return false; }
    }
  };

  var downloads = {
    save: async function (o) {
      var blob = new Blob([o.data], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = o.filename || 'download.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }
  };

  var services = {
    sample: sample,
    db: db,
    user: user,
    downloads: downloads
  };

  window.claude = {
    use: function (name) {
      return Promise.resolve(Object.prototype.hasOwnProperty.call(services, name) ? services[name] : null);
    }
  };

  // 테스트용 노출
  window.__shim = { pickSchema: pickSchema, extractJSON: extractJSON };
})();
