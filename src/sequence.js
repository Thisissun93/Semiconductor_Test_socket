// 설비 동작 Sequence → 유닛 부하·사이클타임·병목, 개선 기록, 설계 단계 권고.
//
// 유닛 부하[s/개]   = 유닛 안 동작 시간 합[s] ÷ 유닛 수량[개]
// 설비 CT[s/개]     = 자원 부하[s/개]의 최댓값 (자원들이 동시에 도는 인덱스 방식 가정; 자원 = resource 열, 없으면 유닛)
//                     '한 번에 1개만' 설비는 CT = 1개 처리 시간(간트 차트의 끝 시각)
// 1개 처리 시간[s]   = 선후 관계(after)와 자원 점유를 지키는 일정의 끝 시각 (리스트 스케줄링)
// 유닛 점유 시간[s]  = 한 유닛(스테이션)에서 첫 동작 시작 ~ 마지막 동작 끝. 유닛은 동시에 '유닛 동작 자원 qty 최솟값'개만 품으므로
//                     인덱스 방식 설비 CT[s/개] = max(자원 부하 최댓값, 유닛 점유 시간 ÷ 유닛 수용 개수 최댓값)
// 시간당 처리량[개/h] = 3600[s/h] ÷ 설비 CT[s/개]
// 밸런스 효율[%]    = Σ 유닛 부하[s/개] ÷ (유닛 수[개] × 설비 CT[s/개])
//
// 설계 단계 권고는 LLM이 아니라 과거 개선 기록에서 이름이 비슷한 동작을 찾는 규칙 기반 검색이다.

export const MAX_SEQ_ROWS = 300;
export const STEP_TYPES = ['이동', '집기·놓기', '센서 확인', '고정 대기', '촬영', '연산', '측정', '기록·통신', '수작업', '기타'];
export const MAX_LAG_S = 3600;

// after 토큰 해석. ids: 전체 step 이름 집합(이름에 +, -, : 가 들어가도 그대로 일치하면 이름으로 본다)
export function parseAfterToken(tok, ids) {
  if (ids && ids.has(tok)) return { id: tok, rel: 'FS', lag: 0 };
  const m = /^(.+?)(?::([SsFf]))?(?:([+-])(\d+(?:\.\d+)?))?$/.exec(tok);
  if (!m) return null;
  const lag = m[4] === undefined ? 0 : (m[3] === '-' ? -1 : 1) * Number(m[4]);
  if (!(Math.abs(lag) <= MAX_LAG_S)) return null;
  return { id: m[1], rel: m[2] && m[2].toUpperCase() === 'S' ? 'SS' : 'FS', lag };
}
export const MAX_RECORDS = 2000;
export const NEAR_LOAD = 0.85; // 이 비율 이상이면 '병목 후보'

// ---------- CSV ----------
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

// 머리글: step,unit,action,time_s (필수) · qty,x_pct,y_pct,resource,after,type,mode (선택)
// unit: 부품이 머무는 스테이션(투입부·정렬부·검사부 등). resource: 동작을 실제로 하는 축·장치(로봇 X축, 진공 밸브, 카메라 등).
//   resource를 비우면 unit과 같다. qty는 resource 기준(같은 장치 수).
// after: 선행 조건(; 로 여러 개). after 열이 아예 없으면 파일 순서대로 앞 동작이 끝나야 시작한다.
//   D3        D3이 끝난 뒤 시작(끝-시작)
//   D3+0.2    D3이 끝나고 0.2 s 뒤 시작 / D3-0.15  D3이 끝나기 0.15 s 전에 시작(겹침, 모션 블렌딩)
//   D3:S      D3이 시작할 때 같이 시작(시작-시작) / D3:S+0.1  D3 시작 0.1 s 뒤 시작
// type: 동작 분류(STEP_TYPES). mode: 자동 | 수작업 (type이 수작업이면 수작업).
export function parseSequenceCsv(text) {
  const errors = [];
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  const head = splitCsvLine(lines[0] || '').map((h) => h.toLowerCase());
  const col = (name) => head.indexOf(name);
  for (const need of ['step', 'unit', 'action', 'time_s']) if (col(need) < 0) errors.push(`머리글에 ${need} 열이 없습니다. (필수: step,unit,action,time_s · 선택: qty,x_pct,y_pct,resource,after)`);
  const hasAfter = col('after') >= 0;
  if (errors.length) return { steps: [], errors };
  const steps = [];
  const seen = new Set();
  const unitQty = new Map();
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const n = i + 1;
    if (steps.length >= MAX_SEQ_ROWS) { errors.push(`동작은 ${MAX_SEQ_ROWS}개까지만 읽습니다. ${n}행부터 무시했습니다.`); break; }
    const f = splitCsvLine(lines[i]);
    const get = (name) => (col(name) >= 0 ? (f[col(name)] ?? '') : '');
    const step = get('step');
    const unit = get('unit');
    const action = get('action');
    const timeS = Number(get('time_s'));
    const resource = get('resource') || unit;
    const type = get('type');
    const modeRaw = get('mode');
    const rowErr = [];
    if (type && !STEP_TYPES.includes(type)) rowErr.push(`type은 ${STEP_TYPES.join('·')} 중 하나여야 합니다`);
    if (modeRaw && modeRaw !== '자동' && modeRaw !== '수작업') rowErr.push('mode는 자동 또는 수작업이어야 합니다');
    if (resource.length > 60) rowErr.push('resource는 60자 이하여야 합니다');
    if (!step) rowErr.push('step이 비어 있습니다');
    else if (seen.has(step)) rowErr.push(`step '${step}'이 중복입니다`);
    if (!unit) rowErr.push('unit이 비어 있습니다');
    if (!action) rowErr.push('action이 비어 있습니다');
    if ([step, unit, action].some((s) => s.length > 60)) rowErr.push('이름은 60자 이하여야 합니다');
    if (!(Number.isFinite(timeS) && timeS > 0 && timeS <= 3600)) rowErr.push('time_s[s]는 0 초과 3600 이하 숫자여야 합니다');
    let qty = 1;
    if (get('qty') !== '') {
      qty = Number(get('qty'));
      if (!(Number.isInteger(qty) && qty >= 1 && qty <= 20)) rowErr.push('qty[개]는 1~20 정수여야 합니다');
      else if (resource && unitQty.has(resource) && unitQty.get(resource) !== qty) rowErr.push(`같은 자원 '${resource}'의 qty가 행마다 다릅니다`);
    } else if (resource && unitQty.has(resource)) qty = unitQty.get(resource);
    let x = null;
    let y = null;
    const xs = get('x_pct');
    const ys = get('y_pct');
    if (xs !== '' || ys !== '') {
      const xv = Number(xs);
      const yv = Number(ys);
      if (xs === '' || ys === '') rowErr.push('x_pct·y_pct는 둘 다 넣거나 둘 다 비워야 합니다');
      else if (!(Number.isFinite(xv) && Number.isFinite(yv) && xv >= 0 && xv <= 100 && yv >= 0 && yv <= 100)) rowErr.push('x_pct·y_pct는 둘 다 0~100이어야 합니다');
      else { x = xv; y = yv; }
    }
    const after = hasAfter ? get('after').split(/[;|]/).map((x) => x.trim()).filter(Boolean) : null;
    if (after && after.includes(step)) rowErr.push('after에 자기 자신이 있습니다');
    if (rowErr.length) { errors.push(`${n}행: ${rowErr.join(', ')}`); continue; }
    seen.add(step);
    if (!unitQty.has(resource)) unitQty.set(resource, qty);
    const row = { step, unit, action, timeS, qty, x, y };
    if (resource !== unit) row.resource = resource;
    if (after) row.after = after;
    if (type) row.type = type;
    if (modeRaw === '수작업' || type === '수작업') row.mode = '수작업';
    steps.push(row);
  }
  if (hasAfter && !errors.length) {
    const ids = new Set(steps.map((x) => x.step));
    for (const st of steps) for (const a of st.after) {
      const r = parseAfterToken(a, ids);
      if (!r) errors.push(`step '${st.step}'의 after '${a}' 형식이 잘못됐습니다(예: D3, D3+0.2, D3-0.1, D3:S, D3:S+0.1 · 지연 ±${MAX_LAG_S} s 이내)`);
      else if (!ids.has(r.id)) errors.push(`step '${st.step}'의 after '${a}'를 찾을 수 없습니다${/[:+-]/.test(a) ? '(형식 예: D3, D3+0.2, D3-0.1, D3:S, D3:S+0.1)' : ''}`);
      else if (r.id === st.step) errors.push(`step '${st.step}'의 after에 자기 자신이 있습니다`);
    }
    if (!errors.length) { try { schedule(steps); } catch (err) { errors.push(err.message); } }
  }
  if (!steps.length && !errors.length) errors.push('동작 행이 없습니다.');
  return { steps, errors };
}

// ---------- 분석 ----------
export const resOf = (s) => s.resource || s.unit;
const timeOf = (s, overrides) => (Object.prototype.hasOwnProperty.call(overrides, s.step) ? overrides[s.step] : s.timeS);

// 1개 처리 일정(리스트 스케줄링). 선후 관계를 지키고, 자원마다 qty개 자리 중 가장 먼저 비는 자리에 넣는다.
// 반환: 동작별 시작·끝[s], 1개 처리 시간[s], 임계 경로(끝 시각을 정한 동작 사슬)
export function schedule(steps, overrides = {}) {
  const idx = new Map(steps.map((s, i) => [s.step, i]));
  const ids = new Set(idx.keys());
  const preds = steps.map((s, i) => (s.after ? s.after.map((a) => {
    const r = parseAfterToken(a, ids);
    if (!r || !idx.has(r.id)) throw new Error(`step '${s.step}'의 after '${a}'를 찾을 수 없습니다`);
    return { j: idx.get(r.id), rel: r.rel, lag: r.lag };
  }) : i > 0 ? [{ j: i - 1, rel: 'FS', lag: 0 }] : []));
  const indeg = preds.map((p) => p.length);
  const succ = steps.map(() => []);
  preds.forEach((p, i) => p.forEach(({ j }) => succ[j].push(i)));
  const ready = [];
  indeg.forEach((d, i) => { if (d === 0) ready.push(i); });
  const order = [];
  while (ready.length) {
    ready.sort((a, b) => a - b);
    const i = ready.shift();
    order.push(i);
    for (const k of succ[i]) if (--indeg[k] === 0) ready.push(k);
  }
  if (order.length < steps.length) {
    const stuck = steps.filter((_, i) => indeg[i] > 0).map((s) => s.step);
    throw new Error(`after가 순환합니다: ${stuck.join(', ')}`);
  }
  const slots = new Map(); // 자원 → [{ free, last }]
  const out = steps.map(() => null);
  for (const i of order) {
    const s = steps[i];
    const t = timeOf(s, overrides);
    const key = resOf(s);
    if (!slots.has(key)) slots.set(key, Array.from({ length: s.qty || 1 }, () => ({ free: 0, last: -1 })));
    const sl = slots.get(key).reduce((a, b) => (b.free < a.free ? b : a));
    let readyAt = 0;
    let by = -1;
    for (const { j, rel, lag } of preds[i]) {
      const at = Math.max(0, (rel === 'SS' ? out[j].start : out[j].end) + lag);
      if (by < 0 || at > readyAt) { readyAt = at; by = j; } // 가장 늦게 풀리는 선행 조건
    }
    const start = Math.max(readyAt, sl.free);
    const byRel = by >= 0 ? preds[i].find((x) => x.j === by).rel : null;
    const cause = sl.free > readyAt && sl.last >= 0 ? { kind: 'resource', from: sl.last, rel: 'FS' } : by >= 0 ? { kind: 'after', from: by, rel: byRel } : null;
    out[i] = { step: s.step, unit: s.unit, resource: key, action: s.action, type: s.type || '', mode: s.mode || '자동', start, end: start + t, timeS: t, waitS: start - readyAt, cause, critical: false };
    sl.free = start + t;
    sl.last = i;
  }
  // 임계 경로: 끝 시각이 가장 늦은 동작에서 거슬러 올라간다.
  //  - 끝-시작(자원 대기 포함) 연결: 앞 동작의 '끝'이 뒤 동작 시작을 정함 → 앞 동작은 임계. 기여 시간 = min(끝, 뒤 동작 시작) − 시작(겹친 부분은 빼고)
  //  - 시작-시작 연결: 앞 동작의 '시작'만 영향 → 앞 동작은 임계 아님(기여 0), 그 앞 원인은 계속 따라감
  let last = out.reduce((a, b, i) => (b.end > out[a].end ? i : a), 0);
  const makespan = out[last].end;
  for (const o of out) o.criticalS = 0;
  let viaStart = false;
  let nextStart = makespan;
  for (let guard = 0; last >= 0 && guard <= steps.length; guard++) {
    const o = out[last];
    if (!viaStart) { o.critical = true; o.criticalS = Math.max(0, Math.min(o.end, nextStart) - o.start); }
    nextStart = o.start;
    viaStart = !!o.cause && o.cause.rel === 'SS';
    last = o.cause ? o.cause.from : -1;
  }
  return { items: out, makespan, resourceWaitS: out.reduce((a, x) => a + x.waitS, 0) };
}

// overrides: { [step]: 개선 후 시간[s] } · opts.pipeline = false면 '한 번에 1개만' 설비(CT = 1개 처리 시간)
export function analyzeSequence(steps, overrides = {}, { pipeline = true } = {}) {
  if (!steps.length) throw new Error('동작이 하나 이상 필요합니다.');
  const units = [];
  const byName = new Map();
  for (const s of steps) {
    const t = timeOf(s, overrides);
    if (!(Number.isFinite(t) && t > 0)) throw new Error(`${s.step}: 시간[s]은 0보다 커야 합니다.`);
    const key = resOf(s);
    let u = byName.get(key);
    if (!u) { u = { unit: key, qty: s.qty || 1, rawS: 0, steps: [] }; byName.set(key, u); units.push(u); }
    u.rawS += t;
    u.steps.push({ ...s, timeS: t, designS: s.timeS });
  }
  for (const u of units) u.loadS = u.rawS / u.qty;
  const bn = units.reduce((a, b) => (b.loadS > a.loadS ? b : a));
  const sched = schedule(steps, overrides);
  // 유닛 점유 시간: 부품 1개가 그 유닛에 머무는 시간(유닛은 한 번에 1개만 품는다고 가정)
  const spanMap = new Map();
  for (const it of sched.items) {
    const sp = spanMap.get(it.unit) || { unit: it.unit, start: Infinity, end: -Infinity };
    sp.start = Math.min(sp.start, it.start);
    sp.end = Math.max(sp.end, it.end);
    spanMap.set(it.unit, sp);
  }
  // 유닛이 동시에 품을 수 있는 부품 수 = 그 유닛 동작들이 쓰는 자원 qty의 최솟값(모든 장치가 2벌이면 2개)
  const unitCap = new Map();
  for (const st of steps) unitCap.set(st.unit, Math.min(unitCap.get(st.unit) ?? Infinity, st.qty || 1));
  const unitSpans = [...spanMap.values()].map((sp) => { const cap = unitCap.get(sp.unit) || 1; return { ...sp, cap, spanS: sp.end - sp.start, perPartS: (sp.end - sp.start) / cap }; });
  const bnSpan = unitSpans.reduce((a, b) => (b.perPartS > a.perPartS ? b : a));
  const ctBy = !pipeline ? { kind: 'part', name: '1개 처리 시간' } : bnSpan.perPartS > bn.loadS + 1e-9 ? { kind: 'unit', name: bnSpan.unit } : { kind: 'resource', name: bn.unit };
  const ctS = pipeline ? Math.max(bn.loadS, bnSpan.perPartS) : Math.max(bn.loadS, sched.makespan);
  // 동작 분류별 시간(전체·임계 경로)
  const byType = {};
  for (const it of sched.items) {
    const k = it.mode === '수작업' ? '수작업' : it.type || '미분류';
    const o = (byType[k] ||= { totalS: 0, criticalS: 0, count: 0 });
    o.totalS += it.timeS; o.count++;
    o.criticalS += it.criticalS;
  }
  for (const u of units) {
    u.load = u.loadS / ctS;
    u.status = ctBy.kind === 'resource' && u === bn ? 'bottleneck' : u.load >= NEAR_LOAD ? 'near' : 'ok';
  }
  for (const sp of unitSpans) {
    sp.load = sp.perPartS / ctS;
    sp.status = ctBy.kind === 'unit' && sp.unit === ctBy.name ? 'bottleneck' : sp.load >= NEAR_LOAD ? 'near' : 'ok';
  }
  const bnPool = ctBy.kind === 'unit' ? units.flatMap((u) => u.steps).filter((x) => x.unit === ctBy.name) : bn.steps;
  const bnStep = bnPool.reduce((a, b) => (b.timeS > a.timeS ? b : a));
  return {
    units, ctS, uph: 3600 / ctS, bottleneck: ctBy.kind === 'unit' ? ctBy.name : bn.unit, bottleneckStep: bnStep.step,
    balance: units.reduce((a, u) => a + u.loadS, 0) / (units.length * ctS),
    // 유닛 밸런스: 스테이션끼리 일이 고르게 나뉘었는지(축 단위로 잘게 쪼개도 의미가 유지됨)
    unitBalance: unitSpans.reduce((a, x) => a + x.perPartS, 0) / (unitSpans.length * ctS),
    nearCount: units.filter((u) => u.status === 'near').length + unitSpans.filter((x) => x.status === 'near').length,
    makespanS: sched.makespan, schedule: sched.items, resourceWaitS: sched.resourceWaitS, pipeline,
    unitSpans, ctBy, byType,
  };
}

export function improvementEffect(steps, overrides, opts = {}) {
  const before = analyzeSequence(steps, {}, opts);
  const after = analyzeSequence(steps, overrides, opts);
  return {
    before, after,
    ctDeltaS: after.ctS - before.ctS,
    uphDeltaPct: (after.uph / before.uph - 1) * 100,
    bottleneckMoved: before.bottleneck !== after.bottleneck,
  };
}

// ---------- 이름 유사도 ----------
// 같은 동작을 부르는 말이 현장마다 달라서(Align·얼라인·정렬) 작은 동의어 묶음을 둔다.
export const SYNONYMS = {
  align: ['align', '얼라인', '정렬', '위치보정', 'prealign', '프리얼라인'],
  vision: ['vision', '비전', '영상', '카메라', '촬영', 'inspection camera'],
  pickup: ['pickup', 'pick', '픽업', '흡착', '집기'],
  putdown: ['putdown', 'place', '안착', '풋다운', '내려놓기', '놓기'],
  cres: ['cres', '접촉저항', '저항측정', '저항검사'],
  continuity: ['도통', 'continuity', 'openshort', '단선', '단락'],
  teaching: ['teaching', '티칭'],
  transfer: ['transfer', '이송', '반송', 'index', '인덱스'],
  clean: ['clean', '세정', '클리닝', 'blow', '에어블로'],
  press: ['press', '프레스', '가압', '누름'],
};

export function normalizeName(s) {
  return String(s).normalize('NFKC').toLowerCase().replace(/[\s\-_().·/]+/g, '');
}

// 동의어 단어는 한 번만 정규화해 둔다.
const SYN_NORM = Object.entries(SYNONYMS).map(([k, words]) => [k, words.map(normalizeName)]);

// 이름 비교에 쓰는 값(정규화 이름·동의어 묶음·글자 2개 묶음)을 미리 만든다. 같은 이름을 여러 번 비교할 때 재사용.
export function prepareName(s) {
  if (s && typeof s === 'object' && 'norm' in s) return s;
  const norm = normalizeName(s);
  const tags = new Set(SYN_NORM.filter(([, words]) => words.some((w) => norm.includes(w))).map(([k]) => k));
  const grams = new Set();
  for (let i = 0; i < norm.length - 1; i++) grams.add(norm.slice(i, i + 2));
  return { norm, tags, grams };
}

export function canonicalTags(s) {
  return [...prepareName(s).tags];
}

// 0~1. 정규화 이름이 같으면 1, 동의어 묶음이 겹치면 0.9, 아니면 글자 2개 묶음 Dice 계수. 문자열이나 prepareName 결과를 받는다.
export function nameSimilarity(a, b) {
  const pa = prepareName(a);
  const pb = prepareName(b);
  if (!pa.norm || !pb.norm) return 0;
  if (pa.norm === pb.norm) return 1;
  for (const t of pa.tags) if (pb.tags.has(t)) return 0.9;
  if (!pa.grams.size || !pb.grams.size) return 0;
  let inter = 0;
  for (const g of pa.grams) if (pb.grams.has(g)) inter++;
  return (2 * inter) / (pa.grams.size + pb.grams.size);
}

// ---------- 개선 기록 ----------
const STR_MAX = 500;
const NAME_MAX = 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isRealDate = (d) => DATE_RE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

// 개선 기록 필드
//  equipment·unit·action·note·beforeS·afterS·date(기록일) — 필수
//  owner(조치 담당자)·actionDate(조치 일자)·workHours(작업 시간[h]) — 새 기록은 필수(requireAudit), 예전 기록은 비어 있어도 읽음
//  vendor(업체명) — 선택(사내 조치면 비움)
export function validateRecord(r, { requireAudit = false } = {}) {
  const e = [];
  if (!r || typeof r !== 'object') return ['기록 형식이 아닙니다.'];
  for (const k of ['equipment', 'unit', 'action', 'note']) {
    if (typeof r[k] !== 'string' || !r[k].trim()) e.push(`${k}가 비어 있습니다.`);
    else if (r[k].length > STR_MAX) e.push(`${k}는 ${STR_MAX}자 이하여야 합니다.`);
  }
  if (typeof r.note === 'string' && r.note.trim().length > 0 && r.note.trim().length < 5) e.push('조치 내용은 5자 이상 적어 주세요.');
  if (!(Number.isFinite(r.beforeS) && r.beforeS > 0)) e.push('개선 전 시간[s]은 0보다 커야 합니다.');
  if (!(Number.isFinite(r.afterS) && r.afterS > 0)) e.push('개선 후 시간[s]은 0보다 커야 합니다.');
  if (typeof r.date !== 'string' || !isRealDate(r.date)) e.push('날짜는 YYYY-MM-DD 형식이어야 합니다.');
  const has = (k) => r[k] !== undefined && r[k] !== null && r[k] !== '';
  if (requireAudit || has('owner')) { if (typeof r.owner !== 'string' || !r.owner.trim()) e.push('조치 담당자를 적어 주세요.'); else if (r.owner.length > NAME_MAX) e.push(`조치 담당자는 ${NAME_MAX}자 이하여야 합니다.`); }
  if (requireAudit || has('actionDate')) {
    if (typeof r.actionDate !== 'string' || !isRealDate(r.actionDate)) e.push('조치 일자는 YYYY-MM-DD 형식이어야 합니다.');
    else if (typeof r.date === 'string' && isRealDate(r.date) && r.actionDate > r.date) e.push('조치 일자가 기록일보다 늦을 수 없습니다.');
  }
  if (requireAudit || has('workHours')) { if (!(Number.isFinite(r.workHours) && r.workHours > 0 && r.workHours <= 1000)) e.push('작업 시간[h]은 0 초과 1,000 이하여야 합니다.'); }
  if (has('vendor') && (typeof r.vendor !== 'string' || r.vendor.length > NAME_MAX)) e.push(`업체명은 ${NAME_MAX}자 이하 글자여야 합니다.`);
  if (has('type') && !STEP_TYPES.includes(r.type)) e.push(`동작 분류는 ${STEP_TYPES.join('·')} 중 하나여야 합니다.`);
  return e;
}

// 이력 검색: 글자(설비·유닛·동작·조치·담당자·업체), 조치 일자(없으면 기록일) 기간
export function filterRecords(records, { q = '', from = '', to = '' } = {}) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  return records.filter((r) => {
    const day = r.actionDate || r.date;
    if (from && day < from) return false;
    if (to && day > to) return false;
    const hay = [r.equipment, r.unit, r.action, r.note, r.owner, r.vendor].filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// 기록 내용으로 만든 식별자(FNV-1a). id가 없는 기록끼리도 내용이 다르면 겹치지 않고, 같은 기록은 같은 값이 된다.
export function recordId(r) {
  const key = [r.equipment, r.unit, r.action, r.beforeS, r.afterS, r.date, r.note, r.owner ?? '', r.actionDate ?? '', r.vendor ?? '', r.workHours ?? '', ...(r.type ? [r.type] : [])].map((x) => String(x).trim()).join('|'); // 분류가 없으면 이전 형식 그대로(기존 ID 유지)
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `R-${h.toString(16).padStart(8, '0')}`;
}

export function parseKnowledge(text) {
  let data;
  try { data = JSON.parse(text); } catch { return { records: [], errors: ['JSON 형식이 아닙니다.'] }; }
  const arr = Array.isArray(data) ? data : data?.records;
  if (!Array.isArray(arr)) return { records: [], errors: ['records 배열이 없습니다.'] };
  if (arr.length > MAX_RECORDS) return { records: [], errors: [`기록은 ${MAX_RECORDS}건까지 불러올 수 있습니다.`] };
  const errors = [];
  const records = [];
  arr.forEach((r, i) => {
    const e = validateRecord(r);
    if (e.length) errors.push(`${i + 1}번째 기록: ${e.join(' ')}`);
    else {
      const rec = { id: typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 40) : recordId(r), equipment: r.equipment.trim(), unit: r.unit.trim(), action: r.action.trim(), beforeS: r.beforeS, afterS: r.afterS, note: r.note.trim(), date: r.date, synthetic: r.synthetic === true };
      if (r.owner) rec.owner = r.owner.trim();
      if (r.actionDate) rec.actionDate = r.actionDate;
      if (r.vendor) rec.vendor = r.vendor.trim();
      if (Number.isFinite(r.workHours)) rec.workHours = r.workHours;
      if (r.type) rec.type = r.type;
      records.push(rec);
    }
  });
  return { records, errors };
}

// ---------- 설계 단계 권고 ----------
// 동작마다 과거 기록을 찾는다: 점수 = 0.75 × 동작 이름 유사도 + 0.25 × 유닛 이름 유사도 (동작 유사도 0.5 미만은 제외)
// 등급: 개선 필요 = 병목·병목 후보 유닛의 동작 + 과거 기록 있음 / 병목 후보(기록 없음) = 병목 유닛의 가장 긴 동작 / 참고 = 기록만 있음
// pipeline = false('한 번에 1개만')면 CT = 1개 처리 시간이므로, 병목 자원 대신 임계 경로 위 동작을 개선 대상으로 본다.
export function recommend(steps, records, { minAction = 0.5, top = 3, pipeline = true, minInfo = 0.75 } = {}) {
  const an = analyzeSequence(steps, {}, { pipeline });
  const critical = an.schedule.filter((x) => x.critical);
  const onCritical = new Set(critical.map((x) => x.step));
  const longestCritical = critical.reduce((a, b) => (b.timeS > a.timeS ? b : a), critical[0]).step;
  const unitOf = new Map(an.units.map((u) => [u.unit, u]));
  const items = [];
  const prepared = records.map((r) => ({ r, action: prepareName(r.action), unit: prepareName(r.unit) }));
  const nameCache = new Map();
  const prep = (x) => { if (!nameCache.has(x)) nameCache.set(x, prepareName(x)); return nameCache.get(x); };
  for (const s of steps) {
    const u = unitOf.get(resOf(s));
    const sa = prep(s.action);
    const su = prep(s.unit);
    const matches = [];
    for (const p of prepared) {
      if (s.type && p.r.type && s.type !== p.r.type) continue; // 동작 분류가 둘 다 있으면 같은 분류끼리만
      const act = nameSimilarity(sa, p.action);
      if (act < minAction) continue;
      const un = nameSimilarity(su, p.unit);
      matches.push({ r: p.r, act, un, score: 0.75 * act + 0.25 * un });
    }
    matches.sort((a, b) => b.score - a.score || a.r.afterS / a.r.beforeS - b.r.afterS / b.r.beforeS);
    matches.length = Math.min(matches.length, top);
    const sp = an.unitSpans.find((x) => x.unit === s.unit);
    const hot = pipeline ? u.status !== 'ok' || sp.status !== 'ok' : onCritical.has(s.step);
    let level = null;
    if (hot && matches.length) level = 'need';
    else if (s.step === (pipeline ? an.bottleneckStep : longestCritical)) level = 'watch';
    else if (matches.length && matches[0].score >= minInfo) level = 'info'; // 병목과 무관한 참고는 유닛까지 비슷할 때만
    if (!level) continue;
    const best = matches[0];
    const estS = best ? s.timeS * Math.min(1, best.r.afterS / best.r.beforeS) : null;
    const worse = sp.load > u.load ? sp : u;
    items.push({ step: s.step, unit: resOf(s), station: s.unit, action: s.action, timeS: s.timeS, unitLoad: worse.load, unitStatus: worse.status, level, matches, estS });
  }
  const order = { need: 0, watch: 1, info: 2 };
  items.sort((a, b) => order[a.level] - order[b.level] || b.unitLoad - a.unitLoad || b.timeS - a.timeS);
  // '참고'는 같은 기록이 여러 동작에 반복되지 않게, 기록마다 점수가 가장 높은 동작 하나에만 붙인다(개선 필요·병목 후보는 그대로).
  const best = new Map();
  for (const it of items) if (it.level === 'info') { const m = it.matches[0]; const cur = best.get(m.r.id); if (!cur || m.score > cur.score) best.set(m.r.id, { step: it.step, score: m.score }); }
  const usedByNeed = new Set(items.filter((it) => it.level === 'need').flatMap((it) => it.matches.map((m) => m.r.id)));
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    if (it.level !== 'info') continue;
    const id = it.matches[0].r.id;
    if (usedByNeed.has(id) || best.get(id).step !== it.step) items.splice(k, 1);
  }
  // '개선 필요' 동작을 모두 과거 개선 비율만큼 줄였을 때의 예상 CT
  const ov = Object.create(null);
  for (const it of items) if (it.level === 'need' && it.estS) ov[it.step] = it.estS;
  const expected = Object.keys(ov).length ? analyzeSequence(steps, ov, { pipeline }) : null;
  return { analysis: an, items, expected };
}

// ---------- 설계 점검(규칙) ----------
// 과거 기록이 없어도 Sequence 구조만으로 찾는 개선 후보. 효과는 해당 시간을 바꿔 다시 분석한 값(추정이 아님).
//  ① 고정 대기·수작업: 시간을 0으로 두었을 때 CT[s/개]·1개 처리 시간[s]이 얼마나 줄어드는지
//  ② 유닛 점유가 CT를 정하면: 그 유닛 점유 시간 중 측정·연산(본 작업) 비율과, 유닛을 2개로 늘렸을 때(셔틀·nest 이중화) CT
export function designChecks(steps, { pipeline = true } = {}) {
  const base = analyzeSequence(steps, {}, { pipeline });
  const items = [];
  for (const st of steps) {
    const manual = st.mode === '수작업' || st.type === '수작업';
    if (st.type !== '고정 대기' && !manual) continue;
    const ov = Object.create(null);
    ov[st.step] = 1e-6;
    const an = analyzeSequence(steps, ov, { pipeline });
    const dCt = base.ctS - an.ctS;
    const dLead = base.makespanS - an.makespanS;
    items.push({
      kind: manual ? 'manual' : 'dwell', step: st.step, station: st.unit, resource: resOf(st), action: st.action, timeS: st.timeS, ctGainS: dCt, leadGainS: dLead,
      advice: manual ? '수작업 → 자동 공급·교체(예: 트레이 자동 교체) 검토' : '고정 대기 → 센서 확인·실측 근거로 단축 검토',
    });
  }
  items.sort((a, b) => b.ctGainS - a.ctGainS || b.leadGainS - a.leadGainS);
  let station = null;
  if (base.ctBy.kind === 'unit') {
    const sp = base.unitSpans.find((x) => x.unit === base.ctBy.name);
    const inUnit = base.schedule.filter((x) => x.unit === sp.unit);
    // 본 작업 시간 = 측정·연산 구간의 합집합 길이(동시에 도는 측정은 한 번만 센다)
    const iv = inUnit.filter((x) => x.type === '측정' || x.type === '연산').map((x) => [x.start, x.end]).sort((p, q) => p[0] - q[0]);
    let coreS = 0;
    let cur = null;
    for (const [a0, b0] of iv) { if (!cur || a0 > cur[1]) { if (cur) coreS += cur[1] - cur[0]; cur = [a0, b0]; } else cur[1] = Math.max(cur[1], b0); }
    if (cur) coreS += cur[1] - cur[0];
    const maxLoad = Math.max(...base.units.map((u) => u.loadS));
    const otherSpan = Math.max(0, ...base.unitSpans.filter((x) => x.unit !== sp.unit).map((x) => x.perPartS));
    const doubledCt = Math.max(maxLoad, otherSpan, sp.spanS / (sp.cap * 2));
    station = { unit: sp.unit, spanS: sp.spanS, cap: sp.cap, coreS, coreShare: sp.spanS > 0 ? coreS / sp.spanS : 0, doubledCt, nextLimit: doubledCt === maxLoad ? '자원 부하' : doubledCt === otherSpan ? '다른 유닛 점유' : '같은 유닛(2개)' };
  }
  return { base, items, station };
}

const fmt = (x) => (Math.round(x * 10) / 10).toString();

// 사내 LLM 등에 그대로 붙여 넣을 질문문. 숫자와 근거 기록을 함께 넘긴다.
export function buildPrompt(equipName, steps, rec) {
  const an = rec.analysis;
  const lines = [
    `설비 "${equipName}"의 설계 단계 동작 Sequence를 검토해 주세요.`,
    an.pipeline === false
      ? '가정: 한 번에 1개만 들어가는 설비, 설비 CT[s/개] = 1개 처리 시간(선후 관계·자원 점유를 지킨 일정의 끝 시각).'
      : '가정: 자원들이 동시에 도는 인덱스 방식, 설비 CT[s/개] = 자원 부하의 최댓값.',
    `현재 설비 CT ${fmt(an.ctS)} s/개, 1개 처리 시간 ${fmt(an.makespanS)} s, 시간당 처리량 ${fmt(an.uph)} 개/h, 병목 자원 '${an.bottleneck}'.`,
    '',
    '[자원별 부하]',
    ...an.units.map((u) => `- ${u.unit} (수량 ${u.qty}개): ${u.steps.map((s) => `${s.action} ${fmt(s.timeS)} s`).join(' + ')} → 부하 ${fmt(u.loadS)} s/개 (${Math.round(u.load * 100)}%)`),
    '',
    '[과거 개선 기록 중 비슷한 동작]',
  ];
  const used = rec.items.filter((it) => it.matches.length);
  if (!used.length) lines.push('- 없음');
  for (const it of used) {
    lines.push(`- ${it.unit} / ${it.action} ${fmt(it.timeS)} s:`);
    for (const m of it.matches) lines.push(`  · ${m.r.equipment} ${m.r.unit}/${m.r.action} ${fmt(m.r.beforeS)} → ${fmt(m.r.afterS)} s (조치 ${m.r.actionDate || m.r.date}${m.r.owner ? ` · ${m.r.owner}` : ''}${m.r.vendor ? ` · ${m.r.vendor}` : ''}) 조치: ${m.r.note}`);
  }
  lines.push('', '질문: 1) 설계 단계에서 먼저 바꿔야 할 동작과 이유 2) 과거 조치를 이 설비에 적용할 때의 위험 3) 조치 후 예상 CT[s/개]와 다음 병목 유닛. 기록에 없는 수치는 가정이라고 밝혀 주세요.');
  return lines.join('\n');
}

// ---------- 예시(합성) ----------
export const SAMPLE_SEQ_A = `step,unit,action,time_s,qty,x_pct,y_pct
S1,이송 로봇,Pick-up,2,1,47,37
S2,이송 로봇,Put-down,4,1,61,37
S3,정렬,Align,11,1,75,37
S4,비전,Vision,5,1,89,37
S5,전기 검사,CRES 검사,7,1,75,62
S6,전기 검사,도통 검사,3,1,89,62`;

export const SAMPLE_SEQ_B = `step,unit,action,time_s,qty
B1,핸들러,픽업,2.5,1
B2,핸들러,안착,4.5,1
B3,얼라인 스테이지,얼라인(비전 보정),10,1
B4,검사 카메라,외관 비전,6,1
B5,테스터,접촉저항 측정,8,1
B6,테스터,도통 검사,3,1
B7,언로더,분류 배출,3,1`;

// 공유 로봇·선후 관계 예시: 유닛으로 묶으면 '전기 검사'(12 s)가 병목처럼 보이지만,
// 실제로는 여러 유닛을 오가는 이송 로봇(11 s)이 병목이다.
export const SAMPLE_SEQ_C = `step,unit,action,time_s,qty,resource,after
C1,로더,Pick-up(트레이),2,1,이송 로봇,
C2,정렬,Put-down(정렬대),3,1,이송 로봇,C1
C3,정렬,Align,8,1,정렬 스테이지,C2
C4,비전,Vision,5,1,비전 카메라,C3
C5,전기 검사,Pick-up(검사대 투입),2,1,이송 로봇,C4
C6,전기 검사,CRES 검사,7,1,테스터,C5
C7,전기 검사,도통 검사,3,1,테스터,C6
C8,언로더,Put-down(양품 트레이),4,1,이송 로봇,C7
C9,비전,렌즈 에어 블로,2,1,비전 카메라,C4`;

// 세분화 예시(합성): 러버 소켓 최종 검사기. 축·장치 단위 자원, 동시 동작(:S), 겹침(−), 지연(+), 동작 분류·수작업.
// 유닛 = 부품이 머무는 스테이션, 자원 = 실제로 움직이는 축·장치.
export const SAMPLE_SEQ_D = `step,unit,action,time_s,qty,resource,after,type,mode
D01,투입부,투입 컨베이어 이송,1.2,1,투입 컨베이어,,이동,
D02,투입부,투입 위치 도착 센서 확인,0.1,1,투입 컨베이어,D01,센서 확인,
D03,이송부,로봇 X축 투입 위치 이동,0.8,1,이송 로봇 X축,D01:S,이동,
D04,이송부,로봇 Z축 하강(픽업),0.4,1,이송 로봇 Z축,D02;D03,이동,
D05,이송부,픽커 진공 ON,0.05,1,픽커 진공,D04-0.05,집기·놓기,
D06,이송부,진공 도달 고정 대기,0.3,1,픽커 진공,D05,고정 대기,
D07,이송부,로봇 Z축 상승,0.4,1,이송 로봇 Z축,D06,이동,
D08,이송부,로봇 X축 정렬부 이동,0.9,1,이송 로봇 X축,D07-0.15,이동,
D09,이송부,로봇 Z축 하강(안착),0.4,1,이송 로봇 Z축,D08,이동,
D10,이송부,진공 OFF·파기 블로,0.2,1,픽커 진공,D09,집기·놓기,
D11,이송부,로봇 Z축 상승,0.4,1,이송 로봇 Z축,D10,이동,
D12,이송부,로봇 X축 대기 위치 복귀,0.6,1,이송 로봇 X축,D11-0.1,이동,
D13,정렬부,정렬 클램프 전진,0.5,1,정렬 클램프,D10,이동,
D14,정렬부,클램프 전진 센서 확인,0.1,1,정렬 클램프,D13,센서 확인,
D15,정렬부,1차 위치 촬영,0.15,1,비전 카메라,D14;D11,촬영,
D16,정렬부,위치 보정량 연산,0.35,1,비전 PC,D15,연산,
D17,정렬부,θ·XY 보정 이동,0.6,1,정렬 스테이지,D16,이동,
D18,정렬부,정착 고정 대기(진동 감쇠),0.3,1,정렬 스테이지,D17,고정 대기,
D19,정렬부,2차 확인 촬영,0.15,1,비전 카메라,D18,촬영,
D20,정렬부,정렬 판정 연산,0.3,1,비전 PC,D19,연산,
D21,정렬부,외관 촬영(상면 조명),0.2,1,비전 카메라,D19,촬영,
D22,정렬부,외관 판정 연산,0.5,1,비전 PC,D21,연산,
D23,정렬부,정렬 클램프 후진,0.4,1,정렬 클램프,D20,이동,
D24,검사부,셔틀 검사 위치 이송,1.0,1,검사 셔틀,D23;D21,이동,
D25,검사부,프레스 Z축 고속 하강,0.5,1,프레스 Z축,D24-0.2,이동,
D26,검사부,프레스 저속 접근·접촉,0.4,1,프레스 Z축,D25,이동,
D27,검사부,접촉 안정화 고정 대기,1.0,1,프레스 Z축,D26,고정 대기,
D28,검사부,CRES 측정 구역 1,3.0,1,테스터,D27,측정,
D29,검사부,CRES 측정 구역 2,3.0,1,테스터,D28,측정,
D30,검사부,도통(Open/Short) 검사,1.5,1,테스터,D29,측정,
D31,검사부,측정값 저장·판정,0.4,1,검사 PC,D30,기록·통신,
D32,검사부,프레스 Z축 상승,0.6,1,프레스 Z축,D30,이동,
D33,검사부,셔틀 배출 위치 복귀,1.0,1,검사 셔틀,D32,이동,
D34,배출부,언로더 X축 셔틀 위치 이동,0.7,1,언로더 X축,D33:S,이동,
D35,배출부,언로더 Z축 하강,0.4,1,언로더 Z축,D33;D34,이동,
D36,배출부,언로더 진공 ON·도달 확인,0.35,1,언로더 진공,D35-0.05,센서 확인,
D37,배출부,언로더 Z축 상승,0.4,1,언로더 Z축,D36,이동,
D38,배출부,판정 결과 수신,0.05,1,검사 PC,D31,기록·통신,
D39,배출부,분류 위치로 X축 이동,0.9,1,언로더 X축,D37-0.1;D38;D22,이동,
D40,배출부,Z축 하강·진공 OFF(놓기),0.6,1,언로더 Z축,D39,집기·놓기,
D41,배출부,언로더 Z축 상승,0.4,1,언로더 Z축,D40,이동,
D42,분류부,분류 트레이 적재 센서 확인,0.2,1,분류 컨베이어,D40,센서 확인,
D43,분류부,양품 트레이 교체(25개마다 · 개당 환산),1.2,1,작업자,D42,수작업,수작업
D44,배출부,언로더 X축 대기 위치 복귀,0.7,1,언로더 X축,D41-0.1,이동,`;

export const SAMPLE_RECORDS = [
  { id: 'K1', equipment: '소켓 검사기 A-1(합성)', unit: '정렬', action: 'Align', beforeS: 11, afterS: 6, date: '2026-08-12', synthetic: true, owner: '설비기술 A(합성)', actionDate: '2026-08-11', vendor: '(합성) 비전 업체 V', workHours: 3.5, note: '카메라 2회 촬영 후 보정 → 이송 중 프리얼라인 + 1회 촬영으로 변경, 보정 반복 상한 3회 → 1회' },
  { id: 'K2', equipment: '소켓 검사기 A-1(합성)', unit: '이송 로봇', action: 'Put-down', beforeS: 4, afterS: 2.5, date: '2026-08-20', synthetic: true, owner: '설비기술 B(합성)', actionDate: '2026-08-19', workHours: 2.0, note: 'Z축 고속→저속 전환 위치를 제품 상면 2 mm 위로 조정, 진공 해제 고정 대기 0.5 s → 진공 센서 확인 방식' },
  { id: 'K3', equipment: '소켓 검사기 A-2(합성)', unit: '전기 검사', action: 'CRES 검사', beforeS: 9, afterS: 6, date: '2026-09-03', synthetic: true, owner: '설비기술 A(합성)', actionDate: '2026-09-02', vendor: '(합성) 계측기 업체 M', workHours: 6.0, note: '측정 채널 확장으로 2구역 동시 측정, 접촉 안정화 대기 1.0 s → 0.4 s(접촉저항 안정 시간 측정값 근거)' },
  { id: 'K4', equipment: '소켓 검사기 A-2(합성)', unit: '비전', action: 'Vision', beforeS: 6, afterS: 4, date: '2026-09-15', synthetic: true, owner: '공정기술 C(합성)', actionDate: '2026-09-15', workHours: 1.5, note: '조명 안정화 고정 대기 삭제, 노출 시간 최적화(밝기 판정 기준 재설정)' },
  { id: 'K5', equipment: '소켓 검사기 A-1(합성)', unit: '이송 로봇', action: 'Pick-up', beforeS: 3, afterS: 2, date: '2026-10-02', synthetic: true, owner: '설비기술 B(합성)', actionDate: '2026-10-01', workHours: 1.0, note: '흡착 패드 위치 티칭 재보정, 진공 도달 확인 센서 응답 시간 단축' },
];
