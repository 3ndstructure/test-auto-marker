import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import {
  getAuth, onAuthStateChanged, signInAnonymously, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signOut, connectAuthEmulator
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import {
  getDatabase, ref, get, set, update, remove, push, onValue, serverTimestamp, connectDatabaseEmulator, runTransaction
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-database.js';
import { firebaseConfig } from './firebase-config.js';
import {
  TYPES, ESSAY_SIZES, ESSAY_ROWS, CIRCLED, toList, isEmpty, hasKey, gradeStudent,
  fmtAnswer, fmtKey, totalPoints
} from './grading.js';
import { qrcode } from './vendor/qrcode.mjs';
import { chatReply, reviewWriting, filesToParts, splitHandwriting } from './ai.js';
import { analyzeExam, analyzeAnswerKey, generateFeedback, generateOverall } from './ai.js';

// ───────────────────────── 공통 도구 ─────────────────────────
const $app = document.getElementById('app');
const $modal = document.getElementById('modal-root');
const $toast = document.getElementById('toast');

function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  const a = attrs || {};
  const add = (k) => {
    if (k == null || k === false) return;
    if (Array.isArray(k)) k.forEach(add);
    else e.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  };
  kids.forEach(add);
  for (const [k, v] of Object.entries(a)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'value') e.value = v;
    else if (k === 'checked' || k === 'disabled') e[k] = !!v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  return e;
}
const put = (el, ...n) => el.replaceChildren(...n.flat().filter((x) => x != null && x !== false));
function show(...nodes) { $app.replaceChildren(...nodes.flat().filter(Boolean)); }
let toastTimer;
function toast(msg) {
  $toast.textContent = msg; $toast.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $toast.classList.remove('show'), 2600);
}
function dialog(body, buttons) {
  return new Promise((resolve) => {
    const close = (v) => { $modal.replaceChildren(); resolve(v); };
    $modal.replaceChildren(h('div', { class: 'modal' },
      typeof body === 'string' ? h('pre', null, body) : body,
      h('div', { class: 'actions' }, buttons.map((b) => h('button', { class: b.class || '', onclick: () => close(b.value) }, b.label)))));
  });
}
const confirmBox = (msg, okLabel = '확인', cls = 'primary') =>
  dialog(msg, [{ label: '취소', value: false }, { label: okLabel, value: true, class: cls }]);
const alertBox = (msg) => dialog(msg, [{ label: '확인', value: true, class: 'primary' }]);
const errText = (e) => {
  const m = (e && (e.code || e.message)) || String(e);
  if (/PERMISSION_DENIED|permission_denied/i.test(m)) return '권한이 없습니다.';
  if (/network/i.test(m)) return '인터넷 연결을 확인해 주세요.';
  return m;
};
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const LS = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* 무시 */ } }
};

// ───────────────────────── Firebase 시작 ─────────────────────────
if (!firebaseConfig || !firebaseConfig.apiKey || !firebaseConfig.databaseURL) {
  show(h('div', { class: 'card' },
    h('h2', null, '아직 Firebase 설정이 비어 있습니다'),
    h('p', null, 'firebase-config.js 파일에 Firebase 콘솔의 설정값을 붙여 넣어야 앱이 동작합니다.'),
    h('p', { class: 'muted' }, '"설치안내.md" 의 3단계를 따라 해 주세요. databaseURL 값이 없다면 Realtime Database를 먼저 만든 뒤 설정값을 다시 복사해야 합니다.')));
  throw new Error('firebase-config.js 가 비어 있습니다');
}
const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
const db = getDatabase(fbApp);
if (firebaseConfig.__emulator) { // 개발·시험용
  connectAuthEmulator(auth, firebaseConfig.__emulator.auth, { disableWarnings: true });
  connectDatabaseEmulator(db, firebaseConfig.__emulator.dbHost, firebaseConfig.__emulator.dbPort);
}
const R = (p) => ref(db, p);
let srvOffset = 0;
onValue(ref(db, '.info/serverTimeOffset'), (snap) => { srvOffset = snap.val() || 0; });
const srvNow = () => Date.now() + srvOffset;
const val = async (p) => (await get(R(p))).val();

let unsubs = [];
function listen(path, cb, onErr) { unsubs.push(onValue(R(path), (s) => cb(s.val()), onErr || (() => {}))); }
function clearListeners() { unsubs.forEach((u) => u()); unsubs = []; }

const isTeacherRoute = () => location.hash.startsWith('#teacher');
let user = null;
let routeToken = 0;
function route() {
  captureKey(); clearListeners(); $modal.replaceChildren(); routeToken++;
  if (!isTeacherRoute()) stopRelay();
  if (isTeacherRoute()) teacherStart(); else studentStart();
}
window.addEventListener('hashchange', route);
onAuthStateChanged(auth, (u) => {
  user = u;
  if (!u) { signInAnonymously(auth).catch((e) => show(h('div', { class: 'card' }, h('h2', null, '접속하지 못했습니다'), h('p', null, errText(e)), h('p', { class: 'muted' }, 'Firebase 콘솔에서 Authentication → 로그인 방법 → "익명"을 사용 설정했는지 확인해 주세요.')))); return; }
  route();
});

// ── 학생 이름 암호화 ──
// Firebase에는 이름 대신 암호문(enc)만 저장합니다. 푸는 열쇠는 학생용 주소의 # 뒤(#k=...)와
// 각 기기의 브라우저에만 있고, 서버(Firebase·GitHub)로는 전송·저장되지 않습니다.
const b64 = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (str) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
};
let memKey = null;
const classKey = () => LS.get('classKey') || memKey;
const setClassKey = (k) => { memKey = k; LS.set('classKey', k); };
const newClassKey = () => b64.enc(crypto.getRandomValues(new Uint8Array(16)));
const keyFromText = (t) => { const m = String(t || '').trim().match(/(?:#k=)?([\w-]{20,})$/); return m ? m[1] : null; };
function captureKey() { const m = location.hash.match(/^#k=([\w-]{20,})/); if (m) setClassKey(m[1]); }
const studentLink = () => `${location.origin}${location.pathname}#k=${classKey()}`;
const keyCache = {};
const cryptoKey = (k) => (keyCache[k] = keyCache[k] || crypto.subtle.importKey('raw', b64.dec(k), 'AES-GCM', false, ['encrypt', 'decrypt']));
async function encName(name, k) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await cryptoKey(k), new TextEncoder().encode(name));
  return b64.enc(iv) + '.' + b64.enc(ct);
}
async function decName(enc, k) {
  try {
    const [iv, ct] = String(enc).split('.');
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64.dec(iv) }, await cryptoKey(k), b64.dec(ct)));
  } catch (e) { return null; }
}
// 명단을 번호순으로 정리하고 이름을 풉니다. 열쇠가 없으면 "3번"처럼 번호만 보입니다.
async function loadStudents(obj) {
  const k = classKey();
  const list = Object.entries(obj || {}).map(([id, s]) => ({ id, ...s })).sort((a, b) => (a.no || 0) - (b.no || 0));
  for (const s of list) {
    const n = s.enc && k ? await decName(s.enc, k) : null;
    s.named = !!n; s.name = n || `${s.no}번`; s.label = n ? `${s.no}번 ${n}` : `${s.no}번`;
  }
  return list;
}
const sortExams = (obj) => Object.entries(obj || {}).map(([id, e]) => ({ id, ...e, questions: toList(e.questions) }))
  .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || (b.createdAt || 0) - (a.createdAt || 0));

// ═════════════════════════ 학생 화면 ═════════════════════════
function studentStart() {
  const sid = LS.get('studentId');
  const token = routeToken;
  listen('students', async (obj) => {
    const students = await loadStudents(obj);
    if (token !== routeToken) return;
    const me = students.find((s) => s.id === sid);
    clearListeners();
    if (me && (await enterAs(me))) { if (token === routeToken) studentExamList(me); return; }
    if (token !== routeToken) return;
    if (me) LS.set('studentId', null);
    studentPick(students);
  }, (e) => show(h('div', { class: 'card' }, h('h2', null, '불러오지 못했습니다'), h('p', null, errText(e)))));
}

// 학생 확인: "이 기기(로그인)는 ○번 학생" 이라는 표시(claims)를 남깁니다.
// 비밀번호가 있는 학생은 비밀번호가 맞아야만 Firebase가 이 표시를 받아 줍니다(규칙에서 검사).
async function tryClaim(sid, pin) { try { await set(R(`claims/${user.uid}`), { sid, pin: pin || '' }); return true; } catch (e) { return false; } }
async function askPin(s) {
  let msg = '';
  for (;;) {
    const inp = h('input', { type: 'password', inputmode: 'numeric', class: 'short', autocomplete: 'off', placeholder: '비밀번호', 'aria-label': '비밀번호' });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') $modal.querySelector('button.primary').click(); });
    setTimeout(() => inp.focus(), 50);
    const ok = await dialog(h('div', null, h('h2', null, s.label), h('p', null, '내 비밀번호를 입력하세요.'), msg ? h('p', { style: 'color:var(--bad)' }, msg) : null, inp),
      [{ label: '취소', value: false }, { label: '확인', value: true, class: 'primary' }]);
    if (!ok) return false;
    if (await tryClaim(s.id, inp.value.trim())) return true;
    msg = '비밀번호가 맞지 않습니다. 다시 입력해 주세요. (계속 안 되면 선생님께 물어보세요)';
  }
}
async function enterAs(s) {
  if (!s.p && (await tryClaim(s.id, ''))) return true;
  let c = null;
  try { c = await val(`claims/${user.uid}`); } catch (e) { /* 없음 */ }
  if (c && c.sid === s.id && c.pin && (await tryClaim(s.id, c.pin))) return true; // 이 기기에서 이미 확인한 학생
  return askPin(s);
}

const teacherLink = () => h('p', { class: 'center small', style: 'margin-top:40px' }, h('a', { href: '#teacher', class: 'muted' }, '선생님용 화면'));

function studentPick(students) {
  show(
    h('h1', null, '내 이름을 눌러 주세요'),
    students.length
      ? h('div', { class: 'name-grid', style: 'margin-top:16px' }, students.map((s) =>
        h('button', {
          onclick: async () => {
            if (!s.p && !(await confirmBox(`${s.label}\n\n본인이 맞나요?`, '네, 맞아요'))) return;
            if (await enterAs(s)) { LS.set('studentId', s.id); studentExamList(s); }
          }
        }, s.named ? h('span', { class: 'no' }, s.no + '번') : null, s.name)))
      : h('div', { class: 'card' }, h('p', null, '아직 학생 명단이 없습니다. 선생님께 알려 주세요.')),
    students.some((s) => !s.named) ? h('p', { class: 'muted small center', style: 'margin-top:14px' }, '이름이 보이지 않으면 선생님이 알려 준 주소(바로가기)로 다시 들어오세요. 번호를 눌러도 됩니다.') : null,
    teacherLink());
}

function studentExamList(me) {
  clearListeners();
  const token = routeToken;
  const box = h('div', null, h('p', { class: 'muted' }, '불러오는 중…'));
  const resBox = h('div'), ovBox = h('div'), wBox = h('div');
  // 채점이 끝나 공개된 시험 중 내가 본 시험
  async function paintResults(done, my) {
    const rs = await Promise.all(done.map((e) => Promise.all([val(`results/${e.id}/${me.id}`), val(`reflect/${e.id}/${me.id}`)]).then((v) => v, () => null)));
    if (my !== seq || token !== routeToken) return;
    const mine = done.map((e, i) => ({ e, res: rs[i] && rs[i][0], refl: rs[i] && rs[i][1] })).filter((x) => x.res).slice(0, 12);
    put(resBox, mine.length ? h('h2', { style: 'margin-top:26px' }, '채점 결과와 되돌아보기') : null, mine.map(({ e, res, refl }) => {
      const nWrong = toList(res.items).filter((it) => it && it.w).length;
      const badge = !nWrong ? h('span', { class: 'badge open' }, '모두 맞았어요') : refl && refl.submitted ? h('span', { class: 'badge open' }, '되돌아보기 완료 · 피드백 보기') : h('span', { class: 'badge warn' }, `틀린 문항 ${nWrong}개 · 되돌아보기를 써 보세요`);
      return h('div', { class: 'card exam-item' },
        h('div', null, h('div', { class: 'title' }, e.title), h('div', { class: 'muted small' }, `${e.date || ''} · ${res.total} / ${res.full}점` + (res.pending ? ' (채점 중인 문항 있음)' : '')), badge),
        h('span', { class: 'spacer' }), h('button', { class: nWrong && !(refl && refl.submitted) ? 'primary' : '', onclick: () => studentResult(me, e) }, '결과 보기'));
    }));
  }
  show(
    h('div', { class: 'topbar' },
      h('h1', null, me.label), h('span', { class: 'spacer' }),
      h('button', { class: 'sm', onclick: async () => { if (await confirmBox('다른 학생으로 바꿀까요?', '바꾸기')) { LS.set('studentId', null); await remove(R(`claims/${user.uid}`)).catch(() => {}); route(); } } }, '내가 아니에요')),
    h('h2', { style: 'margin-top:14px' }, '오늘의 평가'), box, wBox, resBox, ovBox, teacherLink());
  listen('wtasks', (obj) => paintWriting(wBox, me, obj));
  listen(`overallPub/${me.id}`, (v) => put(ovBox, v && v.text ? h('div', { class: 'card', style: 'margin-top:26px;border-color:var(--ok)' }, h('h2', null, '선생님의 종합 평가'), h('p', { style: 'white-space:pre-wrap' }, v.text)) : null));
  let seq = 0;
  listen('exams', async (obj) => {
    const my = ++seq;
    paintResults(sortExams(obj).filter((e) => e.status === 'closed' && e.released), my);
    const open = sortExams(obj).filter((e) => e.status === 'open' || (e.status === 'closed' && e.retake && e.retake[me.id]));
    const subs = await Promise.all(open.map((e) => get(R(`subs/${e.id}/${me.id}`)).then((s) => ({ ok: true, v: s.val() }), () => ({ ok: false }))));
    if (my !== seq || token !== routeToken) return;
    if (!open.length) { box.replaceChildren(h('div', { class: 'card center' }, h('p', null, '지금 진행 중인 평가가 없습니다.'), h('p', { class: 'muted small' }, '선생님이 시험을 시작하면 여기에 나타납니다.'))); return; }
    box.replaceChildren(...open.map((e, i) => {
      const s = subs[i];
      let badge, label = '답안 작성하기', cls = 'primary';
      if (!s.ok || (s.v && s.v.owner && s.v.owner !== user.uid)) { badge = h('span', { class: 'badge bad' }, '다른 기기에서 사용 중'); label = null; }
      else if (s.v && s.v.submitted) { badge = h('span', { class: 'badge open' }, '제출 완료'); label = '제출한 답안 보기'; cls = ''; }
      else if (s.v) { badge = h('span', { class: 'badge warn' }, '작성 중 (아직 제출 안 함)'); label = '이어서 작성하기'; }
      else badge = h('span', { class: 'badge' }, '아직 안 풀었어요');
      return h('div', { class: 'card exam-item' },
        h('div', null, h('div', { class: 'title' }, e.title), h('div', { class: 'muted small' }, `${e.questions.length}문항`), badge),
        h('span', { class: 'spacer' }),
        label ? h('button', { class: cls + ' big', onclick: () => studentSheet(me, e, s.v) }, label)
          : h('span', { class: 'muted small' }, '선생님께 "기기 변경"을 요청하세요'));
    }));
  });
}

// 한 문항의 입력 칸. get()/set(v) 로 값을 읽고 씀. 교사의 정답 입력에도 같이 씀
function answerInput(q, getv, setv, opts = {}) {
  const t = q.type;
  if (t === 'choice') {
    const n = q.choices || 5;
    const wrap = h('div', { class: 'choices' });
    const paint = () => { const cur = toList(getv()).map(Number); [...wrap.children].forEach((b, i) => b.classList.toggle('on', cur.includes(i + 1))); };
    for (let i = 1; i <= n; i++) {
      wrap.appendChild(h('button', {
        class: 'choice', type: 'button', 'aria-label': i + '번',
        onclick: () => {
          let cur = toList(getv()).filter((x) => x != null).map(Number);
          if (cur.includes(i)) cur = cur.filter((x) => x !== i);
          else cur = q.multi ? [...cur, i].sort() : [i];
          setv(cur.length ? cur : null); paint();
        }
      }, String(i)));
    }
    paint();
    return h('div', null, wrap, q.multi ? h('div', { class: 'muted small' }, '답을 모두 고르세요') : null);
  }
  if (t === 'ox') {
    const wrap = h('div', { class: 'choices' });
    const paint = () => [...wrap.children].forEach((b) => b.classList.toggle('on', b.textContent === getv()));
    ['O', 'X'].forEach((c) => wrap.appendChild(h('button', { class: 'choice ox', type: 'button', onclick: () => { setv(getv() === c ? null : c); paint(); } }, c)));
    paint();
    return wrap;
  }
  if (t === 'fraction') {
    const cur = () => ({ w: '', n: '', d: '', ...(getv() || {}) });
    const mk = (k, ph) => h('input', {
      type: 'text', inputmode: 'numeric', placeholder: ph, 'aria-label': ph, value: cur()[k], maxlength: 6,
      oninput: (ev) => { const v = { ...cur(), [k]: ev.target.value.trim() }; setv(v.w || v.n || v.d ? v : null); }
    });
    return h('div', null,
      h('div', { class: 'frac' }, mk('w', '자연수'), h('span', { class: 'stack' }, mk('n', '분자'), h('span', { class: 'bar' }), mk('d', '분모'))),
      opts.teacher ? null : h('div', { class: 'muted small' }, '대분수가 아니면 왼쪽 칸은 비워 두세요. 답이 자연수이면 왼쪽 칸에만 쓰세요.'));
  }
  if (t === 'blanks') {
    const n = q.blanks || 2;
    const cur = () => toList(getv(), n).map((x) => x || '');
    return h('div', { class: 'blanks' }, Array.from({ length: n }, (_, i) =>
      h('div', { class: 'bl' }, h('span', null, `(${i + 1})`), h('input', {
        type: 'text', class: 'short', value: cur()[i], autocomplete: 'off',
        oninput: (ev) => { const v = cur(); v[i] = ev.target.value; setv(v.some((x) => x.trim()) ? v : null); }
      }))));
  }
  if (t === 'essay') {
    const counter = h('div', { class: 'count' });
    const ta = h('textarea', {
      rows: ESSAY_ROWS[q.size] || 7, value: getv() || '', placeholder: opts.teacher ? '모범 답안·채점 기준 (선택, 선생님만 봅니다)' : '여기에 답을 쓰세요',
      oninput: (ev) => { setv(ev.target.value || null); counter.textContent = ev.target.value.length + '자'; }
    });
    counter.textContent = (getv() || '').length + '자';
    return h('div', null, ta, counter);
  }
  const isNum = t === 'number';
  return h('div', { class: 'row' },
    h('input', {
      type: 'text', class: isNum ? 'num' : 'short', inputmode: isNum ? 'decimal' : 'text', autocomplete: 'off', value: getv() || '',
      oninput: (ev) => setv(ev.target.value || null)
    }), isNum && q.unit ? h('span', null, q.unit) : null);
}

function studentSheet(me, exam, sub) {
  clearListeners();
  const path = `subs/${exam.id}/${me.id}`;
  const answers = { ...((sub && sub.answers) || {}) };
  let submitted = !!(sub && sub.submitted);
  let allowWithdraw = !!exam.allowWithdraw;
  let closed = false, dirty = false, saving = false, timer = null;
  const state = h('span', { class: 'savestate' });
  const setState = (t) => { state.textContent = t; };

  async function save() {
    if (closed) return false;
    clearTimeout(timer); dirty = false; saving = true; setState('저장 중…');
    try {
      await set(R(path), { owner: user.uid, answers, submitted, updatedAt: serverTimestamp() });
      setState(dirty ? '저장 중…' : '자동 저장됨'); return true;
    } catch (e) {
      setState('⚠ 저장 실패 — 인터넷을 확인하세요'); dirty = true; return false;
    } finally { saving = false; }
  }
  const touch = () => { dirty = true; setState('저장 중…'); clearTimeout(timer); timer = setTimeout(save, 900); };

  function render() {
    const qEls = exam.questions.map((q, i) => h('div', { class: 'q', id: 'q' + i },
      h('div', { class: 'qno' }, q.label || String(i + 1), h('small', null, TYPES[q.type] + (Number(q.points) ? ` · ${q.points}점` : ''))),
      h('div', { class: 'qbody' }, answerInput(q, () => answers['q' + i], (v) => { if (v == null) delete answers['q' + i]; else answers['q' + i] = v; touch(); }))));
    const locked = submitted || closed;
    const bar = h('div', { class: 'submitbar' });
    if (closed) bar.append(h('b', null, '시험이 끝났습니다. 답안은 저장되어 있습니다.'), h('button', { onclick: () => studentExamList(me) }, '돌아가기'));
    else if (submitted) {
      bar.append(h('b', { style: 'color:var(--ok)' }, '✔ 제출했습니다'));
      if (allowWithdraw) bar.append(h('button', { class: 'danger', onclick: withdraw }, '제출 취소하고 고치기'));
      else bar.append(h('span', { class: 'muted small' }, '이 시험은 제출 후 고칠 수 없습니다'));
      bar.append(h('button', { onclick: () => studentExamList(me) }, '목록으로'));
    } else bar.append(state, h('button', { class: 'ok big', onclick: submit }, '제출하기'));
    show(
      h('div', { class: 'topbar' }, h('h1', null, exam.title), h('span', { class: 'spacer' }), h('span', { class: 'badge' }, me.label)),
      !locked ? h('p', { class: 'muted small' }, '답을 쓰면 자동으로 저장됩니다. 다 풀면 아래 [제출하기]를 누르세요.') : null,
      h('div', { class: locked ? 'locked' : '' }, qEls),
      !locked ? h('p', { class: 'center' }, h('button', { class: 'link', onclick: async () => { if (dirty) await save(); studentExamList(me); } }, '← 제출하지 않고 목록으로 (답은 저장됩니다)')) : null,
      bar);
    if (locked) $app.querySelectorAll('.locked input, .locked textarea').forEach((el) => { el.readOnly = true; el.tabIndex = -1; });
  }

  async function submit() {
    const missing = exam.questions.map((q, i) => (isEmpty(q, answers['q' + i]) ? i : -1)).filter((i) => i >= 0);
    document.querySelectorAll('.q').forEach((el, i) => el.classList.toggle('missing', missing.includes(i)));
    const names = missing.map((i) => exam.questions[i].label || i + 1).join(', ');
    const msg = (missing.length ? `아직 답을 쓰지 않은 문항이 있어요: ${names}\n\n그래도 ` : '') + '제출할까요?'
      + (allowWithdraw ? '' : '\n\n※ 제출하면 다시 고칠 수 없습니다.');
    if (!(await confirmBox(msg, '제출하기', 'ok'))) { if (missing.length) document.getElementById('q' + missing[0]).scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    submitted = true;
    if (await save()) { render(); toast('제출했습니다'); window.scrollTo(0, 0); }
    else { submitted = false; alertBox('제출하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.'); }
  }
  async function withdraw() {
    if (!(await confirmBox('제출을 취소하고 답을 고칠까요?\n고친 뒤에는 꼭 다시 [제출하기]를 눌러야 합니다.', '제출 취소', 'danger'))) return;
    submitted = false;
    if (await save()) { render(); toast('제출을 취소했습니다. 고친 뒤 다시 제출하세요.'); }
    else { submitted = true; alertBox('제출을 취소하지 못했습니다. 선생님이 제출 취소를 막았거나 시험이 끝났을 수 있습니다.'); }
  }

  render(); setState(sub ? '자동 저장됨' : '');
  listen(`exams/${exam.id}`, (e) => {
    const nowClosed = !e || !(e.status === 'open' || (e.status === 'closed' && e.retake && e.retake[me.id]));
    const aw = !!(e && e.allowWithdraw);
    if (nowClosed !== closed || aw !== allowWithdraw) {
      if (nowClosed && !closed) clearTimeout(timer);
      closed = nowClosed; allowWithdraw = aw; render();
      if (closed) alertBox('선생님이 시험을 마무리했습니다.\n지금까지 쓴 답안은 저장되어 있습니다.');
    }
  });
  // 선생님이 "초기화/제출 취소"를 하면 화면에 반영
  listen(path, (v) => {
    if (saving || dirty || closed) return;
    const s = !!(v && v.submitted);
    if (!v && Object.keys(answers).length) { for (const k of Object.keys(answers)) delete answers[k]; submitted = false; render(); alertBox('선생님이 답안을 초기화했습니다. 처음부터 다시 작성해 주세요.'); }
    else if (v && s !== submitted) { submitted = s; render(); if (!s) alertBox('선생님이 제출을 취소했습니다. 답을 고친 뒤 다시 제출해 주세요.'); }
  }, () => { if (!closed) { closed = true; render(); alertBox('이 답안지는 다른 기기로 옮겨졌습니다.'); } });
  window.onbeforeunload = () => { if (dirty) save(); };
}

// ═════════════════════════ 교사 화면 ═════════════════════════
const T = { tab: 'exams', examId: null, sub: 'edit', wtask: null };

async function teacherStart() {
  const token = routeToken;
  let teacherUid;
  try { teacherUid = await val('meta/teacherUid'); } catch (e) { show(h('div', { class: 'card' }, h('p', null, errText(e)))); return; }
  if (token !== routeToken) return;
  if (user && !user.isAnonymous && teacherUid === user.uid) return teacherHome();
  if (user && !user.isAnonymous && teacherUid && teacherUid !== user.uid) {
    show(h('div', { class: 'card' }, h('h2', null, '교사 계정이 아닙니다'), h('p', null, '이 앱에 등록된 선생님 계정으로 로그인해 주세요.'), h('button', { onclick: () => signOut(auth) }, '로그아웃')));
    return;
  }
  const first = !teacherUid;
  const email = h('input', { type: 'email', class: 'w240', placeholder: '이메일', autocomplete: 'username' });
  const pw = h('input', { type: 'password', class: 'w240', placeholder: first ? '비밀번호 (6자 이상)' : '비밀번호', autocomplete: first ? 'new-password' : 'current-password' });
  const msg = h('p', { class: 'small', style: 'color:var(--bad)' });
  const go = async () => {
    msg.textContent = '';
    try {
      if (first) {
        const cred = await createUserWithEmailAndPassword(auth, email.value.trim(), pw.value);
        await set(R('meta/teacherUid'), cred.user.uid);
        route();
      } else await signInWithEmailAndPassword(auth, email.value.trim(), pw.value);
    } catch (e) {
      const c = e.code || '';
      msg.textContent = /invalid-credential|wrong-password|user-not-found/.test(c) ? '이메일 또는 비밀번호가 맞지 않습니다.'
        : /email-already-in-use/.test(c) ? '이미 가입된 이메일입니다.' : /weak-password/.test(c) ? '비밀번호는 6자 이상이어야 합니다.'
          : /invalid-email/.test(c) ? '이메일 형식을 확인해 주세요.' : /operation-not-allowed/.test(c) ? 'Firebase 콘솔에서 "이메일/비밀번호" 로그인을 사용 설정해 주세요.' : errText(e);
    }
  };
  pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  show(h('div', { class: 'card', style: 'max-width:420px;margin:60px auto' },
    h('h2', null, first ? '선생님 계정 만들기 (처음 한 번)' : '선생님 로그인'),
    first ? h('p', { class: 'muted small' }, '지금 만드는 계정이 이 앱의 유일한 교사 계정이 됩니다. 이메일은 실제로 쓰는 주소가 아니어도 되지만, 비밀번호를 잊으면 Firebase 콘솔에서 다시 설정해야 합니다.') : null,
    h('p', null, email), h('p', null, pw), msg,
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: go }, first ? '계정 만들기' : '로그인'), h('a', { href: '#', class: 'muted small' }, '학생 화면으로'))));
}

function teacherShell(...content) {
  const tabs = [['exams', '시험 관리'], ['writing', '글쓰기'], ['students', '학생 명단'], ['summary', '종합 성적'], ['settings', '설정']];
  show(
    h('div', { class: 'topbar' }, h('h1', null, '선생님 화면'), h('span', { class: 'spacer' }),
      h('a', { href: '#', class: 'small noprint' }, '학생 화면 보기'),
      h('button', { class: 'sm', onclick: async () => { stopRelay(); await signOut(auth); } }, '로그아웃')),
    h('div', { class: 'tabs' }, tabs.map(([k, label]) => h('button', { class: T.tab === k && !T.examId ? 'on' : '', onclick: () => { T.tab = k; T.examId = null; T.wtask = null; teacherHome(); } }, label))),
    ...content);
}

function teacherHome() {
  clearListeners();
  if (T.examId) return examPage();
  if (LS.get('relayOff') !== '1') startRelay();
  if (T.tab === 'writing') return T.wtask ? wtaskPage() : writingTab();
  if (T.tab === 'students') return studentsTab();
  if (T.tab === 'summary') return summaryTab();
  if (T.tab === 'settings') return settingsTab();
  return examsTab();
}

const statusBadge = (s) => h('span', { class: 'badge ' + (s === 'open' ? 'open' : s === 'closed' ? 'closed' : '') }, s === 'open' ? '진행 중' : s === 'closed' ? '마감·채점 완료' : '준비 중');

// ── 시험 목록 ──
function examsTab() {
  const list = h('div', null, h('p', { class: 'muted' }, '불러오는 중…'));
  const title = h('input', { type: 'text', class: 'w240', placeholder: '예: 수학 3단원 평가' });
  const create = async () => {
    const t = title.value.trim();
    if (!t) { toast('시험 이름을 입력하세요'); return; }
    const id = push(R('exams')).key;
    await set(R(`exams/${id}`), { title: t, date: today(), status: 'draft', allowWithdraw: true, released: true, showAnswer: false, createdAt: Date.now() });
    T.examId = id; T.sub = 'edit'; teacherHome();
  };
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  teacherShell(
    h('div', { class: 'card row' }, h('label', null, '새 시험'), title, h('button', { class: 'primary', onclick: create }, '만들기')),
    list);
  listen('exams', (obj) => {
    const exams = sortExams(obj);
    list.replaceChildren(...(exams.length ? exams.map((e) => h('div', { class: 'card exam-item' },
      h('div', null, h('div', { class: 'title' }, e.title), h('div', { class: 'muted small' }, `${e.date || ''} · ${e.questions.length}문항 · 제출 취소 ${e.allowWithdraw ? '허용' : '금지'}`), statusBadge(e.status)),
      h('span', { class: 'spacer' }),
      h('button', { onclick: () => openExam(e.id, 'edit') }, '문항·정답'),
      e.status === 'draft' ? h('button', { class: 'primary', onclick: () => startExam(e) }, '시험 시작') : null,
      e.status === 'open' ? h('button', { class: 'primary', onclick: () => openExam(e.id, 'monitor') }, '진행 현황') : null,
      e.status === 'closed' ? h('button', { class: 'primary', onclick: () => openExam(e.id, 'result') }, '채점 결과') : null,
      h('button', { class: 'danger sm', onclick: () => deleteExam(e) }, '삭제')))
      : [h('div', { class: 'card center muted' }, '아직 만든 시험이 없습니다. 위에서 새 시험을 만들어 보세요.')]));
  });
}
function openExam(id, sub) { T.examId = id; T.sub = sub; teacherHome(); }
async function startExam(e) {
  if (!e.questions.length) { await alertBox('문항이 없습니다. 먼저 [문항·정답]에서 문항을 만들어 주세요.'); return; }
  if (!(await confirmBox(`"${e.title}" 시험을 시작할까요?\n학생 화면의 "오늘의 평가"에 바로 나타납니다.`, '시험 시작'))) return;
  await update(R(`exams/${e.id}`), { status: 'open', date: today() });
  openExam(e.id, 'monitor');
}
async function deleteExam(e) {
  if (!(await confirmBox(`"${e.title}" 시험을 삭제할까요?\n학생 답안과 채점 결과도 모두 지워지며 되돌릴 수 없습니다.`, '삭제', 'danger'))) return;
  await update(R('/'), { [`exams/${e.id}`]: null, [`keys/${e.id}`]: null, [`subs/${e.id}`]: null, [`manual/${e.id}`]: null, [`results/${e.id}`]: null, [`reflect/${e.id}`]: null, [`unlock/${e.id}`]: null, [`explain/${e.id}`]: null, [`fb/${e.id}`]: null });
  toast('삭제했습니다');
}

// ── 시험 한 개 화면 ──
async function examPage() {
  const id = T.examId;
  const raw = await val(`exams/${id}`);
  if (!raw) { T.examId = null; return teacherHome(); }
  const exam = { id, ...raw, questions: toList(raw.questions) };
  const subTabs = [['edit', '문항·정답'], ['monitor', '진행 현황'], ['result', '채점 결과'], ['reflect', '되돌아보기']];
  const body = h('div');
  teacherShell(
    h('div', { class: 'row' }, h('button', { class: 'sm noprint', onclick: () => { T.examId = null; teacherHome(); } }, '← 시험 목록'), h('h2', { style: 'margin:0' }, exam.title), statusBadge(exam.status)),
    h('div', { class: 'tabs' }, subTabs.map(([k, label]) => h('button', { class: T.sub === k ? 'on' : '', onclick: () => { T.sub = k; teacherHome(); } }, label))),
    body);
  if (T.sub === 'monitor') monitorView(exam, body);
  else if (T.sub === 'result') resultView(exam, body);
  else if (T.sub === 'reflect') reflectView(exam, body);
  else editView(exam, body);
}

// ── 문항·정답 편집 ──
async function editView(exam, body) {
  const keys = toList(await val(`keys/${exam.id}`), exam.questions.length);
  const qs = exam.questions.map((q, i) => ({ ...q, key: keys[i] && typeof keys[i] === 'object' ? { ...keys[i] } : {} }));
  let title = exam.title, allowWithdraw = !!exam.allowWithdraw, released = !!exam.released, showAnswer = !!exam.showAnswer, dirty = false;
  const listEl = h('div'), sumEl = h('span', { class: 'muted' });
  const mark = () => { dirty = true; sumEl.textContent = `총 ${qs.length}문항 · ${totalPoints(qs)}점 · 저장 안 됨`; };
  const defaults = (type) => ({ choice: { choices: 5, multi: false }, blanks: { blanks: 2 }, essay: { size: 'M' } }[type] || {});
  const newQ = (type = 'choice') => ({ label: String(qs.length + 1), type, points: 1, ...defaults(type), key: {} });

  function qRow(q, i) {
    const ansBox = h('div', { class: 'ans' });
    const paintAns = () => {
      const k = q.key;
      const parts = [h('b', { class: 'small' }, q.type === 'essay' ? '모범 답안' : '정답')];
      if (q.type === 'essay') parts.push(h('div', { style: 'flex:1;min-width:240px' }, answerInput(q, () => k.model, (v) => { if (v) k.model = v; else delete k.model; mark(); }, { teacher: true })));
      else {
        parts.push(answerInput(q, () => k.a, (v) => { if (v == null) delete k.a; else k.a = v; mark(); }, { teacher: true }));
        if (q.type === 'short' || q.type === 'number' || q.type === 'blanks') parts.push(h('span', { class: 'muted small' }, '여러 답을 인정하려면 | 로 구분 (예: 서울|서울특별시)'));
        if (q.type === 'fraction') parts.push(h('label', { class: 'small' }, h('input', { type: 'checkbox', checked: !!k.strict, onchange: (e) => { if (e.target.checked) k.strict = true; else delete k.strict; mark(); } }), ' 이 모양 그대로만 정답 (약분 안 한 답·가분수는 오답)'));
      }
      if (q.type === 'essay') parts.push(h('span', { class: 'muted small' }, '서술·논술형은 시험 마무리 후 채점 결과 화면에서 선생님이 점수를 입력합니다.'));
      ansBox.replaceChildren(...parts);
    };
    paintAns();
    const extra = h('span', { class: 'row' });
    const paintExtra = () => {
      const parts = [];
      if (q.type === 'choice') parts.push(
        h('label', { class: 'small' }, '보기 ', h('select', { value: String(q.choices || 5), onchange: (e) => { q.choices = +e.target.value; q.key.a = toList(q.key.a).filter((x) => x <= q.choices); mark(); paintAns(); } }, [2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => h('option', { value: n }, n + '개')))),
        h('label', { class: 'small' }, h('input', { type: 'checkbox', checked: !!q.multi, onchange: (e) => { q.multi = e.target.checked; if (!q.multi) q.key.a = toList(q.key.a).slice(0, 1); mark(); paintAns(); } }), ' 복수 정답'));
      if (q.type === 'blanks') parts.push(h('label', { class: 'small' }, '칸 수 ', h('select', { value: String(q.blanks || 2), onchange: (e) => { q.blanks = +e.target.value; q.key.a = toList(q.key.a, q.blanks).map((x) => x || ''); mark(); paintAns(); } }, [2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => h('option', { value: n }, n + '칸')))));
      if (q.type === 'essay') parts.push(h('label', { class: 'small' }, '답안 칸 크기 ', h('select', { value: q.size || 'M', onchange: (e) => { q.size = e.target.value; mark(); paintAns(); } }, Object.entries(ESSAY_SIZES).map(([k, v]) => h('option', { value: k }, v)))));
      if (q.type === 'number') parts.push(h('label', { class: 'small' }, '단위 ', h('input', { type: 'text', class: 'w60', value: q.unit || '', placeholder: 'cm', oninput: (e) => { q.unit = e.target.value.trim(); mark(); } })));
      extra.replaceChildren(...parts);
    };
    paintExtra();
    return h('div', { class: 'qedit' },
      h('div', { class: 'head' },
        h('input', { type: 'text', class: 'w80', value: q.label, 'aria-label': '문항 번호', oninput: (e) => { q.label = e.target.value; mark(); } }),
        h('select', { value: q.type, 'aria-label': '유형', onchange: (e) => { const t = e.target.value; ['choices', 'multi', 'blanks', 'size', 'unit'].forEach((k) => delete q[k]); Object.assign(q, { type: t }, defaults(t)); q.key = q.key.ex ? { ex: q.key.ex } : {}; mark(); paintExtra(); paintAns(); } },
          Object.entries(TYPES).map(([k, v]) => h('option', { value: k }, v))),
        extra, h('span', { class: 'spacer' }),
        h('label', { class: 'small' }, '배점 ', h('input', { type: 'number', class: 'w80', min: 0, step: 'any', value: q.points, oninput: (e) => { q.points = e.target.value === '' ? 0 : Number(e.target.value); mark(); } })),
        h('button', { class: 'sm', title: '위로', disabled: i === 0, onclick: () => { [qs[i - 1], qs[i]] = [qs[i], qs[i - 1]]; mark(); paintList(); } }, '↑'),
        h('button', { class: 'sm', title: '아래로', disabled: i === qs.length - 1, onclick: () => { [qs[i + 1], qs[i]] = [qs[i], qs[i + 1]]; mark(); paintList(); } }, '↓'),
        h('button', { class: 'sm danger', onclick: () => { qs.splice(i, 1); mark(); paintList(); } }, '삭제')),
      ansBox,
      h('div', { class: 'ans' }, h('b', { class: 'small' }, '되돌아보기'),
        h('input', { type: 'text', class: 'w120', value: q.area || '', placeholder: '내용 영역', 'aria-label': '내용 영역', oninput: (e) => { const v = e.target.value.trim(); if (v) q.area = v; else delete q.area; mark(); } }),
        h('input', { type: 'text', class: 'w240', value: q.element || '', placeholder: '평가 요소', 'aria-label': '평가 요소', oninput: (e) => { const v = e.target.value.trim(); if (v) q.element = v; else delete q.element; mark(); } }),
        h('textarea', { rows: 2, style: 'flex:1;min-width:260px', value: q.key.ex || '', placeholder: '해설 (틀린 이유를 써서 낸 학생에게만 보입니다)', 'aria-label': '해설', oninput: (e) => { const v = e.target.value.trim(); if (v) q.key.ex = v; else delete q.key.ex; mark(); } })));
  }
  function paintList() {
    listEl.replaceChildren(...(qs.length ? qs.map(qRow) : [h('div', { class: 'card center muted' }, '문항이 없습니다. 위에서 시험지를 올리거나 문항 수를 입력해 만들어 보세요.')]));
    sumEl.textContent = `총 ${qs.length}문항 · ${totalPoints(qs)}점` + (dirty ? ' · 저장 안 됨' : '');
  }

  async function save() {
    const questions = qs.map(({ key, ...q }) => ({ ...q, label: String(q.label || '').trim() || '?', points: Number(q.points) || 0 }));
    const keyList = qs.map((q) => ({ t: q.type, ...q.key }));
    try {
      await update(R('/'), { [`exams/${exam.id}/title`]: title.trim() || exam.title, [`exams/${exam.id}/allowWithdraw`]: allowWithdraw, [`exams/${exam.id}/released`]: released, [`exams/${exam.id}/showAnswer`]: showAnswer, [`exams/${exam.id}/questions`]: questions.length ? questions : null, [`keys/${exam.id}`]: keyList.length ? keyList : null });
      dirty = false; exam.questions = questions; paintList(); toast('저장했습니다');
      if (exam.status === 'closed') await republish(exam.id);
      const noKey = qs.filter((q) => q.type !== 'essay' && !hasKey(q, q.key)).map((q) => q.label);
      if (noKey.length) alertBox(`저장했습니다.\n\n정답이 아직 비어 있는 문항: ${noKey.join(', ')}\n정답이 없는 문항은 자동 채점되지 않습니다. (시험이 끝난 뒤에 입력해도 됩니다)`);
      return true;
    } catch (e) { alertBox('저장하지 못했습니다: ' + errText(e)); return false; }
  }

  // AI 분석
  const fileIn = h('input', { type: 'file', accept: 'application/pdf,image/png,image/jpeg,image/webp', multiple: true, style: 'display:none' });
  const aiBtn = h('button', { class: 'primary', onclick: () => fileIn.click() }, '📄 시험지 올려서 자동으로 만들기');
  fileIn.addEventListener('change', async () => {
    const files = [...fileIn.files]; fileIn.value = '';
    if (!files.length) return;
    if (qs.length && !(await confirmBox('지금 있는 문항을 지우고, 올린 시험지에 맞게 새로 만들까요?', '새로 만들기'))) return;
    aiBtn.disabled = true; aiBtn.textContent = 'AI가 시험지를 읽는 중… (최대 1~2분)';
    try {
      const cfg = await val('private/ai');
      const out = await analyzeExam(cfg, files);
      qs.splice(0, qs.length, ...out.questions);
      mark(); paintList();
      const withKey = out.questions.filter((q) => hasKey(q, q.key)).length;
      await alertBox(`${out.questions.length}문항을 찾았습니다.` + (withKey ? ` (정답 ${withKey}개 포함)` : '') + '\n\nAI가 잘못 읽었을 수 있으니 문항 수·유형·배점을 꼭 확인하고, 정답을 입력한 뒤 [저장]을 눌러 주세요.');
    } catch (e) { await alertBox(e.message || String(e)); }
    aiBtn.disabled = false; aiBtn.textContent = '📄 시험지 올려서 자동으로 만들기';
  });
  // 정답지 분석: 지금 있는 문항에 정답만 채움
  const keyIn = h('input', { type: 'file', accept: 'application/pdf,image/png,image/jpeg,image/webp', multiple: true, style: 'display:none' });
  const keyBtn = h('button', { class: 'primary', onclick: () => { if (!qs.length) { alertBox('먼저 문항을 만든 뒤에 정답지를 올려 주세요.\n(시험지를 올리거나, 문항 수를 넣어 직접 만들 수 있습니다)'); return; } keyIn.click(); } }, '✅ 정답지 올려서 정답 채우기');
  keyIn.addEventListener('change', async () => {
    const files = [...keyIn.files]; keyIn.value = '';
    if (!files.length) return;
    const had = qs.filter((q) => hasKey(q, q.key) || (q.type === 'essay' && q.key.model)).length;
    if (had && !(await confirmBox(`이미 정답이 입력된 문항이 ${had}개 있습니다.\n정답지에서 찾은 문항은 새 정답으로 바뀝니다. 계속할까요?`, '계속'))) return;
    keyBtn.disabled = true; keyBtn.textContent = 'AI가 정답지를 읽는 중… (최대 1~2분)';
    try {
      const cfg = await val('private/ai');
      let res = await analyzeAnswerKey(cfg, files, qs, { title });
      // 한 장에 여러 과목이 있으면 어느 과목 부분을 쓸지 선생님이 확인
      while (res.sections.length > 1) {
        const sel = h('select', { value: res.used && res.sections.includes(res.used) ? res.used : res.sections[0] }, res.sections.map((n) => h('option', { value: n }, n)));
        const nFound = res.found.filter((f) => Object.keys(f.key).length).length;
        const ok = await dialog(h('div', null,
          h('h2', null, '정답지에 여러 과목이 있습니다'),
          h('p', null, `찾은 과목: ${res.sections.join(', ')}`),
          h('p', null, 'AI가 고른 부분: ', h('b', null, res.used || '(알 수 없음)'), ` — ${qs.length}문항 중 ${nFound}문항의 정답을 찾음`),
          res.sure ? null : h('p', { style: 'color:var(--warn)' }, `⚠ 시험 이름("${title}")에 꼭 맞는 과목을 찾지 못해 확실하지 않습니다. 아래에서 맞는 과목을 골라 주세요.`),
          h('p', null, h('label', null, '이 시험의 과목 '), sel),
          h('p', { class: 'muted small' }, '다른 과목을 고르면 그 부분만 다시 읽습니다(최대 1~2분).')),
          [{ label: '취소', value: false }, { label: '이 과목으로 채우기', value: true, class: 'primary' }]);
        if (!ok) { res = null; break; }
        if (sel.value === res.used) break;
        keyBtn.textContent = `"${sel.value}" 부분을 다시 읽는 중…`;
        res = await analyzeAnswerKey(cfg, files, qs, { title, section: sel.value, parts: res.parts });
        break;
      }
      if (!res) throw null;
      const found = res.found;
      if (!found.some((f) => Object.keys(f.key).length)) throw new Error(`"${res.used}" 부분에서 이 시험 문항의 정답을 찾지 못했습니다. 다른 과목을 골라 다시 시도해 주세요.`);
      let nKey = 0, nPts = 0, nEx = 0;
      for (const f of found) {
        const q = qs[f.i];
        if (Object.keys(f.key).length) { q.key = { ...(q.key.strict ? { strict: true } : {}), ...(q.key.ex ? { ex: q.key.ex } : {}), ...f.key }; nKey++; }
        if (f.area) q.area = f.area;
        if (f.element) q.element = f.element;
        if (f.ex) { q.key.ex = f.ex; nEx++; }
        if (f.points != null) { q.points = f.points; nPts++; }
      }
      mark(); paintList();
      const miss = qs.filter((q) => q.type !== 'essay' && !hasKey(q, q.key)).map((q) => q.label);
      await alertBox((res.used ? `정답지의 "${res.used}" 부분에서 ` : '') + `${qs.length}문항 중 ${nKey}문항의 정답을 채웠습니다.` + (nPts ? ` (배점 ${nPts}개 포함)` : '') + (nEx ? `\n해설 ${nEx}개도 함께 가져왔습니다.` : '')
        + (miss.length ? `\n\n정답을 찾지 못한 문항: ${miss.join(', ')}` : '')
        + '\n\nAI가 잘못 읽었을 수 있으니 정답을 꼭 한 번 확인한 뒤 [저장]을 눌러 주세요.');
    } catch (e) { if (e) await alertBox(e.message || String(e)); }
    keyBtn.disabled = false; keyBtn.textContent = '✅ 정답지 올려서 정답 채우기';
  });
  const nIn = h('input', { type: 'number', class: 'w80', min: 1, max: 100, placeholder: '20' });
  const bulk = async () => {
    const n = Math.min(100, parseInt(nIn.value, 10) || 0);
    if (!n) { toast('문항 수를 입력하세요'); return; }
    if (qs.length && !(await confirmBox('지금 있는 문항을 지우고 새로 만들까요?', '새로 만들기'))) return;
    qs.splice(0, qs.length);
    for (let i = 0; i < n; i++) qs.push(newQ('choice'));
    mark(); paintList();
  };
  const spread = () => {
    if (!qs.length) return;
    const each = Math.floor((100 / qs.length) * 100) / 100;
    qs.forEach((q) => { q.points = each; });
    mark(); paintList();
    if (Math.abs(each * qs.length - 100) > 0.001) toast(`문항당 ${each}점 (합계가 정확히 100점이 되지 않아요)`);
  };

  put(body, 
    exam.status === 'open' ? h('div', { class: 'card', style: 'border-color:var(--warn)' }, '⚠ 지금 진행 중인 시험입니다. 문항을 추가·삭제하거나 순서를 바꾸면 학생이 이미 쓴 답과 어긋날 수 있습니다. (정답·배점 수정은 괜찮습니다)') : null,
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('label', null, '시험 이름'), h('input', { type: 'text', class: 'w240', value: title, oninput: (e) => { title = e.target.value; mark(); } }),
        h('label', null, h('input', { type: 'checkbox', checked: allowWithdraw, onchange: (e) => { allowWithdraw = e.target.checked; mark(); } }), ' 학생이 제출을 스스로 취소하고 고칠 수 있게 허용')),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('label', null, h('input', { type: 'checkbox', checked: released, onchange: (e) => { released = e.target.checked; mark(); } }), ' 채점이 끝나면 학생에게 점수와 틀린 문항 알려 주기 (정답은 숨김 · 되돌아보기)'),
        h('label', null, h('input', { type: 'checkbox', checked: showAnswer, onchange: (e) => { showAnswer = e.target.checked; mark(); } }), ' 되돌아보기를 낸 뒤에는 정답도 보여 주기')),
      h('hr', { style: 'border:none;border-top:1px solid var(--line);margin:14px 0' }),
      h('div', { class: 'row' }, h('b', null, '1'), aiBtn, fileIn, h('span', { class: 'muted small' }, '문항 수와 유형을 읽어 답안지를 만듭니다')),
      h('div', { class: 'row', style: 'margin-top:10px' }, h('b', null, '2'), keyBtn, keyIn, h('span', { class: 'muted small' }, '위에서 만든 문항에 정답(과 배점)을 채웁니다')),
      h('p', { class: 'muted small' }, 'PDF 또는 사진 · 한글(HWP)은 PDF로 저장해서 올리세요 · 시험지와 정답지가 한 파일이면 1번만 올려도 정답까지 채워집니다'),
      h('div', { class: 'row', style: 'margin-top:10px' }, h('span', null, '또는 직접:'), nIn, h('span', null, '문항'), h('button', { onclick: bulk }, '객관식으로 한꺼번에 만들기'), h('button', { onclick: spread }, '배점을 100점 만점으로 고르게'))),
    listEl,
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { onclick: () => { qs.push(newQ(qs.length ? qs[qs.length - 1].type : 'choice')); mark(); paintList(); } }, '+ 문항 추가'), h('span', { class: 'spacer' }), sumEl, h('button', { class: 'primary big', onclick: save }, '저장'),
      exam.status === 'draft' ? h('button', { class: 'ok big', onclick: async () => { if (dirty && !(await save())) return; startExam({ ...exam, questions: qs }); } }, '저장하고 시험 시작') : null));
  paintList();
}

// ── 진행 현황 ──
async function monitorView(exam, body) {
  const students = await loadStudents(await val('students'));
  const table = h('div'), stats = h('div');
  const closeBtn = h('button', { class: 'ok big', onclick: finish }, '시험 마무리 및 채점');
  async function finish() {
    const subs = (await val(`subs/${exam.id}`)) || {};
    const not = students.filter((s) => !(subs[s.id] && subs[s.id].submitted));
    const msg = '시험을 마무리하고 채점할까요?\n학생들은 더 이상 답을 고칠 수 없게 됩니다.'
      + (not.length ? `\n\n아직 제출하지 않은 학생 ${not.length}명: ${not.map((s) => s.name).join(', ')}\n(제출하지 않았더라도 그때까지 쓴 답은 저장되어 채점됩니다)` : '\n\n모든 학생이 제출했습니다.');
    if (!(await confirmBox(msg, '마무리하고 채점', 'ok'))) return;
    await update(R(`exams/${exam.id}`), { status: 'closed', closedAt: Date.now() });
    openExam(exam.id, 'result');
  }
  const act = async (fn, okMsg) => { try { await fn(); toast(okMsg); } catch (e) { alertBox(errText(e)); } };
  // 재시험: 마감된 시험을 결석한 학생에게만 다시 열어 줌
  let retake = exam.retake || {}, lastSubs = {};
  const retakeBox = h('div');
  const allowRetake = (list) => act(() => update(R(`exams/${exam.id}/retake`), Object.fromEntries(list.map((s) => [s.id, true]))), `${list.length}명에게 재시험을 열었습니다. 학생 화면 "오늘의 평가"에 나타납니다.`);
  const endRetake = (list) => act(async () => { await update(R(`exams/${exam.id}/retake`), Object.fromEntries(list.map((s) => [s.id, null]))); await republish(exam.id); }, `${list.length}명의 재시험을 마감하고 채점했습니다`);
  put(body, 
    exam.status === 'draft' ? h('div', { class: 'card row' }, h('span', null, '아직 시작하지 않은 시험입니다.'), h('button', { class: 'primary', onclick: () => startExam(exam) }, '시험 시작')) : null,
    exam.status === 'closed' ? h('div', { class: 'card row' }, h('span', null, '마감된 시험입니다.'), h('button', { onclick: async () => { if (await confirmBox('시험을 다시 열까요? 학생들이 다시 답을 쓰고 제출할 수 있게 됩니다.', '다시 열기')) { await update(R(`exams/${exam.id}`), { status: 'open' }); teacherHome(); } } }, '시험 다시 열기')) : null,
    retakeBox,
    h('div', { class: 'card row' }, stats, h('span', { class: 'spacer' }), exam.status === 'open' ? closeBtn : null),
    table,
    h('p', { class: 'muted small' }, '기기 변경: 학생이 다른 태블릿으로 바꿔야 할 때 누르면, 쓰던 답을 그대로 새 기기에서 이어 씁니다. · 초기화: 그 학생의 답안을 완전히 지웁니다(이름을 잘못 고른 경우).'));
  listen(`subs/${exam.id}`, (obj) => { lastSubs = obj || {}; paintMon(); });
  if (exam.status === 'closed') listen(`exams/${exam.id}/retake`, (v) => { retake = v || {}; paintMon(); });
  function paintMon() {
    const subs = lastSubs;
    let nSub = 0, nDraft = 0;
    if (exam.status === 'closed') {
      const absent = students.filter((s) => !subs[s.id] && !retake[s.id]), going = students.filter((s) => retake[s.id]);
      put(retakeBox, h('div', { class: 'card', style: 'border-color:var(--brand)' }, h('h3', null, '결석한 학생 재시험'),
        h('p', { class: 'muted small' }, '재시험을 열어 준 학생에게만 이 시험이 다시 나타납니다. 다른 학생의 결과는 그대로입니다. 학생이 제출하면 [재시험 마감]을 눌러 주세요. 그때 채점되어 결과에 들어갑니다.'),
        h('div', { class: 'row' },
          h('button', { class: 'primary', disabled: !absent.length, onclick: async () => { if (await confirmBox(`응시하지 않은 ${absent.length}명에게 재시험을 열까요?\n${absent.map((s) => s.name).join(', ')}`, '재시험 열기')) allowRetake(absent); } }, `미응시 학생 모두 재시험 열기 (${absent.length}명)`),
          going.length ? h('button', { class: 'ok', onclick: async () => { const not = going.filter((s) => !(subs[s.id] && subs[s.id].submitted)); if (await confirmBox(`재시험 중인 ${going.length}명을 모두 마감하고 채점할까요?` + (not.length ? `\n아직 제출하지 않은 학생: ${not.map((s) => s.name).join(', ')}` : ''), '마감하고 채점', 'ok')) endRetake(going); } }, `재시험 모두 마감 (${going.length}명)`) : null)));
    }
    const rows = students.map((s) => {
      const v = subs[s.id];
      const answered = v ? exam.questions.filter((q, i) => !isEmpty(q, (v.answers || {})['q' + i])).length : 0;
      if (v && v.submitted) nSub++; else if (v) nDraft++;
      const p = `subs/${exam.id}/${s.id}`;
      return h('tr', null, h('td', null, s.no), h('td', { class: 'l' }, s.name),
        h('td', null, v ? (v.submitted ? h('span', { class: 'badge open' }, '제출 완료') : h('span', { class: 'badge warn' }, '작성 중')) : h('span', { class: 'badge' }, '시작 전'), retake[s.id] ? h('span', { class: 'badge warn', style: 'margin-left:6px' }, '재시험 중') : null),
        h('td', null, v ? `${answered} / ${exam.questions.length}` : '-'),
        h('td', null, v && v.updatedAt ? new Date(v.updatedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : '-'),
        h('td', { class: 'l noprint' },
          exam.status === 'closed' && retake[s.id] ? [h('button', { class: 'sm ok', onclick: () => endRetake([s]) }, '재시험 마감'), ' '] : null,
          exam.status === 'closed' && !retake[s.id] && !(v && v.submitted) ? [h('button', { class: 'sm primary', onclick: () => allowRetake([s]) }, '재시험 열기'), ' '] : null,
          v ? [
          v.submitted ? h('button', { class: 'sm', onclick: () => act(() => update(R(p), { submitted: false }), '제출을 취소시켰습니다') }, '제출 취소시키기') : null, ' ',
          h('button', { class: 'sm', onclick: () => act(() => update(R(p), { owner: '' }), '이제 다른 기기에서 이어 쓸 수 있습니다') }, '기기 변경'), ' ',
          h('button', { class: 'sm danger', onclick: async () => { if (await confirmBox(`${s.name} 학생의 답안을 모두 지울까요?`, '초기화', 'danger')) act(() => remove(R(p)), '초기화했습니다'); } }, '초기화')] : null));
    });
    stats.replaceChildren(
      h('span', { class: 'stat' }, h('b', { style: 'color:var(--ok)' }, nSub), ' 제출'),
      h('span', { class: 'stat' }, h('b', { style: 'color:var(--warn)' }, nDraft), ' 작성 중'),
      h('span', { class: 'stat' }, h('b', null, students.length - nSub - nDraft), ' 시작 전'));
    table.replaceChildren(h('div', { class: 'tablewrap' }, h('table', null,
      h('thead', null, h('tr', null, ['번호', '이름', '상태', '답한 문항', '마지막 저장', ''].map((t, i) => h('th', { class: i === 1 || i === 5 ? 'l' : '' }, t)))),
      h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colspan: 6, class: 'muted' }, '학생 명단이 없습니다. [학생 명단] 탭에서 먼저 등록해 주세요.'))))));
  }
}

// ── 채점 결과 ──
function download(name, text) {
  const a = h('a', { href: URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' })), download: name });
  document.body.appendChild(a); a.click(); a.remove();
}
const csv = (rows) => rows.map((r) => r.map((c) => { const s = String(c == null ? '' : c); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\r\n');

async function resultView(exam, body) {
  if (exam.status !== 'closed') {
    put(body, h('div', { class: 'card' }, h('p', null, '시험을 마무리하면 이곳에 채점 결과가 정리됩니다.'),
      exam.status === 'open' ? h('button', { class: 'primary', onclick: () => openExam(exam.id, 'monitor') }, '진행 현황으로 가서 마무리하기') : null));
    return;
  }
  const [stuObj, subsObj, keyRaw, manObj] = await Promise.all([val('students'), val(`subs/${exam.id}`), val(`keys/${exam.id}`), val(`manual/${exam.id}`)]);
  const students = await loadStudents(stuObj), subs = subsObj || {}, manual = manObj || {};
  const qs = exam.questions, keys = toList(keyRaw, qs.length);
  const full = totalPoints(qs);
  let mode = 'ox';
  const out = h('div');
  const noKey = qs.filter((q, i) => q.type !== 'essay' && !hasKey(q, keys[i])).map((q) => q.label);

  const compute = () => students.map((s) => ({ s, sub: subs[s.id], g: gradeStudent(qs, keys, (subs[s.id] || {}).answers, manual[s.id]) }));

  function paint() {
    const rows = compute();
    const took = rows.filter((r) => r.sub);
    const pendingCnt = took.reduce((n, r) => n + r.g.pending, 0);
    const avg = took.length ? Math.round((took.reduce((n, r) => n + r.g.total, 0) / took.length) * 10) / 10 : 0;
    const cell = (r, i) => {
      const it = r.g.items[i], q = qs[i];
      if (!r.sub) return h('td', { class: 'muted' }, '');
      if (mode === 'ans') return h('td', { class: 'wrap ' + (it.score == null ? 'p' : it.score >= it.pts && it.pts > 0 ? 'o' : it.score === 0 ? 'x' : '') }, fmtAnswer(q, (r.sub.answers || {})['q' + i]) || '−');
      if (it.score == null) return h('td', { class: 'p', title: '선생님 채점 필요' }, '✎');
      if (mode === 'score') return h('td', { class: it.score >= it.pts && it.pts > 0 ? 'o' : it.score === 0 ? 'x' : 'p' }, it.score);
      if (it.empty && !it.manual) return h('td', { class: 'x' }, '−');
      return h('td', { class: it.score >= it.pts && it.pts > 0 ? 'o' : it.score === 0 ? 'x' : 'p' }, it.score >= it.pts && it.pts > 0 ? '○' : it.score === 0 ? '×' : it.score);
    };
    const rate = qs.map((q, i) => {
      const done = took.filter((r) => r.g.items[i].score != null);
      if (!done.length || !(Number(q.points) > 0)) return '';
      return Math.round((done.reduce((n, r) => n + r.g.items[i].score, 0) / (done.length * q.points)) * 100) + '%';
    });
    out.replaceChildren(
      h('div', { class: 'card' },
        h('span', { class: 'stat' }, h('b', null, took.length), ` / ${students.length}명 응시`),
        h('span', { class: 'stat' }, '평균 ', h('b', null, avg), ` / ${full}점`),
        pendingCnt ? h('span', { class: 'stat', style: 'color:var(--warn)' }, '✎ 선생님 채점 필요 ', h('b', null, pendingCnt), '건 — 학생 줄을 눌러 점수를 입력하세요') : h('span', { class: 'stat', style: 'color:var(--ok)' }, '채점 완료'),
        noKey.length ? h('p', { class: 'small', style: 'color:var(--warn)' }, `정답이 입력되지 않아 자동 채점되지 않은 문항: ${noKey.join(', ')} → [문항·정답]에서 정답을 저장하면 바로 다시 채점됩니다.`) : null),
      h('div', { class: 'row noprint', style: 'margin-bottom:8px' },
        h('label', null, '표시 '), h('select', { value: mode, onchange: (e) => { mode = e.target.value; paint(); } }, h('option', { value: 'ox' }, '○ × 로 보기'), h('option', { value: 'score' }, '점수로 보기'), h('option', { value: 'ans' }, '학생이 쓴 답 보기')),
        h('span', { class: 'spacer' }),
        h('button', { onclick: () => exportCsv(rows) }, '엑셀용 파일(CSV) 내려받기'), h('button', { onclick: () => window.print() }, '인쇄')),
      h('div', { class: 'tablewrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, '번호'), h('th', { class: 'l' }, '이름'), qs.map((q) => h('th', { title: TYPES[q.type] }, q.label, h('div', { class: 'muted', style: 'font-weight:400' }, q.points))), h('th', null, '합계'), h('th', null, '제출'))),
        h('tbody', null, rows.map((r) => h('tr', { class: 'clickable', onclick: () => detail(r) },
          h('td', null, r.s.no), h('td', { class: 'l' }, r.s.name), qs.map((q, i) => cell(r, i)),
          h('td', null, r.sub ? h('b', null, r.g.total + (r.g.pending ? '+✎' : '')) : h('span', { class: 'muted' }, '미응시')),
          h('td', null, r.sub ? (r.sub.submitted ? '제출' : h('span', { class: 'badge warn' }, '미제출')) : '')))),
        h('tfoot', null,
          h('tr', null, h('td', { colspan: 2 }, '정답'), qs.map((q, i) => h('td', { class: 'wrap', style: 'text-align:center' }, q.type === 'essay' ? '서술' : fmtKey(q, keys[i]) || '?')), h('td', null, full), h('td')),
          h('tr', null, h('td', { colspan: 2 }, '정답률'), rate.map((x) => h('td', null, x)), h('td', null, avg), h('td'))))),
      h('p', { class: 'muted small noprint' }, '학생 줄을 누르면 그 학생의 답안을 자세히 보고 점수를 고칠 수 있습니다. "미제출"은 제출 버튼을 누르지 않았지만 저장된 답으로 채점한 경우입니다.'));
  }

  function exportCsv(rows) {
    const head = ['번호', '이름', ...qs.map((q) => q.label), '합계', '만점', '제출'];
    const sc = rows.map((r) => [r.s.no, r.s.name, ...r.g.items.map((it) => (r.sub ? (it.score == null ? '채점필요' : it.score) : '')), r.sub ? r.g.total : '', full, r.sub ? (r.sub.submitted ? '제출' : '미제출') : '미응시']);
    const an = rows.map((r) => [r.s.no, r.s.name, ...qs.map((q, i) => (r.sub ? fmtAnswer(q, (r.sub.answers || {})['q' + i]) : '')), '', '', '']);
    download(`${exam.title}_채점결과.csv`, csv([[exam.title, exam.date || ''], [], ['[점수]'], head, ['', '배점', ...qs.map((q) => q.points), full], ...sc, [], ['[학생이 쓴 답]'], head, ['', '정답', ...qs.map((q, i) => fmtKey(q, keys[i]))], ...an]));
  }

  async function detail(r) {
    if (!r.sub) { toast('응시하지 않은 학생입니다'); return; }
    const man = { ...(manual[r.s.id] || {}) };
    const rowsEl = qs.map((q, i) => {
      const it = r.g.items[i], a = (r.sub.answers || {})['q' + i];
      const inp = h('input', {
        type: 'number', class: 'w80', min: 0, max: q.points, step: 'any', value: it.score == null ? '' : it.score, placeholder: '점수',
        oninput: (e) => { if (e.target.value === '') delete man['q' + i]; else man['q' + i] = Number(e.target.value); }
      });
      return h('tr', null, h('td', null, h('b', null, q.label), h('div', { class: 'muted small' }, TYPES[q.type])),
        h('td', { class: 'wrap', style: 'max-width:none;white-space:pre-wrap' }, fmtAnswer(q, a) || h('span', { class: 'muted' }, '(답 없음)')),
        h('td', { class: 'wrap', style: 'white-space:pre-wrap' }, fmtKey(q, keys[i]) || h('span', { class: 'muted' }, '-')),
        h('td', null, inp, h('span', { class: 'muted small' }, ` / ${q.points}`), it.auto === null && !it.manual && !it.empty ? h('div', { class: 'small', style: 'color:var(--warn)' }, '채점 필요') : null));
    });
    const ok = await dialog(h('div', null, h('h2', null, r.s.label),
      h('p', { class: 'muted small' }, '점수 칸을 고치면 자동 채점 결과 대신 그 점수가 반영됩니다. (부분 점수 가능)'),
      h('div', { class: 'tablewrap' }, h('table', null, h('thead', null, h('tr', null, ['문항', '학생 답', '정답/모범답안', '점수'].map((t) => h('th', null, t)))), h('tbody', null, rowsEl)))),
      [{ label: '닫기', value: false }, { label: '점수 저장', value: true, class: 'primary' }]);
    if (!ok) return;
    // 자동 채점과 같은 점수는 굳이 저장하지 않음
    qs.forEach((q, i) => {
      const k = 'q' + i; if (man[k] == null) return;
      const auto = gradeStudent([q], [keys[i]], { q0: (r.sub.answers || {})[k] }, null).items[0].score;
      if (auto != null && auto === man[k]) delete man[k];
    });
    try { await set(R(`manual/${exam.id}/${r.s.id}`), Object.keys(man).length ? man : null); manual[r.s.id] = man; paint(); toast('저장했습니다'); republish(exam.id).catch(() => {}); }
    catch (e) { alertBox(errText(e)); }
  }
  put(body, out);
  paint();
  republish(exam.id).catch(() => {});
}

// ── 학생 명단 ──
async function studentsTab(rekey) {
  const students = await loadStudents(await val('students'));
  const locked = students.some((s) => s.enc && !s.named);
  if (locked && !rekey) {
    const inp = h('input', { type: 'text', class: 'wfull', placeholder: '학생용 주소(…#k=…)를 붙여 넣으세요' });
    teacherShell(h('div', { class: 'card' },
      h('h2', null, '이 기기에는 학생 이름을 푸는 열쇠가 없습니다'),
      h('p', null, '학생 이름은 암호로 바뀌어 저장되어 있고, 푸는 열쇠는 "학생용 주소" 안에만 들어 있습니다. 보관해 둔 학생용 주소를 아래에 붙여 넣으면 이름이 다시 보입니다. (열쇠가 없어도 시험 진행과 채점은 번호로 그대로 할 수 있습니다)'),
      h('div', { class: 'row' }, inp, h('button', {
        class: 'primary', onclick: async () => {
          const k = keyFromText(inp.value);
          if (!k || !(await decName(students.find((s) => s.enc).enc, k))) { alertBox('이 명단의 열쇠가 아닙니다. 주소를 처음부터 끝까지 그대로 붙여 넣었는지 확인해 주세요.'); return; }
          setClassKey(k); toast('이름을 불러왔습니다'); teacherHome();
        }
      }, '확인')),
      h('p', { class: 'small', style: 'margin-top:18px' }, h('button', { class: 'link', onclick: async () => { if (await confirmBox('새 열쇠를 만들고 이름을 다시 입력할까요?\n학생 번호와 지난 시험 기록은 그대로 유지됩니다. 전에 쓰던 학생용 주소로는 이름이 보이지 않게 되므로, 새 주소를 다시 나눠 줘야 합니다.', '새로 입력')) studentsTab(true); } }, '학생용 주소를 잃어버렸어요 → 이름 다시 입력하기'))));
    return;
  }
  const pins = (await val('pins')) || {};
  const rows = students.map((s) => ({ id: s.id, no: String(s.no), name: rekey || !s.named ? '' : s.name, pin: pins[s.id] || '' }));
  const removed = [];
  const tbody = h('tbody'), countEl = h('span', { class: 'muted' });
  const nextNo = () => rows.reduce((m, r) => Math.max(m, parseInt(r.no, 10) || 0), 0) + 1;
  const randPin = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0');
  const sortRows = () => rows.sort((x, y) => (parseInt(x.no, 10) || 1e9) - (parseInt(y.no, 10) || 1e9));
  function paintRows() {
    tbody.replaceChildren(...rows.map((r) => h('tr', null,
      h('td', null, h('input', { type: 'number', class: 'w80', min: 1, value: r.no, 'aria-label': '번호', oninput: (e) => { r.no = e.target.value.trim(); } })),
      h('td', { class: 'l' }, h('input', { type: 'text', class: 'w240', value: r.name, placeholder: rekey && r.id ? `${r.no}번 학생 이름` : '이름', 'aria-label': '이름', oninput: (e) => { r.name = e.target.value; } })),
      h('td', { class: 'l' }, (() => {
        const inp = h('input', { type: r.show ? 'text' : 'password', class: 'w120', value: r.pin, placeholder: '없음', autocomplete: 'off', maxlength: 12, 'aria-label': '비밀번호', oninput: (e) => { r.pin = e.target.value.trim(); } });
        const btn = h('button', { class: 'sm noprint', style: 'margin-left:6px', 'aria-label': `${r.no}번 비밀번호 보기/숨기기`, onclick: () => { r.show = !r.show; inp.type = r.show ? 'text' : 'password'; btn.textContent = r.show ? '숨기기' : '보기'; } }, r.show ? '숨기기' : '보기');
        return [inp, btn];
      })()),
      h('td', { class: 'noprint' }, h('button', { class: 'sm danger', onclick: () => { if (r.id) removed.push(r.id); rows.splice(rows.indexOf(r), 1); paintRows(); } }, '삭제')))));
    if (!rows.length) tbody.replaceChildren(h('tr', null, h('td', { colspan: 4, class: 'muted' }, '아직 학생이 없습니다. 아래에서 추가해 주세요.')));
    countEl.textContent = `${rows.length}명`;
  }
  const bulk = h('textarea', { rows: 5, placeholder: '여러 명을 한꺼번에 추가: 한 줄에 한 명씩 이름을 적으세요.\n번호를 직접 정하려면 "24 김가은" 처럼 번호를 앞에 적습니다.\n번호를 안 적으면 마지막 번호 다음부터 차례로 붙습니다.' });
  const addBulk = () => {
    const lines = bulk.value.split('\n').map((t) => t.trim()).filter(Boolean);
    if (!lines.length) { rows.push({ id: null, no: String(nextNo()), name: '', pin: '' }); paintRows(); return; }
    for (const line of lines) { const m = line.match(/^(\d{1,3})\s*[번.)]?\s+(.+)$/); rows.push({ id: null, no: m ? String(parseInt(m[1], 10)) : String(nextNo()), name: m ? m[2].trim() : line, pin: '' }); }
    bulk.value = ''; sortRows(); paintRows();
  };
  const save = async () => {
    const nos = new Set();
    for (const r of rows) {
      const n = parseInt(r.no, 10);
      if (!(n >= 1) || String(n) !== String(r.no).replace(/^0+(?=\d)/, '')) { alertBox(`번호를 확인해 주세요: "${r.no || '(빈칸)'}" (${r.name || '이름 없음'})`); return; }
      if (nos.has(n)) { alertBox(`${n}번이 두 명입니다. 번호가 겹치지 않게 고쳐 주세요.`); return; }
      nos.add(n);
      if (!r.name.trim()) { alertBox(`${n}번 학생의 이름이 비어 있습니다.`); return; }
      if (r.pin && r.pin.length < 3) { alertBox(`${n}번 학생의 비밀번호가 너무 짧습니다. (3자 이상)`); return; }
    }
    if (removed.length && !(await confirmBox(`${removed.length}명이 명단에서 빠집니다. 계속할까요?\n(빠진 학생의 지난 시험 답안은 결과 표에 더 이상 나타나지 않습니다)`, '저장'))) return;
    const key = rekey ? newClassKey() : classKey() || newClassKey();
    const upd = {};
    for (const id of removed) { upd[`students/${id}`] = null; upd[`pins/${id}`] = null; }
    for (const r of rows) {
      const id = r.id || push(R('students')).key;
      upd[`students/${id}`] = { no: parseInt(r.no, 10), enc: await encName(r.name.trim(), key), ...(r.pin ? { p: true } : {}) };
      upd[`pins/${id}`] = r.pin || null;
    }
    try { if (Object.keys(upd).length) await update(R('/'), upd); setClassKey(key); toast('명단을 저장했습니다'); teacherHome(); } catch (e) { alertBox(errText(e)); }
  };
  // 학생용 주소 QR 코드: 이 브라우저 안에서만 만들어지고 다른 사이트로 주소를 보내지 않음
  const qrSheet = h('div', { class: 'qrsheet' });
  const qrSvg = (cell) => { const q = qrcode(0, 'M'); q.addData(studentLink()); q.make(); const box = h('div', { class: 'qr' }); box.innerHTML = q.createSvgTag({ cellSize: cell, margin: cell * 4, scalable: true }); return box; };
  const printQr = (n) => {
    $modal.replaceChildren();
    qrSheet.className = 'qrsheet ' + (n === 1 ? 'one' : 'many');
    qrSheet.replaceChildren(...Array.from({ length: n }, () => h('div', { class: 'qrcell' }, qrSvg(4), h('b', null, '우리 반 답안지'), n === 1 ? h('span', null, '카메라로 QR 코드를 찍어 들어오세요') : null)));
    document.body.classList.add('print-qr');
    window.addEventListener('afterprint', () => document.body.classList.remove('print-qr'), { once: true });
    window.print();
  };
  const showQr = () => dialog(h('div', { class: 'center' }, h('h2', null, '학생용 주소 QR 코드'), h('div', { style: 'max-width:min(70vh,460px);margin:0 auto' }, qrSvg(6)),
    h('p', { class: 'muted small' }, '교실 화면에 띄우거나 인쇄해서 나눠 주세요. 이 QR 코드에는 이름을 푸는 열쇠가 들어 있으니 우리 반 안에서만 쓰세요.'),
    h('div', { class: 'row', style: 'justify-content:center' }, h('button', { onclick: () => printQr(1) }, '크게 1개 인쇄'), h('button', { onclick: () => printQr(12) }, '나눠 줄 12개 인쇄'))),
    [{ label: '닫기', value: true, class: 'primary' }]);
  const linkBox = classKey() && students.length && !rekey ? h('div', { class: 'card noprint', style: 'border-color:var(--brand)' },
    h('h2', null, '학생용 주소 (꼭 보관하세요)'),
    h('input', { type: 'text', class: 'wfull', readonly: true, value: studentLink(), onfocus: (e) => e.target.select() }),
    h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: async () => { try { await navigator.clipboard.writeText(studentLink()); toast('주소를 복사했습니다'); } catch (e) { toast('주소 칸을 눌러 직접 복사해 주세요'); } } }, '주소 복사'), h('button', { onclick: showQr }, 'QR 코드 보기·인쇄')),
    h('p', { class: 'small' }, '학생 태블릿에는 ', h('b', null, '이 주소'), '로 바로가기를 만들어 주세요. 주소 끝의 #k=… 부분이 이름을 푸는 열쇠입니다.'),
    h('p', { class: 'muted small' }, 'Firebase에는 이름 대신 암호문만 저장되고, 열쇠는 이 주소와 각 기기의 브라우저에만 있습니다. 이 주소를 메모장·수업 자료 등에 따로 적어 두세요. 잃어버리면 이름을 다시 입력해야 합니다(번호와 시험 기록은 유지). 열쇠 없이 들어온 기기에는 "1번, 2번…"처럼 번호만 보입니다.')) : null;
  // 비밀번호 표 인쇄: 학생마다 한 칸씩, 되도록 A4 한 장에 들어가도록 칸 크기를 맞춤 (칸대로 잘라 나눠 줄 수 있음)
  const sheet = h('div', { class: 'pinsheet' });
  const printPins = () => {
    const list = rows.filter((r) => r.pin).slice().sort((x, y) => (parseInt(x.no, 10) || 1e9) - (parseInt(y.no, 10) || 1e9));
    if (!list.length) { alertBox('비밀번호가 있는 학생이 없습니다. 먼저 비밀번호를 만들어 주세요.'); return; }
    const colsN = list.length > 60 ? 5 : list.length > 36 ? 4 : 3;
    const rowsN = Math.ceil(list.length / colsN);
    const hmm = Math.max(9, Math.min(24, Math.floor(255 / rowsN)));
    sheet.style.gridTemplateColumns = `repeat(${colsN}, 1fr)`;
    sheet.style.gridAutoRows = hmm + 'mm';
    sheet.style.fontSize = (hmm >= 18 ? 12 : hmm >= 13 ? 10 : 8) + 'pt';
    sheet.replaceChildren(...list.map((r) => h('div', { class: 'pincell' }, h('span', null, `${r.no}번 ${r.name.trim()}`), h('b', null, r.pin))));
    document.body.classList.add('print-pins');
    window.addEventListener('afterprint', () => document.body.classList.remove('print-pins'), { once: true });
    window.print();
  };
  teacherShell(linkBox, sheet, qrSheet, h('div', { class: 'card' },
    h('h2', null, rekey ? '학생 명단 — 이름 다시 입력' : '학생 명단'),
    rekey ? h('p', { style: 'color:var(--warn)' }, '번호마다 학생 이름을 다시 적은 뒤 저장하세요.') : null,
    h('p', { class: 'muted small noprint' }, '번호는 자유롭게 정할 수 있습니다(빈 번호가 있어도 됩니다). 번호나 이름을 고쳐도 그 학생의 시험 기록은 그대로 이어집니다. 이름은 암호로 바뀌어 저장됩니다.'),
    h('div', { class: 'row noprint', style: 'margin-bottom:8px' },
      h('button', { onclick: () => { let n = 0; rows.forEach((r) => { if (!r.pin) { r.pin = randPin(); r.show = true; n++; } }); paintRows(); toast(n ? `${n}명의 비밀번호를 만들었습니다. [명단 저장]을 눌러야 적용됩니다.` : '비밀번호가 없는 학생이 없습니다'); } }, '비밀번호 자동으로 만들기'),
      h('button', { onclick: () => { const on = !rows.every((r) => r.show); rows.forEach((r) => { r.show = on; }); paintRows(); } }, '모두 보기/숨기기'),
      h('button', { onclick: printPins }, '비밀번호 표 인쇄'),
      h('button', { class: 'danger', onclick: async () => { if (await confirmBox('모든 학생의 비밀번호를 없앨까요?\n[명단 저장]을 눌러야 적용됩니다.', '모두 없애기', 'danger')) { rows.forEach((r) => { r.pin = ''; }); paintRows(); } } }, '비밀번호 모두 없애기')),
    h('div', { class: 'tablewrap' }, h('table', null, h('thead', null, h('tr', null, h('th', null, '번호'), h('th', { class: 'l' }, '이름'), h('th', { class: 'l' }, '비밀번호'), h('th', { class: 'noprint' }, ''))), tbody)),
    h('p', { class: 'muted small noprint' }, '비밀번호를 넣은 학생은 자기 이름을 누른 뒤 비밀번호가 맞아야 들어갈 수 있습니다. 비워 두면 비밀번호 없이 들어갑니다. 한 번 맞게 입력한 기기에서는 다시 묻지 않으며, 비밀번호를 바꾸면 다시 묻습니다. 비밀번호 표는 지금 화면에 적힌 값으로 인쇄되니, 고친 뒤에는 [명단 저장]도 꼭 눌러 주세요.'),
    h('div', { class: 'noprint', style: 'margin-top:14px' }, bulk, h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { onclick: addBulk }, '+ 학생 추가'), h('span', { class: 'spacer' }), countEl, h('button', { class: 'primary big', onclick: save }, '명단 저장')))));
  paintRows();
}

// ── 종합 성적 ──
async function summaryTab() {
  teacherShell(h('p', { class: 'muted' }, '불러오는 중…'));
  const [stuObj, exObj, subsAll, keysAll, manAll, reflAll, ovRaw] = await Promise.all([val('students'), val('exams'), val('subs'), val('keys'), val('manual'), val('reflect'), val('private/overall')]);
  const students = await loadStudents(stuObj);
  const exams = sortExams(exObj).filter((e) => e.status === 'closed').reverse();
  const overall = ovRaw || {};
  let busy = false;
  // 시험별·학생별 채점과 영역 통계
  const cols = exams.map((e) => {
    const keys = toList((keysAll || {})[e.id], e.questions.length);
    const by = {};
    for (const s of students) {
      const sub = ((subsAll || {})[e.id] || {})[s.id];
      if (!sub) { by[s.id] = null; continue; }
      const g = gradeStudent(e.questions, keys, sub.answers, ((manAll || {})[e.id] || {})[s.id]);
      const items = g.items.map((it) => ({ p: it.pts, s: it.score == null ? -1 : it.score, w: isWrong(it) ? 1 : 0 }));
      const notes = ((((reflAll || {})[e.id] || {})[s.id]) || {}).notes || {};
      by[s.id] = { ...g, areas: areaStats(e.questions, items),
        wrong: items.map((it, i) => (it.w ? { label: e.questions[i].label, area: e.questions[i].area || null, element: e.questions[i].element || null, reason: notes['q' + i] || null } : null)).filter(Boolean) };
    }
    const areaNames = [...new Set(e.questions.map((q) => q.area).filter(Boolean))];
    return { e, full: totalPoints(e.questions), by, areaNames };
  });
  const text = (g) => (g ? g.total + (g.pending ? '+✎' : '') : '');
  const areaCols = cols.flatMap((c) => c.areaNames.map((area) => ({ c, area })));
  const areaOf = (c, sid, area) => (c.by[sid] ? c.by[sid].areas.find((a) => a.area === area) : null);
  const weakOf = (sid) => areaCols.map(({ c, area }) => { const a = areaOf(c, sid, area); return a && a.pct < 60 ? `${c.e.title}·${area}` : null; }).filter(Boolean);
  const took = (sid) => cols.some((c) => c.by[sid]);
  const payload = (s) => ({ exams: cols.filter((c) => c.by[s.id]).map((c) => ({ title: c.e.title, score: c.by[s.id].total, full: c.full, areas: c.by[s.id].areas.map((a) => ({ area: a.area, percent: a.pct, wrong: a.wrong })), wrong: c.by[s.id].wrong })) });

  async function runAI(targets) {
    if (busy || !targets.length) return;
    busy = true; paint();
    try {
      const cfg = await val('private/ai');
      for (let at = 0; at < targets.length; at += 5) {
        const chunk = targets.slice(at, at + 5);
        const res = await generateOverall(cfg, chunk.map((s, n) => ({ s: n, ...payload(s) })));
        const upd = {};
        chunk.forEach((s, n) => { if (res[n]) { overall[s.id] = { text: res[n], by: 'ai', at: Date.now(), pub: false }; upd[`private/overall/${s.id}`] = overall[s.id]; upd[`overallPub/${s.id}`] = null; } });
        if (Object.keys(upd).length) await update(R('/'), upd);
        paint();
      }
      toast('종합 평가를 만들었습니다');
    } catch (e) { await alertBox(e.message || String(e)); }
    busy = false; paint();
  }

  // 종합 평가 저장. pub 이 켜진 학생만 학생이 읽을 수 있는 곳(overallPub)에도 올림
  async function saveOverall(sid, text, by, pub) {
    const o = text ? { text, by, at: Date.now(), pub: !!pub } : null;
    await update(R('/'), { [`private/overall/${sid}`]: o, [`overallPub/${sid}`]: o && o.pub ? { text, at: o.at } : null });
    if (o) overall[sid] = o; else delete overall[sid];
  }
  async function setPub(list, pub) {
    try { for (const s of list) if (overall[s.id]) await saveOverall(s.id, overall[s.id].text, overall[s.id].by || 'teacher', pub); toast(pub ? '학생 화면에 공개했습니다' : '학생 화면에서 숨겼습니다'); }
    catch (e) { await alertBox(errText(e)); }
    paint();
  }
  async function profile(s) {
    if (!took(s.id)) { toast('응시한 시험이 없는 학생입니다'); return; }
    const ta = h('textarea', { rows: 7, value: (overall[s.id] || {}).text || '', placeholder: '이 학생의 종합 평가를 직접 쓰거나, 아래 [AI로 쓰기]를 눌러 초안을 받아 고쳐 쓰세요.' });
    const pubCb = h('input', { type: 'checkbox', checked: !!(overall[s.id] || {}).pub });
    const act = await dialog(h('div', null, h('h2', null, s.label),
      h('p', null, h('label', null, '종합 평가'), ta),
      h('p', null, h('label', null, pubCb, ' 이 학생의 화면에 종합 평가 보여 주기')),
      cols.filter((c) => c.by[s.id]).map((c) => { const g = c.by[s.id];
        return h('div', { class: 'qedit' }, h('b', null, c.e.title), h('span', { class: 'muted small' }, `  ${c.e.date || ''} · ${text(g)} / ${c.full}점`),
          g.areas.length ? h('p', { class: 'small' }, g.areas.map((a) => h('span', { class: 'badge ' + (a.pct >= 80 ? 'open' : a.pct >= 60 ? 'warn' : 'bad'), style: 'margin-right:6px' }, `${a.area} ${a.pct}%`))) : null,
          g.wrong.length ? h('div', { class: 'tablewrap' }, h('table', null, h('thead', null, h('tr', null, ['문항', '영역', '평가 요소', '학생이 쓴 틀린 이유'].map((t) => h('th', { class: 'l' }, t)))),
            h('tbody', null, g.wrong.map((w) => h('tr', null, h('td', { class: 'l' }, w.label), h('td', { class: 'l' }, w.area || '-'), h('td', { class: 'wrap' }, w.element || '-'), h('td', { class: 'wrap', style: 'white-space:pre-wrap' }, w.reason || h('span', { class: 'muted' }, '(되돌아보기 안 씀)')))))))
            : h('p', { class: 'small muted' }, '틀린 문항 없음')); })),
      [{ label: '닫기', value: 'close' }, { label: 'AI로 쓰기', value: 'ai' }, { label: '저장', value: 'save', class: 'primary' }]);
    if (act === 'save') {
      const v = ta.value.trim();
      try { await saveOverall(s.id, v, v === (overall[s.id] || {}).text ? (overall[s.id].by || 'teacher') : 'teacher', pubCb.checked); toast('저장했습니다'); paint(); }
      catch (e) { alertBox(errText(e)); }
    } else if (act === 'ai') {
      if (ta.value.trim() && !(await confirmBox('지금 적힌 종합 평가를 AI가 새로 쓴 글로 바꿀까요?', '바꾸기'))) return profile(s);
      await runAI([s]); profile(s);
    }
  }

  function paint() {
    const active = students.filter((s) => took(s.id));
    const todo = active.filter((s) => !overall[s.id]);
    const pctCell = (a) => (a ? h('td', { class: a.pct >= 80 ? 'o' : a.pct >= 60 ? 'p' : 'x', title: a.wrong.length ? '틀린 문항: ' + a.wrong.join(', ') : '' }, a.pct + '%') : h('td', { class: 'muted' }, ''));
    const avgPct = ({ c, area }) => { const v = students.map((s) => areaOf(c, s.id, area)).filter(Boolean); return v.length ? Math.round(v.reduce((n, a) => n + a.pct, 0) / v.length) : null; };
    teacherShell(
      h('div', { class: 'row noprint' }, h('h2', { style: 'margin:0' }, '종합 성적 (마감된 시험)'), h('span', { class: 'spacer' }),
        h('button', { onclick: () => download('종합성적.csv', csv([['번호', '이름', ...cols.map((c) => `${c.e.title}(${c.full})`), ...areaCols.map(({ c, area }) => `${c.e.title}·${area}(%)`), '약한 영역', '종합 평가'],
          ...students.map((s) => [s.no, s.name, ...cols.map((c) => text(c.by[s.id])), ...areaCols.map(({ c, area }) => { const a = areaOf(c, s.id, area); return a ? a.pct : ''; }), weakOf(s.id).join(', '), (overall[s.id] || {}).text || ''])])) }, '엑셀용 파일(CSV) 내려받기'),
        h('button', { onclick: () => window.print() }, '인쇄')),
      !cols.length ? h('div', { class: 'card center muted' }, '아직 마감된 시험이 없습니다.') : [
        h('div', { class: 'tablewrap', style: 'margin-top:10px' }, h('table', null,
          h('thead', null, h('tr', null, h('th', null, '번호'), h('th', { class: 'l' }, '이름'), cols.map((c) => h('th', null, c.e.title, h('div', { class: 'muted', style: 'font-weight:400' }, `${c.e.date || ''} · ${c.full}점`))), h('th', { class: 'l' }, '약한 영역 (60% 미만)'))),
          h('tbody', null, students.map((s) => h('tr', { class: 'clickable', onclick: () => profile(s) }, h('td', null, s.no), h('td', { class: 'l' }, s.name),
            cols.map((c) => h('td', { class: c.by[s.id] && c.by[s.id].pending ? 'p' : '' }, text(c.by[s.id]) || h('span', { class: 'muted' }, '미응시'))),
            h('td', { class: 'wrap' }, weakOf(s.id).join(', ') || h('span', { class: 'muted' }, '-'))))),
          h('tfoot', null, h('tr', null, h('td', { colspan: 2 }, '평균'), cols.map((c) => { const g = Object.values(c.by).filter(Boolean); return h('td', null, g.length ? Math.round((g.reduce((n, x) => n + x.total, 0) / g.length) * 10) / 10 : ''); }), h('td'))))),
        h('p', { class: 'muted small' }, '✎ 표시는 서술·논술형 등 선생님이 아직 채점하지 않은 문항이 있다는 뜻입니다. 학생 줄을 누르면 그 학생의 영역별 성취와 되돌아보기를 한눈에 봅니다.'),

        h('h2', { style: 'margin-top:26px' }, '영역별 성취'),
        areaCols.length ? h('div', { class: 'tablewrap' }, h('table', null,
          h('thead', null, h('tr', null, h('th', null, '번호'), h('th', { class: 'l' }, '이름'), areaCols.map(({ c, area }) => h('th', null, area, h('div', { class: 'muted', style: 'font-weight:400' }, c.e.title))))),
          h('tbody', null, students.map((s) => h('tr', { class: 'clickable', onclick: () => profile(s) }, h('td', null, s.no), h('td', { class: 'l' }, s.name), areaCols.map(({ c, area }) => pctCell(areaOf(c, s.id, area)))))),
          h('tfoot', null, h('tr', null, h('td', { colspan: 2 }, '학급 평균'), areaCols.map((ac) => { const v = avgPct(ac); return h('td', { class: v == null ? '' : v >= 80 ? 'o' : v >= 60 ? 'p' : 'x' }, v == null ? '' : v + '%'); })))))
          : h('div', { class: 'card muted' }, '내용 영역이 입력된 문항이 아직 없습니다. [문항·정답]에서 문항마다 "내용 영역"을 넣거나, 정답지(해설지)를 올려 자동으로 채우면 이곳에 영역별 성취가 나타납니다.'),

        h('div', { class: 'row', style: 'margin-top:26px' }, h('h2', { style: 'margin:0' }, '종합 평가'), h('span', { class: 'spacer' }),
          h('button', { class: 'primary noprint', disabled: busy || !todo.length, onclick: () => runAI(todo) }, busy ? 'AI가 종합 평가를 쓰는 중…' : `AI 종합 평가 만들기 (${todo.length}명)`),
          active.length > todo.length ? h('button', { class: 'noprint', disabled: busy, onclick: async () => { if (await confirmBox('이미 있는 종합 평가도 모두 새로 쓸까요?\n직접 고친 내용도 새 글로 바뀝니다.', '모두 다시 만들기')) runAI(active); } }, '모두 다시 만들기') : null),
        h('div', { class: 'tablewrap', style: 'margin-top:10px' }, h('table', null,
          h('thead', null, h('tr', null, h('th', null, '번호'), h('th', { class: 'l' }, '이름'), h('th', { class: 'l' }, '종합 평가'), h('th', null, '학생에게 공개'))),
          h('tbody', null, active.map((s) => h('tr', { class: 'clickable', onclick: () => profile(s) }, h('td', null, s.no), h('td', { class: 'l' }, s.name),
            h('td', { class: 'wrap', style: 'max-width:none;white-space:pre-wrap' }, (overall[s.id] || {}).text || h('span', { class: 'muted' }, '아직 없음 — 눌러서 쓰기')),
            h('td', { onclick: (e) => e.stopPropagation() }, overall[s.id] ? h('input', { type: 'checkbox', 'aria-label': s.label + ' 학생에게 공개', style: 'width:22px;height:22px', checked: !!overall[s.id].pub, onchange: (e) => setPub([s], e.target.checked) }) : null)))))),
        h('div', { class: 'row noprint', style: 'margin-top:8px' }, h('button', { onclick: () => setPub(active, true) }, '모두 공개'), h('button', { onclick: () => setPub(active, false) }, '모두 숨기기')),
        h('p', { class: 'muted small' }, '종합 평가는 마감된 모든 시험의 점수, 영역별 성취, 틀린 문항의 평가 요소, 학생이 되돌아보기에 쓴 틀린 이유를 함께 보고 씁니다. "학생에게 공개"를 켠 학생에게만 그 학생의 화면에 나타나고, 켜지 않으면 선생님만 봅니다. AI가 새로 쓴 글은 공개가 꺼진 상태로 저장되니 읽어 본 뒤 켜 주세요. AI에는 학생 이름을 보내지 않습니다.')]);
  }
  paint();
}

// ── 설정 ──
async function settingsTab() {
  const cfg = (await val('private/ai')) || { provider: 'gemini', key: '', model: '' };
  const prov = h('select', { value: cfg.provider || 'gemini' }, h('option', { value: 'gemini' }, 'Google Gemini (무료 키 발급 가능)'), h('option', { value: 'claude' }, 'Anthropic Claude (유료)'));
  const key = h('input', { type: 'password', class: 'wfull', value: cfg.key || '', placeholder: 'API 키를 붙여 넣으세요', autocomplete: 'off' });
  const model = h('input', { type: 'text', class: 'w240', value: cfg.model || '', placeholder: '비워 두면 자동 선택' });
  const help = h('p', { class: 'muted small' });
  const paintHelp = () => {
    help.textContent = prov.value === 'gemini'
      ? 'Google AI Studio(aistudio.google.com) → "Get API key"에서 무료로 키를 만들 수 있습니다. 무료 등급은 하루 사용량 제한이 있고, 올린 내용이 Google의 서비스 개선에 쓰일 수 있습니다.'
      : 'Claude Console(platform.claude.com)에서 결제 수단 등록 후 API 키를 만듭니다. 시험지 1장 분석에 보통 수십~수백 원 정도가 듭니다. 모델을 비워 두면 claude-opus-5-6 을 씁니다.';
  };
  prov.addEventListener('change', paintHelp); paintHelp();
  teacherShell(h('div', { class: 'card' },
    h('h2', null, '시험지 자동 분석(AI) 설정'),
    h('p', { class: 'muted small' }, '시험지 파일을 올리면 AI가 문항 수와 문항 유형을 읽어 답안지를 만들어 줍니다. 이 기능을 쓰려면 AI 서비스의 키가 필요합니다. 키가 없어도 문항을 직접 만들어 앱의 나머지 기능은 모두 쓸 수 있습니다.'),
    h('p', null, h('label', null, 'AI 서비스 '), prov), help,
    h('p', null, h('label', null, 'API 키'), key),
    h('p', null, h('label', null, '모델 이름(선택) '), model),
    h('p', { class: 'muted small' }, '키는 선생님 계정으로만 읽을 수 있는 곳에 저장되며 학생 화면에서는 볼 수 없습니다. 시험지에 학생 개인정보가 없는지 확인하고 올려 주세요.'),
    h('button', {
      class: 'primary', onclick: async () => {
        try { await set(R('private/ai'), { provider: prov.value, key: key.value.trim(), model: model.value.trim() }); toast('저장했습니다'); } catch (e) { alertBox(errText(e)); }
      }
    }, '저장')));
}

// ═════════════════════════ 결과 공개 · 되돌아보기 ═════════════════════════
const isWrong = (it) => (it.score != null && it.score < it.pts) || (it.pts === 0 && it.auto === false);

// 채점 결과(점수·틀린 문항 표시)와 해설을 학생이 볼 수 있는 곳에 올림. 정답 자체는 올리지 않음(showAnswer 일 때만)
async function republish(examId) {
  const raw = await val(`exams/${examId}`);
  if (!raw) return;
  if (raw.status !== 'closed' || !raw.released) { await update(R('/'), { [`results/${examId}`]: null, [`explain/${examId}`]: null }); return; }
  const qs = toList(raw.questions);
  const [subsObj, keyRaw, manObj] = await Promise.all([val(`subs/${examId}`), val(`keys/${examId}`), val(`manual/${examId}`)]);
  const keys = toList(keyRaw, qs.length), full = totalPoints(qs), results = {}, explain = {};
  for (const [sid, sub] of Object.entries(subsObj || {})) {
    if (raw.retake && raw.retake[sid]) continue; // 재시험 중인 학생은 마감할 때까지 결과를 내보내지 않음
    const g = gradeStudent(qs, keys, sub.answers, (manObj || {})[sid]);
    results[sid] = { total: g.total, full, pending: g.pending, items: g.items.map((it) => ({ p: it.pts, s: it.score == null ? -1 : it.score, w: isWrong(it) ? 1 : 0 })) };
  }
  qs.forEach((q, i) => {
    const k = keys[i] || {}, e = {};
    if (k.ex) e.ex = k.ex;
    if (raw.showAnswer) { const a = fmtKey(q, k); if (a) e.a = a; }
    if (Object.keys(e).length) explain['q' + i] = e;
  });
  await update(R('/'), { [`results/${examId}`]: Object.keys(results).length ? results : null, [`explain/${examId}`]: Object.keys(explain).length ? explain : null, [`exams/${examId}/publishedAt`]: Date.now() });
}

// 영역별 성취 (내용 영역이 입력된 문항만)
function areaStats(qs, items) {
  const m = new Map();
  qs.forEach((q, i) => {
    const it = items[i];
    if (!q.area || !it || it.s < 0 || !(it.p > 0)) return;
    const a = m.get(q.area) || { got: 0, full: 0, wrong: [] };
    a.got += it.s; a.full += it.p; if (it.w) a.wrong.push(q.label);
    m.set(q.area, a);
  });
  return [...m.entries()].map(([area, a]) => ({ area, ...a, pct: Math.round((a.got / a.full) * 100) }));
}

// ── 학생: 결과 보기 → 틀린 이유 쓰기 → 피드백 ──
async function studentResult(me, exam) {
  clearListeners();
  const base = `${exam.id}/${me.id}`;
  let res, sub, refl;
  try { [res, sub, refl] = await Promise.all([val('results/' + base), val('subs/' + base), val('reflect/' + base)]); }
  catch (e) { await alertBox('결과를 불러오지 못했습니다.\n시험을 본 기기가 아니라면 선생님께 알려 주세요.'); return studentExamList(me); }
  if (!res) { await alertBox('아직 결과가 준비되지 않았습니다.'); return studentExamList(me); }
  const qs = exam.questions, items = toList(res.items, qs.length).map((it) => it || { p: 0, s: -1, w: 0 });
  const wrong = items.map((it, i) => (it.w ? i : -1)).filter((i) => i >= 0);
  const notes = { ...((refl && refl.notes) || {}) };
  let submitted = !!(refl && refl.submitted), explain = null, fb = null, timer = null;
  const stats = areaStats(qs, items);
  const myAns = (i) => fmtAnswer(qs[i], ((sub && sub.answers) || {})['q' + i]) || '(답을 쓰지 않음)';
  const tags = (q) => [q.area ? h('span', { class: 'badge' }, q.area) : null, q.element ? h('span', { class: 'badge' }, q.element) : null];
  const saveDraft = () => set(R('reflect/' + base), { owner: user.uid, notes, submitted: false, at: serverTimestamp() }).catch(() => {});

  function header() {
    return [
      h('div', { class: 'topbar' }, h('h1', null, exam.title), h('span', { class: 'spacer' }), h('span', { class: 'badge' }, me.label), h('button', { class: 'sm', onclick: () => studentExamList(me) }, '← 목록')),
      h('div', { class: 'card' },
        h('span', { class: 'stat' }, '내 점수 ', h('b', null, res.total), ` / ${res.full}점`),
        h('span', { class: 'stat' }, '맞은 문항 ', h('b', null, items.filter((it) => it.s >= 0 && !it.w).length), ` / ${qs.length}`),
        res.pending ? h('p', { class: 'muted small' }, `서술형 등 ${res.pending}문항은 선생님이 아직 채점 중이라 점수에 들어가지 않았습니다.`) : null,
        h('div', { class: 'row', style: 'margin-top:10px;gap:6px' }, qs.map((q, i) => h('span', { class: 'badge ' + (items[i].s < 0 ? 'warn' : items[i].w ? 'bad' : 'open'), title: q.label }, `${q.label} ${items[i].s < 0 ? '…' : items[i].w ? '×' : '○'}`)))),
      stats.length ? h('div', { class: 'card' }, h('h2', null, '영역별로 살펴보기'),
        h('div', { class: 'tablewrap' }, h('table', null, h('thead', null, h('tr', null, ['내용 영역', '점수', '성취', '틀린 문항'].map((t, i) => h('th', { class: i === 0 ? 'l' : '' }, t)))),
          h('tbody', null, stats.map((a) => h('tr', null, h('td', { class: 'l' }, a.area), h('td', null, `${Math.round(a.got * 100) / 100} / ${a.full}`), h('td', { class: a.pct >= 80 ? 'o' : a.pct >= 50 ? 'p' : 'x' }, a.pct + '%'), h('td', null, a.wrong.join(', ') || '-')))))),
        stats.some((a) => a.pct < 60) ? h('p', { style: 'margin-top:10px' }, '조금 더 살펴보면 좋은 영역: ', h('b', null, stats.filter((a) => a.pct < 60).map((a) => a.area).join(', '))) : null) : null];
  }

  function renderForm() {
    show(header(),
      h('div', { class: 'card', style: 'border-color:var(--brand)' }, h('h2', null, '틀린 문항 되돌아보기'),
        h('p', null, '정답은 아직 알려 주지 않아요. 시험지를 다시 보고 틀린 문항을 ', h('b', null, '다시 풀어 본 뒤'), ', 왜 틀렸는지 스스로 찾아 써 보세요.'),
        h('p', { class: 'muted small' }, '예) 문제를 끝까지 읽지 않았다 / 분모를 통분하지 않고 더했다 / ○○의 뜻을 헷갈렸다 / 계산 실수를 했다. 모두 써서 내면 해설과 피드백을 볼 수 있습니다.')),
      wrong.map((i) => h('div', { class: 'q', id: 'r' + i },
        h('div', { class: 'qno' }, qs[i].label, h('small', null, `${items[i].s} / ${items[i].p}점`)),
        h('div', { class: 'qbody' }, h('div', { class: 'row' }, tags(qs[i])), h('p', null, h('span', { class: 'muted' }, '내가 쓴 답: '), h('b', { style: 'white-space:pre-wrap' }, myAns(i))),
          h('textarea', { rows: 3, value: notes['q' + i] || '', placeholder: '왜 틀렸을까요? 다시 풀어 보고 알게 된 점을 써 보세요.', 'aria-label': qs[i].label + '번 틀린 이유', oninput: (e) => { if (e.target.value.trim()) notes['q' + i] = e.target.value; else delete notes['q' + i]; clearTimeout(timer); timer = setTimeout(saveDraft, 1200); } })))),
      h('div', { class: 'submitbar' }, h('button', { class: 'ok big', onclick: submit }, '되돌아보기 제출하고 피드백 보기')));
  }
  async function submit() {
    const short = wrong.filter((i) => String(notes['q' + i] || '').trim().length < 5);
    document.querySelectorAll('.q').forEach((el) => el.classList.toggle('missing', short.includes(+el.id.slice(1))));
    if (short.length) { await alertBox(`틀린 이유를 조금 더 자세히 써 주세요: ${short.map((i) => qs[i].label).join(', ')}번`); document.getElementById('r' + short[0]).scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    if (!(await confirmBox('되돌아보기를 제출할까요?\n제출한 뒤에는 고칠 수 없습니다.', '제출하기', 'ok'))) return;
    clearTimeout(timer);
    try { await set(R('reflect/' + base), { owner: user.uid, notes, submitted: true, at: serverTimestamp() }); }
    catch (e) { await alertBox('제출하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.'); return; }
    submitted = true; window.scrollTo(0, 0); openFeedback();
  }
  async function openFeedback() {
    try { await set(R(`unlock/${exam.id}/${user.uid}`), me.id); explain = (await val(`explain/${exam.id}`)) || {}; } catch (e) { explain = {}; }
    renderFeedback();
    listen('fb/' + base, (v) => { fb = v; renderFeedback(); });
  }
  function renderFeedback() {
    const hasAny = wrong.some((i) => explain['q' + i]) || fb;
    show(header(),
      fb && fb.overall ? h('div', { class: 'card', style: 'border-color:var(--ok)' }, h('h2', null, '선생님 피드백'), h('p', { style: 'white-space:pre-wrap' }, fb.overall)) : null,
      h('div', { class: 'card' }, h('h2', null, '되돌아보기 결과'), h('p', { class: 'muted small' }, hasAny ? '내가 쓴 이유와 해설·피드백을 비교해 보세요.' : '되돌아보기를 제출했습니다. 선생님이 피드백을 준비하면 여기에 나타납니다.')),
      wrong.map((i) => {
        const e = explain['q' + i] || {}, c = fb && fb.items && fb.items['q' + i];
        return h('div', { class: 'q' }, h('div', { class: 'qno' }, qs[i].label, h('small', null, `${items[i].s} / ${items[i].p}점`)),
          h('div', { class: 'qbody' }, h('div', { class: 'row' }, tags(qs[i])),
            h('p', null, h('span', { class: 'muted' }, '내가 쓴 답: '), h('b', { style: 'white-space:pre-wrap' }, myAns(i))),
            h('p', { style: 'white-space:pre-wrap' }, h('span', { class: 'muted' }, '내가 찾은 이유: '), notes['q' + i] || ''),
            e.a ? h('p', null, h('span', { class: 'muted' }, '정답: '), h('b', null, e.a)) : null,
            e.ex ? h('p', { style: 'white-space:pre-wrap;background:var(--soft);padding:10px 12px;border-radius:10px' }, h('b', null, '해설  '), e.ex) : null,
            c ? h('p', { style: 'white-space:pre-wrap;background:#e9f7ef;padding:10px 12px;border-radius:10px' }, h('b', null, '피드백  '), c) : null));
      }));
  }

  if (!wrong.length) show(header(), h('div', { class: 'card center' }, h('h2', null, res.pending ? '채점된 문항은 모두 맞았어요!' : '모든 문항을 맞았어요! 🎉'), h('p', { class: 'muted' }, '틀린 문항이 없어 되돌아보기는 쓰지 않아도 됩니다.')));
  else if (submitted) openFeedback();
  else renderForm();
}

// ── 교사: 되돌아보기 모아 보기 + AI 맞춤 피드백 ──
async function reflectView(exam, body) {
  if (exam.status !== 'closed' || !exam.released) {
    put(body, h('div', { class: 'card' }, h('p', null, exam.status !== 'closed' ? '시험을 마무리하면 학생들이 쓴 되돌아보기가 이곳에 모입니다.' : '이 시험은 학생에게 결과를 공개하지 않도록 설정되어 있습니다. [문항·정답]에서 "채점이 끝나면 학생에게 점수와 틀린 문항 알려 주기"를 켜고 저장하세요.')));
    return;
  }
  const [stuObj, subsObj, keyRaw, manObj] = await Promise.all([val('students'), val(`subs/${exam.id}`), val(`keys/${exam.id}`), val(`manual/${exam.id}`)]);
  const students = await loadStudents(stuObj), qs = exam.questions, keys = toList(keyRaw, qs.length), subs = subsObj || {};
  const rows = students.filter((s) => subs[s.id]).map((s) => { const g = gradeStudent(qs, keys, subs[s.id].answers, (manObj || {})[s.id]); return { s, g, wrong: g.items.map((it, i) => (isWrong(it) ? i : -1)).filter((i) => i >= 0) }; });
  let refl = {}, fbAll = {}, busy = false;
  const out = h('div');
  const done = (r) => !!(refl[r.s.id] && refl[r.s.id].submitted);

  async function runAI(targets) {
    if (busy || !targets.length) return;
    busy = true; paint();
    try {
      const cfg = await val('private/ai');
      const qInfo = qs.map((q, i) => ({ i, label: q.label, type: TYPES[q.type], area: q.area || null, element: q.element || null, answer: fmtKey(q, keys[i]) || null, explanation: (keys[i] || {}).ex || null }));
      for (let at = 0; at < targets.length; at += 6) {
        const chunk = targets.slice(at, at + 6);
        const result = await generateFeedback(cfg, {
          title: exam.title, showAnswer: !!exam.showAnswer, questions: qInfo,
          students: chunk.map((r, n) => ({ s: n, wrong: r.wrong.map((i) => ({ i, answer: fmtAnswer(qs[i], (subs[r.s.id].answers || {})['q' + i]) || '(무응답)', reason: (refl[r.s.id].notes || {})['q' + i] || '' })) }))
        });
        const upd = {};
        chunk.forEach((r, n) => { const f = result[n]; if (f) upd[`fb/${exam.id}/${r.s.id}`] = { overall: f.overall, items: Object.keys(f.items).length ? f.items : null, by: 'ai', at: Date.now() }; });
        if (Object.keys(upd).length) await update(R('/'), upd);
      }
      toast('피드백을 만들어 학생 화면에 보냈습니다');
    } catch (e) { await alertBox(e.message || String(e)); }
    busy = false; paint();
  }
  async function detail(r) {
    const rf = refl[r.s.id] || {}, f = fbAll[r.s.id] || {};
    const overall = h('textarea', { rows: 4, value: f.overall || '', placeholder: '이 학생에게 줄 전체 피드백' });
    const inputs = {};
    const ok = await dialog(h('div', null, h('h2', null, r.s.label), h('p', { class: 'muted small' }, '피드백을 직접 쓰거나 AI가 쓴 글을 고칠 수 있습니다. 저장하면 학생 화면에 바로 보입니다.'),
      h('p', null, h('label', null, '전체 피드백'), overall),
      r.wrong.map((i) => { inputs[i] = h('textarea', { rows: 2, value: (f.items || {})['q' + i] || '', placeholder: '이 문항에 대한 피드백' });
        return h('div', { class: 'qedit' }, h('b', null, qs[i].label + '번 '), h('span', { class: 'muted small' }, [qs[i].area, qs[i].element].filter(Boolean).join(' · ')),
          h('p', { class: 'small' }, h('span', { class: 'muted' }, '학생 답: '), fmtAnswer(qs[i], (subs[r.s.id].answers || {})['q' + i]) || '(무응답)', h('span', { class: 'muted' }, '  /  정답: '), fmtKey(qs[i], keys[i]) || '-'),
          h('p', { class: 'small', style: 'white-space:pre-wrap' }, h('span', { class: 'muted' }, '학생이 쓴 이유: '), (rf.notes || {})['q' + i] || h('span', { class: 'muted' }, '(아직 안 씀)')), inputs[i]); })),
      [{ label: '닫기', value: false }, { label: '피드백 저장', value: true, class: 'primary' }]);
    if (!ok) return;
    const itemsOut = {};
    r.wrong.forEach((i) => { const v = inputs[i].value.trim(); if (v) itemsOut['q' + i] = v; });
    const v = overall.value.trim();
    try { await set(R(`fb/${exam.id}/${r.s.id}`), v || Object.keys(itemsOut).length ? { overall: v, items: Object.keys(itemsOut).length ? itemsOut : null, by: 'teacher', at: Date.now() } : null); toast('저장했습니다'); }
    catch (e) { alertBox(errText(e)); }
  }
  function paint() {
    const ready = rows.filter((r) => r.wrong.length && done(r));
    const todo = ready.filter((r) => !fbAll[r.s.id]);
    put(out,
      h('div', { class: 'card row' },
        h('span', { class: 'stat' }, h('b', null, ready.length), ` / ${rows.filter((r) => r.wrong.length).length}명 되돌아보기 제출`),
        h('span', { class: 'stat' }, h('b', null, ready.length - todo.length), '명 피드백 완료'), h('span', { class: 'spacer' }),
        h('button', { class: 'primary', disabled: busy || !todo.length, onclick: () => runAI(todo) }, busy ? 'AI가 피드백을 쓰는 중…' : `AI 맞춤 피드백 만들기 (${todo.length}명)`),
        ready.length > todo.length ? h('button', { disabled: busy, onclick: async () => { if (await confirmBox('이미 만든 피드백도 지우고 모두 다시 만들까요?\n직접 고친 내용도 새로 쓰입니다.', '모두 다시 만들기')) runAI(ready); } }, '모두 다시 만들기') : null),
      h('div', { class: 'tablewrap' }, h('table', null,
        h('thead', null, h('tr', null, ['번호', '이름', '점수', '틀린 문항', '되돌아보기', '피드백'].map((t, i) => h('th', { class: i === 1 || i === 3 ? 'l' : '' }, t)))),
        h('tbody', null, rows.length ? rows.map((r) => h('tr', { class: 'clickable', onclick: () => detail(r) }, h('td', null, r.s.no), h('td', { class: 'l' }, r.s.name), h('td', null, r.g.total),
          h('td', { class: 'l' }, r.wrong.map((i) => qs[i].label).join(', ') || '없음'),
          h('td', null, !r.wrong.length ? '-' : done(r) ? h('span', { class: 'badge open' }, '제출') : refl[r.s.id] ? h('span', { class: 'badge warn' }, '쓰는 중') : h('span', { class: 'badge' }, '아직')),
          h('td', null, fbAll[r.s.id] ? h('span', { class: 'badge open' }, fbAll[r.s.id].by === 'ai' ? 'AI 작성' : '직접 작성') : '-')))
          : h('tr', null, h('td', { colspan: 6, class: 'muted' }, '응시한 학생이 없습니다.'))))),
      h('p', { class: 'muted small' }, '학생 줄을 누르면 학생이 쓴 틀린 이유를 읽고 피드백을 직접 쓰거나 고칠 수 있습니다. AI에게는 학생 이름을 보내지 않고, 문항 정보·해설·학생의 답과 학생이 쓴 이유만 보냅니다. AI 피드백은 틀릴 수 있으니 한 번 훑어봐 주세요.'));
  }
  put(body, out); paint();
  republish(exam.id).catch(() => {});
  listen(`reflect/${exam.id}`, (v) => { refl = v || {}; paint(); });
  listen(`fb/${exam.id}`, (v) => { fbAll = v || {}; paint(); });
}

// ═════════════════════════ 글쓰기: 첨삭 + AI 대화 ═════════════════════════
// 학생 기기에는 AI 키가 없습니다. 학생이 보낸 요청(wq)을 선생님 브라우저가 받아
// 선생님의 AI 키로 대신 물어보고, 답을 Firebase에 적어 줍니다("AI 도우미").
const WLIMIT = { chat: 40, review: 5 };
const fmtTime = (t) => (t ? new Date(t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const byKey = (obj) => Object.entries(obj || {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, v]) => ({ id, ...v }));

function fbCard(fb) {
  const good = toList(fb.good).filter(Boolean), improve = toList(fb.improve).filter(Boolean), fixes = toList(fb.fixes).filter(Boolean);
  return h('div', { class: 'card', style: 'border-color:var(--ok)' },
    h('div', { class: 'muted small' }, `${fmtTime(fb.at)} · ${fb.by === 'teacher' ? '선생님이 받아 준 AI 첨삭' : 'AI 첨삭'}`),
    fb.note ? h('p', null, fb.note) : null,
    good.length ? [h('h3', { style: 'margin-top:10px' }, '👍 잘한 점'), h('ul', { style: 'margin:4px 0;padding-left:22px' }, good.map((g) => h('li', null, g)))] : null,
    improve.length ? [h('h3', { style: 'margin-top:12px' }, '✏️ 더 좋은 글로 만들려면'), improve.map((x) => h('div', { style: 'margin:8px 0;padding:8px 12px;background:var(--soft);border-radius:10px' },
      x.quote ? h('div', { class: 'small', style: 'border-left:3px solid var(--brand);padding-left:8px;color:var(--muted);white-space:pre-wrap' }, '"' + x.quote + '"') : null,
      h('div', null, x.why || ''), x.hint ? h('div', { style: 'color:var(--brand)' }, '→ ' + x.hint) : null))] : null,
    fixes.length ? [h('h3', { style: 'margin-top:12px' }, '🔤 표현·맞춤법'), h('div', { class: 'tablewrap' }, h('table', null, h('thead', null, h('tr', null, ['내가 쓴 표현', '고친 표현', '이유'].map((t) => h('th', { class: 'l' }, t)))),
      h('tbody', null, fixes.map((x) => h('tr', null, h('td', { class: 'wrap x', style: 'font-weight:400' }, x.before || ''), h('td', { class: 'wrap o', style: 'font-weight:400' }, x.after || ''), h('td', { class: 'wrap' }, x.why || ''))))))] : null,
    fb.overall ? [h('h3', { style: 'margin-top:12px' }, '종합 의견'), h('p', { style: 'white-space:pre-wrap' }, fb.overall)] : null,
    fb.comment ? h('p', { style: 'white-space:pre-wrap;background:#e9f7ef;padding:10px 12px;border-radius:10px' }, h('b', null, '선생님 한마디  '), fb.comment) : null);
}

// ── 학생: 글쓰기 과제 목록 ──
async function paintWriting(box, me, obj) {
  const tasks = byKey(obj).reverse().filter((t) => t.status === 'open' || t.status === 'closed');
  const mine = await Promise.all(tasks.map((t) => val(`writing/${t.id}/${me.id}`).catch(() => null)));
  const list = tasks.map((t, i) => ({ t, w: mine[i] })).filter((x) => x.t.status === 'open' || x.w).slice(0, 12);
  put(box, list.length ? h('h2', { style: 'margin-top:26px' }, '글쓰기') : null, list.map(({ t, w }) => h('div', { class: 'card exam-item' },
    h('div', null, h('div', { class: 'title' }, t.title), w && w.text ? h('span', { class: 'badge warn' }, w.by === 'teacher' ? '종이에 쓴 글이 올라왔어요 · 확인해 보세요' : `${w.text.length}자 썼어요`) : h('span', { class: 'badge' }, '아직 안 썼어요'), t.status === 'closed' ? h('span', { class: 'badge closed', style: 'margin-left:6px' }, '마감') : null),
    h('span', { class: 'spacer' }), h('button', { class: t.status === 'open' ? 'primary' : '', onclick: () => studentWriting(me, t) }, t.status === 'open' ? (w && w.text ? (w.by === 'teacher' ? '내 글 확인하고 고치기' : '이어서 쓰기') : '글 쓰러 가기') : '내 글 보기'))));
}

// ── 학생: 글 쓰기 + 첨삭 받기 + AI와 이야기하기 ──
async function studentWriting(me, task) {
  clearListeners();
  const base = `${task.id}/${me.id}`;
  let w = null;
  try { w = await val('writing/' + base); } catch (e) { await alertBox('글을 불러오지 못했습니다.'); return studentExamList(me); }
  let text = (w && w.text) || '', open = task.status === 'open', timer = null, dirty = false;
  let helperOn = false, statusAt = 0, waitChat = 0, waitRev = 0, nUser = 0, nSelf = 0, lastAi = 0, lastFb = 0;
  const state = h('span', { class: 'savestate' }), count = h('span', { class: 'muted small' });
  const fbBox = h('div'), chatBox = h('div', { style: 'max-height:420px;overflow:auto;display:flex;flex-direction:column;gap:8px;padding:4px 0' });
  const helper = h('span', { class: 'badge' }), revBtn = h('button', { class: 'ok', onclick: askReview }, 'AI에게 첨삭 받기');
  const chatIn = h('textarea', { rows: 2, maxlength: 1000, placeholder: '예) 무엇을 쓸지 잘 모르겠어요 / 이 문장이 어색한 것 같아요', 'aria-label': 'AI에게 보낼 말' });
  const sendBtn = h('button', { class: 'primary', onclick: sendChat }, '보내기');
  const save = async () => { clearTimeout(timer); if (!open) return false; dirty = false; state.textContent = '저장 중…'; try { await set(R('writing/' + base), { text, updatedAt: serverTimestamp() }); state.textContent = dirty ? '저장 중…' : '자동 저장됨'; return true; } catch (e) { dirty = true; state.textContent = '⚠ 저장 실패 — 인터넷을 확인하세요'; return false; } };
  const ta = h('textarea', { rows: 14, value: text, maxlength: 20000, placeholder: '여기에 글을 쓰세요. 쓰는 동안 자동으로 저장됩니다.', 'aria-label': '내 글', readonly: !open,
    oninput: (e) => { text = e.target.value; count.textContent = text.length + '자'; dirty = true; if (ocrOn) paintOcr(true); state.textContent = '저장 중…'; clearTimeout(timer); timer = setTimeout(save, 1000); } });
  count.textContent = text.length + '자';
  // 선생님이 올린 손글씨를 AI가 읽어 넣어 준 글이면 알려 주고, 학생이 직접 확인·수정하게 함
  const ocrBox = h('div');
  let seenAt = (w && w.updatedAt) || 0, ocrOn = false;
  function paintOcr(on) {
    ocrOn = on;
    const holes = (text.match(/□/g) || []).length;
    put(ocrBox, on ? h('div', { class: 'card', style: 'border-color:var(--warn);background:#fffaf0' },
      h('b', null, '📄 종이에 쓴 내 글을 AI가 읽어서 옮겨 놓았어요.'),
      h('p', null, '종이와 견주어 보고, 잘못 옮겨진 글자가 있으면 아래에서 직접 고쳐 주세요.' + (holes ? ` 읽지 못한 글자는 □ 로 표시했어요(${holes}개).` : '')),
      open ? h('p', { class: 'muted small' }, '고친 뒤에는 글을 더 다듬거나 AI에게 첨삭을 받을 수 있어요.') : null) : null);
  }
  paintOcr(!!(w && w.by === 'teacher'));
  function paintHelper() {
    helperOn = srvNow() - statusAt < 70000;
    helper.className = 'badge ' + (helperOn ? 'open' : 'bad');
    helper.textContent = helperOn ? 'AI 도우미 사용 가능' : 'AI 도우미가 꺼져 있어요 (선생님 컴퓨터가 켜져 있어야 해요)';
    const busyC = waitChat && Date.now() - waitChat < 90000, busyR = waitRev && Date.now() - waitRev < 120000;
    sendBtn.disabled = !open || !helperOn || busyC || nUser >= WLIMIT.chat; sendBtn.textContent = busyC ? '생각하는 중…' : '보내기';
    revBtn.disabled = !open || !helperOn || busyR || nSelf >= WLIMIT.review; revBtn.textContent = busyR ? '첨삭하는 중… (1~2분)' : `AI에게 첨삭 받기 (${Math.max(0, WLIMIT.review - nSelf)}번 남음)`;
  }
  async function request(type) { await set(push(R('wq')), { type, task: task.id, sid: me.id, uid: user.uid, at: serverTimestamp() }); }
  async function sendChat() {
    const msg = chatIn.value.trim();
    if (!msg) return;
    if (dirty) await save();
    waitChat = Date.now(); paintHelper();
    try { await set(push(R('wchat/' + base)), { role: 'user', text: msg, at: serverTimestamp() }); await request('chat'); chatIn.value = ''; }
    catch (e) { waitChat = 0; alertBox('보내지 못했습니다. 인터넷 연결을 확인해 주세요.'); }
    paintHelper();
  }
  async function askReview() {
    if (text.trim().length < 30) { alertBox('글을 조금 더 쓴 뒤에 첨삭을 받아 보세요. (30자 이상)'); return; }
    if (!(await confirmBox(`지금까지 쓴 글을 AI에게 보여 주고 첨삭을 받을까요?\n(이 과제에서 ${WLIMIT.review - nSelf}번 더 받을 수 있어요)`, '첨삭 받기', 'ok'))) return;
    if (!(await save())) return;
    waitRev = Date.now(); paintHelper();
    try { await request('review'); toast('첨삭을 요청했어요. 잠시 기다려 주세요.'); } catch (e) { waitRev = 0; alertBox('요청하지 못했습니다. 인터넷 연결을 확인해 주세요.'); }
    paintHelper();
  }
  chatIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!sendBtn.disabled) sendChat(); } });
  show(
    h('div', { class: 'topbar' }, h('h1', null, task.title), h('span', { class: 'spacer' }), h('span', { class: 'badge' }, me.label), h('button', { class: 'sm', onclick: async () => { if (dirty) await save(); studentExamList(me); } }, '← 목록')),
    task.prompt ? h('div', { class: 'card' }, h('h3', null, '쓸 내용'), h('p', { style: 'white-space:pre-wrap' }, task.prompt), task.rubric ? [h('h3', { style: 'margin-top:10px' }, '이런 점을 봐요'), h('p', { style: 'white-space:pre-wrap' }, task.rubric)] : null) : null,
    !open ? h('div', { class: 'card', style: 'border-color:var(--warn)' }, '마감된 글쓰기입니다. 글과 첨삭을 볼 수만 있어요.') : null,
    ocrBox,
    h('div', { class: 'card' }, h('div', { class: 'row' }, h('h2', { style: 'margin:0' }, '내 글'), h('span', { class: 'spacer' }), count, state), ta,
      task.selfReview ? h('div', { class: 'row', style: 'margin-top:10px' }, revBtn, helper) : null),
    fbBox,
    task.chat ? h('div', { class: 'card', style: 'border-color:var(--brand)' }, h('div', { class: 'row' }, h('h2', { style: 'margin:0' }, '💬 AI와 이야기하며 글 다듬기'), h('span', { class: 'spacer' }), task.selfReview ? null : helper),
      h('p', { class: 'muted small' }, '무엇을 쓰고 싶은지, 왜 그렇게 생각했는지 AI가 물어봐 줘요. 글을 대신 써 주지는 않아요. 나눈 이야기는 선생님도 볼 수 있어요.'),
      chatBox, h('div', { class: 'row', style: 'margin-top:8px;align-items:flex-end' }, h('div', { style: 'flex:1' }, chatIn), sendBtn)) : null);
  paintHelper();
  const tick = setInterval(paintHelper, 5000); unsubs.push(() => clearInterval(tick));
  listen('wstatus', (v) => { statusAt = (v && v.at) || 0; paintHelper(); });
  listen(`wtasks/${task.id}/status`, (st) => { const o = st === 'open'; if (o !== open) { open = o; ta.readOnly = !open; paintHelper(); if (!open) alertBox('선생님이 글쓰기를 마감했습니다. 지금까지 쓴 글은 저장되어 있습니다.'); } });
  // 내가 이 화면을 열어 둔 동안 선생님이 손글씨 글을 올리면 바로 불러옴
  listen('writing/' + base, async (v) => {
    if (!v || v.by !== 'teacher' || !v.updatedAt || v.updatedAt === seenAt) return;
    seenAt = v.updatedAt;
    if (v.text === text) { paintOcr(true); return; }
    if (text.trim() && !(await confirmBox('선생님이 종이에 쓴 내 글을 올려 주셨어요.\n지금 화면에 있는 글 대신 그 글을 불러올까요?', '불러오기'))) return;
    clearTimeout(timer); dirty = false;
    text = v.text || ''; ta.value = text; count.textContent = text.length + '자'; state.textContent = '';
    paintOcr(true); toast('종이에 쓴 글을 불러왔어요');
  });
  listen('wfb/' + base, (obj) => {
    const list = byKey(obj).reverse();
    nSelf = list.filter((f) => f.by === 'self').length;
    if (list.length && list[0].id !== lastFb) { if (waitRev) toast('첨삭이 도착했어요!'); lastFb = list[0].id; waitRev = 0; }
    put(fbBox, list.length ? h('h2', { style: 'margin-top:18px' }, '받은 첨삭') : null, list.map(fbCard)); paintHelper();
  });
  if (task.chat) listen('wchat/' + base, (obj) => {
    const msgs = byKey(obj);
    nUser = msgs.filter((m) => m.role === 'user').length;
    const last = msgs[msgs.length - 1];
    if (last && last.role === 'ai' && last.id !== lastAi) { lastAi = last.id; waitChat = 0; }
    put(chatBox, msgs.length ? msgs.map((m) => h('div', { style: `max-width:85%;padding:8px 12px;border-radius:14px;white-space:pre-wrap;${m.role === 'user' ? 'align-self:flex-end;background:var(--brand);color:#fff' : 'align-self:flex-start;background:var(--soft)'}` }, m.text))
      : h('p', { class: 'muted small' }, '아직 나눈 이야기가 없어요. 아래에 궁금한 것을 써서 보내 보세요.'),
      waitChat && Date.now() - waitChat < 90000 ? h('div', { class: 'muted small', style: 'align-self:flex-start' }, 'AI가 생각하는 중…') : null);
    chatBox.scrollTop = chatBox.scrollHeight; paintHelper();
  });
  window.onbeforeunload = () => { if (dirty) save(); };
}

// ── 교사 브라우저: AI 도우미(중계) ──
const TAB_ID = Math.random().toString(36).slice(2);
let relayUnsub = null, relayTimer = null, relayRunning = 0;
const relaySeen = new Set(), relayWait = [];
const relayOn = () => !!relayUnsub;
function startRelay() {
  if (relayUnsub || !user || user.isAnonymous) return;
  const beat = () => set(R('wstatus'), { at: serverTimestamp() }).catch(() => {});
  beat(); relayTimer = setInterval(beat, 20000);
  relayUnsub = onValue(R('wq'), (snap) => { for (const [id, it] of Object.entries(snap.val() || {})) takeReq(id, it); }, () => {});
}
function stopRelay() {
  if (!relayUnsub) return;
  relayUnsub(); relayUnsub = null; clearInterval(relayTimer);
  set(R('wstatus'), null).catch(() => {});
}
function takeReq(id, it) {
  if (relaySeen.has(id)) return;
  relaySeen.add(id);
  if (srvNow() - (it.at || 0) > 180000 || !it.sid || !it.task) { remove(R('wq/' + id)).catch(() => {}); return; } // 너무 오래된 요청은 버림
  if (it.by) return; // 다른 탭이 처리 중
  relayWait.push([id, it]); pumpRelay();
}
async function pumpRelay() {
  while (relayRunning < 3 && relayWait.length) {
    const [id, it] = relayWait.shift();
    relayRunning++;
    (async () => {
      try {
        const tx = await runTransaction(R(`wq/${id}/by`), (cur) => (cur ? undefined : TAB_ID));
        if (tx.committed) { await processReq(it); await remove(R('wq/' + id)); }
      } catch (e) { remove(R('wq/' + id)).catch(() => {}); }
      relayRunning--; pumpRelay();
    })();
  }
}
async function processReq(it) {
  const base = `${it.task}/${it.sid}`;
  const [task, w, cfg] = await Promise.all([val('wtasks/' + it.task), val('writing/' + base), val('private/ai')]);
  if (!task || task.status !== 'open') return;
  const text = (w && w.text) || '';
  const sayChat = (t) => set(push(R('wchat/' + base)), { role: 'ai', text: t, at: serverTimestamp() });
  const sayFb = (o) => set(push(R('wfb/' + base)), { ...o, by: 'self', at: Date.now() });
  if (it.type === 'chat') {
    if (!task.chat) return;
    const msgs = byKey(await val('wchat/' + base));
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return;
    if (msgs.filter((m) => m.role === 'user').length > WLIMIT.chat) return sayChat('이 글쓰기에서 나눌 수 있는 이야기를 모두 나눴어요. 이제 지금까지 이야기한 것을 떠올리며 글을 다듬어 보세요.');
    try { await sayChat(await chatReply(cfg, { task, text, history: msgs.slice(-24).map((m) => ({ role: m.role, text: m.text })) })); }
    catch (e) { await sayChat('(지금은 답하기 어려워요. 잠시 뒤에 다시 보내 주세요. 계속 안 되면 선생님께 알려 주세요.)'); }
  } else if (it.type === 'review') {
    if (!task.selfReview) return;
    if (Object.values((await val('wfb/' + base)) || {}).filter((f) => f.by === 'self').length >= WLIMIT.review) return;
    if (text.trim().length < 30) return sayFb({ note: '글이 너무 짧아 첨삭하지 못했어요. 조금 더 쓴 뒤 다시 요청해 주세요.' });
    try { const fb = await reviewWriting(cfg, { task, text }); delete fb.transcript; await sayFb(fb); }
    catch (e) { await sayFb({ note: '지금은 첨삭을 받지 못했어요. 잠시 뒤 다시 요청해 주세요. 계속 안 되면 선생님께 알려 주세요.' }); }
  }
}

// ── 교사: 글쓰기 과제 목록 ──
function relayBadge() {
  return h('div', { class: 'card row', style: relayOn() ? 'border-color:var(--ok)' : 'border-color:var(--warn)' },
    h('span', null, h('b', null, relayOn() ? '🟢 AI 도우미 켜짐' : '⚪ AI 도우미 꺼짐'), h('span', { class: 'muted small' }, relayOn() ? ' — 이 선생님 화면이 열려 있는 동안 학생의 "AI와 이야기하기"와 "첨삭 받기"가 동작합니다. 수업 중에는 이 창을 닫지 마세요.' : ' — 학생이 AI 대화와 첨삭 요청을 쓸 수 없습니다.')),
    h('span', { class: 'spacer' }),
    h('button', { class: 'sm', onclick: () => { if (relayOn()) { LS.set('relayOff', '1'); stopRelay(); } else { LS.set('relayOff', null); startRelay(); } teacherHome(); } }, relayOn() ? '끄기' : '켜기'));
}
function writingTab() {
  const list = h('div', null, h('p', { class: 'muted' }, '불러오는 중…'));
  const title = h('input', { type: 'text', class: 'w240', placeholder: '예: 주장하는 글 쓰기' });
  const create = async () => {
    const t = title.value.trim();
    if (!t) { toast('글쓰기 이름을 입력하세요'); return; }
    const id = push(R('wtasks')).key;
    await set(R('wtasks/' + id), { title: t, prompt: '', rubric: '', chat: true, selfReview: true, status: 'draft', createdAt: Date.now() });
    T.wtask = id; teacherHome();
  };
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  teacherShell(relayBadge(), h('div', { class: 'card row' }, h('label', null, '새 글쓰기'), title, h('button', { class: 'primary', onclick: create }, '만들기')), list);
  listen('wtasks', (obj) => {
    const tasks = byKey(obj).reverse();
    put(list, tasks.length ? tasks.map((t) => h('div', { class: 'card exam-item' },
      h('div', null, h('div', { class: 'title' }, t.title), h('div', { class: 'muted small' }, `AI 대화 ${t.chat ? '허용' : '금지'} · 학생 첨삭 요청 ${t.selfReview ? '허용' : '금지'}`), statusBadge(t.status === 'closed' ? 'closed' : t.status)),
      h('span', { class: 'spacer' }), h('button', { class: 'primary', onclick: () => { T.wtask = t.id; teacherHome(); } }, '열기')))
      : h('div', { class: 'card center muted' }, '아직 만든 글쓰기가 없습니다.'));
  });
}

// ── 교사: 글쓰기 과제 한 개 ──
async function wtaskPage() {
  const id = T.wtask;
  const task = await val('wtasks/' + id);
  if (!task) { T.wtask = null; return teacherHome(); }
  const students = await loadStudents(await val('students'));
  let W = {}, FB = {}, CH = {}, busy = false;
  const table = h('div');
  const f = { title: task.title, prompt: task.prompt || '', rubric: task.rubric || '', chat: !!task.chat, selfReview: !!task.selfReview };
  const saveTask = async (extra = {}) => { try { await update(R('wtasks/' + id), { title: f.title.trim() || task.title, prompt: f.prompt.trim(), rubric: f.rubric.trim(), chat: f.chat, selfReview: f.selfReview, ...extra }); toast('저장했습니다'); return true; } catch (e) { alertBox(errText(e)); return false; } };
  const setStatus = async (st) => { if (await saveTask({ status: st })) teacherHome(); };

  async function review(s, parts) {
    const cfg = await val('private/ai');
    const text = ((W[s.id] || {}).text || '').trim();
    if (!parts && text.length < 30) throw new Error(`${s.label}: 글이 너무 짧아 첨삭할 수 없습니다.`);
    const fb = await reviewWriting(cfg, { task: { ...task, ...f }, text: parts ? '' : text }, parts);
    const upd = {};
    if (parts && fb.transcript) { upd[`writing/${id}/${s.id}`] = { text: fb.transcript, updatedAt: Date.now(), by: 'teacher' }; upd[`wtasks/${id}/touchedAt`] = Date.now(); }
    delete fb.transcript;
    upd[`wfb/${id}/${s.id}/${push(R('wfb')).key}`] = { ...fb, by: 'teacher', at: Date.now() };
    await update(R('/'), upd);
  }
  async function reviewAll() {
    const todo = students.filter((s) => ((W[s.id] || {}).text || '').trim().length >= 30 && !FB[s.id]);
    if (!todo.length || busy) return;
    busy = true; paint();
    let done = 0;
    try { for (const s of todo) { await review(s); done++; } toast(`${done}명의 첨삭을 만들었습니다`); }
    catch (e) { await alertBox((done ? `${done}명까지 만들고 멈췄습니다.\n` : '') + (e.message || String(e))); }
    busy = false; paint();
  }
  // 학급 전체의 손글씨 PDF를 한 번에 올려 학생별로 나눠 담기
  const bulkIn = h('input', { type: 'file', accept: 'application/pdf,image/png,image/jpeg,image/webp', multiple: true, style: 'display:none' });
  bulkIn.addEventListener('change', async () => {
    const files = [...bulkIn.files]; bulkIn.value = '';
    if (!files.length || busy) return;
    busy = true; paint(); toast('AI가 손글씨를 읽는 중… (쪽수에 따라 1~3분)');
    let pieces = null;
    try { pieces = await splitHandwriting(await val('private/ai'), await filesToParts(files)); } catch (e) { await alertBox(e.message || String(e)); }
    busy = false; paint();
    if (!pieces) return;
    const nrm = (t) => String(t || '').replace(/\s+/g, '');
    const used = new Set();
    const guess = (pc) => { const s = students.find((x) => !used.has(x.id) && pc.no != null && x.no === pc.no) || students.find((x) => !used.has(x.id) && x.named && pc.name && (nrm(pc.name) === nrm(x.name) || nrm(pc.name).includes(nrm(x.name)))); if (s) used.add(s.id); return s ? s.id : ''; };
    const sels = pieces.map((pc) => h('select', { value: guess(pc) }, h('option', { value: '' }, '(넣지 않음)'), students.map((x) => h('option', { value: x.id }, x.label))));
    const ok = await dialog(h('div', null, h('h2', null, `${pieces.length}명의 글을 찾았습니다`),
      h('p', { class: 'muted small' }, '종이에 적힌 번호·이름으로 학생을 맞춰 보았습니다. 누구의 글인지 확인하고, 틀렸으면 고쳐 주세요. 이미 글이 있는 학생은 새로 읽은 글로 바뀝니다.'),
      h('div', { class: 'tablewrap' }, h('table', null, h('thead', null, h('tr', null, ['쪽', '종이에 적힌 번호·이름', '누구의 글', '읽은 글 (앞부분)'].map((t) => h('th', { class: 'l' }, t)))),
        h('tbody', null, pieces.map((pc, i) => h('tr', null, h('td', { class: 'l' }, pc.pages || '-'), h('td', { class: 'l' }, [pc.no != null ? pc.no + '번' : '', pc.name || ''].filter(Boolean).join(' ') || h('span', { class: 'muted' }, '(안 보임)')), h('td', { class: 'l' }, sels[i]), h('td', { class: 'wrap' }, pc.text.slice(0, 80) + (pc.text.length > 80 ? '…' : ''))))))) ),
      [{ label: '취소', value: false }, { label: '학생 글로 저장', value: true, class: 'primary' }]);
    if (!ok) return;
    const chosen = sels.map((el) => el.value);
    const dup = chosen.find((v, i) => v && chosen.indexOf(v) !== i);
    if (dup) { await alertBox(`${students.find((x) => x.id === dup).label} 학생이 두 번 선택되었습니다. 다시 올려서 한 명씩만 골라 주세요.`); return; }
    const upd = {};
    pieces.forEach((pc, i) => { if (chosen[i]) upd[`writing/${id}/${chosen[i]}`] = { text: pc.text.slice(0, 20000), updatedAt: Date.now(), by: 'teacher' }; });
    const n = Object.keys(upd).length;
    if (!n) return;
    upd[`wtasks/${id}/touchedAt`] = Date.now(); // 학생 목록 화면이 바로 새로 고쳐지도록
    try { await update(R('/'), upd); } catch (e) { await alertBox(errText(e)); return; }
    Object.entries(upd).forEach(([k, v]) => { if (k.startsWith('writing/')) W[k.split('/')[2]] = v; });
    paint();
    if (await confirmBox(`${n}명의 글을 저장했습니다.\n이어서 아직 첨삭을 받지 않은 학생의 글을 모두 AI로 첨삭할까요?`, '모두 AI 첨삭')) reviewAll();
  });
  async function detail(s) {
    const w = W[s.id] || {}, fbs = byKey(FB[s.id]).reverse(), chat = byKey(CH[s.id]);
    const ta = h('textarea', { rows: 8, value: w.text || '', placeholder: '학생의 글. 종이에 쓴 글이면 여기에 붙여 넣거나, 아래에서 사진·PDF를 올리면 AI가 읽어서 옮겨 줍니다.' });
    const fileIn = h('input', { type: 'file', accept: 'application/pdf,image/png,image/jpeg,image/webp', multiple: true });
    const comment = h('textarea', { rows: 2, value: (fbs[0] || {}).comment || '', placeholder: '가장 최근 첨삭에 덧붙일 선생님 한마디 (선택)' });
    const act = await dialog(h('div', null, h('h2', null, s.label),
      h('p', null, h('label', null, '학생 글'), ta),
      h('p', { class: 'small' }, h('label', null, '손글씨 사진·PDF 올리기 '), fileIn),
      fbs.length ? [h('p', null, h('label', null, '선생님 한마디'), comment), h('h3', null, `받은 첨삭 ${fbs.length}개`), fbs.map(fbCard)] : h('p', { class: 'muted small' }, '아직 받은 첨삭이 없습니다.'),
      chat.length ? [h('h3', { style: 'margin-top:14px' }, `AI와 나눈 이야기 (${chat.length}개)`), h('div', { class: 'tablewrap' }, h('table', null, h('tbody', null, chat.map((m) => h('tr', null, h('td', { style: 'width:70px' }, m.role === 'user' ? '학생' : 'AI'), h('td', { class: 'wrap', style: 'max-width:none;white-space:pre-wrap' }, m.text))))))] : null),
      [{ label: '닫기', value: 'close' }, { label: '글·한마디 저장', value: 'save' }, { label: '저장하고 AI 첨삭', value: 'ai', class: 'primary' }]);
    if (act === 'close') return;
    try {
      const files = [...fileIn.files];
      const upd = {};
      if (ta.value !== (w.text || '')) { upd[`writing/${id}/${s.id}`] = { text: ta.value.slice(0, 20000), updatedAt: Date.now(), by: 'teacher' }; W[s.id] = { ...w, text: ta.value }; }
      if (fbs.length && comment.value.trim() !== ((fbs[0] || {}).comment || '')) upd[`wfb/${id}/${s.id}/${fbs[0].id}/comment`] = comment.value.trim() || null;
      if (Object.keys(upd).length) await update(R('/'), upd);
      if (act === 'ai') { toast('AI가 첨삭하는 중… (1~2분)'); await review(s, files.length ? await filesToParts(files) : null); toast('첨삭을 만들어 학생 화면에 보냈습니다'); }
      else toast('저장했습니다');
    } catch (e) { await alertBox(e.message || String(e)); }
  }
  function paint() {
    const rows = students.map((s) => { const w = W[s.id] || {}; return { s, len: (w.text || '').length, hand: w.by === 'teacher', at: w.updatedAt, nfb: Object.keys(FB[s.id] || {}).length, nch: Object.values(CH[s.id] || {}).filter((m) => m.role === 'user').length }; });
    const todo = rows.filter((r) => r.len >= 30 && !r.nfb).length;
    put(table, h('div', { class: 'card row' },
      h('span', { class: 'stat' }, h('b', null, rows.filter((r) => r.len).length), ` / ${students.length}명 글 씀`), h('span', { class: 'stat' }, h('b', null, rows.filter((r) => r.nfb).length), '명 첨삭 받음'), h('span', { class: 'spacer' }),
      h('button', { disabled: busy, onclick: () => bulkIn.click() }, '📄 손글씨 PDF 한꺼번에 올리기'), bulkIn,
      h('button', { class: 'primary', disabled: busy || !todo, onclick: reviewAll }, busy ? 'AI가 첨삭하는 중…' : `아직 첨삭 안 받은 학생 모두 AI 첨삭 (${todo}명)`)),
      h('div', { class: 'tablewrap' }, h('table', null, h('thead', null, h('tr', null, ['번호', '이름', '글자 수', '마지막 저장', 'AI와 대화', '첨삭'].map((t, i) => h('th', { class: i === 1 ? 'l' : '' }, t)))),
        h('tbody', null, rows.map((r) => h('tr', { class: 'clickable', onclick: () => detail(r.s) }, h('td', null, r.s.no), h('td', { class: 'l' }, r.s.name), h('td', null, r.len || '-', r.len ? h('span', { class: 'muted small' }, r.hand ? ' · 손글씨(학생 확인 전)' : '') : null), h('td', null, fmtTime(r.at) || '-'), h('td', null, r.nch ? r.nch + '번' : '-'), h('td', null, r.nfb ? h('span', { class: 'badge open' }, r.nfb + '번') : '-')))))),
      h('p', { class: 'muted small' }, '"손글씨 PDF 한꺼번에 올리기"는 여러 학생의 글이 담긴 스캔 파일을 AI가 읽어 학생별로 나눠 담습니다(합계 14MB 이하, 쪽수가 많으면 나눠 올리세요). 학생 줄을 누르면 글, 받은 첨삭, AI와 나눈 이야기를 모두 볼 수 있고, 글을 대신 올리거나(붙여 넣기·사진·PDF) AI 첨삭을 받아 줄 수 있습니다. AI에는 학생 이름을 보내지 않습니다.'));
  }
  teacherShell(
    h('div', { class: 'row' }, h('button', { class: 'sm', onclick: () => { T.wtask = null; teacherHome(); } }, '← 글쓰기 목록'), h('h2', { style: 'margin:0' }, task.title), statusBadge(task.status)),
    relayBadge(),
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('label', null, '이름'), h('input', { type: 'text', class: 'w240', value: f.title, oninput: (e) => { f.title = e.target.value; } }),
        h('label', null, h('input', { type: 'checkbox', checked: f.chat, onchange: (e) => { f.chat = e.target.checked; } }), ' 학생이 AI와 이야기하며 글 다듬기'),
        h('label', null, h('input', { type: 'checkbox', checked: f.selfReview, onchange: (e) => { f.selfReview = e.target.checked; } }), ` 학생이 직접 AI 첨삭 받기 (학생당 ${WLIMIT.review}번)`)),
      h('p', null, h('label', null, '쓸 내용 (학생에게 보이는 안내)'), h('textarea', { rows: 3, value: f.prompt, placeholder: '예) 학교에서 스마트폰 사용을 허용해야 하는지에 대해 자신의 주장과 근거 두 가지 이상을 들어 글을 써 봅시다.', oninput: (e) => { f.prompt = e.target.value; } })),
      h('p', null, h('label', null, '평가 기준 (선택 · 학생에게 보이고, AI 첨삭도 이 기준을 따릅니다)'), h('textarea', { rows: 3, value: f.rubric, placeholder: '예) 주장이 분명한가 / 근거가 주장을 뒷받침하는가 / 문단이 잘 나뉘어 있는가 / 맞춤법과 문장이 바른가', oninput: (e) => { f.rubric = e.target.value; } })),
      h('div', { class: 'row' }, h('button', { onclick: () => saveTask() }, '저장'),
        task.status !== 'open' ? h('button', { class: 'ok', onclick: () => setStatus('open') }, task.status === 'closed' ? '저장하고 다시 열기' : '저장하고 학생에게 열기') : h('button', { onclick: async () => { if (await confirmBox('글쓰기를 마감할까요? 학생은 더 이상 글을 고칠 수 없습니다.', '마감')) setStatus('closed'); } }, '마감하기'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'danger sm', onclick: async () => { if (await confirmBox(`"${task.title}" 글쓰기를 삭제할까요?\n학생 글, 첨삭, 대화가 모두 지워지며 되돌릴 수 없습니다.`, '삭제', 'danger')) { await update(R('/'), { [`wtasks/${id}`]: null, [`writing/${id}`]: null, [`wfb/${id}`]: null, [`wchat/${id}`]: null }); T.wtask = null; teacherHome(); } } }, '삭제'))),
    table);
  paint();
  listen('writing/' + id, (v) => { W = v || {}; paint(); });
  listen('wfb/' + id, (v) => { FB = v || {}; paint(); });
  listen('wchat/' + id, (v) => { CH = v || {}; paint(); });
}
