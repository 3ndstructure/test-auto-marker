// 문항 유형 정의와 자동 채점 (화면과 무관한 순수 함수들)

export const TYPES = {
  choice: '객관식',
  ox: 'O/X',
  short: '단답형',
  number: '수(숫자)',
  fraction: '분수',
  blanks: '빈칸 여러 개',
  essay: '서술·논술형'
};
export const ESSAY_SIZES = { S: '짧게(1~2문장)', M: '보통(문단)', L: '길게(논술)' };
export const ESSAY_ROWS = { S: 3, M: 7, L: 14 };
export const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];

// Firebase가 배열을 객체로 돌려줄 때도 있어서 항상 배열로 바꿔 씀
export function toList(v, n) {
  const out = [];
  if (Array.isArray(v)) v.forEach((x, i) => { out[i] = x; });
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) if (/^\d+$/.test(k)) out[+k] = v[k];
  const len = n == null ? out.length : n;
  const res = [];
  for (let i = 0; i < len; i++) res.push(out[i] === undefined ? null : out[i]);
  return res;
}

export function norm(s) {
  return String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '').replace(/[.。]+$/, '').toLowerCase();
}

export function parseNum(s) {
  const t = String(s == null ? '' : s).normalize('NFKC').replace(/[\s,]/g, '').replace(/−/g, '-');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(t)) return null;
  return Number(t);
}

// 정답 문자열 "가|나" 중 하나와 일치하면 정답. 숫자는 1,200 = 1200 = 1200.0 처럼 값으로 비교
export function matchText(ans, keyStr) {
  const a = norm(ans);
  if (!a) return false;
  const an = parseNum(ans);
  for (const alt of String(keyStr == null ? '' : keyStr).split('|')) {
    const k = norm(alt);
    if (!k) continue;
    if (k === a) return true;
    const kn = parseNum(alt);
    if (an != null && kn != null && Math.abs(an - kn) < 1e-9) return true;
  }
  return false;
}

function fracParts(f) {
  if (!f || typeof f !== 'object') return null;
  const w = String(f.w == null ? '' : f.w).trim(), n = String(f.n == null ? '' : f.n).trim(), d = String(f.d == null ? '' : f.d).trim();
  if (!w && !n && !d) return null;
  return { w, n, d };
}
// {w,n,d} → [분자, 분모] (대분수 포함). 잘못된 입력이면 null
export function fracValue(f) {
  const p = fracParts(f);
  if (!p) return null;
  const int = (s) => (/^[-−]?\d+$/.test(s) ? parseInt(s.replace('−', '-'), 10) : null);
  const w = p.w === '' ? 0 : int(p.w);
  if (w == null) return null;
  if (p.n === '' && p.d === '') return [w, 1];
  const n = int(p.n), d = int(p.d);
  if (n == null || d == null || d === 0) return null;
  const neg = p.w.startsWith('-') || p.w.startsWith('−');
  const num = Math.abs(w) * d + (w === 0 ? n : Math.abs(n));
  return [neg ? -num : num, d];
}
export function fracEqual(a, b, strict) {
  const pa = fracParts(a), pb = fracParts(b);
  if (!pa || !pb) return false;
  if (strict) {
    const z = (s) => (s === '' ? '0' : String(parseInt(s.replace('−', '-'), 10)));
    return z(pa.w) === z(pb.w) && z(pa.n) === z(pb.n) && (pa.n === '' && pb.n === '' ? true : z(pa.d) === z(pb.d));
  }
  const va = fracValue(a), vb = fracValue(b);
  if (!va || !vb) return false;
  return va[0] * vb[1] === vb[0] * va[1];
}

export function isEmpty(q, a) {
  if (a == null) return true;
  switch (q.type) {
    case 'choice': return toList(a).filter((x) => x != null).length === 0;
    case 'fraction': return !fracParts(a);
    case 'blanks': return toList(a, q.blanks || 2).some((x) => !norm(x));
    default: return !String(a).trim();
  }
}

export function hasKey(q, k) {
  if (!k) return false;
  switch (q.type) {
    case 'choice': return toList(k.a).length > 0;
    case 'fraction': return !!fracParts(k.a);
    case 'blanks': return toList(k.a, q.blanks || 2).every((x) => norm(x));
    case 'essay': return false;
    default: return !!norm(k.a);
  }
}

// 자동 채점: true(정답) / false(오답) / null(교사가 직접 채점해야 함)
export function autoCorrect(q, k, a) {
  if (q.type === 'essay') return null;
  if (!hasKey(q, k)) return null;
  if (a == null) return false;
  switch (q.type) {
    case 'choice': {
      const A = toList(a).filter((x) => x != null).map(Number).sort();
      const K = toList(k.a).map(Number).sort();
      return A.length === K.length && A.every((x, i) => x === K[i]);
    }
    case 'ox': return String(a) === String(k.a);
    case 'fraction': return fracEqual(a, k.a, !!k.strict);
    case 'blanks': {
      const A = toList(a, q.blanks || 2), K = toList(k.a, q.blanks || 2);
      return K.every((ks, i) => matchText(A[i], ks));
    }
    default: return matchText(a, k.a);
  }
}

// 한 학생의 한 시험 채점. manual[i] 가 있으면 그 점수가 우선
export function gradeStudent(questions, keys, answers, manual) {
  let total = 0, pending = 0;
  const items = questions.map((q, i) => {
    const pts = Number(q.points) || 0;
    const a = answers ? answers['q' + i] : null;
    const c = autoCorrect(q, keys[i], a);
    const m = manual ? manual['q' + i] : null;
    let score = null;
    if (m != null && m !== '') score = Number(m);
    else if (c === true) score = pts;
    else if (c === false) score = 0;
    else if (isEmpty(q, a)) score = 0;
    if (score == null) pending++; else total += score;
    return { score, auto: c, manual: m != null && m !== '', empty: isEmpty(q, a), pts };
  });
  return { items, total: Math.round(total * 100) / 100, pending };
}

export function fmtFrac(f) {
  const p = fracParts(f);
  if (!p) return '';
  if (p.n === '' && p.d === '') return p.w;
  return (p.w ? p.w + ' ' : '') + p.n + '/' + p.d;
}
export function fmtAnswer(q, a) {
  if (a == null) return '';
  switch (q.type) {
    case 'choice': return toList(a).filter((x) => x != null).map(Number).sort().map((x) => CIRCLED[x - 1] || x).join('');
    case 'fraction': return fmtFrac(a);
    case 'blanks': return toList(a, q.blanks || 2).map((x) => x || '(빈칸)').join(' , ');
    default: return String(a);
  }
}
export function fmtKey(q, k) {
  if (!k) return '';
  if (q.type === 'essay') return k.model || '';
  return fmtAnswer(q, k.a);
}

export function totalPoints(questions) {
  return Math.round(questions.reduce((s, q) => s + (Number(q.points) || 0), 0) * 100) / 100;
}
