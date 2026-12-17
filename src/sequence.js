// 설비 동작 Sequence → 유닛 부하·사이클타임·병목, 개선 기록, 설계 단계 권고.
//
// 유닛 부하[s/개]   = 유닛 안 동작 시간 합[s] ÷ 유닛 수량[개]
// 설비 CT[s/개]     = 자원 부하[s/개]의 최댓값 (자원들이 동시에 도는 인덱스 방식 가정; 자원 = resource 열, 없으면 유닛)
//                     '한 번에 1개만' 설비는 CT = 1개 처리 시간(간트 차트의 끝 시각)
// 1개 처리 시간[s]   = 선후 관계(after)와 자원 점유를 지키는 일정의 끝 시각 (리스트 스케줄링)
// 시간당 처리량[개/h] = 3600[s/h] ÷ 설비 CT[s/개]
// 밸런스 효율[%]    = Σ 유닛 부하[s/개] ÷ (유닛 수[개] × 설비 CT[s/개])
//
// 설계 단계 권고는 LLM이 아니라 과거 개선 기록에서 이름이 비슷한 동작을 찾는 규칙 기반 검색이다.

export const MAX_SEQ_ROWS = 300;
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

// 머리글: step,unit,action,time_s (필수) · qty,x_pct,y_pct,resource,after (선택)
// resource: 동작을 실제로 하는 자원(예: 여러 유닛을 오가는 이송 로봇). 비우면 unit과 같다. qty는 자원 기준.
// after: 먼저 끝나야 하는 step(; 로 여러 개). after 열이 아예 없으면 파일 순서대로 앞 동작이 끝나야 시작한다.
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
    const rowErr = [];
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
    steps.push(row);
  }
  if (hasAfter && !errors.length) {
    const ids = new Set(steps.map((x) => x.step));
    for (const st of steps) for (const a of st.after) if (!ids.has(a)) errors.push(`step '${st.step}'의 after '${a}'를 찾을 수 없습니다`);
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
  const preds = steps.map((s, i) => (s.after ? s.after.map((a) => { if (!idx.has(a)) throw new Error(`step '${s.step}'의 after '${a}'를 찾을 수 없습니다`); return idx.get(a); }) : i > 0 ? [i - 1] : []));
  const indeg = preds.map((p) => p.length);
  const succ = steps.map(() => []);
  preds.forEach((p, i) => p.forEach((j) => succ[j].push(i)));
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
    for (const j of preds[i]) if (by < 0 || out[j].end > readyAt) { readyAt = out[j].end; by = j; } // 가장 늦게 끝나는 선행 동작
    const start = Math.max(readyAt, sl.free);
    const cause = sl.free > readyAt && sl.last >= 0 ? { kind: 'resource', from: sl.last } : by >= 0 ? { kind: 'after', from: by } : null;
    out[i] = { step: s.step, unit: s.unit, resource: key, action: s.action, start, end: start + t, timeS: t, waitS: start - readyAt, cause, critical: false };
    sl.free = start + t;
    sl.last = i;
  }
  let last = out.reduce((a, b, i) => (b.end > out[a].end ? i : a), 0);
  const makespan = out[last].end;
  for (let guard = 0; last >= 0 && guard <= steps.length; guard++) { out[last].critical = true; last = out[last].cause ? out[last].cause.from : -1; }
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
  const ctS = pipeline ? bn.loadS : Math.max(bn.loadS, sched.makespan);
  for (const u of units) {
    u.load = u.loadS / ctS;
    u.status = u === bn ? 'bottleneck' : u.load >= NEAR_LOAD ? 'near' : 'ok';
  }
  const bnStep = bn.steps.reduce((a, b) => (b.timeS > a.timeS ? b : a));
  return {
    units, ctS, uph: 3600 / ctS, bottleneck: bn.unit, bottleneckStep: bnStep.step,
    balance: units.reduce((a, u) => a + u.loadS, 0) / (units.length * ctS),
    makespanS: sched.makespan, schedule: sched.items, resourceWaitS: sched.resourceWaitS, pipeline,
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
  vision: ['vision', '비전', '영상', '카메라', 'inspection camera'],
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
export function validateRecord(r) {
  const e = [];
  if (!r || typeof r !== 'object') return ['기록 형식이 아닙니다.'];
  for (const k of ['equipment', 'unit', 'action', 'note']) {
    if (typeof r[k] !== 'string' || !r[k].trim()) e.push(`${k}가 비어 있습니다.`);
    else if (r[k].length > STR_MAX) e.push(`${k}는 ${STR_MAX}자 이하여야 합니다.`);
  }
  if (typeof r.note === 'string' && r.note.trim().length > 0 && r.note.trim().length < 5) e.push('조치 내용은 5자 이상 적어 주세요.');
  if (!(Number.isFinite(r.beforeS) && r.beforeS > 0)) e.push('개선 전 시간[s]은 0보다 커야 합니다.');
  if (!(Number.isFinite(r.afterS) && r.afterS > 0)) e.push('개선 후 시간[s]은 0보다 커야 합니다.');
  if (typeof r.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) e.push('날짜는 YYYY-MM-DD 형식이어야 합니다.');
  return e;
}

// 기록 내용으로 만든 식별자(FNV-1a). id가 없는 기록끼리도 내용이 다르면 겹치지 않고, 같은 기록은 같은 값이 된다.
export function recordId(r) {
  const key = [r.equipment, r.unit, r.action, r.beforeS, r.afterS, r.date, r.note].map((x) => String(x).trim()).join('|');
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
    else records.push({ id: typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 40) : recordId(r), equipment: r.equipment.trim(), unit: r.unit.trim(), action: r.action.trim(), beforeS: r.beforeS, afterS: r.afterS, note: r.note.trim(), date: r.date, synthetic: r.synthetic === true });
  });
  return { records, errors };
}

// ---------- 설계 단계 권고 ----------
// 동작마다 과거 기록을 찾는다: 점수 = 0.75 × 동작 이름 유사도 + 0.25 × 유닛 이름 유사도 (동작 유사도 0.5 미만은 제외)
// 등급: 개선 필요 = 병목·병목 후보 유닛의 동작 + 과거 기록 있음 / 병목 후보(기록 없음) = 병목 유닛의 가장 긴 동작 / 참고 = 기록만 있음
// pipeline = false('한 번에 1개만')면 CT = 1개 처리 시간이므로, 병목 자원 대신 임계 경로 위 동작을 개선 대상으로 본다.
export function recommend(steps, records, { minAction = 0.5, top = 3, pipeline = true } = {}) {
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
      const act = nameSimilarity(sa, p.action);
      if (act < minAction) continue;
      const un = nameSimilarity(su, p.unit);
      matches.push({ r: p.r, act, un, score: 0.75 * act + 0.25 * un });
    }
    matches.sort((a, b) => b.score - a.score || a.r.afterS / a.r.beforeS - b.r.afterS / b.r.beforeS);
    matches.length = Math.min(matches.length, top);
    const hot = pipeline ? u.status !== 'ok' : onCritical.has(s.step);
    let level = null;
    if (hot && matches.length) level = 'need';
    else if (s.step === (pipeline ? an.bottleneckStep : longestCritical)) level = 'watch';
    else if (matches.length) level = 'info';
    if (!level) continue;
    const best = matches[0];
    const estS = best ? s.timeS * Math.min(1, best.r.afterS / best.r.beforeS) : null;
    items.push({ step: s.step, unit: resOf(s), action: s.action, timeS: s.timeS, unitLoad: u.load, unitStatus: u.status, level, matches, estS });
  }
  const order = { need: 0, watch: 1, info: 2 };
  items.sort((a, b) => order[a.level] - order[b.level] || b.unitLoad - a.unitLoad || b.timeS - a.timeS);
  // '개선 필요' 동작을 모두 과거 개선 비율만큼 줄였을 때의 예상 CT
  const ov = Object.create(null);
  for (const it of items) if (it.level === 'need' && it.estS) ov[it.step] = it.estS;
  const expected = Object.keys(ov).length ? analyzeSequence(steps, ov, { pipeline }) : null;
  return { analysis: an, items, expected };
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
    for (const m of it.matches) lines.push(`  · ${m.r.equipment} ${m.r.unit}/${m.r.action} ${fmt(m.r.beforeS)} → ${fmt(m.r.afterS)} s (${m.r.date}) 조치: ${m.r.note}`);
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

export const SAMPLE_RECORDS = [
  { id: 'K1', equipment: '소켓 검사기 A-1(합성)', unit: '정렬', action: 'Align', beforeS: 11, afterS: 6, date: '2026-08-12', synthetic: true, note: '카메라 2회 촬영 후 보정 → 이송 중 프리얼라인 + 1회 촬영으로 변경, 보정 반복 상한 3회 → 1회' },
  { id: 'K2', equipment: '소켓 검사기 A-1(합성)', unit: '이송 로봇', action: 'Put-down', beforeS: 4, afterS: 2.5, date: '2026-08-20', synthetic: true, note: 'Z축 고속→저속 전환 위치를 제품 상면 2 mm 위로 조정, 진공 해제 고정 대기 0.5 s → 진공 센서 확인 방식' },
  { id: 'K3', equipment: '소켓 검사기 A-2(합성)', unit: '전기 검사', action: 'CRES 검사', beforeS: 9, afterS: 6, date: '2026-09-03', synthetic: true, note: '측정 채널 확장으로 2구역 동시 측정, 접촉 안정화 대기 1.0 s → 0.4 s(접촉저항 안정 시간 측정값 근거)' },
  { id: 'K4', equipment: '소켓 검사기 A-2(합성)', unit: '비전', action: 'Vision', beforeS: 6, afterS: 4, date: '2026-09-15', synthetic: true, note: '조명 안정화 고정 대기 삭제, 노출 시간 최적화(밝기 판정 기준 재설정)' },
  { id: 'K5', equipment: '소켓 검사기 A-1(합성)', unit: '이송 로봇', action: 'Pick-up', beforeS: 3, afterS: 2, date: '2026-10-02', synthetic: true, note: '흡착 패드 위치 티칭 재보정, 진공 도달 확인 센서 응답 시간 단축' },
];
