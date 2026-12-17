// 화면 그리기. 계산은 pinmap.js · spc.js · capa.js · trace.js에 두고 여기서는 표시만 한다.
import { ballName, toView, parsePinCsv, summarize, classifyPattern, PATTERN_INFO, MAX_PINMAP_PINS } from './pinmap.js';
import { imrLimits, checkRules, limitOrderWarning } from './spc.js';
import { lineCapacity, scenario, validateStep, DEFAULT_STEPS, DEFAULT_HOURS, DEFAULT_DEMAND } from './capa.js';
import { SPEC, MODEL, LOT_DEFS, TRACE, MIX_BATCHES, MATERIAL_LOTS, RECIPES, NOW, generateLot, baselineSocketMax } from './data.js';
import { segmentsFromEvents, mixState, recipeTargets, inputCheck, traceSocketLot, batchForSocket, forwardTrace, commonality, inventory, hoursBetween } from './genealogy.js';
import { potLifeAt, settlingMmPerH, remixIntervalH, usableLifeH, evaluateBatch, fifoOrder, batchLoss, recommendedBatchKg, STATUS_INFO, DEFAULT_RULES, DEFAULT_SETTLE, DEFAULT_PLAN } from './potlife.js';
import { evaluate } from './trace.js';
import { withSimDefaults, validateSim, lossWaterfall } from './linesim.js';
import { parseDowntimeCsv, analyzeDowntime, autoKitPayback, SAMPLE_DT, DT_CATEGORIES } from './downtime.js';
import { OPTION_TYPES, MACHINE_COST, defaultOptions, validateOption } from './invest.js';
import { parseSequenceCsv, analyzeSequence, improvementEffect, resOf, validateRecord, parseKnowledge, recordId, MAX_RECORDS, SAMPLE_SEQ_C, SAMPLE_SEQ_D, designChecks, filterRecords, STEP_TYPES, recommend, buildPrompt, SAMPLE_SEQ_A, SAMPLE_SEQ_B, SAMPLE_RECORDS } from './sequence.js';
import { SHAPE_INFO, MODULE_PRESETS, DEFAULT_WARP, LIMITS, validateWarpInput, pinGrid, compareSockets, allowableWarpUm, minStrokeFor, gapMap, moduleIndex } from './warpage.js';

const KB_KEY = 'sts.kb.v1'; // state 초기화(loadKb)보다 먼저 선언해야 한다

// 라인 기본값: ⑧ 검사의 계획 정지는 비가동 분석 예시(소켓 검사기 D 작업 지침)에서 계산해 연결한다(설비 1대당 h/월).
// 월 수행 횟수를 시뮬레이션 횟수[회/월, 정수]로: 분기 1회(1/3 회/월)처럼 1 미만이어도 정지 시간이 있으면 최소 1회(월 평균 시간은 그대로).
const pmCount = (events, h) => (h > 0 ? Math.max(1, Math.round(events)) : 0);

function defaultLineSteps() {
  const steps = DEFAULT_STEPS.map((s) => withSimDefaults({ ...s }));
  try {
    const a = analyzeDowntime(parseDowntimeCsv(SAMPLE_DT).tasks, { planHours: DEFAULT_HOURS });
    const st = steps.find((x) => x.name === '⑧ 검사');
    if (st) { st.plannedH = Math.round(a.monthlyH * 10) / 10; st.plannedPerMonth = pmCount(a.eventsPerMonth, st.plannedH); }
  } catch { /* 예시가 깨져도 라인은 계획 정지 없이 동작 */ }
  return steps;
}
// 사이클타임을 바꿀 때 이상 사이클타임도 맞춘다: 같게 두었으면 같이 바꾸고, 새 CT보다 크면 CT로 낮춘다.
function setCt(step, v) {
  const same = Math.abs((step.idealCtMin ?? step.ctMin) - step.ctMin) < 1e-12;
  step.ctMin = v;
  if (same || !(step.idealCtMin <= v)) step.idealCtMin = v;
}
const $main = document.getElementById('main');
const $tip = document.getElementById('tip');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '–');
const int = (x) => Math.round(x).toLocaleString('ko-KR');
const pct = (x, d = 1) => `${(x * 100).toFixed(d)}%`;
const COLOR_MIN = 30; // mΩ, 색 범위
const COLOR_MAX = 70;

// ---------- 데이터 준비(합성) ----------
const lots = LOT_DEFS.map((def) => {
  const sockets = generateLot(def);
  const votes = {};
  for (const s of sockets) {
    s.pattern = classifyPattern(s.grid);
    votes[s.pattern.pattern] = (votes[s.pattern.pattern] || 0) + 1;
  }
  // LOT 대표 패턴: 패턴이 나온 소켓 중 가장 많은 것. 모두 정상이면 '뚜렷한 패턴 없음'.
  const found = Object.entries(votes).filter(([k]) => k !== 'none').sort((a, b) => b[1] - a[1]);
  const pattern = found.length ? found[0][0] : 'none';
  const patternCount = found.length ? found[0][1] : 0;
  const pass = sockets.filter((s) => s.max <= SPEC.usl).length;
  const worst = sockets.reduce((w, s, i) => (s.max > sockets[w].max ? i : w), 0);
  return { ...def, sockets, pattern, patternCount, worst, fpy: pass / sockets.length, maxCres: Math.max(...sockets.map((s) => s.max)) };
});
const baseline = imrLimits(baselineSocketMax());

const state = {
  tab: 'overview',
  lot: lots[0].id,
  socket: lots[0].worst,
  view: 'top',
  upload: null, // { name, grid, errors }
  steps: defaultLineSteps(),
  sim: { warmupHours: 72, reps: 5, marginWon: 20000 },
  simRes: null, // { key, res }
  sweepRes: null, // { key, rows }
  invOpts: null, // 개선안 목록
  invRes: null, // { key, res }
  simBusy: '', // 'line' | 'sweep' | 'invest'
  simErr: '',
  seqPipeline: true,
  scenRes: null, // 시나리오 A·B 시뮬레이션 { key, base, baseHalf, rows }
  wfStep: '', // 손실 폭포 단계(비우면 동적 병목)
  reflectCheck: null, // 라인 반영 차이 확인(2배 넘게 다르면 두 번 눌러야 반영)
  reflectStep: '⑧ 검사',
  hours: DEFAULT_HOURS,
  demand: DEFAULT_DEMAND,
  rules: { ...DEFAULT_RULES },
  settle: { ...DEFAULT_SETTLE },
  plan: { ...DEFAULT_PLAN },
  mixLot: null, // 역추적할 소켓 LOT (null = 첫 LOT)
  mixSn: null, // 소켓 순번 (null = LOT 전체)
  mixBatch: null, // 자세히 볼 배합 배치
  fwdLot: null, // 정방향 추적할 소재 로트 (null = 의심 로트)
  leadDays: { A: 14, B: 14, P: 21 },
  safetyDays: 7,
  warp: { ...DEFAULT_WARP },
  capaView: 'line', // line | seq
  equips: [
    { id: 'D', name: '소켓 검사기 D(세분화 예시 · 동시 동작)', aliases: ['소켓 검사기 D(세분화 예시 · 동작 44개 · 동시 동작)'], steps: parseSequenceCsv(SAMPLE_SEQ_D).steps, drawing: null },
    // aliases: 예전 버전의 예시 이름. 그 이름으로 저장된 개선 기록도 같은 설비로 본다(자기 기록을 권고 근거로 쓰지 않게).
    { id: 'A', name: '소켓 검사기 A(간단 예시 · 운영 중)', aliases: ['소켓 검사기 A(예시 · 운영 중)'], steps: parseSequenceCsv(SAMPLE_SEQ_A).steps, drawing: null },
    { id: 'B', name: '설계안 B(간단 예시 · 신규 설비)', aliases: ['설계안 B(예시 · 신규 설비)'], steps: parseSequenceCsv(SAMPLE_SEQ_B).steps, drawing: null },
    { id: 'C', name: '검사기 C(간단 예시 · 공유 로봇)', aliases: ['검사기 C(예시 · 공유 로봇·선후 관계)'], steps: parseSequenceCsv(SAMPLE_SEQ_C).steps, drawing: null },
  ],
  equipSel: 'D',
  audit: { owner: '', actionDate: '', vendor: '', workHours: '' }, // 개선 기록 저장 시 이력
  kbFilter: { q: '', from: '', to: '' },
  dtApplied: {}, // { [라인 단계]: { base, gain, result } } — 비가동 개선분 반영 기록
  dt: { csv: SAMPLE_DT, name: '소켓 검사기 D 작업 지침(합성 예시)', autoRemainPct: 20, lossWonPerHour: 1500000, kitInvestM: 80, lineStep: '⑧ 검사', msg: null, open: '' },
  seqEdits: Object.create(null), // { [설비 id]: { [step]: { afterS, note } } }
  kb: loadKb(),
  kbVersion: 0, // 기록이 바뀔 때마다 올려 권고 캐시를 비운다
  placeStep: '',
  seqMsg: null, // { ok, lines }
  drawView: 'auto', // auto | image
  warpView: 'comp', // comp | cres
};

function curLot() { return lots.find((l) => l.id === state.lot); }
function curLotWorst() { return curLot().worst; }

// ---------- 공통 ----------
function header(title, extra = '') {
  return `<header class="head"><h1>${title}</h1><span class="badge">합성 데이터 · DEMO</span>${extra}</header>`;
}

function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.nav').forEach((b) => (b.dataset.tab === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  render();
  $main.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

// ---------- 0. 개요 ----------
function traceResults(lotId) {
  const t = TRACE[lotId];
  return t ? t.rows.map((r) => ({ ...r, res: evaluate(r) })) : [];
}

function renderOverview() {
  const allSockets = lots.flatMap((l) => l.sockets);
  const pins = allSockets.flatMap((s) => s.grid.flat());
  const meanCres = pins.reduce((a, b) => a + b, 0) / pins.length;
  const overUslSockets = allSockets.filter((s) => s.max > SPEC.usl).length;
  const overIntPins = pins.filter((v) => v > SPEC.internal).length;
  const fpy = allSockets.filter((s) => s.max <= SPEC.usl).length / allSockets.length;
  let cap;
  try { cap = lineCapacity(state.steps, state.hours, state.demand); } catch { cap = null; }
  const bn = cap ? cap.rows.find((r) => r.name === cap.bottleneck) : null;
  const rework = state.steps.find((s) => s.name.startsWith('⑦'));

  const tr = traceResults(lots[0].id);
  const stepDefs = [['①', '소재 입고'], ['②', '배합'], ['③', '시트·하우징'], ['④', '충진·금형'], ['⑤', '자기장 정렬'], ['⑥', '가열 경화'], ['⑦', '탈형·후가공'], ['⑧', '검사']];
  const steps = stepDefs.map(([no, name]) => {
    const fails = tr.filter((r) => r.step.startsWith(no) && !r.res.ok);
    const isBn = cap && cap.bottleneck.includes(no) && bn.load >= 0.95;
    if (isBn) return { no, name, state: '병목', detail: `부하율 ${pct(bn.load)}`, warn: true, tab: 'capa' };
    if (fails.length) return { no, name, state: '주의', detail: `${fails.map((f) => f.item.replace(/\(.*\)/, '')).join(', ')} 이탈 ${fails.length}건`, warn: true, tab: 'trace' };
    return { no, name, state: '정상', detail: '경보 0건', warn: false, tab: 'trace' };
  });

  $main.innerHTML = `
  ${header('공정 개요', `<span class="muted">LOT ${lots.length}개 · 소켓 ${allSockets.length}개 · 핀 ${int(pins.length)}개</span>`)}
  <section class="kpis" aria-label="핵심 지표">
    ${kpi('1차 합격률', pct(fpy), `합격 소켓 ÷ 검사 소켓 · 합격 = 최대 CRES ≤ USL ${f1(SPEC.usl)} mΩ`, fpy < 0.95)}
    ${kpi('CRES 평균', `${f1(meanCres)} mΩ`, '전체 핀 평균 · 4단자 · 25 ℃')}
    ${kpi('USL 초과 소켓', `${overUslSockets}개`, `USL ${f1(SPEC.usl)} mΩ 초과 핀이 1개 이상`, overUslSockets > 0)}
    ${kpi('내부 기준 초과 핀', `${int(overIntPins)}개`, `${pct(overIntPins / pins.length, 2)} · 기준 ${f1(SPEC.internal)} mΩ`, overIntPins > 0)}
    ${kpi('⑦ 재작업률', pct(rework.reworkRate), '재작업 수 ÷ 투입 수 (C 화면 입력값)')}
    ${cap ? kpi('병목 부하율', pct(bn.load), `${esc(cap.bottleneck)} · 월 수요 ÷ 월 처리능력`, bn.load >= 0.95) : kpi('병목 부하율', '입력 오류', 'C 화면의 입력값을 확인하세요', true)}
  </section>
  <section class="card" aria-label="공정 8단계 상태">
    <div class="head"><h2>공정 8단계 상태</h2><span class="muted">기준 LOT ${esc(lots[0].id)} · 정상 = 경보 0건 · 주의 = 실측 이탈 1건 이상 · 병목 = 부하율 95% 이상 · 누르면 상세 화면으로 이동</span></div>
    <div class="steps">${steps.map((s) => `
      <button type="button" class="step ${s.warn ? 'warn' : ''}" data-go="${s.tab}">
        <span class="muted">${s.no}</span><strong>${s.name}</strong>
        <span class="s ${s.warn ? 'bad' : 'ok'}">${s.state}</span><span class="muted">${esc(s.detail)}</span>
      </button>`).join('')}</div>
  </section>
  <section class="card" aria-label="LOT 목록">
    <div class="head"><h2>LOT 목록</h2><span class="muted">LOT을 누르면 핀 맵으로 이동</span></div>
    <div class="scroll"><table>
      <thead><tr><th>LOT</th><th>제품</th><th>1차 합격률 [%]</th><th>최대 CRES [mΩ]</th><th>대표 패턴 (나타난 소켓 수)</th><th>판정</th></tr></thead>
      <tbody>${lots.map((l) => {
        const verdict = l.fpy >= 0.95 ? ['합격', 'ok'] : ['원인 분석 필요', 'bad'];
        return `<tr><td><button type="button" class="btn ghost mono" data-lot="${esc(l.id)}">${esc(l.id)}</button></td><td>${esc(l.product)}</td><td>${pct(l.fpy)}</td><td>${f1(l.maxCres)}</td><td>${PATTERN_INFO[l.pattern].label}${l.patternCount ? ` (${l.patternCount}개)` : ''}</td><td class="${verdict[1]}">${verdict[0]}</td></tr>`;
      }).join('')}</tbody>
    </table></div>
  </section>`;
  // 단계 상태는 기준 LOT(lots[0])로 계산하므로, 상세 화면도 그 LOT으로 연다.
  $main.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => {
    state.lot = lots[0].id;
    state.socket = lots[0].worst;
    state.upload = null;
    setTab(b.dataset.go);
  }));
  $main.querySelectorAll('[data-lot]').forEach((b) => b.addEventListener('click', () => { state.lot = b.dataset.lot; state.socket = curLotWorst(); state.upload = null; setTab('pinmap'); }));
}

function kpi(label, value, sub, warn = false) {
  return `<div class="kpi"><span class="muted">${label}</span><span class="v ${warn ? 'bad' : ''}">${value}</span><span class="muted">${sub}</span></div>`;
}

// ---------- A. 핀 맵 ----------
function colorOf(v) {
  const stops = [[37, 99, 235], [191, 219, 254], [254, 202, 202], [220, 38, 38]];
  const t = Math.max(0, Math.min(0.9999, (v - COLOR_MIN) / (COLOR_MAX - COLOR_MIN))) * 3;
  const i = Math.floor(t);
  const f = t - i;
  const a = stops[i];
  const b = stops[i + 1];
  return `rgb(${a.map((x, k) => Math.round(x + (b[k] - x) * f)).join(',')})`;
}

function renderPinmap() {
  const lot = curLot();
  const sock = lot.sockets[state.socket];
  const source = state.upload ? state.upload.grid : sock.grid;
  const title = state.upload ? (state.upload.fromWarp ? esc(state.upload.name) : `업로드 파일 ${esc(state.upload.name)}`) : `소켓 S/N ${esc(sock.sn)}`;
  const cond = state.upload?.fromWarp ? state.upload.cond : '4단자 측정 · 스트로크 0.30 mm · 25 ℃(합성 조건)';
  const stat = summarize(source, SPEC);
  const pat = state.upload ? classifyPattern(source) : sock.pattern;
  const info = PATTERN_INFO[pat.pattern];
  const R = source.length;
  const C = source[0].length;
  const top = state.view === 'top';
  const corner = (r, c) => ballName(r, c);
  const lt = top ? corner(0, 0) : corner(0, C - 1);
  const rt = top ? corner(0, C - 1) : corner(0, 0);
  const lb = top ? corner(R - 1, 0) : corner(R - 1, C - 1);
  const rb = top ? corner(R - 1, C - 1) : corner(R - 1, 0);

  const maxes = lot.sockets.map((s) => s.max);
  const flags = checkRules(maxes, baseline);
  const order = limitOrderWarning(baseline, SPEC);

  $main.innerHTML = `
  ${header('핀 맵 분석', `<div class="controls">
      <label class="f">LOT <select id="lotSel">${lots.map((l) => `<option value="${esc(l.id)}" ${l.id === lot.id ? 'selected' : ''}>${esc(l.id)} · ${esc(l.product)}</option>`).join('')}</select></label>
      <label class="f">소켓 <select id="sockSel" ${state.upload ? 'disabled' : ''}>${lot.sockets.map((s, i) => `<option value="${i}" ${i === state.socket ? 'selected' : ''}>S/N ${esc(s.sn)} · 최대 ${f1(s.max)} mΩ</option>`).join('')}</select></label>
      <label class="btn" for="csv">CSV 불러오기</label><input id="csv" type="file" accept=".csv,text/csv" hidden>
      ${state.upload ? '<button type="button" class="btn ghost" id="clearUp">합성 데이터로 돌아가기</button>' : '<a class="btn ghost" href="sample/pinmap_sample.csv" download>예시 CSV</a>'}
    </div>`)}
  ${state.upload && state.upload.errors.length ? `<ul class="errors">${state.upload.errors.slice(0, 8).map((e) => `<li>${esc(e)}</li>`).join('')}${state.upload.errors.length > 8 ? `<li>외 ${state.upload.errors.length - 8}건</li>` : ''}</ul>` : ''}
  <div class="row">
    <section class="card" aria-label="핀별 CRES 맵" style="flex:1 1 520px">
      <div class="head"><h2>핀별 CRES 맵 · ${title}</h2><span class="muted">${R} × ${C} = ${int(R * C)}핀 · ${esc(cond)}</span></div>
      <div class="head">
        <div class="seg" role="group" aria-label="보기 방향">
          <button type="button" data-view="top" aria-pressed="${top}">윗면 보기 (DUT 쪽)</button>
          <button type="button" data-view="bottom" aria-pressed="${!top}">아랫면 보기 (로드보드 쪽)</button>
        </div>
        <span class="muted">${top ? '소켓 윗면을 내려다본 방향 · A1 = 왼쪽 위' : '아랫면에서 본 방향 · 좌우 반전, A1 = 오른쪽 위'} · 행 A→${esc(corner(R - 1, 0).replace(/\d+$/, ''))} (I·O·Q·S·X·Z 제외), 열 1→${C}</span>
      </div>
      <div class="map-wrap">
        <div class="corners"><span>${top ? '▲ ' : ''}${lt}</span><span>${rt}${top ? '' : ' ▲'}</span></div>
        <canvas class="map" id="map" role="img" aria-label="핀별 CRES 맵, ${info.label}, ${top ? '윗면' : '아랫면'} 보기"></canvas>
        <div class="corners"><span>${lb}</span><span>${rb}</span></div>
      </div>
      <div class="legend"><span>${COLOR_MIN} mΩ</span><span class="ramp"></span><span>${COLOR_MAX} mΩ 이상</span>
        <span><span class="swatch"></span> 굵은 테두리 = USL ${f1(SPEC.usl)} mΩ 초과 핀 (${stat.overUsl}핀)</span></div>
    </section>
    <section style="flex:1 1 320px;display:flex;flex-direction:column;gap:16px">
      <div class="card">
        <span class="muted">자동 패턴 판정</span>
        <div class="head"><strong style="font-size:22px">${info.label}</strong>${pat.score ? `<span class="muted">점수 ${pat.score.toFixed(2)} (0~1)</span>` : ''}</div>
        <p style="margin:0;font-size:13px;line-height:1.6">${info.why}${pat.pattern === 'edge' ? ` 바깥 줄 핀의 CRES 중앙값이 안쪽보다 ${f1(pat.edgeGapPct)}% 높습니다.` : ''}${pat.pattern === 'cluster' ? ` 가장 큰 덩어리는 ${pat.clusterSize}핀입니다.` : ''}</p>
      </div>
      ${info.causes.length ? `<div class="card"><h2>원인 후보 (순위)</h2>${info.causes.map((c, i) => `
        <div class="cause"><span class="rank">${i + 1}</span><div><strong style="font-size:14px">${c.name}</strong><div class="muted">${c.where}</div><div class="muted" style="color:var(--blue)">먼저 볼 데이터: ${c.data}</div></div></div>`).join('')}
        <div class="controls" style="margin-left:0"><button type="button" class="btn ghost" data-go="trace">이 LOT의 공정 조건 보기 →</button>${state.upload ? '' : '<button type="button" class="btn ghost" id="goMix">이 소켓의 배합 이력 →</button>'}</div></div>` : ''}
    </section>
  </div>
  <section class="card" aria-label="CRES 분포">
    <div class="head"><h2>핀별 CRES 분포 [mΩ] · 규격 기준선</h2><span class="muted">${int(stat.n)}핀 · 평균 ${f1(stat.mean)} · 표준편차 ${f1(stat.sd)} · 최대 ${f1(stat.max)} mΩ · 내부 기준 초과 ${stat.overInternal}핀 · USL 초과 ${stat.overUsl}핀</span></div>
    <div class="scroll"><div style="min-width:640px">${histogram(source)}</div></div>
    <p class="muted" style="margin:0">한 소켓의 핀 분포는 위치 영향이 섞여 정규분포가 아니므로, 여기에는 규격선(내부 기준 ${f1(SPEC.internal)} · USL ${f1(SPEC.usl)} mΩ)만 긋습니다. 관리한계(UCL)는 아래 관리도에 표시합니다.</p>
  </section>
  <section class="card" aria-label="소켓별 최대 CRES 관리도">
    <div class="head"><h2>I 관리도 · 소켓별 최대 CRES [mΩ] · LOT ${esc(lot.id)} (${lot.sockets.length}개)</h2>
      <span class="muted">CL ${f1(baseline.cl)} · UCL ${f1(baseline.ucl)} · LCL ${f1(baseline.lcl)} mΩ — 안정 구간 소켓 ${baseline.n}개로 계산 (UCL = CL + 2.66 × MR̄, MR̄ ${baseline.mrBar.toFixed(2)} mΩ)</span></div>
    ${order ? `<p class="errors" style="list-style:none;padding-left:14px">${esc(order)}</p>` : ''}
    <div class="scroll"><div style="min-width:640px">${iChart(maxes, flags, lot.sockets)}</div></div>
    <p class="muted" style="margin:0">빨간 점 = 관리한계 이탈 또는 6점 연속 상승·하강. 규격 안이어도 관리한계를 벗어나면 원인 조사 대상입니다. 이탈 소켓 ${flags.filter((f) => f.length).length}개 / ${maxes.length}개.</p>
  </section>`;

  drawMap(source);
  $main.querySelector('#lotSel').addEventListener('change', (e) => { state.lot = e.target.value; state.socket = curLotWorst(); state.upload = null; render(); });
  $main.querySelector('#sockSel').addEventListener('change', (e) => { state.socket = Number(e.target.value); render(); });
  $main.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => { state.view = b.dataset.view; render(); }));
  $main.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.go)));
  $main.querySelector('#csv').addEventListener('change', onCsv);
  $main.querySelector('#goMix')?.addEventListener('click', () => { state.mixLot = lot.id; state.mixSn = state.socket; state.mixBatch = null; setTab('mix'); });
  $main.querySelector('#clearUp')?.addEventListener('click', () => { state.upload = null; render(); });
  $main.querySelectorAll('[data-sock]').forEach((el) => el.addEventListener('click', () => { state.socket = Number(el.dataset.sock); state.upload = null; render(); }));
}

function onCsv(e) {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { alertBox('파일이 5 MB를 넘습니다.'); return; }
  const reader = new FileReader();
  reader.onload = () => {
    const res = parsePinCsv(reader.result);
    if (!res.grid) { alertBox(res.errors.join(' ')); return; }
    if (res.grid.length < 2 || res.grid[0].length < 2) { alertBox('2×2 이상의 핀 맵이 필요합니다.'); return; }
    state.upload = { name: file.name, grid: res.grid, errors: res.errors };
    render();
  };
  reader.onerror = () => alertBox('파일을 읽지 못했습니다.');
  reader.readAsText(file);
}

function alertBox(msg) {
  const box = document.createElement('ul');
  box.className = 'errors';
  box.setAttribute('role', 'alert');
  const li = document.createElement('li');
  li.textContent = msg;
  box.append(li);
  $main.querySelector('.head')?.after(box);
}

function drawMap(grid) {
  const cv = document.getElementById('map');
  const R = grid.length;
  const C = grid[0].length;
  const shown = toView(grid, state.view);
  const cssW = Math.min(600, cv.parentElement.clientWidth || 600);
  const cell = cssW / C;
  const cssH = cell * R;
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(cssW * dpr);
  cv.height = Math.round(cssH * dpr);
  cv.style.aspectRatio = `${C} / ${R}`;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  const gap = cell > 6 ? 1 : 0;
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    const v = shown[r][c];
    const x = c * cell;
    const y = r * cell;
    if (v === null) { g.fillStyle = '#e2e8f0'; g.fillRect(x + gap, y + gap, cell - 2 * gap, cell - 2 * gap); continue; }
    g.fillStyle = colorOf(v);
    g.fillRect(x + gap, y + gap, cell - 2 * gap, cell - 2 * gap);
    if (v > SPEC.usl) { g.strokeStyle = '#450a0a'; g.lineWidth = Math.max(1, cell * 0.14); g.strokeRect(x + gap + g.lineWidth / 2, y + gap + g.lineWidth / 2, cell - 2 * gap - g.lineWidth, cell - 2 * gap - g.lineWidth); }
  }
  // A1 표시: 윗면 보기에서는 왼쪽 위, 아랫면 보기에서는 오른쪽 위
  const ax = state.view === 'top' ? 0 : cssW;
  g.fillStyle = '#0f172a';
  g.beginPath();
  g.moveTo(ax, 0);
  g.lineTo(ax + (state.view === 'top' ? 1 : -1) * Math.max(8, cell * 1.2), 0);
  g.lineTo(ax, Math.max(8, cell * 1.2));
  g.fill();

  const hover = (ev) => {
    const rect = cv.getBoundingClientRect();
    const c = Math.floor((ev.clientX - rect.left) / (rect.width / C));
    const r = Math.floor((ev.clientY - rect.top) / (rect.height / R));
    if (r < 0 || c < 0 || r >= R || c >= C) { $tip.hidden = true; return; }
    const origC = state.view === 'top' ? c : C - 1 - c;
    const v = grid[r][origC];
    $tip.textContent = `${ballName(r, origC)} · ${v === null ? '측정값 없음' : `${f1(v)} mΩ`}${v !== null && v > SPEC.usl ? ' (USL 초과)' : v !== null && v > SPEC.internal ? ' (내부 기준 초과)' : ''}`;
    $tip.hidden = false;
    $tip.style.left = `${Math.min(ev.clientX + 12, window.innerWidth - 220)}px`;
    $tip.style.top = `${ev.clientY + 12}px`;
  };
  cv.addEventListener('pointermove', hover);
  cv.addEventListener('pointerdown', hover);
  cv.addEventListener('pointerleave', () => { $tip.hidden = true; });
}

function histogram(grid) {
  const v = grid.flat().filter((x) => x !== null);
  const lo = Math.min(COLOR_MIN, Math.floor(Math.min(...v)));
  const hi = Math.max(COLOR_MAX, Math.ceil(Math.max(...v)));
  const nb = 40;
  const w = (hi - lo) / nb;
  const counts = new Array(nb).fill(0);
  for (const x of v) counts[Math.min(nb - 1, Math.floor((x - lo) / w))]++;
  const peak = Math.max(...counts);
  const W = 900;
  const H = 214;
  const L = 44;
  const B = 170;
  const X = (x) => L + ((x - lo) / (hi - lo)) * (W - L - 10);
  const bars = counts.map((n, i) => {
    const from = lo + i * w;
    const h = (n / peak) * 140;
    const fill = from >= SPEC.usl ? '#dc2626' : from + w > SPEC.internal ? '#f59e0b' : '#93c5fd';
    return `<rect x="${X(from) + 1}" y="${B - h}" width="${Math.max(1, X(from + w) - X(from) - 2)}" height="${h}" fill="${fill}"><title>${f1(from)}~${f1(from + w)} mΩ: ${n}핀</title></rect>`;
  }).join('');
  // 눈금 간격은 범위에 맞춰 1·2·5×10ⁿ 중에서 골라 눈금 수를 10개 안팎으로 묶는다.
  const raw = (hi - lo) / 8;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((k) => k >= raw);
  const ticks = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi && ticks.length < 20; t += step) ticks.push(`<text x="${X(t)}" y="${B + 18}" font-size="12" text-anchor="middle" fill="#475569">${t}</text>`);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="핀별 CRES 히스토그램과 규격선" style="width:100%;height:auto">
    <line x1="${L}" x2="${W - 10}" y1="${B}" y2="${B}" stroke="#cbd5e1"/>${bars}${ticks.join('')}
    <text x="${L - 6}" y="${B - 140}" font-size="11" text-anchor="end" fill="#475569">${peak}핀</text>
    <line x1="${X(SPEC.internal)}" x2="${X(SPEC.internal)}" y1="14" y2="${B}" stroke="#b45309" stroke-width="2" stroke-dasharray="6 4"/>
    <text x="${X(SPEC.internal) - 6}" y="26" font-size="12" font-weight="600" text-anchor="end" fill="#b45309">내부 기준 ${f1(SPEC.internal)}</text>
    <line x1="${X(SPEC.usl)}" x2="${X(SPEC.usl)}" y1="14" y2="${B}" stroke="#dc2626" stroke-width="2"/>
    <text x="${X(SPEC.usl) + 6}" y="26" font-size="12" font-weight="600" fill="#b91c1c">USL ${f1(SPEC.usl)} (고객 규격)</text>
    <text x="${(L + W) / 2}" y="${H - 4}" font-size="12" text-anchor="middle" fill="#475569">CRES [mΩ]</text>
  </svg>`;
}

function iChart(series, flags, sockets) {
  const W = 900;
  const H = 250;
  const L = 44;
  const R = 110;
  const lo = Math.min(baseline.lcl, ...series) - 2;
  const hi = Math.max(SPEC.usl, ...series) + 2;
  const Y = (v) => 16 + (1 - (v - lo) / (hi - lo)) * 196;
  const X = (i) => L + (i / Math.max(1, series.length - 1)) * (W - L - R);
  const defs = [
    { v: SPEC.usl, color: '#b91c1c', dash: '', label: `USL ${f1(SPEC.usl)}` },
    { v: SPEC.internal, color: '#b45309', dash: '6 4', label: `내부 기준 ${f1(SPEC.internal)}` },
    { v: baseline.ucl, color: '#1d4ed8', dash: '3 3', label: `UCL ${f1(baseline.ucl)}` },
    { v: baseline.cl, color: '#64748b', dash: '', label: `CL ${f1(baseline.cl)}` },
    { v: baseline.lcl, color: '#1d4ed8', dash: '3 3', label: `LCL ${f1(baseline.lcl)}` },
  ].sort((a, b) => b.v - a.v);
  // 선이 가까우면 라벨만 아래로 밀어 겹치지 않게 한다(선 위치는 그대로).
  let lastY = -Infinity;
  const lines = defs.map((d) => {
    const y = Y(d.v);
    const ly = Math.max(y + 4, lastY + 15);
    lastY = ly;
    return `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="${d.color}" stroke-width="1.5" ${d.dash ? `stroke-dasharray="${d.dash}"` : ''}/><text x="${W - R + 6}" y="${ly}" font-size="12" fill="${d.color}">${d.label}</text>`;
  }).join('');
  const poly = series.map((v, i) => `${X(i)},${Y(v)}`).join(' ');
  const dots = series.map((v, i) => {
    const out = flags[i].length > 0;
    return `<circle cx="${X(i)}" cy="${Y(v)}" r="${out ? 5 : 3.5}" fill="${out ? '#dc2626' : '#334155'}" data-sock="${i}" style="cursor:pointer"><title>S/N ${sockets[i].sn} · ${f1(v)} mΩ${out ? ` · ${flags[i].join(', ')}` : ''}</title></circle>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="소켓별 최대 CRES 관리도" style="width:100%;height:auto">${lines}
    <polyline points="${poly}" fill="none" stroke="#64748b" stroke-width="1.5"/>${dots}
    <text x="${L}" y="${H - 6}" font-size="12" fill="#475569">S/N ${sockets[0].sn}</text>
    <text x="${W - R}" y="${H - 6}" font-size="12" text-anchor="end" fill="#475569">S/N ${sockets.at(-1).sn}</text></svg>`;
}

// ---------- B. LOT 추적 ----------
function renderTrace() {
  const lot = curLot();
  const t = TRACE[lot.id];
  const pick = `<div class="controls"><label class="f">LOT <select id="lotSel">${lots.map((l) => `<option value="${esc(l.id)}" ${l.id === lot.id ? 'selected' : ''}>${esc(l.id)}</option>`).join('')}</select></label></div>`;
  if (!t) {
    $main.innerHTML = `${header(`LOT 추적 · ${esc(lot.id)}`, pick)}<section class="card"><p style="margin:0">이 LOT에는 합성 공정 이력이 없습니다. 데모 이력은 ${esc(lots[0].id)}에만 넣어 두었습니다.</p></section>`;
  } else {
    const rows = traceResults(lot.id);
    const fails = rows.filter((r) => !r.res.ok);
    const heat = rows.find((r) => r.rule.type === 'range');
    $main.innerHTML = `
    ${header(`LOT 추적 · ${esc(lot.id)}`, `<span class="muted">${esc(lot.product)} · 소켓 ${lot.sockets.length}개 · 1차 합격률 ${pct(lot.fpy)}</span>${pick}`)}
    <section class="card" aria-label="이력 연결"><h2>이력 연결 · 소재 로트에서 소켓 LOT까지</h2>
      <div class="chain">${t.chain.map((c, i) => `${i ? '<span aria-hidden="true" style="color:#94a3b8">→</span>' : ''}<div class="node ${c.warn ? 'warn' : ''} ${i === t.chain.length - 1 ? 'last' : ''}"><span class="muted">${c.kind}</span><strong class="mono">${c.id}</strong><span class="muted">${c.note}</span></div>`).join('')}</div>
    </section>
    <section class="card" aria-label="단계별 조건">
      <div class="head"><h2>단계별 조건 · 설정값과 실측값</h2><span class="muted">허용폭은 가정값 · 이탈 ${fails.length}건 / ${rows.length}건</span></div>
      <div class="scroll"><table>
        <thead><tr><th>단계</th><th>시각</th><th>관리 항목</th><th>단위</th><th>기준</th><th>실측</th><th>판정</th></tr></thead>
        <tbody>${rows.map((r) => `<tr class="${r.res.ok ? '' : 'warn'}"><td><strong>${r.step}</strong></td><td class="mono">${r.time}</td><td>${r.item}</td><td>${r.unit}</td><td>${r.res.criterion}</td><td><strong>${r.res.shown}</strong></td><td class="${r.res.ok ? 'ok' : 'bad'}">${r.res.ok ? '정상' : '실측 이탈'}</td></tr>`).join('')}</tbody>
      </table></div>
    </section>
    <div class="row">
      <section class="card"><h2>⑥ 히터판 9점 온도 [℃]</h2>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;max-width:300px">${heat.actual.map((v) => `<div style="padding:12px 0;text-align:center;border-radius:8px;font-weight:600;background:${v < heat.target - 1.5 ? '#ffedd5' : '#eff6ff'};color:${v < heat.target - 1.5 ? '#c2410c' : '#1e3a8a'}">${v.toFixed(1)}</div>`).join('')}</div>
        <span class="muted">설정 ${heat.target} ℃ · 9점 평균 ${f1(heat.res.mean)} ℃ · 최대−최소 ${f1(heat.res.range)} ℃ · 주황 = 설정보다 1.5 ℃ 이상 낮은 점</span>
      </section>
      <section class="card"><h2>핀 맵과 함께 보기</h2>
        <p style="margin:0;font-size:13px;line-height:1.7">이 LOT의 대표 패턴은 <strong>${PATTERN_INFO[lot.pattern].label}</strong>입니다. 고객 쪽 휨 확인과 별개로, 실측 이탈 항목(${fails.map((f) => esc(f.item)).join(', ') || '없음'})도 원인 후보에 남겨 둡니다.</p>
        <button type="button" class="btn ghost" data-go="pinmap">핀 맵으로 →</button>
      </section>
    </div>`;
  }
  $main.querySelector('#lotSel').addEventListener('change', (e) => { state.lot = e.target.value; state.socket = curLotWorst(); state.upload = null; render(); });
  $main.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.go)));
}

// ---------- C. CAPA ----------
function renderCapa() {
  if (state.capaView === 'seq') { renderSeq(); return; }
  if (state.capaView === 'down') { renderDown(); return; }
  const errs = state.steps.flatMap(validateStep);
  if (!(state.hours > 0)) errs.push('월 가동 시간[h/월]은 0보다 커야 합니다.');
  if (!(state.demand >= 0)) errs.push('월 수요[개/월]는 0 이상이어야 합니다.');
  let body = '';
  if (errs.length) {
    body = `<ul class="errors" role="alert">${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`;
  } else {
    const res = lineCapacity(state.steps, state.hours, state.demand);
    const bnName = res.bottleneck;
    const bnStep = state.steps.find((s) => s.name === bnName);
    const sA = scenario(state.steps, state.hours, state.demand, bnName, { reworkRate: Math.max(0, bnStep.reworkRate - 0.028) });
    const sB = scenario(state.steps, state.hours, state.demand, bnName, { machines: bnStep.machines + 1 });
    const scen = scenarioSim();
    const dyn = (k) => {
      if (!scen) return '<span class="muted">시뮬레이션: 아래 \'시뮬레이션 실행\' 후 표시</span>';
      if (scen.busy) return '<span class="muted">시뮬레이션 계산 중…</span>';
      if (k === 0) return `<span class="muted">시뮬레이션 ${int(scen.base)} ± ${int(scen.baseHalf)} 개/월</span>`;
      const r = scen.rows[k - 1];
      return r ? `<span class="${r.simDelta.mean - r.simDelta.half > 0 ? 'ok' : 'muted'}">시뮬레이션 ${r.simDelta.mean >= 0 ? '+' : ''}${int(r.simDelta.mean)} ± ${int(r.simDelta.half)} 개/월</span>` : '<span class="muted">시뮬레이션 해당 없음</span>';
    };
    const card = (name, desc, r, delta, dp, k) => `<div><strong>${name}</strong><span class="muted">${desc}</span><span style="font-size:22px;font-weight:700">${int(r.capacity)} 개/월</span>${delta === null ? '<span class="muted">정적 계산 기준</span>' : `<span class="ok">정적 ${delta >= 0 ? '+' : ''}${int(delta)} 개/월 (${dp === null ? '기준 0 · 증감률 계산 불가' : `${dp.toFixed(1)}%`})</span>`}${dyn(k)}<span class="muted">정적 병목: ${esc(r.bottleneck)}</span></div>`;
    body = `
    <section class="card" aria-label="결과">
      <div class="head"><h2>단계별 부하율</h2><span class="muted">부하율[%] = 월 수요[개/월] ÷ 월 처리능력[개/월] · 95% 이상 주황</span></div>
      <div class="scroll"><table><thead><tr><th>단계</th><th>월 처리능력 [개/월]</th><th style="min-width:260px">부하율 [%]</th></tr></thead><tbody>
      ${res.rows.map((r) => { const hot = r.load >= 0.95; return `<tr class="${hot ? 'warn' : ''}"><td><strong>${esc(r.name)}</strong></td><td>${int(r.capacity)}</td><td><div style="display:flex;align-items:center;gap:8px"><div class="bar"><div style="width:${Math.min(100, r.load * 100)}%;background:${hot ? '#c2410c' : '#1d4ed8'}"></div></div><span class="${hot ? 'bad' : ''}" style="flex:0 0 60px">${pct(r.load)}</span></div></td></tr>`; }).join('')}
      </tbody></table></div>
      <div style="font-size:13px">현재 병목: <strong class="bad">${esc(bnName)}</strong> · 라인 월 CAPA ${int(res.capacity)} 개/월 (가장 작은 단계 처리능력) · 수요 대비 부족 ${int(res.shortfall)} 개/월</div>
    </section>
    <section class="card" aria-label="시나리오 비교"><h2>시나리오 비교 · 병목 단계 한 곳만 바꿀 때</h2>
      <div class="scen">
        ${card('기준', '현재 입력값', res, null, 0, 0)}
        ${card(`A. 재작업률 ${pct(bnStep.reworkRate)} → ${pct(Math.max(0, bnStep.reworkRate - 0.028))}`, '원인 분석으로 재작업을 2.8%p 줄인 경우', sA.next, sA.delta, sA.deltaPct, 1)}
        ${card(`B. 설비 ${bnStep.machines}대 → ${bnStep.machines + 1}대`, '병목 단계에 설비 1대 추가', sB.next, sB.delta, sB.deltaPct, 2)}
      </div>
      <p class="muted" style="margin:0">설비를 늘려 병목이 다른 단계로 넘어가면, 그 단계의 부하율이 다음 투자 판단 기준이 됩니다. 시뮬레이션 값은 기준안과 같은 난수열로 비교한 증가분(95% 신뢰구간)입니다.</p>
    </section>
    ${simSection(res)}`;
  }
  $main.innerHTML = `
  ${header('CAPA 시뮬레이터 · what-if', capaSeg())}
  ${conclusionBar()}
  <section class="card" aria-label="입력">
    <div class="head"><h2>입력값</h2><span class="muted">모든 값은 사용자가 넣는 가정값입니다. 실제 라인 값이 아닙니다.</span></div>
    <p class="muted mono" style="margin:0">월 처리능력[개/월] = 설비 대수[대] × 월 가동 시간[h/월] × 60[min/h] × 가동률[%] ÷ ( 사이클타임[min/개·대] × (1 + 재작업률[%]) )</p>
    <div class="head">
      <label class="f">월 가동 시간 [h/월] <input type="number" id="hours" class="cap-in" min="1" step="1" value="${state.hours}"></label>
      <label class="f">월 수요 [개/월] <input type="number" id="demand" class="cap-in" min="0" step="100" value="${state.demand}"></label>
      <button type="button" class="btn ghost" id="reset">기본값으로</button>
    </div>
    <div class="scroll"><table><thead><tr><th>단계</th><th>사이클타임 [min/개·대]</th><th>설비 대수 [대]</th><th>가동률 [%]</th><th>재작업률 [%]</th></tr></thead><tbody>
    ${state.steps.map((s, i) => `<tr><td><strong>${esc(s.name)}</strong></td>
      <td><input type="number" class="cap-in" data-i="${i}" data-k="ctMin" min="0.0001" step="any" value="${+s.ctMin.toFixed(4)}" aria-label="${esc(s.name)} 사이클타임 [min/개·대]"></td>
      <td><input type="number" class="cap-in" data-i="${i}" data-k="machines" min="0" step="1" value="${s.machines}" aria-label="${esc(s.name)} 설비 대수 [대]"></td>
      <td><input type="number" class="cap-in" data-i="${i}" data-k="availability" min="1" max="100" step="0.5" value="${+(s.availability * 100).toFixed(2)}" aria-label="${esc(s.name)} 가동률 [%]"></td>
      <td><input type="number" class="cap-in" data-i="${i}" data-k="reworkRate" min="0" max="99" step="0.1" value="${+(s.reworkRate * 100).toFixed(2)}" aria-label="${esc(s.name)} 재작업률 [%]"></td></tr>`).join('')}
    </tbody></table></div>
    <span class="muted">가동률 = 실가동 시간 ÷ 계획 가동 시간 · 재작업률 = 재작업 수 ÷ 투입 수 · 입력을 바꾸면 바로 다시 계산합니다.</span>
  </section>
  ${body}`;
  $main.querySelectorAll('input[data-k]').forEach((el) => el.addEventListener('change', () => {
    const s = state.steps[Number(el.dataset.i)];
    const v = Number(el.value);
    const k = el.dataset.k;
    if (k === 'ctMin') setCt(s, v);
    else s[k] = k === 'availability' || k === 'reworkRate' ? v / 100 : v;
    render();
  }));
  bindSim();
  $main.querySelector('#hours').addEventListener('change', (e) => { state.hours = Number(e.target.value); render(); });
  $main.querySelector('#demand').addEventListener('change', (e) => { state.demand = Number(e.target.value); render(); });
  $main.querySelector('#reset').addEventListener('click', () => { state.steps = defaultLineSteps(); state.dtApplied = {}; state.hours = DEFAULT_HOURS; state.demand = DEFAULT_DEMAND; render(); });
  bindCapaSeg();
}

// ---------- C-①+. 라인 동적 시뮬레이션 · 투자 비교 ----------
let worker = null;
let jobId = 0;
const pending = new Map();
function runJob(kind, args) {
  if (!worker && typeof Worker !== 'undefined') {
    try {
      worker = new Worker(new URL('./simworker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => { const p = pending.get(e.data.id); if (!p) return; pending.delete(e.data.id); if (e.data.ok) p.resolve(e.data.result); else p.reject(new Error(e.data.error)); };
      worker.onerror = (e) => { for (const p of pending.values()) p.reject(new Error(e.message || 'Worker 오류')); pending.clear(); worker = null; };
    } catch { worker = null; }
  }
  if (!worker) {
    // Worker를 못 쓰는 환경: 같은 계산을 화면 스레드에서 실행
    return Promise.all([import('./linesim.js'), import('./invest.js')]).then(([L, I]) => ({ line: L.simulateLine, sweep: L.bufferSweep, invest: I.evaluateOptions })[kind](...args));
  }
  return new Promise((resolve, reject) => { const id = ++jobId; pending.set(id, { resolve, reject }); worker.postMessage({ id, kind, args }); });
}
const simKey = () => JSON.stringify([state.steps, state.hours, state.sim.warmupHours, state.sim.reps]);
const SIM_COLS = [['cv', 'CT 변동계수 CV [-]', 0.05], ['mttrMin', 'MTTR [min]', 5], ['plannedH', '계획 정지 [h/월·대]', 1], ['plannedPerMonth', '계획 정지 횟수 [회/월]', 1], ['idealCtMin', '이상 CT [min/개·대]', 0.1], ['buffer', '앞 버퍼 [개]', 1], ['batch', '배치 크기 [개]', 1]];
const STACK = [['busy', '가공', '#1d4ed8'], ['down', '고장', '#c2410c'], ['blocked', '배출 대기(뒤 공정 꽉 참)', '#a78bfa'], ['starved', '자재 대기(앞 공정 지연)', '#cbd5e1']];

function lineChart(rows, demand) {
  const W = 640, H = 240, L = 64, R = 64, T = 28, B = 40;
  const xs = rows.map((_, i) => L + (i * (W - L - R)) / Math.max(1, rows.length - 1));
  const thMax = Math.max(demand, ...rows.map((r) => r.throughput.mean + r.throughput.half)) * 1.05;
  const thMin = Math.min(...rows.map((r) => r.throughput.mean - r.throughput.half)) * 0.95;
  const ltMax = Math.max(...rows.map((r) => r.avgLeadH)) * 1.15;
  const y1 = (v) => T + (1 - (v - thMin) / (thMax - thMin)) * (H - T - B);
  const y2 = (v) => T + (1 - v / ltMax) * (H - T - B);
  const path = (f) => rows.map((r, i) => `${i ? 'L' : 'M'}${xs[i].toFixed(1)},${f(r).toFixed(1)}`).join('');
  const dy = y1(demand);
  const ticks = Array.from({ length: 5 }, (_, k) => thMin + ((thMax - thMin) * k) / 4);
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:${W}px;height:auto" role="img" aria-label="버퍼 크기별 처리량과 리드타임">
    ${ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y1(v)}" y2="${y1(v)}" stroke="#e2e8f0"/><text x="${L - 8}" y="${y1(v) + 4}" text-anchor="end" font-size="11" fill="#1d4ed8">${int(v)}</text>`).join('')}
    ${[0.25, 0.5, 0.75, 1].map((f) => `<text x="${W - R + 8}" y="${y2(ltMax * f) + 4}" font-size="11" fill="#c2410c">${f1(ltMax * f)}</text>`).join('')}
    <line x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}" stroke="#94a3b8"/>
    ${demand >= thMin && demand <= thMax ? `<line x1="${L}" x2="${W - R}" y1="${dy}" y2="${dy}" stroke="#16a34a" stroke-dasharray="5 4"/><text x="${W - R - 4}" y="${dy - 5}" text-anchor="end" font-size="11" fill="#16a34a">수요 ${int(demand)} 개/월</text>` : ''}
    ${rows.map((r, i) => `<line x1="${xs[i]}" x2="${xs[i]}" y1="${y1(r.throughput.mean - r.throughput.half)}" y2="${y1(r.throughput.mean + r.throughput.half)}" stroke="#1d4ed8" stroke-width="2"/>`).join('')}
    <path d="${path((r) => y1(r.throughput.mean))}" fill="none" stroke="#1d4ed8" stroke-width="2.5"/>
    <path d="${path((r) => y2(r.avgLeadH))}" fill="none" stroke="#c2410c" stroke-width="2" stroke-dasharray="6 3"/>
    ${rows.map((r, i) => `<circle cx="${xs[i]}" cy="${y1(r.throughput.mean)}" r="4" fill="#1d4ed8"/><circle cx="${xs[i]}" cy="${y2(r.avgLeadH)}" r="3" fill="#c2410c"/><text x="${xs[i]}" y="${H - B + 16}" text-anchor="middle" font-size="11" fill="#475569">${r.buffer}</text>`).join('')}
    <text x="${(L + W - R) / 2}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#475569">모든 단계 앞 버퍼 [개] (배치 단계는 배치 크기 이상)</text>

    <text x="4" y="12" font-size="11" fill="#1d4ed8">처리량 [개/월]</text>
    <text x="${W - 4}" y="12" text-anchor="end" font-size="11" fill="#c2410c">리드타임 [h]</text>
  </svg>`;
}

function simSection(staticRes) {
  const steps = state.steps;
  const simErrs = validateSim(steps, { hours: state.hours, warmupHours: state.sim.warmupHours, reps: state.sim.reps });
  const key = simKey();
  const sr = state.simRes && state.simRes.key === key ? state.simRes.res : null;
  const stale = state.simRes && !sr;
  const busy = state.simBusy;
  const names = steps.map((s) => s.name);
  const inputs = `<div class="scroll"><table class="simtbl"><thead><tr><th>단계</th>${SIM_COLS.map(([, l]) => `<th>${l}</th>`).join('')}<th>MTBF [min] · 고장 몫 가동률에서 계산</th></tr></thead><tbody>
    ${steps.map((s, i) => `<tr><td><strong>${esc(s.name)}</strong></td>${SIM_COLS.map(([k, l, st]) => (k === 'buffer' && i === 0 ? '<td class="muted">자재 무한 공급</td>' : `<td><input type="number" class="cap-in" data-si="${i}" data-sk="${k}" step="${st}" value="${s[k]}" aria-label="${esc(s.name)} ${l}"></td>`)).join('')}<td>${(() => { const au = (s.plannedH || 0) < state.hours ? Math.min(1, s.availability / (1 - (s.plannedH || 0) / state.hours)) : 1; return au >= 1 ? '고장 없음' : int((s.mttrMin * au) / (1 - au)); })()}</td></tr>`).join('')}
    </tbody></table></div>`;
  let out = '';
  if (sr) {
    const short = state.demand - sr.throughput.mean;
    const blockedMost = [...sr.steps].sort((a, b) => b.blocked - a.blocked)[0];
    const bi = names.indexOf(blockedMost.name);
    out = `
    <section class="kpis" aria-label="시뮬레이션 지표">
      ${kpi('정적 CAPA [개/월]', int(sr.staticCapacity), `병목 ${esc(sr.staticBottleneck)} · 수요 ${int(state.demand)}`)}
      ${kpi('시뮬레이션 처리량 [개/월]', `${int(sr.throughput.mean)} ± ${int(sr.throughput.half)}`, `정적 대비 ${sr.gapPct === null ? '계산 불가(정적 CAPA 0)' : `${sr.gapPct.toFixed(1)}%`} · 95% 신뢰구간 · ${state.sim.reps}회`, sr.throughput.mean < state.demand)}
      ${kpi('수요 대비 [개/월]', short > 0 ? `−${int(short)}` : `+${int(-short)}`, short > 0 ? '부족' : '여유', short > 0)}
      ${kpi('평균 WIP [개]', f1(sr.avgWip), `리드타임 평균 ${f1(sr.avgLeadH)} h · P90 ${f1(sr.p90LeadH)} h`)}
    </section>
    ${waterfallSection(sr)}
    <section class="card" aria-label="단계별 시간 구성">
      <div class="head"><h2>단계별 시간 구성 · 설비 시간 대비 [%]</h2><span class="muted">동적 병목 = 자재 대기도 배출 대기도 없는 시간(가공 + 고장)이 가장 큰 단계 · 첫 단계는 자재 무한 공급이라 자재 대기 없음</span></div>
      <div class="legend">${STACK.map(([, l, c]) => `<span><span class="swatch" style="background:${c};box-shadow:none"></span> ${l}</span>`).join('')}</div>
      <div class="scroll"><table><thead><tr><th>단계</th><th style="min-width:320px">가공 · 고장 · 배출 대기 · 자재 대기 [%]</th><th>평균 대기 [개]</th><th>최대 대기 [개] / 버퍼 [개]</th><th>판정</th></tr></thead><tbody>
      ${sr.steps.map((st, i) => `<tr class="${st.name === sr.bottleneck ? 'warn' : ''}"><td><strong>${esc(st.name)}</strong></td>
        <td><div class="stack">${STACK.map(([k, l, c]) => `<span style="width:${(st[k] * 100).toFixed(2)}%;background:${c}" title="${l} ${pct(st[k])}">${st[k] >= 0.09 ? Math.round(st[k] * 100) : ''}</span>`).join('')}</div></td>
        <td>${f1(st.avgQueue)}</td><td>${i === 0 ? '–' : `${int(st.maxQueue)} / ${int(steps[i].buffer)}`}</td>
        <td>${[st.name === sr.bottleneck ? '<span class="bad">동적 병목</span>' : '', st.name === sr.staticBottleneck ? '<span class="muted">정적 병목</span>' : ''].filter(Boolean).join(' · ') || ''}</td></tr>`).join('')}
      </tbody></table></div>
      <div style="font-size:13px;line-height:1.7">
        정적 계산은 ${sr.staticCapacity >= state.demand ? `<strong>수요 충족</strong>(${int(sr.staticCapacity)} ≥ ${int(state.demand)} 개/월)` : `수요 부족(${int(sr.staticCapacity)} 개/월)`}이지만, 산포·고장·버퍼를 넣은 시뮬레이션은 <strong>${int(sr.throughput.mean)} ± ${int(sr.throughput.half)} 개/월</strong>${short > 0 ? `로 <strong class="bad">${int(short)} 개/월 부족</strong>` : '로 수요를 맞춥니다'}.
        ${blockedMost.blocked > 0.05 && bi < names.length - 1 ? `배출 대기가 가장 긴 단계는 <strong>${esc(blockedMost.name)}</strong>(배출 대기 ${pct(blockedMost.blocked)})로, 뒤 단계 <strong>${esc(names[bi + 1])}</strong> 앞 버퍼(${int(steps[bi + 1].buffer)}개)가 ${steps[bi].batch > 1 ? `배치 ${int(steps[bi].batch)}개를 한 번에 받기에 작을 수 있습니다` : '작을 수 있습니다'}.` : ''}
        <span class="muted">Little 법칙 확인: 처리율 ${f1(sr.perHour)} 개/h × 리드타임 ${f1(sr.avgLeadH)} h = ${f1(sr.perHour * sr.avgLeadH)} 개 ≈ 평균 WIP ${f1(sr.avgWip)} 개</span>
      </div>
    </section>
    <section class="card" aria-label="버퍼 크기 영향">
      <div class="head"><h2>버퍼 크기 영향 · 처리량 vs 리드타임</h2><span class="muted">버퍼를 키우면 배출 대기가 줄어 처리량은 늘지만, 재공(WIP)과 리드타임도 늘어남</span>
        <div class="controls"><button type="button" class="btn ghost" id="runSweep" ${busy ? 'disabled' : ''}>${busy === 'sweep' ? '계산 중…' : '버퍼 1~50개 비교 실행'}</button></div></div>
      ${state.sweepRes && state.sweepRes.key === key ? `${lineChart(state.sweepRes.rows, state.demand)}
        <div class="scroll"><table><thead><tr><th>앞 버퍼 [개]</th><th>처리량 [개/월]</th><th>평균 WIP [개]</th><th>평균 리드타임 [h]</th><th>동적 병목</th></tr></thead><tbody>${state.sweepRes.rows.map((r) => `<tr><td>${r.buffer}</td><td>${int(r.throughput.mean)} ± ${int(r.throughput.half)}</td><td>${f1(r.avgWip)}</td><td>${f1(r.avgLeadH)}</td><td>${esc(r.bottleneck)}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted" style="margin:0">실행하면 버퍼 1·2·5·10·20·50개에서 각각 반복 3회 시뮬레이션합니다(약 3~5초).</p>'}
    </section>
    ${investSection(sr, names)}`;
  }
  return `
  <section class="card" aria-label="동적 시뮬레이션 입력">
    <div class="head"><h2>동적 시뮬레이션 · 정적 CAPA가 놓치는 것</h2><span class="muted">위 입력(설비 대수·사이클타임·가동률·재작업률)에 아래 4가지를 더해 이산사건 시뮬레이션 · 합성 가정값</span></div>
    <p class="muted" style="margin:0;line-height:1.6">가동률(위 입력) = 계획 정지(PM·교체, 정해진 간격으로 설비끼리 엇갈려 멈춤) + 계획 외 정지(고장) · ⑧ 검사의 계획 정지는 '비가동 분석' 예시에서 연결 · 이상 CT = 설계상 가능한 사이클타임(성능 손실 계산용, 기본 = 사이클타임) · 사이클타임은 감마 분포(평균 = 사이클타임 × 배치 크기, 변동계수 CV) · 고장은 MTBF·MTTR 지수 분포(MTBF = MTTR × 가동률 ÷ (1 − 가동률)) · 다음 단계 버퍼가 차면 부품을 든 채 배출 대기 · 배치 크기만큼 모여야 가공 · 재작업은 같은 단계에서 한 번 더 · 측정 시간 = 월 가동 시간 ${int(state.hours)} h</p>
    ${inputs}
    <div class="head">
      <label class="f">예열 [h] <input type="number" class="cap-in" id="simWarm" min="0" step="12" value="${state.sim.warmupHours}"></label>
      <label class="f">반복 [회] <input type="number" class="cap-in" id="simReps" min="2" max="30" step="1" value="${state.sim.reps}"></label>
      <button type="button" class="btn" id="runSim" ${simErrs.length || busy ? 'disabled' : ''}>${busy === 'line' ? '계산 중…' : '시뮬레이션 실행'}</button>
      ${stale ? '<span class="bad">입력이 바뀌었습니다. 다시 실행하세요.</span>' : ''}
      ${state.simErr ? `<span class="bad">${esc(state.simErr)}</span>` : ''}
    </div>
    ${simErrs.length ? `<ul class="errors" role="alert">${simErrs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
  </section>
  ${out}`;
}

function investSection(sr, names) {
  if (!state.invOpts) state.invOpts = defaultOptions(state.steps, sr);
  const opts = state.invOpts;
  const errs = opts.flatMap((o) => validateOption(o, names));
  if (!(state.sim.marginWon > 0)) errs.push('개당 공헌이익[원/개]은 0보다 커야 합니다.');
  const key = JSON.stringify([simKey(), state.demand, state.sim.marginWon, opts]);
  const ir = state.invRes && state.invRes.key === key ? state.invRes.res : null;
  const busy = state.simBusy;
  const payback = (m) => (Number.isFinite(m) ? (m < 1 ? `${f1(m * 30)} 일` : `${f1(m)} 개월`) : '회수 불가');
  return `
  <section class="card" aria-label="개선안 투자 비교">
    <div class="head"><h2>개선안 투자 비교 · 정적 vs 시뮬레이션</h2><span class="muted">같은 난수열(공통 난수)로 기준안과 비교 · 판매 가능 증가 = 수요 한도 안의 증가 · 투자비·공헌이익은 가정값</span>
      <div class="controls"><button type="button" class="btn ghost" id="invAdd">개선안 추가</button><button type="button" class="btn ghost" id="invReset">추천안으로 다시 채우기</button></div></div>
    <div class="scroll"><table><thead><tr><th>종류</th><th>단계</th><th>값</th><th>투자비 [백만원]</th><th></th></tr></thead><tbody>
    ${opts.map((o, k) => `<tr><td><select data-ok="${k}" data-of="type">${Object.entries(OPTION_TYPES).map(([t, v]) => `<option value="${t}" ${o.type === t ? 'selected' : ''}>${v.label}</option>`).join('')}</select></td>
      <td><select data-ok="${k}" data-of="step">${names.map((n) => `<option ${o.step === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></td>
      <td><input type="number" class="cap-in" data-ok="${k}" data-of="amount" step="${o.type === 'machine' || o.type === 'buffer' ? 1 : 5}" value="${o.amount}"> <span class="muted">${OPTION_TYPES[o.type].unit}</span></td>
      <td><input type="number" class="cap-in" data-ok="${k}" data-of="costM" step="5" value="${o.costM}"></td>
      <td><button type="button" class="btn ghost" data-odel="${k}" aria-label="개선안 삭제">삭제</button></td></tr>`).join('')}
    </tbody></table></div>
    <div class="head">
      <label class="f">개당 공헌이익 [원/개] <input type="number" class="cap-in" id="margin" min="1" step="1000" value="${state.sim.marginWon}"></label>
      <button type="button" class="btn" id="runInv" ${errs.length || busy || !opts.length ? 'disabled' : ''}>${busy === 'invest' ? '계산 중…' : '투자안 평가 실행'}</button>
      <span class="muted">개선안 ${opts.length}개 × 반복 ${state.sim.reps}회 시뮬레이션</span>
    </div>
    ${errs.length ? `<ul class="errors" role="alert">${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
    ${ir ? `<div class="scroll"><table><thead><tr><th>순위</th><th>개선안</th><th>투자비 [백만원]</th><th>정적 증가 [개/월]</th><th>시뮬레이션 증가 [개/월]</th><th>판매 가능 증가 [개/월]</th><th>월 이익 증가 [백만원/월]</th><th>회수 기간</th><th>개선 후 병목</th><th>해석</th></tr></thead><tbody>
      ${ir.rows.map((r, k) => `<tr class="${r.note.startsWith('정적 계산이') ? 'warn' : ''}"><td>${k + 1}</td><td><strong>${esc(r.label)}</strong></td><td>${int(r.option.costM)}</td><td>${r.staticDelta >= 0 ? '+' : ''}${int(r.staticDelta)}</td>
        <td>${r.simDelta.mean >= 0 ? '+' : ''}${int(r.simDelta.mean)} ± ${int(r.simDelta.half)}</td><td>${int(r.sellGain)}</td><td>${f1(r.gainWon / 1e6)}</td><td>${payback(r.paybackMonths)}</td><td>${esc(r.newBottleneck)}</td><td class="${r.note.startsWith('정적 계산에는') ? 'ok' : r.note ? 'bad' : ''}">${esc(r.note)}</td></tr>`).join('')}
    </tbody></table></div>
    <p class="muted" style="margin:0">기준 처리량 ${int(ir.base.throughput.mean)} 개/월 · 정적 CAPA ${int(ir.baseStatic)} 개/월 · 회수 기간[월] = 투자비 ÷ 월 이익 증가 · '정적 계산이 효과를 과대평가' = 시뮬레이션 증가가 정적 증가의 절반 미만이거나 유의하지 않음</p>` : ''}
  </section>`;
}

function bindSim() {
  const go = (kind, args, done) => {
    state.simBusy = kind;
    state.simErr = '';
    render();
    runJob(kind, args).then((r) => { state.simBusy = ''; done(r); render(); }).catch((err) => { state.simBusy = ''; state.simErr = err.message; render(); });
  };
  const simArgs = () => [state.steps, { hours: state.hours, warmupHours: state.sim.warmupHours, reps: state.sim.reps }];
  $main.querySelectorAll('input[data-sk]').forEach((el) => el.addEventListener('change', () => { state.steps[Number(el.dataset.si)][el.dataset.sk] = Number(el.value); render(); }));
  $main.querySelector('#simWarm')?.addEventListener('change', (e) => { state.sim.warmupHours = Number(e.target.value); render(); });
  $main.querySelector('#simReps')?.addEventListener('change', (e) => { state.sim.reps = Number(e.target.value); render(); });
  $main.querySelector('#runSim')?.addEventListener('click', () => {
    const key = simKey();
    state.simBusy = 'line';
    state.simErr = '';
    render();
    runJob('line', simArgs()).then((res) => { state.simRes = { key, res }; state.invOpts = null; state.simBusy = ''; runScenarios(); }).catch((err) => { state.simBusy = ''; state.simErr = err.message; render(); });
  });
  $main.querySelector('#wfStep')?.addEventListener('change', (e) => { state.wfStep = e.target.value.replace(/ \(동적 병목\)$/, ''); render(); });
  $main.querySelector('#runSweep')?.addEventListener('click', () => { const key = simKey(); go('sweep', [state.steps, [1, 2, 5, 10, 20, 50], { hours: state.hours, warmupHours: state.sim.warmupHours, reps: 3 }], (rows) => { state.sweepRes = { key, rows }; }); });
  $main.querySelector('#margin')?.addEventListener('change', (e) => { state.sim.marginWon = Number(e.target.value); render(); });
  $main.querySelectorAll('[data-ok]').forEach((el) => el.addEventListener('change', () => {
    const o = state.invOpts[Number(el.dataset.ok)];
    const f = el.dataset.of;
    o[f] = f === 'type' || f === 'step' ? el.value : Number(el.value);
    if (f === 'type') { o.amount = { machine: 1, buffer: 20, ct: 10, mttr: 50, rework: 40 }[o.type]; if (o.type === 'machine') o.costM = MACHINE_COST[o.step] ?? 100; }
    render();
  }));
  $main.querySelectorAll('[data-odel]').forEach((el) => el.addEventListener('click', () => { state.invOpts.splice(Number(el.dataset.odel), 1); render(); }));
  $main.querySelector('#invAdd')?.addEventListener('click', () => { const st = state.simRes?.res.bottleneck || state.steps[0].name; state.invOpts.push({ type: 'machine', step: st, amount: 1, costM: MACHINE_COST[st] ?? 100 }); render(); });
  $main.querySelector('#invReset')?.addEventListener('click', () => { state.invOpts = null; render(); });
  $main.querySelector('#runInv')?.addEventListener('click', () => {
    const key = JSON.stringify([simKey(), state.demand, state.sim.marginWon, state.invOpts]);
    go('invest', [state.steps, state.invOpts, { hours: state.hours, demand: state.demand, marginWon: state.sim.marginWon, reps: state.sim.reps, warmupHours: state.sim.warmupHours }], (res) => { state.invRes = { key, res }; });
  });
}

// 시나리오 A·B를 기준안과 같은 난수열로 시뮬레이션(정적 카드 옆에 동적 결과를 붙이기 위해)
function scenarioOptions() {
  const res = lineCapacity(state.steps, state.hours, state.demand);
  const bn = state.steps.find((x) => x.name === res.bottleneck);
  const opts = [];
  if (bn.reworkRate > 0) opts.push({ type: 'rework', step: bn.name, amount: Math.min(99.9, (Math.min(0.028, bn.reworkRate) / bn.reworkRate) * 100), costM: 0 });
  else opts.push(null);
  opts.push({ type: 'machine', step: bn.name, amount: 1, costM: 0 });
  return opts;
}
function scenarioSim() {
  const key = JSON.stringify([simKey(), state.demand]);
  if (state.scenRes && state.scenRes.key === key) return state.scenRes;
  return state.simBusy === 'scen' ? { busy: true } : null;
}
function runScenarios() {
  const key = JSON.stringify([simKey(), state.demand]);
  const opts = scenarioOptions();
  const valid = opts.filter(Boolean);
  state.simBusy = 'scen';
  render();
  runJob('invest', [state.steps, valid, { hours: state.hours, demand: state.demand, marginWon: 1, reps: state.sim.reps, warmupHours: state.sim.warmupHours }])
    .then((r) => {
      const byLabel = (o) => (o ? r.rows.find((x) => x.option.type === o.type && x.option.step === o.step) : null);
      state.scenRes = { key, base: r.base.throughput.mean, baseHalf: r.base.throughput.half, rows: opts.map(byLabel) };
      state.simBusy = '';
      render();
    })
    .catch((err) => { state.simBusy = ''; state.simErr = err.message; render(); });
}

// 손실 폭포(가로 막대): 계획 시간에서 손실을 차례로 빼 양품 생산 시간까지
const WF_COLOR = { planned: '#7c3aed', unplanned: '#c2410c', starved: '#94a3b8', blocked: '#a78bfa', speed: '#b45309', rework: '#dc2626' };
function waterfallSection(sr) {
  const names = state.steps.map((x) => x.name);
  const pick = names.includes(state.wfStep) ? state.wfStep : sr.bottleneck;
  const i = names.indexOf(pick);
  const w = lossWaterfall(state.steps[i], sr.steps[i], state.hours);
  const W = 760, L = 170, R = 150, RH = 30;
  const rows = [{ label: '계획 시간', h: w.totalH, kind: 'total' }, ...w.bars.map((b) => ({ ...b, kind: 'loss' })), { label: '양품 생산 시간', h: w.goodH, kind: 'good' }];
  const H = rows.length * RH + 34;
  const x = (v) => L + (v / w.totalH) * (W - L - R);
  let left = w.totalH;
  const bars = rows.map((r, k) => {
    const y = 8 + k * RH;
    let x0; let x1; let color;
    if (r.kind === 'total') { x0 = 0; x1 = w.totalH; color = '#1e3a5f'; } else if (r.kind === 'good') { x0 = 0; x1 = w.goodH; color = '#15803d'; } else { x1 = left; x0 = left - r.h; left = x0; color = WF_COLOR[r.key]; }
    const valTxt = `${f1(r.h)} h (${pct(r.h / w.totalH)})`;
    return `<text x="${L - 8}" y="${y + 17}" text-anchor="end" font-size="12" fill="#334155" font-weight="${r.kind === 'loss' ? 400 : 700}">${esc(r.label)}</text>
      <rect x="${x(x0)}" y="${y + 4}" width="${Math.max(1, x(x1) - x(x0))}" height="${RH - 10}" rx="2" fill="${color}"/>
      ${r.kind === 'loss' ? `<line x1="${x(x0)}" x2="${x(x0)}" y1="${y + RH - 6}" y2="${y + RH + 4}" stroke="#94a3b8" stroke-dasharray="2 2"/>` : ''}
      <text x="${x(x1) + 6}" y="${y + 17}" font-size="11" fill="#334155">${valTxt}</text>`;
  }).join('');
  const isBn = pick === sr.bottleneck;
  const top = [...w.bars].sort((a, b) => b.h - a.h)[0];
  return `
  <section class="card" aria-label="손실 폭포">
    <div class="head"><h2>손실 폭포 · 어디서 시간을 잃나</h2>
      <label class="f">단계 <select id="wfStep">${names.map((n) => `<option ${n === pick ? 'selected' : ''}>${esc(n)}${n === sr.bottleneck ? ' (동적 병목)' : ''}</option>`).join('')}</select></label>
      <span class="muted">계획 시간 = 설비 ${int(state.steps[i].machines)}대 × ${int(state.hours)} h/월 · 손실을 차례로 빼면 양품 생산 시간 · 시뮬레이션 측정값</span></div>
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:${W}px;height:auto" role="img" aria-label="${esc(pick)} 손실 폭포">${bars}</svg>
    <div class="scroll"><table><thead><tr><th>손실</th><th>시간 [h/월]</th><th>계획 시간 대비 [%]</th><th>이상 속도 환산 [개/월]</th><th>줄이는 곳</th></tr></thead><tbody>
      ${w.bars.map((b) => `<tr class="${b === top ? 'warn' : ''}"><td><span class="swatch" style="background:${WF_COLOR[b.key]};box-shadow:none"></span> ${esc(b.label)}</td><td>${f1(b.h)}</td><td>${pct(b.share)}</td><td>${int(b.units)}</td><td class="muted">${{ planned: 'C-③ 비가동 분석(외부 작업 전환·Auto kit·지침 현실화)', unplanned: 'MTTR 단축·예방 보전(투자 비교의 MTTR 안)', starved: '앞 단계 병목 해소·버퍼', blocked: '뒤 단계 앞 버퍼 증설(투자 비교의 버퍼 안)', speed: 'C-② 설비 동작 분석(고정 대기·유닛 점유)', rework: '재작업 원인 분석(A 핀 맵·B LOT 추적)' }[b.key]}</td></tr>`).join('')}
      <tr><td><strong>양품 생산 시간</strong></td><td><strong>${f1(w.goodH)}</strong></td><td><strong>${pct(w.goodShare)}</strong></td><td><strong>${int(w.goodUnits)}</strong></td><td class="muted">≈ 이 단계 완성 수량</td></tr>
    </tbody></table></div>
    <p class="muted" style="margin:0">${isBn ? `동적 병목 단계라 손실 1 h는 라인 생산량 약 ${f1(60 / state.steps[i].idealCtMin * 1)} 개/월(이상 속도 × 설비 1대분)로 바로 이어집니다. 가장 큰 손실: <strong>${esc(top.label)} ${f1(top.h)} h/월</strong>.` : '병목이 아닌 단계는 시간을 줄여도 라인 생산량이 바로 늘지 않습니다(자재 대기가 늘어날 뿐).'} 이상 속도 환산[개/월] = 손실 시간 × 60 ÷ 이상 CT[min/개·대].</p>
  </section>`;
}

// ---------- 결론 띠: CAPA 세 화면 공통 ----------
function conclusionBar() {
  const chips = [];
  try {
    const errs = state.steps.flatMap(validateStep);
    if (!errs.length) {
      const res = lineCapacity(state.steps, state.hours, state.demand);
      const sr = state.simRes && state.simRes.key === simKey() ? state.simRes.res : null;
      if (sr) {
        const short = state.demand - sr.throughput.mean;
        chips.push(['line', '라인', `동적 병목 <strong>${esc(sr.bottleneck)}</strong> · 시뮬레이션 ${int(sr.throughput.mean)} 개/월 · 수요 대비 <strong class="${short > 0 ? 'bad' : 'ok'}">${short > 0 ? `−${int(short)}` : `+${int(-short)}`}</strong>`]);
      } else chips.push(['line', '라인', `정적 병목 <strong>${esc(res.bottleneck)}</strong> · ${int(res.capacity)} 개/월 · 수요 대비 ${res.shortfall > 0 ? `<strong class="bad">−${int(res.shortfall)}</strong>` : '충족'} <span class="muted">(시뮬레이션 전)</span>`]);
      const ir = state.invRes && state.invOpts && state.invRes.key === JSON.stringify([simKey(), state.demand, state.sim.marginWon, state.invOpts]) ? state.invRes.res : null;
      if (ir && ir.rows[0]) chips.push(['line', '1순위 조치', `<strong>${esc(ir.rows[0].label)}</strong> · +${int(ir.rows[0].simDelta.mean)} 개/월 · 회수 ${Number.isFinite(ir.rows[0].paybackMonths) ? (ir.rows[0].paybackMonths < 1 ? `${f1(ir.rows[0].paybackMonths * 30)}일` : `${f1(ir.rows[0].paybackMonths)}개월`) : '불가'}`]);
      else chips.push(['line', '1순위 조치', '<span class="muted">투자안 평가 실행 시 표시</span>']);
    }
  } catch { /* 입력 오류 화면에서 따로 알림 */ }
  try {
    const eq = curEquip();
    const an = analyzeSequence(eq.steps, overridesOf(eq), { pipeline: state.seqPipeline });
    chips.push(['seq', '설비', `${esc(eq.name.replace(/\\(.*\\)$/, ''))} CT <strong>${sec(an.ctS)} s/개</strong> · ${an.ctBy.kind === 'unit' ? `${esc(an.ctBy.name)} 점유가 정함` : an.ctBy.kind === 'resource' ? `${esc(an.ctBy.name)} 부하가 정함` : '1개 처리 시간'}`]);
  } catch { /* Sequence 오류는 해당 화면에서 */ }
  try {
    const p = parseDowntimeCsv(state.dt.csv);
    if (!p.errors.length) {
      const a = analyzeDowntime(p.tasks, { planHours: state.hours, autoRemainPct: state.dt.autoRemainPct });
      chips.push(['down', '비가동', `월 <strong>${f1(a.monthlyH)} h</strong>(${pct(a.downRate)}) → 개선 후 ${f1(a.afterH)} h · 수행 강화 <strong>${a.flagCounts.enforce || 0}건</strong>`]);
    }
  } catch { /* 비가동 오류는 해당 화면에서 */ }
  return `<nav class="concl" aria-label="CAPA 결론 요약">${chips.map(([v, k, t]) => `<button type="button" data-cv="${v}" class="${state.capaView === v ? 'on' : ''}"><span class="k">${k}</span><span>${t}</span></button>`).join('')}</nav>`;
}

function capaSeg() {
  return `<div class="controls"><div class="seg" role="group" aria-label="CAPA 보기">
    <button type="button" data-cv="line" aria-pressed="${state.capaView === 'line'}">라인 CAPA</button>
    <button type="button" data-cv="seq" aria-pressed="${state.capaView === 'seq'}">설비 동작 분석</button>
    <button type="button" data-cv="down" aria-pressed="${state.capaView === 'down'}">비가동 분석</button></div></div>`;
}
function bindCapaSeg() {
  $main.querySelectorAll('[data-cv]').forEach((b) => b.addEventListener('click', () => { state.capaView = b.dataset.cv; render(); }));
}

// ---------- D. 배합 관리 ----------
const MIX_FIELDS = {
  rules: [
    ['base25H', '25 ℃ 사용 기한 [h]', 1, 0.5],
    ['q10', 'Q10 [배/10 ℃]', 0.1, 1.1],
    ['maxRemix', '재혼합 허용 [회]', 1, 0],
    ['viscMaxPaS', '사용 전 점도 상한 [Pa·s]', 1, 1],
    ['warnH', '기한 임박 경고 [h]', 0.5, 0],
  ],
  settle: [
    ['diameterUm', '입자 지름 [μm]', 1, 1],
    ['particleDensity', '입자 밀도 [g/cm³]', 0.1, 0.1],
    ['fluidDensity', '실리콘 밀도 [g/cm³]', 0.01, 0.5],
    ['viscosityPaS', '배합액 점도 [Pa·s]', 1, 0.1],
    ['volumeFraction', '입자 부피비 [%]', 1, 0, true],
    ['allowMm', '허용 침강 거리 [mm]', 0.05, 0.01],
  ],
  plan: [
    ['batchKg', '배합량 [kg/회]', 0.1, 0.1],
    ['useKgPerH', '소비 속도 [kg/h]', 0.01, 0.01],
    ['workTempC', '작업 온도 [℃]', 1, -40],
    ['mixMin', '배합 시간 [min/회]', 1, 0],
    ['remixMin', '재혼합 시간 [min/회]', 1, 0],
    ['hoursPerMonth', '월 가동 시간 [h/월]', 10, 1],
    ['gramPerSocket', '소켓 1개당 사용량 [g/개]', 0.1, 0.1],
  ],
};

function mixInputs(group) {
  return MIX_FIELDS[group].map(([k, label, step, min, isPct]) => {
    const v = state[group][k];
    const shown = isPct ? +(v * 100).toFixed(2) : v;
    return `<label class="f">${label} <input type="number" class="cap-in" data-g="${group}" data-k="${k}" data-pct="${isPct ? 1 : 0}" step="${step}" min="${min}" value="${shown}"></label>`;
  }).join('');
}

const STATUS_CLASS = { ok: 'ok', soon: 'bad', remix: 'bad', discard: 'bad' };
const histText = (segs) => segs.map((g) => `${g.tempC} ℃ ${g.h} h`).join(' → ');

function lossChart(base, recKg) {
  // 아주 작은 배합량에서는 배합 횟수가 폭증해 그래프가 눌리므로 권장값의 40%부터 그린다.
  const minKg = Math.min(base.batchKg, recKg) * 0.4;
  const maxKg = Math.max(base.batchKg, recKg) * 1.6;
  const xs = Array.from({ length: 41 }, (_, i) => minKg + ((maxKg - minKg) * i) / 40);
  const pts = xs.map((kg) => ({ kg, r: batchLoss({ ...base, batchKg: kg }) }));
  const W = 900; const H = 290; const L = 56; const R = 70; const T = 20; const B = 210;
  const wMax = Math.max(1, ...pts.map((p) => p.r.wastePerMonthKg)) * 1.1;
  const mMax = Math.max(1, ...pts.map((p) => p.r.mixMinPerMonth / 60)) * 1.1;
  const X = (kg) => L + ((kg - minKg) / (maxKg - minKg)) * (W - L - R);
  const Yw = (v) => B - (v / wMax) * (B - T);
  const Ym = (v) => B - (v / mMax) * (B - T);
  const line = (f, color) => `<polyline points="${pts.map((p) => `${X(p.kg).toFixed(1)},${f(p).toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="2.5"/>`;
  const vline = (kg, color, label, dy) => `<line x1="${X(kg)}" x2="${X(kg)}" y1="${T}" y2="${B}" stroke="${color}" stroke-dasharray="5 4"/><text x="${X(kg) + 5}" y="${T + 12 + dy}" font-size="12" font-weight="600" fill="${color}">${label}</text>`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => { const kg = minKg + (maxKg - minKg) * t; return `<text x="${X(kg)}" y="${B + 18}" font-size="12" text-anchor="middle" fill="#475569">${kg.toFixed(1)}</text>`; }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="배합량에 따른 월 폐기량과 월 배합 시간" style="width:100%;height:auto">
    <line x1="${L}" x2="${W - R}" y1="${B}" y2="${B}" stroke="#cbd5e1"/>
    ${line((p) => Yw(p.r.wastePerMonthKg), '#dc2626')}${line((p) => Ym(p.r.mixMinPerMonth / 60), '#1d4ed8')}
    ${vline(recKg, '#15803d', `권장 ${recKg.toFixed(2)} kg`, 0)}${vline(base.batchKg, '#334155', `현재 ${base.batchKg} kg`, 16)}
    <text x="${L - 6}" y="${T + 4}" font-size="11" text-anchor="end" fill="#b91c1c">${wMax.toFixed(0)}</text>
    <text x="${L - 6}" y="${B}" font-size="11" text-anchor="end" fill="#b91c1c">0</text>
    <text x="${W - R + 6}" y="${T + 4}" font-size="11" fill="#1d4ed8">${mMax.toFixed(0)}</text>
    <text x="${W - R + 6}" y="${B}" font-size="11" fill="#1d4ed8">0</text>${ticks}
    <text x="${L}" y="${H - 6}" font-size="12" fill="#b91c1c">── 월 폐기량 [kg/월] (왼쪽 축)</text>
    <text x="${W - R}" y="${H - 6}" font-size="12" text-anchor="end" fill="#1d4ed8">── 월 배합 시간 [h/월] (오른쪽 축)</text>
    <text x="${(L + W - R) / 2}" y="${B + 40}" font-size="12" text-anchor="middle" fill="#475569">배합량 [kg/회]</text>
  </svg>`;
}

const KIND_NAME = { A: 'LSR A제', B: 'LSR B제', P: '도전 입자' };
const matOf = (id) => MATERIAL_LOTS.find((m) => m.lot === id);
const batchById = (id) => MIX_BATCHES.find((b) => b.id === id);
const isDone = (b) => b.events.at(-1).type === '사용 완료';
const snOf = (lot, i) => lot.sockets[i]?.sn ?? `#${i + 1}`;
const factorsOf = (b) => ({ '배합 배치': b.id, 'LSR A제 로트': b.inputs.A.lot, 'LSR B제 로트': b.inputs.B.lot, '도전 입자 로트': b.inputs.P.lot, '레시피': b.recipe });

function batchStatus(b, rules) {
  const end = isDone(b) ? b.events.at(-1).at : NOW;
  const segments = segmentsFromEvents(b.events, end);
  const ms = mixState(b.events, end);
  return evaluateBatch({ segments, ...ms, viscosityPaS: b.viscosityPaS }, rules);
}

function batchTimeline(b) {
  const rows = ['A', 'B', 'P'].flatMap((k) => {
    const m = matOf(b.inputs[k].lot);
    return [{ at: m.receivedAt, who: `${KIND_NAME[k]} ${m.lot}`, what: `입고 ${m.receivedKg} kg`, temp: m.storage }]
      .concat(m.openedAt ? [{ at: m.openedAt, who: `${KIND_NAME[k]} ${m.lot}`, what: '개봉', temp: m.storage }] : []);
  });
  b.events.forEach((e, i) => rows.push({ at: e.at, who: `배합 ${b.id}`, what: e.type, temp: `${e.tempC} ℃`, dur: i + 1 < b.events.length ? hoursBetween(e.at, b.events[i + 1].at) : (isDone(b) ? null : hoursBetween(e.at, NOW)), batch: true }));
  // 같은 로트의 입고·개봉이 A·B에서 겹치면 한 번만 보인다.
  const seen = new Set();
  return rows.filter((r) => { const k = `${r.at}|${r.who}|${r.what}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => x.at.localeCompare(y.at));
}

function renderMix() {
  const errs = [];
  let settle = null; let remixH = null; let plan = null; let cur = null; let rec = null; let recKg = null; let workLife = null; let life = null; let rules = null;
  try {
    settle = settlingMmPerH(state.settle);
    remixH = remixIntervalH(settle, state.settle.allowMm);
    const r = { ...state.rules, remixEveryH: remixH };
    workLife = potLifeAt(state.plan.workTempC, state.rules.base25H, state.rules.q10);
    plan = { ...state.plan, potLifeH: workLife, remixEveryH: remixH, maxRemix: state.rules.maxRemix };
    life = usableLifeH(workLife, remixH, state.rules.maxRemix);
    recKg = recommendedBatchKg(plan.useKgPerH, life.hours);
    cur = batchLoss(plan);
    rec = batchLoss({ ...plan, batchKg: recKg });
    // 보관 중 배치 판정까지 통과한 기준만 화면에 쓴다(잘못된 입력이 렌더링을 중단시키지 않도록).
    MIX_BATCHES.forEach((b) => batchStatus(b, r));
    rules = r;
  } catch (e) { errs.push(e.message); }

  // ---- 1. 역추적 ----
  const lot = lots.find((l) => l.id === (state.mixLot || lots[0].id)) || lots[0];
  const tr = traceSocketLot(lot.id, MIX_BATCHES, lot.sockets.length);
  const snBatch = state.mixSn !== null ? batchForSocket(lot.id, state.mixSn, MIX_BATCHES) : null;
  const selId = state.mixBatch && batchById(state.mixBatch) ? state.mixBatch : (snBatch ? snBatch.id : tr.ranges[0]?.batchId);
  const sel = selId ? batchById(selId) : null;
  const ngIn = (from, to) => lot.sockets.slice(from, to + 1).filter((x) => x.max > SPEC.usl).length;

  // ---- 2. 커머널리티 ----
  const socks = lots.flatMap((l) => l.sockets.map((x, i) => { const b = batchForSocket(l.id, i, MIX_BATCHES); return { ng: x.max > SPEC.usl, factors: b ? factorsOf(b) : null }; }));
  const com = commonality(socks);
  const suspectMat = com.rows.filter((r) => r.suspect && r.factor.endsWith('로트')).map((r) => r.value);

  // ---- 3. 정방향 ----
  const fwdId = state.fwdLot || suspectMat[0] || MATERIAL_LOTS[0].lot;
  const fwd = forwardTrace(fwdId, MIX_BATCHES);

  // ---- 4. 재고 ----
  let inv = [];
  try { inv = inventory(MATERIAL_LOTS, MIX_BATCHES, { now: NOW, leadDays: state.leadDays, safetyDays: state.safetyDays, holdLots: suspectMat }); } catch (e) { errs.push(e.message); }

  const selDetail = sel ? (() => {
    const recipe = RECIPES[sel.recipe];
    const checks = inputCheck(sel.inputs, recipeTargets(sel.batchKg, recipe), recipe.tolPct);
    const st = rules ? batchStatus(sel, rules) : null;
    const tl = batchTimeline(sel);
    return `
    <div class="card" id="batchDetail" style="border-color:#bfdbfe">
      <div class="head"><h2>배합 배치 ${esc(sel.id)}</h2><span class="muted">레시피 ${esc(sel.recipe)} · ${esc(recipe.name)} · 배합량 ${sel.batchKg} kg · 배합 ${esc(sel.mixedAt)} · 사용 전 점도 ${sel.viscosityPaS} Pa·s${st ? ` · 사용 기한 소모 ${(st.used * 100).toFixed(0)}%${isDone(sel) ? '(사용 완료 시점)' : ''}` : ''}</span></div>
      <div class="chain">${['A', 'B', 'P'].map((k) => { const m = matOf(sel.inputs[k].lot); const sus = suspectMat.includes(m.lot); return `<div class="node ${sus ? 'warn' : ''}"><span class="muted">${KIND_NAME[k]}</span><strong class="mono">${esc(m.lot)}</strong><span class="muted">입고 ${esc(m.receivedAt.slice(0, 10))} · ${esc(m.storage)}</span><span class="muted">CoA ${esc(m.coa)}</span>${sus ? '<span class="bad" style="font-size:12px">커머널리티 의심 로트</span>' : ''}</div>`; }).join('')}
        <span aria-hidden="true" style="color:#94a3b8">→</span>
        <div class="node"><span class="muted">배합 배치</span><strong class="mono">${esc(sel.id)}</strong><span class="muted">${esc(sel.mixedAt)}</span></div>
        <span aria-hidden="true" style="color:#94a3b8">→</span>
        <div class="node last"><span class="muted">사용한 소켓</span>${sel.usage.length ? sel.usage.map((u) => { const L = lots.find((l) => l.id === u.socketLot); return `<strong class="mono">${esc(u.socketLot)}</strong><span class="muted">S/N ${esc(snOf(L, u.from))} ~ ${esc(snOf(L, u.to))} (${u.to - u.from + 1}개)</span>`; }).join('') : '<span class="muted">아직 없음(보관·사용 중)</span>'}</div>
      </div>
      <div class="row">
        <div><h2 style="font-size:14px;margin-bottom:6px">투입량 · 레시피 대비</h2><div class="scroll"><table>
          <thead><tr><th>소재</th><th>로트</th><th>목표 [kg]</th><th>실투입 [kg]</th><th>편차 [%]</th><th>판정 (±${recipe.tolPct}%)</th></tr></thead>
          <tbody>${checks.map((c) => `<tr class="${c.ok ? '' : 'warn'}"><td>${KIND_NAME[c.kind]}</td><td class="mono">${esc(c.lot)}</td><td>${c.target.toFixed(3)}</td><td>${c.actual.toFixed(3)}</td><td>${c.devPct >= 0 ? '+' : ''}${c.devPct.toFixed(1)}</td><td class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '정상' : '편차 초과'}</td></tr>`).join('')}</tbody>
        </table></div>
        <p class="muted" style="margin:6px 0 0">목표 = 배합량 × 질량비. 입자 질량비 w = φ·ρp ÷ (φ·ρp + (1 − φ)·ρf) = ${(recipeTargets(sel.batchKg, recipe).massFrac * 100).toFixed(1)}% (φ ${recipe.volFrac * 100}%, ρp ${recipe.particleDensity}, ρf ${recipe.fluidDensity} g/cm³), LSR A:B = 1:1</p></div>
        <div><h2 style="font-size:14px;margin-bottom:6px">타임라인 · 입고부터 사용까지</h2><div class="scroll"><table>
          <thead><tr><th>시각</th><th>대상</th><th>이벤트</th><th>보관 조건</th><th>다음 단계까지 [h]</th></tr></thead>
          <tbody>${tl.map((r) => `<tr><td class="mono" style="white-space:nowrap">${esc(r.at)}</td><td class="${r.batch ? '' : 'muted'}">${esc(r.who)}</td><td><strong>${esc(r.what)}</strong></td><td>${esc(r.temp)}</td><td>${r.dur === undefined ? '' : r.dur === null ? '–' : `${f1(r.dur)}${isDone(sel) || r !== tl.at(-1) ? '' : ' (현재)'}`}</td></tr>`).join('')}</tbody>
        </table></div></div>
      </div>
    </div>`;
  })() : '';

  const section1 = `
  <section class="card" aria-label="역추적">
    <div class="head"><h2>① 역추적 · 소켓 → 배합액 → 소재 로트</h2><span class="muted">소켓 순번별로 어떤 배합 배치가 들어갔는지 · 행을 누르면 아래에 상세</span>
      <div class="controls">
        <label class="f">소켓 LOT <select id="mixLotSel">${lots.map((l) => `<option value="${esc(l.id)}" ${l.id === lot.id ? 'selected' : ''}>${esc(l.id)} · ${esc(l.product)} · 1차 합격률 ${pct(l.fpy)}</option>`).join('')}</select></label>
        <label class="f">S/N <select id="mixSnSel"><option value="">전체</option>${lot.sockets.map((x, i) => `<option value="${i}" ${state.mixSn === i ? 'selected' : ''}>${esc(x.sn)}${x.max > SPEC.usl ? ' · NG' : ''}</option>`).join('')}</select></label>
      </div></div>
    ${tr.missing.length ? `<p class="errors" style="list-style:none;padding-left:14px">배합 기록이 없는 소켓 ${tr.missing.length}개: ${tr.missing.map((i) => esc(snOf(lot, i))).join(', ')}</p>` : ''}
    ${tr.duplicated.length ? `<p class="errors" style="list-style:none;padding-left:14px">배합 배치가 둘 이상 연결된 소켓 ${tr.duplicated.length}개 — 기록 확인 필요</p>` : ''}
    ${state.mixSn !== null ? `<p style="margin:0;font-size:13px">S/N <strong class="mono">${esc(snOf(lot, state.mixSn))}</strong> → 배합 배치 <strong class="mono">${snBatch ? esc(snBatch.id) : '추적 불가'}</strong>${lot.sockets[state.mixSn].max > SPEC.usl ? ` · <span class="bad">NG (최대 CRES ${f1(lot.sockets[state.mixSn].max)} mΩ)</span>` : ''}</p>` : ''}
    <div class="scroll"><table>
      <thead><tr><th>S/N 범위</th><th>소켓 [개]</th><th>NG 소켓 [개]</th><th>배합 배치</th><th>레시피</th><th>LSR A제</th><th>LSR B제</th><th>도전 입자</th><th></th></tr></thead>
      <tbody>${tr.ranges.map((r) => { const b = batchById(r.batchId); const ng = ngIn(r.from, r.to); const on = r.batchId === selId; return `<tr class="${ng ? 'warn' : ''}" ${on ? 'style="outline:2px solid #93c5fd"' : ''}>
        <td class="mono" style="white-space:nowrap">${esc(snOf(lot, r.from))} ~ ${esc(snOf(lot, r.to))}</td><td>${r.to - r.from + 1}</td><td class="${ng ? 'bad' : ''}">${ng}</td>
        <td class="mono"><strong>${esc(b.id)}</strong></td><td class="mono">${esc(b.recipe)}</td>
        ${['A', 'B', 'P'].map((k) => `<td class="mono ${suspectMat.includes(b.inputs[k].lot) ? 'bad' : ''}">${esc(b.inputs[k].lot)}</td>`).join('')}
        <td><button type="button" class="btn ghost" data-batch="${esc(b.id)}">${on ? '보는 중' : '자세히'}</button></td></tr>`; }).join('')}</tbody>
    </table></div>
    ${selDetail}
  </section>`;

  const section2 = `
  <section class="card" aria-label="커머널리티">
    <div class="head"><h2>② 커머널리티 · NG 소켓의 공통 인자</h2><span class="muted">전체 소켓 ${com.total}개 중 NG ${com.totalNg}개 (NG율 ${pct(com.overall)}) · NG = 최대 CRES &gt; USL ${f1(SPEC.usl)} mΩ${com.untraced ? ` · 추적 불가 ${com.untraced}개 제외` : ''}</span></div>
    <div class="scroll"><table>
      <thead><tr><th>인자</th><th>값</th><th>사용 소켓 [개]</th><th>NG [개]</th><th>NG 점유율 [%]</th><th>NG율 [%]</th><th>전체 대비 [배]</th><th>판정</th></tr></thead>
      <tbody>${com.rows.map((r) => `<tr class="${r.suspect ? 'warn' : ''}"><td>${esc(r.factor)}</td><td class="mono">${r.factor.endsWith('로트') ? `<button type="button" class="btn ghost mono" data-fwd="${esc(r.value)}">${esc(r.value)}</button>` : esc(r.value)}</td><td>${r.n}</td><td>${r.ng}</td><td>${pct(r.share, 0)}</td><td>${pct(r.rate, 0)}</td><td>${r.lift.toFixed(1)}</td><td class="${r.suspect ? 'bad' : 'muted'}">${r.suspect ? '의심' : r.share === 1 && r.rate <= com.overall ? '모든 소켓 공통 · 구분 불가' : '–'}</td></tr>`).join('')}</tbody>
    </table></div>
    <p class="muted" style="margin:0">NG 점유율 = 이 값을 쓴 NG ÷ 전체 NG, NG율 = 이 값을 쓴 소켓 중 NG 비율. 점유율이 100%여도 모든 소켓이 같은 로트를 썼다면(NG율 = 전체 NG율) 원인을 구분하지 못합니다. 의심 = NG율이 전체의 2배 이상이고 NG 3개 이상. 공통 인자는 원인 후보이지 원인 확정이 아닙니다 — 핀 맵 패턴과 소재 CoA·분석으로 확인합니다.</p>
  </section>`;

  const section3 = `
  <section class="card" aria-label="정방향 추적">
    <div class="head"><h2>③ 정방향 추적 · 소재 로트 → 영향 받은 소켓</h2><span class="muted">의심 로트가 어디까지 들어갔는지(격리·고객 통보 범위)</span>
      <div class="controls"><label class="f">소재 로트 <select id="fwdSel">${MATERIAL_LOTS.map((m) => `<option value="${esc(m.lot)}" ${m.lot === fwdId ? 'selected' : ''}>${esc(m.lot)} · ${esc(m.name)}${suspectMat.includes(m.lot) ? ' · 의심' : ''}</option>`).join('')}</select></label></div></div>
    <p style="margin:0;font-size:13px"><strong class="mono">${esc(fwdId)}</strong> → 배합 배치 ${fwd.batches.length}개(${fwd.batches.map(esc).join(', ') || '없음'}) → 소켓 <strong>${fwd.socketCount}개</strong>${(() => { const m = matOf(fwdId); return ` · 입고 ${m.receivedKg} kg · CoA ${esc(m.coa)}`; })()}</p>
    ${fwd.sockets.length ? `<div class="scroll"><table><thead><tr><th>배합 배치</th><th>소켓 LOT</th><th>S/N 범위</th><th>소켓 [개]</th><th>NG [개]</th></tr></thead><tbody>
      ${fwd.sockets.map((u) => { const L = lots.find((l) => l.id === u.socketLot); const ng = L.sockets.slice(u.from, u.to + 1).filter((x) => x.max > SPEC.usl).length; return `<tr><td class="mono">${esc(u.batchId)}</td><td><button type="button" class="btn ghost mono" data-trace="${esc(u.socketLot)}">${esc(u.socketLot)}</button></td><td class="mono">${esc(snOf(L, u.from))} ~ ${esc(snOf(L, u.to))}</td><td>${u.count}</td><td class="${ng ? 'bad' : ''}">${ng}</td></tr>`; }).join('')}
    </tbody></table></div>` : '<p class="muted" style="margin:0">이 로트로 만든 소켓은 아직 없습니다(보관·배합액 상태).</p>'}
  </section>`;

  const section4 = `
  <section class="card" aria-label="소재 재고">
    <div class="head"><h2>④ 소재 재고 · 발주</h2><span class="muted">기준 시각 ${esc(NOW)} · 사용량 = 배합 실투입량 합계 · 최근 7일 배합 기준 하루 사용량</span>
      <div class="controls">${['A', 'B', 'P'].map((k) => `<label class="f">${KIND_NAME[k]} 조달 [일] <input type="number" class="cap-in" data-lead="${k}" min="0" step="1" value="${state.leadDays[k]}"></label>`).join('')}
        <label class="f">안전 재고 [일] <input type="number" class="cap-in" id="safety" min="0" step="1" value="${state.safetyDays}"></label></div></div>
    <p class="muted mono" style="margin:0">발주점[kg] = 하루 사용량[kg/일] × (조달 기간[일] + 안전 재고[일]) · 사용 가능 잔량 = 잔량 − 의심 로트 잔량 · 판정: 사용 가능 잔량 ≤ 발주점 → 발주 필요</p>
    <div class="scroll"><table>
      <thead><tr><th>소재</th><th>로트</th><th>입고</th><th>개봉</th><th>유효기한</th><th>보관</th><th>입고 [kg]</th><th>사용 [kg]</th><th>잔량 [kg]</th><th>상태</th></tr></thead>
      <tbody>${inv.map((k) => k.lots.map((l, i) => `<tr class="${l.hold || l.remainKg < 0 ? 'warn' : ''}">${i === 0 ? `<td rowspan="${k.lots.length}"><strong>${esc(k.name)}</strong></td>` : ''}<td class="mono">${esc(l.lot)}</td><td class="mono">${esc(l.receivedAt.slice(0, 10))}</td><td class="mono">${l.openedAt ? esc(l.openedAt.slice(0, 10)) : '미개봉'}</td><td class="mono">${esc(l.expiry)}</td><td>${esc(l.storage)}</td><td>${l.receivedKg.toFixed(1)}</td><td>${l.usedKg.toFixed(2)}</td><td>${l.remainKg.toFixed(2)}</td><td class="${l.hold || l.remainKg < 0 ? 'bad' : 'muted'}">${l.remainKg < 0 ? '기록 오류(음수 잔량)' : l.hold ? '의심 로트 · 사용 보류 검토' : l.usedKg === 0 ? '미사용' : '사용 중'}</td></tr>`).join('')).join('')}</tbody>
    </table></div>
    <div class="scroll"><table>
      <thead><tr><th>소재</th><th>잔량 합계 [kg]</th><th>사용 가능 잔량 [kg]</th><th>하루 사용량 [kg/일]</th><th>남은 일수 [일]</th><th>발주점 [kg]</th><th>판정</th></tr></thead>
      <tbody>${inv.map((k) => `<tr class="${k.needOrder ? 'warn' : ''}"><td><strong>${esc(k.name)}</strong></td><td>${k.remainKg.toFixed(2)}</td><td>${k.usableKg.toFixed(2)}</td><td>${k.perDay.toFixed(2)}</td><td>${Number.isFinite(k.daysLeft) ? k.daysLeft.toFixed(1) : '–'}</td><td>${k.reorderKg.toFixed(1)}</td><td class="${k.needOrder ? 'bad' : 'ok'}">${k.needOrder ? '발주 필요' : '여유'}</td></tr>`).join('')}</tbody>
    </table></div>
  </section>`;

  const active = rules ? fifoOrder(MIX_BATCHES.filter((b) => !isDone(b)).map((b) => { const ms = mixState(b.events, NOW); return { ...b, ...ms, segments: segmentsFromEvents(b.events, NOW), res: batchStatus(b, rules) }; })) : [];
  const count = (st) => active.filter((r) => r.res.status === st).length;
  const out = (label, a, b, unit, fmt = (x) => x.toFixed(1)) => `<tr><td>${label}</td><td>${fmt(a)}</td><td>${fmt(b)}</td><td>${unit}</td></tr>`;
  const inputsCard = `
    <div class="head"><h2>⑥ 참고 계산 · 기준값, 침강, 배합량</h2><span class="muted">모두 가정값입니다. 실제 재료의 점도·반응 데이터(레오미터, DSC)로 바꿔야 합니다.</span></div>
    <p class="muted mono" style="margin:0">사용 기한[h] = 25 ℃ 기한 × Q10^((25 − T[℃]) ÷ 10) · 침강 속도 v = 2 · Δρ · g · r² ÷ (9 · μ) × (1 − φ)^4.65 · 재혼합 주기[h] = 허용 침강 거리[mm] ÷ v[mm/h]</p>
    <div class="head">${mixInputs('rules')}</div>
    <div class="head">${mixInputs('settle')}</div>
    <div class="head">${mixInputs('plan')}<button type="button" class="btn ghost" id="mixReset">기본값으로</button></div>`;
  const section5 = errs.length ? `<section class="card" aria-label="참고 계산">${inputsCard}<ul class="errors" role="alert">${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></section>` : `
  <section class="card" aria-label="배합 LOT 현황">
    <div class="head"><h2>⑤ 보관·사용 중인 배합액 · 선입선출 순서</h2><span class="muted">기준 시각 ${esc(NOW)} · 폐기 ${count('discard')}개 · 재혼합 필요 ${count('remix')}개 · 기한 임박 ${count('soon')}개 · 사용 기한 소모 = 보관 구간별 (머문 시간 ÷ 그 온도의 사용 기한)의 합</span></div>
    <div class="scroll"><table>
      <thead><tr><th>순서</th><th>배합 LOT</th><th>배합 시각</th><th>보관 이력</th><th style="min-width:160px">사용 기한 소모 [%]</th><th>남은 시간 [h]</th><th>마지막 혼합 후 [h]</th><th>재혼합 [회]</th><th>점도 [Pa·s]</th><th>판정</th><th>조치 · 사유</th></tr></thead>
      <tbody>${active.map((r, i) => { const st = r.res.status; const usedPct = r.res.used * 100; return `<tr class="${st === 'ok' ? '' : 'warn'}">
        <td>${st === 'discard' ? '–' : i + 1}</td><td class="mono" style="white-space:nowrap"><button type="button" class="btn ghost mono" data-batch-any="${esc(r.id)}">${esc(r.id)}</button></td><td class="mono" style="white-space:nowrap">${esc(r.mixedAt.slice(5))}</td><td class="muted">${esc(histText(r.segments.map((g) => ({ ...g, h: +g.h.toFixed(1) }))))}</td>
        <td><div style="display:flex;align-items:center;gap:8px"><div class="bar"><div style="width:${Math.min(100, usedPct)}%;background:${usedPct >= 100 ? '#dc2626' : usedPct >= 80 ? '#c2410c' : '#1d4ed8'}"></div></div><span style="flex:0 0 52px">${usedPct.toFixed(0)}%</span></div></td>
        <td>${f1(r.res.remainH)}</td><td>${f1(r.sinceMixH)}</td><td>${r.remixCount} / ${state.rules.maxRemix}</td><td>${r.viscosityPaS}</td>
        <td class="${STATUS_CLASS[st]}" style="white-space:nowrap">${STATUS_INFO[st].label}</td><td class="muted">${esc(r.res.reasons.length ? r.res.reasons.join(' · ') : STATUS_INFO[st].action)}</td></tr>`; }).join('')}</tbody>
    </table></div>
    <p class="muted" style="margin:0">판정 순서: 폐기(기한 초과 · 재혼합 한도 초과 · 점도 상한 초과 · 재혼합 소진 후 침강 주기 도래) → 재혼합 필요(마지막 혼합 후 ≥ ${f1(remixH)} h) → 기한 임박(남은 시간 &lt; ${state.rules.warnH} h) → 사용 가능. 재혼합은 침강만 되돌리고 사용 기한은 되돌리지 않습니다.</p>
  </section>
  <section class="card" aria-label="참고 계산">${inputsCard}
    <div class="kpis">
      ${kpi('사용 기한 · 25 ℃', `${f1(potLifeAt(25, state.rules.base25H, state.rules.q10))} h`, '배합 직후부터')}
      ${kpi('사용 기한 · 5 ℃ 냉장', `${f1(potLifeAt(5, state.rules.base25H, state.rules.q10))} h`, `10 ℃ 낮을 때마다 ${state.rules.q10}배`)}
      ${kpi('사용 기한 · −20 ℃ 냉동', `${int(potLifeAt(-20, state.rules.base25H, state.rules.q10))} h`, 'Q10 외삽 · 실측 확인 필요')}
      ${kpi('침강 속도', `${settle.toFixed(3)} mm/h`, '스토크스 식 × (1 − φ)^4.65')}
      ${kpi('재혼합 주기', Number.isFinite(remixH) ? `${f1(remixH)} h` : '없음', `허용 침강 ${state.settle.allowMm} mm 도달 시간`)}
    </div>
    <div class="head"><h2 style="font-size:14px">배합량 시뮬레이터 · 필요한 만큼만 만들기</h2><span class="muted">사용 가능 시간 ${f1(life.hours)} h = min(사용 기한 ${f1(workLife)} h @ ${state.plan.workTempC} ℃, 재혼합 주기 ${f1(remixH)} h × (허용 ${state.rules.maxRemix}회 + 1)) · <strong class="bad">제약: ${life.limitBy === 'remix' ? '재혼합 허용 횟수(침강)' : '사용 기한(경화 진행)'}</strong></span></div>
    <p class="muted mono" style="margin:0">한 배합 사용 시간[h] = min(배합량[kg] ÷ 소비 속도[kg/h], 사용 가능 시간[h]) · 폐기량[kg/회] = 배합량 − 사용 시간 × 소비 속도 · 권장 배합량[kg] = 소비 속도 × 사용 가능 시간 × 0.8</p>
    <div class="scroll"><table><thead><tr><th>항목</th><th>현재 (${state.plan.batchKg} kg/회)</th><th>권장 (${recKg.toFixed(2)} kg/회)</th><th>단위</th></tr></thead><tbody>
      ${out('배합 횟수', cur.batches, rec.batches, '회/월')}
      ${out('폐기량', cur.wastePerMonthKg, rec.wastePerMonthKg, 'kg/월', (x) => x.toFixed(2))}
      ${out('폐기율', cur.wasteRate * 100, rec.wasteRate * 100, '%')}
      ${out('폐기량 소켓 환산', cur.wasteSocketsPerMonth, rec.wasteSocketsPerMonth, '개/월', int)}
      ${out('배합 시간', cur.mixMinPerMonth / 60, rec.mixMinPerMonth / 60, 'h/월')}
      ${out('재혼합 시간', cur.remixMinPerMonth / 60, rec.remixMinPerMonth / 60, 'h/월')}
    </tbody></table></div>
    <div class="scroll"><div style="min-width:640px">${lossChart(plan, recKg)}</div></div>
    <p class="muted" style="margin:0">배합량을 줄이면 폐기는 사라지지만 배합 횟수와 시간이 늘어납니다. 폐기가 0이 되기 시작하는 배합량(소비 속도 × 사용 가능 시간)에 안전계수 0.8을 곱한 값을 권장값으로 둡니다. 소켓 환산 = 폐기량 ÷ 소켓 1개당 사용량.</p>
  </section>`;

  $main.innerHTML = `
  ${header('배합 이력 · 관리', `<span class="muted">소재 로트 ${MATERIAL_LOTS.length}개 · 배합 배치 ${MIX_BATCHES.length}개 · 기준 시각 ${esc(NOW)}</span>`)}
  ${section1}${section2}${section3}${section4}${section5}`;

  $main.querySelector('#mixLotSel').addEventListener('change', (e) => { state.mixLot = e.target.value; state.mixSn = null; state.mixBatch = null; render(); });
  $main.querySelector('#mixSnSel').addEventListener('change', (e) => { state.mixSn = e.target.value === '' ? null : Number(e.target.value); state.mixBatch = null; render(); });
  $main.querySelectorAll('[data-batch]').forEach((b) => b.addEventListener('click', () => { state.mixBatch = b.dataset.batch; render(); }));
  $main.querySelectorAll('[data-fwd]').forEach((b) => b.addEventListener('click', () => { state.fwdLot = b.dataset.fwd; render(); $main.querySelector('[aria-label="정방향 추적"]').scrollIntoView({ block: 'start' }); }));
  $main.querySelector('#fwdSel').addEventListener('change', (e) => { state.fwdLot = e.target.value; render(); });
  $main.querySelectorAll('[data-trace]').forEach((b) => b.addEventListener('click', () => { state.mixLot = b.dataset.trace; state.mixSn = null; state.mixBatch = null; render(); window.scrollTo(0, 0); }));
  $main.querySelectorAll('[data-batch-any]').forEach((b) => b.addEventListener('click', () => { state.mixBatch = b.dataset.batchAny; render(); $main.querySelector('#batchDetail')?.scrollIntoView({ block: 'start' }); }));
  $main.querySelectorAll('input[data-lead]').forEach((el) => el.addEventListener('change', () => { state.leadDays = { ...state.leadDays, [el.dataset.lead]: Number(el.value) }; render(); }));
  $main.querySelector('#safety').addEventListener('change', (e) => { state.safetyDays = Number(e.target.value); render(); });
  $main.querySelectorAll('input[data-g]').forEach((el) => el.addEventListener('change', () => {
    const v = Number(el.value);
    state[el.dataset.g][el.dataset.k] = el.dataset.pct === '1' ? v / 100 : v;
    render();
  }));
  $main.querySelector('#mixReset')?.addEventListener('click', () => { state.rules = { ...DEFAULT_RULES }; state.settle = { ...DEFAULT_SETTLE }; state.plan = { ...DEFAULT_PLAN }; render(); });
}

// ---------- C-2. 설비 동작 분석 ----------
function loadKb() {
  try {
    const raw = window.localStorage.getItem(KB_KEY);
    if (raw) { const p = parseKnowledge(raw); if (p.records.length) return p.records; }
  } catch { /* 저장소를 못 쓰는 환경이면 예시로 시작 */ }
  return SAMPLE_RECORDS.map((r) => ({ ...r }));
}
function saveKb() {
  try { window.localStorage.setItem(KB_KEY, JSON.stringify({ records: state.kb })); return true; } catch { return false; }
}
const sec = (x) => (Math.round(x * 10) / 10).toLocaleString('ko-KR');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const LEVEL = { need: ['개선 필요', 'bad'], watch: ['병목 후보 · 기록 없음', 'bad'], info: ['참고', 'muted'] };
const STATUS = { bottleneck: '병목', near: '병목 후보', ok: '여유' };

let recCache = null;
function curEquip() { return state.equips.find((e) => e.id === state.equipSel) || state.equips[0]; }
// 업로드한 step 이름이 __proto__ 같은 값이어도 일반 키로 다루도록 프로토타입 없는 사전을 쓴다.
function editsOf(eq) { return (state.seqEdits[eq.id] ||= Object.create(null)); }
function overridesOf(eq) {
  const ov = Object.create(null);
  for (const [k, v] of Object.entries(editsOf(eq))) if (Number.isFinite(v.afterS) && v.afterS > 0) ov[k] = v.afterS;
  return ov;
}

// 블록 그림: 유닛(스테이션)별 기둥, 그 안에 동작. 유닛 테두리 = 유닛 점유 상태, 동작 테두리 = 병목 자원의 동작.
function blockSvg(an) {
  const W = 196, G = 18, CH = 26, GAP = 6, TOP = 46, PER_ROW = 6;
  const all = an.units.flatMap((u) => u.steps);
  const stations = [];
  for (const st of all) if (!stations.includes(st.unit)) stations.push(st.unit);
  const order = new Map(an.schedule.map((x, i) => [x.step, i]));
  const spanOf = new Map(an.unitSpans.map((x) => [x.unit, x]));
  const resStatus = new Map(an.units.map((u) => [u.unit, u.status]));
  const cols = stations.map((name) => ({ name, steps: all.filter((x) => x.unit === name).sort((p, q) => order.get(p.step) - order.get(q.step)), sp: spanOf.get(name) }));
  const rowsOfCols = [];
  for (let i = 0; i < cols.length; i += PER_ROW) rowsOfCols.push(cols.slice(i, i + PER_ROW));
  let y0 = 0;
  const parts = [];
  for (const row of rowsOfCols) {
    const maxN = Math.max(...row.map((c) => c.steps.length));
    const boxH = maxN * (CH + GAP) + 12;
    row.forEach((c, i) => {
      const x = G + i * (W + G);
      const st = c.sp?.status || 'ok';
      const color = st === 'bottleneck' ? '#c2410c' : st === 'near' ? '#b45309' : '#94a3b8';
      if (st !== 'ok') parts.push(`<text x="${x + W / 2}" y="${y0 + TOP - 28}" text-anchor="middle" font-size="13" font-weight="700" fill="${color}">${st === 'bottleneck' ? '병목 예상(점유)' : '병목 후보(점유)'}</text>`);
      parts.push(`<text x="${x + W / 2}" y="${y0 + TOP - 11}" text-anchor="middle" font-size="12" fill="#334155" font-weight="600">${esc(c.name)}</text>`);
      parts.push(`<rect x="${x}" y="${y0 + TOP - 4}" width="${W}" height="${boxH}" rx="6" fill="none" stroke="${color}" stroke-width="${st === 'ok' ? 1 : 2}" stroke-dasharray="${st === 'ok' ? '0' : '5 4'}"/>`);
      c.steps.forEach((s, j) => {
        const y = y0 + TOP + 4 + j * (CH + GAP);
        const fill = s.mode === '수작업' ? '#b45309' : s.type === '고정 대기' ? '#64748b' : '#1e5a7a';
        const hot = resStatus.get(resOf(s)) === 'bottleneck';
        const changed = s.timeS !== s.designS;
        const label = `${s.mode === '수작업' ? '✋ ' : ''}${s.action}`;
        const maxChars = 15;
        parts.push(`<rect x="${x + 8}" y="${y}" width="${W - 16}" height="${CH}" rx="3" fill="${fill}" stroke="${hot ? '#ea580c' : '#0f3a52'}" stroke-width="${hot ? 2.5 : 1}"><title>${esc(s.step)} ${esc(s.action)} · ${esc(resOf(s))} · ${changed ? `${sec(s.designS)} → ` : ''}${s.timeS} s</title></rect>
          <text x="${x + 14}" y="${y + CH / 2 + 4}" font-size="11" fill="#fff">${esc(label.length > maxChars ? `${label.slice(0, maxChars - 1)}…` : label)}</text>
          <text x="${x + W - 14}" y="${y + CH / 2 + 4}" text-anchor="end" font-size="11" fill="#e2e8f0">${changed ? `${sec(s.designS)}→` : ''}${s.timeS} s</text>`);
      });
      if (c.sp) parts.push(`<text x="${x + W / 2}" y="${y0 + TOP + boxH + 14}" text-anchor="middle" font-size="12" font-weight="600" fill="${color === '#94a3b8' ? '#475569' : color}">점유 ${sec(c.sp.spanS)} s${c.sp.cap > 1 ? ` ÷ ${c.sp.cap}` : ''} · CT 대비 ${Math.round(c.sp.load * 100)}%</text>`);
    });
    y0 += TOP + boxH + 30;
  }
  const width = Math.min(cols.length, PER_ROW) * (W + G) + G;
  const bn = an.units.find((u) => u.status === 'bottleneck');
  return `<svg viewBox="0 0 ${width} ${y0 + 4}" role="img" aria-label="유닛별 동작 블록 그림" style="width:100%;max-width:${width}px;height:auto">${parts.join('')}</svg>
    <div class="legend"><span><span class="swatch" style="background:#1e5a7a;box-shadow:none"></span> 자동</span><span><span class="swatch" style="background:#64748b;box-shadow:none"></span> 고정 대기</span><span><span class="swatch" style="background:#b45309;box-shadow:none"></span> ✋ 수작업</span>${bn ? `<span>주황 테두리 동작 = 병목 자원 '${esc(bn.unit)}'(부하 ${sec(bn.loadS)} s/개)</span>` : ''}<span>유닛 아래 = 부품이 그 유닛에 머무는 시간</span></div>`;
}

function ganttSvg(an) {
  const rows = an.units.map((u) => u.unit);
  const W = 960, L = 150, R = 20, RH = 30, UH = 16;
  const T = 30 + an.unitSpans.length * UH + 10;
  const H = T + rows.length * RH + 30;
  const span = Math.max(an.makespanS, 1);
  const x = (v) => L + (v / span) * (W - L - R);
  const tick = span <= 20 ? 2 : span <= 60 ? 5 : span <= 200 ? 20 : 50;
  const ticks = [];
  for (let v = 0; v <= span + 1e-9; v += tick) ticks.push(v);
  const yOf = (res) => T + rows.indexOf(res) * RH;
  const status = new Map(an.units.map((u) => [u.unit, u.status]));
  return `<svg class="gantt" viewBox="0 0 ${W} ${H}" style="width:100%;min-width:640px;height:auto" role="img" aria-label="간트 차트">
    ${ticks.map((v) => `<line x1="${x(v)}" x2="${x(v)}" y1="${T - 6}" y2="${H - 26}" stroke="#e2e8f0"/><text x="${x(v)}" y="${H - 12}" text-anchor="middle" font-size="11" fill="#64748b">${v}</text>`).join('')}
    <text x="${W - R}" y="${H - 12}" text-anchor="end" font-size="11" fill="#64748b">[s]</text>
    ${rows.map((r) => { const st = status.get(r); return `<text x="${L - 8}" y="${yOf(r) + RH / 2 + 4}" text-anchor="end" font-size="12" fill="${st === 'bottleneck' ? '#c2410c' : '#334155'}" font-weight="${st === 'ok' ? 400 : 700}">${esc(r)}</text>`; }).join('')}
    ${an.schedule.map((it) => { const y = yOf(it.resource) + 5; const w = Math.max(2, x(it.end) - x(it.start)); return `${it.waitS > 0 ? `<line x1="${x(it.start - it.waitS)}" x2="${x(it.start)}" y1="${y + 12}" y2="${y + 12}" stroke="#94a3b8" stroke-width="2" stroke-dasharray="3 3"/>` : ''}
      <rect x="${x(it.start)}" y="${y}" width="${w}" height="${RH - 10}" rx="3" fill="${it.mode === '수작업' ? '#b45309' : it.type === '고정 대기' ? '#64748b' : '#1e5a7a'}" stroke="${it.critical ? '#ea580c' : '#0f3a52'}" stroke-width="${it.critical ? 2.5 : 1}"><title>${esc(it.step)} ${esc(it.action)} ${sec(it.start)}~${sec(it.end)} s</title></rect>
      ${w > 46 ? `<text x="${x(it.start) + w / 2}" y="${y + (RH - 10) / 2 + 4}" text-anchor="middle" font-size="11" fill="#fff">${esc(it.action.length > Math.floor(w / 7) ? `${it.action.slice(0, Math.max(2, Math.floor(w / 7) - 1))}…` : it.action)}</text>` : ''}`; }).join('')}
    <text x="${L}" y="14" font-size="11" fill="#64748b">1개 처리 시간 ${sec(an.makespanS)} s · 설비 CT ${sec(an.ctS)} s/개 · 위 줄 = 유닛 점유(부품이 머무는 시간)</text>
    ${an.unitSpans.map((sp, k) => { const y = 24 + k * UH; const c = sp.status === 'bottleneck' ? '#ea580c' : sp.status === 'near' ? '#b45309' : '#94a3b8'; return `<text x="${L - 8}" y="${y + 10}" text-anchor="end" font-size="11" fill="${c}" font-weight="${sp.status === 'ok' ? 400 : 700}">${esc(sp.unit)} 점유${sp.cap > 1 ? ` ÷ ${sp.cap}` : ''}</text><rect x="${x(sp.start)}" y="${y + 2}" width="${Math.max(2, x(sp.end) - x(sp.start))}" height="${UH - 6}" rx="2" fill="${c}" opacity="0.55"><title>${esc(sp.unit)} ${sec(sp.start)}~${sec(sp.end)} s = ${sec(sp.spanS)} s</title></rect><text x="${x(sp.end) + 4}" y="${y + 10}" font-size="10" fill="${c}">${sec(sp.spanS)} s</text>`; }).join('')}
  </svg>`;
}

function designSection(eq) {
  let dc;
  try { dc = designChecks(eq.steps, { pipeline: state.seqPipeline }); } catch (err) { return `<section class="card"><ul class="errors"><li>${esc(err.message)}</li></ul></section>`; }
  const an = dc.base;
  const types = Object.entries(an.byType).sort((a, b) => b[1].totalS - a[1].totalS);
  const st = dc.station;
  return `
  <section class="card" aria-label="설계 점검">
    <div class="head"><h2>설계 점검 · Sequence 구조로 찾는 개선 후보</h2><span class="muted">과거 기록이 없어도 적용 · 효과는 해당 시간을 0으로 두고 다시 계산한 값 · 설계값 기준</span></div>
    ${st ? `<div class="cause"><span class="rank hot">!</span><div style="flex:1"><strong style="font-size:14px">CT는 '${esc(st.unit)}' 점유 시간 ${sec(st.spanS)} s가 정합니다${st.cap > 1 ? ` (수용 ${st.cap}개)` : ''}</strong>
      <div class="muted">점유 시간 중 측정·연산(본 작업) ${sec(st.coreS)} s(${pct(st.coreShare, 0)}) · 나머지 ${sec(st.spanS - st.coreS)} s는 이송·접촉·대기. 같은 유닛을 하나 더 두면(셔틀·nest 이중화) CT ${sec(an.ctS)} → <strong>${sec(st.doubledCt)} s/개</strong> (다음 제약: ${esc(st.nextLimit)})</div></div></div>` : ''}
    ${dc.items.length ? `<div class="scroll"><table><thead><tr><th>동작</th><th>유닛 / 자원</th><th>분류</th><th>시간 [s]</th><th>없앴을 때 CT 감소 [s/개]</th><th>없앴을 때 1개 처리 시간 감소 [s]</th><th>검토</th></tr></thead><tbody>
      ${dc.items.map((it) => `<tr class="${it.ctGainS > 1e-6 ? 'warn' : ''}"><td><strong>${esc(it.step)} ${esc(it.action)}</strong></td><td>${esc(it.station)} / ${esc(it.resource)}</td><td>${it.kind === 'manual' ? '<span class="tag manual">✋ 수작업</span>' : '<span class="tag dwell">고정 대기</span>'}</td><td>${sec(it.timeS)}</td><td class="${it.ctGainS > 1e-6 ? 'bad' : 'muted'}">${it.ctGainS > 1e-6 ? sec(it.ctGainS) : '0 (CT 영향 없음)'}</td><td>${sec(it.leadGainS)}</td><td>${esc(it.advice)}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted" style="margin:0">고정 대기·수작업으로 분류된 동작이 없습니다(type·mode 열을 채우면 점검합니다).</p>'}
    <div class="scroll"><table><thead><tr><th>동작 분류</th><th>동작 수 [개]</th><th>시간 합 [s]</th><th>그중 임계 경로 [s]</th><th>1개 처리 시간 대비 [%]</th></tr></thead><tbody>
      ${types.map(([k, v]) => `<tr><td>${k === '수작업' ? '<span class="tag manual">✋ 수작업</span>' : k === '고정 대기' ? '<span class="tag dwell">고정 대기</span>' : esc(k)}</td><td>${v.count}</td><td>${sec(v.totalS)}</td><td>${sec(v.criticalS)}</td><td>${pct(v.criticalS / an.makespanS, 0)}</td></tr>`).join('')}
    </tbody></table></div>
  </section>`;
}

// ---------- C-③. 비가동 분석 ----------
const FLAG_STYLE = { enforce: ['수행 강화', '#b91c1c'], shorten: ['지침 시간 축소 검토', '#15803d'], improve: ['방법 개선', '#b45309'], check: ['확인 필요', '#6b7280'], few: ['실측 부족', '#6b7280'], smed: ['외부 작업 전환', '#7c3aed'], auto: ['Auto kit 후보', '#1d4ed8'] };
const DT_TEMPLATE = 'instruction,category,task,std_min,actual_min,samples,mode,internal,externalizable,auto_kit,freq_per_month,issues,note\n';

function renderDown() {
  const d = state.dt;
  const { tasks, errors } = parseDowntimeCsv(d.csv);
  const msg = d.msg;
  d.msg = null;
  let body = '';
  if (errors.length) body = `<ul class="errors" role="alert">${errors.slice(0, 12).map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`;
  else {
    let a;
    try { a = analyzeDowntime(tasks, { planHours: state.hours, autoRemainPct: d.autoRemainPct }); } catch (err) { a = null; body = `<ul class="errors"><li>${esc(err.message)}</li></ul>`; }
    if (a) {
      let pb = null;
      try { pb = autoKitPayback({ saveHoursPerMonth: a.autoSaveH, lossWonPerHour: d.lossWonPerHour, investM: d.kitInvestM }); } catch (err) { pb = { error: err.message }; }
      const maxCat = Math.max(...a.byCategory.map((c) => c.monthlyH), 1e-9);
      const fc = a.flagCounts;
      const flagBadges = (flags) => flags.map((f) => `<span class="tag" style="background:${FLAG_STYLE[f.code][1]}1a;color:${FLAG_STYLE[f.code][1]};border-color:${FLAG_STYLE[f.code][1]}55" title="${esc(f.detail)}">${FLAG_STYLE[f.code][0]}</span>`).join(' ');
      const barColor = (t) => (t.flags[0] ? FLAG_STYLE[t.flags[0].code][1] : '#94a3b8');
      body = `
  <section class="kpis" aria-label="비가동 지표">
    ${kpi('월 비가동 [h/월]', f1(a.monthlyH), `실측 기준(실측 없으면 지침) · 지침 기준 ${f1(a.monthlyStdH)} h/월`)}
    ${kpi('비가동률 [%]', pct(a.downRate), `월 계획 가동 ${int(state.hours)} h/월 대비`, a.downRate > 0.05)}
    ${kpi('개선 후 [h/월]', f1(a.afterH), `외부 작업 전환 −${f1(a.smedSaveH)} · Auto kit −${f1(a.autoSaveH)} · 수행 강화 +${f1(a.enforceAddH)} h/월`)}
    ${kpi('가동률 개선 [%p]', `+${(a.availabilityGain * 100).toFixed(2)}`, `수행 강화 ${fc.enforce || 0}건 · 축소 검토 ${fc.shorten || 0}건 · 방법 개선 ${fc.improve || 0}건`)}
  </section>
  <section class="card" aria-label="분류별 비가동">
    <div class="head"><h2>분류별 월 비가동 [h/월]</h2><span class="muted">지침별 (설비 정지 중 작업 시간 × 수행 횟수) 합</span></div>
    ${a.byCategory.map((c) => `<div style="display:flex;align-items:center;gap:10px;font-size:13px"><span style="flex:0 0 110px">${esc(c.category)}</span><div class="bar"><div style="width:${(c.monthlyH / maxCat) * 100}%;background:#1d4ed8"></div></div><span style="flex:0 0 120px">${f1(c.monthlyH)} h/월 (${pct(c.monthlyH / a.monthlyH, 0)})</span></div>`).join('')}
  </section>
  ${a.groups.map((g, gi) => `
  <section class="card" aria-label="${esc(g.instruction)}">
    <div class="head"><h2>${esc(g.instruction)}</h2><span class="muted">${esc(g.category)} · ${f1(g.freq)} 회/월 · 지침 ${int(g.stdMin)} min · 실측 ${int(g.effMin)} min · 설비 정지 ${int(g.internalEffMin)} min/회 → 월 ${f1(g.monthlyH)} h</span>
      <button type="button" class="btn ghost" data-dtopen="${gi}">${d.open === String(gi) ? '작업 표 접기' : '작업 표 펼치기'}</button></div>
    <div class="alloc" aria-label="지침 시간 배분">${g.tasks.map((t) => `<span style="flex:${t.stdMin};background:${barColor(t)}" class="${t.mode === '수작업' ? 'hand' : ''}" title="${esc(t.task)} · 지침 ${f1(t.stdMin)} min${t.actualMin !== null ? ` · 실측 ${f1(t.actualMin)} min` : ''}">${t.stdMin / g.stdMin >= 0.06 ? esc(t.task.length > 10 ? `${t.task.slice(0, 9)}…` : t.task) : ''}</span>`).join('')}</div>
    <div class="alloc thin" aria-label="실측 시간 배분">${g.tasks.map((t) => `<span style="flex:${t.effMin};background:${barColor(t)}" class="${t.mode === '수작업' ? 'hand' : ''}" title="${esc(t.task)} · 실측 ${f1(t.effMin)} min"></span>`).join('')}<span style="flex:${Math.max(0, g.stdMin - g.effMin)};background:transparent"></span></div>
    <div class="legend"><span>위: 지침 ${int(g.stdMin)} min · 아래: 실측 ${int(g.effMin)} min(같은 축척)</span>${Object.entries(FLAG_STYLE).filter(([k]) => g.tasks.some((t) => t.flags.some((f) => f.code === k))).map(([, [l, c]]) => `<span><span class="swatch" style="background:${c};box-shadow:none"></span> ${l}</span>`).join('')}<span><span class="swatch hand" style="background:#94a3b8;box-shadow:none"></span> 빗금 = 수작업</span></div>
    ${d.open === String(gi) ? `<div class="scroll"><table><thead><tr><th>작업</th><th>방식</th><th>설비 상태</th><th>지침 [min]</th><th>실측 [min]</th><th>실측 ÷ 지침 [%]</th><th>관련 고장·불량 [건]</th><th>판정</th><th>근거</th></tr></thead><tbody>
      ${g.tasks.map((t) => `<tr class="${t.flags.some((f) => f.code === 'enforce') ? 'warn' : ''}"><td><strong>${esc(t.task)}</strong>${t.note ? `<div class="muted">${esc(t.note)}</div>` : ''}</td><td>${t.mode === '수작업' ? '<span class="tag manual">✋ 수작업</span>' : '⚙ 자동'}</td><td>${t.internal ? (t.externalizable ? '정지 중 → <strong>미리 가능</strong>' : '정지 중') : '가동 중 가능'}</td><td>${f1(t.stdMin)}</td><td>${t.actualMin !== null ? `${f1(t.actualMin)} <span class="muted">(${t.samples}회)</span>` : '–'}</td><td>${t.ratio !== null ? pct(t.ratio, 0) : '–'}</td><td>${t.issues ?? '–'}</td><td>${flagBadges(t.flags) || '–'}</td><td class="muted">${t.flags.map((f) => esc(f.detail)).join('<br>')}</td></tr>`).join('')}
    </tbody></table></div>` : ''}
  </section>`).join('')}
  <section class="card" aria-label="정지 시간 단축 요약">
    <div class="head"><h2>정지 시간 단축 · 외부 작업 전환(SMED)과 Auto kit</h2><span class="muted">Auto kit 적용 후 남는 비율·투자비·손실 단가는 가정값</span></div>
    <div class="scroll"><table><thead><tr><th>지침</th><th>횟수 [회/월]</th><th>현재 정지 [min/회]</th><th>외부 작업 전환 후 [min/회]</th><th>Auto kit 후 [min/회]</th><th>수행 강화 증가 [min/회]</th><th>개선 후 [min/회]</th><th>월 절감 [h/월]</th></tr></thead><tbody>
      ${a.groups.map((g) => `<tr><td><strong>${esc(g.instruction)}</strong></td><td>${f1(g.freq)}</td><td>${f1(g.internalEffMin)}</td><td>${f1(g.afterSmedMin)}</td><td>${f1(g.afterSmedMin - g.autoSaveMin)}</td><td>${g.enforceAddMin > 0 ? `+${f1(g.enforceAddMin)}` : '0'}</td><td><strong>${f1(g.afterAutoMin)}</strong></td><td>${f1(g.monthlyH - g.afterH)}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="head">
      <label class="f">Auto kit 후 남는 시간 [%] <input type="number" class="cap-in" data-dt="autoRemainPct" min="0" max="100" step="5" value="${d.autoRemainPct}"></label>
      <label class="f">시간당 정지 손실 [원/h] <input type="number" class="cap-in" data-dt="lossWonPerHour" min="1" step="100000" value="${d.lossWonPerHour}"></label>
      <label class="f">Auto kit 투자비 [백만원] <input type="number" class="cap-in" data-dt="kitInvestM" min="0" step="10" value="${d.kitInvestM}"></label>
      <span>${pb.error ? `<span class="bad">${esc(pb.error)}</span>` : `Auto kit 절감 ${f1(a.autoSaveH)} h/월 × ${int(d.lossWonPerHour)} 원/h = <strong>${f1(pb.gainWon / 1e6)} 백만원/월</strong> → 회수 기간 <strong>${Number.isFinite(pb.months) ? `${f1(pb.months)} 개월` : '회수 불가'}</strong>`}</span>
    </div>
    <div class="head">
      <label class="f">라인 CAPA 단계 <select id="dtStep">${state.steps.map((x) => `<option ${x.name === d.lineStep ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <button type="button" class="btn ghost" id="dtApply">계획 정지 ${f1(a.afterH)} h/월 · 가동률 +${(a.availabilityGain * 100).toFixed(2)}%p를 라인 CAPA에 반영 →</button>
      ${(() => { const ap = state.dtApplied[d.lineStep]; const cur = state.steps.find((x) => x.name === d.lineStep); return ap && cur && Math.abs(cur.availability - ap.result) < 1e-9 ? `<span class="muted">이미 반영됨: ${pct(ap.base)} → ${pct(ap.result)} · 다시 누르면 지금 개선분으로 바꿔 끼움(누적 안 함)</span>` : ''; })()}
      <span class="muted">라인 가동률(계획 정지 + 고장)에 개선분만 더하고(최대 99%), 그 단계의 계획 정지 시간·횟수를 개선 후 값으로 바꿉니다(시뮬레이션에서 정해진 간격으로 멈춤)</span>
    </div>
  </section>`;
      state.dtGain = a.availabilityGain;
      state.dtAfter = { h: a.afterH, events: a.eventsPerMonth };
    }
  }
  $main.innerHTML = `
  ${header('CAPA 시뮬레이터 · 비가동 분석', capaSeg())}
  ${conclusionBar()}
  <section class="card" aria-label="작업 지침 등록">
    <div class="head"><h2>작업 지침 · ${esc(d.name)}</h2><span class="muted">정기 PM·모델 교체·소모품 교체 지침을 작업 단위로 · 파일은 브라우저 안에서만 처리 · 예시는 합성</span>
      <div class="controls"><label class="btn" for="dtCsv">작업 지침 CSV 불러오기</label><input id="dtCsv" type="file" accept=".csv,text/csv" hidden><button type="button" class="btn ghost" id="dtSample">예시로</button><button type="button" class="btn ghost" id="dtTpl">빈 양식 받기</button></div></div>
    <p class="muted mono" style="margin:0;line-height:1.6">필수 열: instruction(지침), category(${DT_CATEGORIES.join('·')}), task(작업), std_min(지침 시간[min]), mode(자동/수작업), internal(설비 정지 중에만 가능 Y/N), freq_per_month(수행 횟수[회/월]) · 선택 열: actual_min(실측 평균[min]), samples(실측 횟수[회]), externalizable(미리 할 수 있음 Y/N), auto_kit(자동 교체로 대체 가능 Y/N), issues(관련 고장·불량[건]), note</p>
    <p class="muted" style="margin:0">판정: 실측 ÷ 지침 &lt; 50% → 관련 고장·불량 있으면 <strong>수행 강화</strong>(생략·약식 의심), 없으면 <strong>지침 시간 축소 검토</strong> · &gt; 130% → <strong>방법 개선</strong> · 실측 3회 미만은 보류. 시간만으로는 '지침이 과한지, 건너뛴 건지' 알 수 없어 관련 고장·불량 건수를 함께 봅니다.</p>
    ${msg ? `<ul class="${msg.ok ? 'okbox' : 'errors'}" role="status">${msg.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}
  </section>
  ${body}`;
  bindCapaSeg();
  $main.querySelector('#dtSample').addEventListener('click', () => { state.dt.csv = SAMPLE_DT; state.dt.name = '소켓 검사기 D 작업 지침(합성 예시)'; render(); });
  $main.querySelector('#dtTpl').addEventListener('click', () => download('downtime_template.csv', `${DT_TEMPLATE}${SAMPLE_DT.split('\n').slice(1, 4).join('\n')}\n`, 'text/csv'));
  $main.querySelector('#dtCsv').addEventListener('change', (e) => readText(e.target.files[0], (text, file) => {
    const p = parseDowntimeCsv(text);
    if (p.errors.length) { state.dt.msg = { ok: false, lines: [`${file.name}: 불러오지 않았습니다.`, ...p.errors.slice(0, 8), ...(p.errors.length > 8 ? [`외 ${p.errors.length - 8}건`] : [])] }; render(); return; }
    state.dt.csv = text;
    state.dt.name = file.name.slice(0, 80);
    state.dt.msg = { ok: true, lines: [`작업 ${p.tasks.length}개를 불러왔습니다.`] };
    render();
  }));
  $main.querySelectorAll('[data-dtopen]').forEach((b) => b.addEventListener('click', () => { state.dt.open = state.dt.open === b.dataset.dtopen ? '' : b.dataset.dtopen; render(); }));
  $main.querySelectorAll('[data-dt]').forEach((el) => el.addEventListener('change', () => { state.dt[el.dataset.dt] = Number(el.value); render(); }));
  $main.querySelector('#dtStep')?.addEventListener('change', (e) => { state.dt.lineStep = e.target.value; });
  $main.querySelector('#dtApply')?.addEventListener('click', () => {
    const st = state.steps.find((x) => x.name === state.dt.lineStep);
    // 같은 단계에 다시 반영하면 이전 반영분을 바꿔 끼운다(누적 금지). 기준은 처음 반영 전 가동률.
    if (st) {
      const prev = state.dtApplied[st.name];
      const base = prev && Math.abs(st.availability - prev.result) < 1e-9 ? prev.base : st.availability;
      // 개선분은 부호 그대로(수행 강화로 정지가 늘면 가동률도 내려감). 상한 99%, 그리고 계획 정지 몫(계획 정지 ÷ 월 가동 시간)을 넘지 않게.
      if (state.dtAfter) { st.plannedH = Math.round(state.dtAfter.h * 10) / 10; st.plannedPerMonth = pmCount(state.dtAfter.events, st.plannedH); }
      const room = state.hours > 0 ? 1 - (st.plannedH || 0) / state.hours : 1;
      const result = Math.max(0.01, Math.min(0.99, room, base + (state.dtGain || 0)));
      st.availability = result;
      state.dtApplied[st.name] = { base, gain: state.dtGain || 0, result };
    }
    state.capaView = 'line';
    render();
  });
}

function renderSeq() {
  const eq = curEquip();
  const ov = overridesOf(eq);
  const ef = improvementEffect(eq.steps, ov, { pipeline: state.seqPipeline });
  const an = ef.after;
  const unitStatus = new Map(an.units.map((u) => [u.unit, u]));
  const edits = editsOf(eq);
  const sameEquip = new Set([eq.name, ...(eq.aliases || [])]);
  const kb = state.kb.filter((r) => !sameEquip.has(r.equipment));
  // 권고는 설계값과 기록에만 달려 있으므로, 개선값을 바꿀 때마다 다시 계산하지 않는다.
  const recKey = `${eq.id}|${state.kbVersion}|${eq.steps.length}|${state.seqPipeline}`;
  if (!recCache || recCache.key !== recKey) recCache = { key: recKey, rec: recommend(eq.steps, kb, { pipeline: state.seqPipeline }) };
  const rec = recCache.rec;
  const changed = Object.keys(ov).length > 0;
  const hasImg = !!eq.drawing;
  const view = hasImg && state.drawView === 'image' ? 'image' : 'auto';
  const lineSteps = state.steps.map((s) => s.name);
  const msg = state.seqMsg;
  state.seqMsg = null;
  const shown = filterRecords(state.kb, state.kbFilter).sort((a, b) => (b.actionDate || b.date).localeCompare(a.actionDate || a.date));

  $main.innerHTML = `
  ${header('CAPA 시뮬레이터 · 설비 동작 분석', capaSeg())}
  ${conclusionBar()}
  <section class="card" aria-label="설비 등록">
    <div class="head"><h2>설비 선택 · 등록</h2><span class="muted">Sequence CSV 머리글: step,unit,action,time_s (필수) · qty,x_pct,y_pct,resource,after (선택 · resource = 실제 동작 자원, after = 선행 step ; 구분) · 파일은 브라우저 안에서만 처리</span></div>
    <div class="head">
      <label class="f">설비 <select id="eqSel">${state.equips.map((e) => `<option value="${esc(e.id)}" ${e.id === eq.id ? 'selected' : ''}>${esc(e.name)} · 동작 ${e.steps.length}개</option>`).join('')}</select></label>
      <label class="f">새 설비 이름 <input type="text" id="eqName" maxlength="60" placeholder="예: 신규 검사기 C 설계안"></label>
      <label class="btn" for="seqCsv">Sequence CSV 등록</label><input id="seqCsv" type="file" accept=".csv,text/csv" hidden>
      <label class="btn ghost" for="drwImg">도면 이미지 붙이기</label><input id="drwImg" type="file" accept="image/png,image/jpeg,image/webp" hidden>
      <button type="button" class="btn ghost" id="tplCsv">예시 CSV 받기</button>
    </div>
    ${msg ? `<ul class="${msg.ok ? 'okbox' : 'errors'}" role="status">${msg.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}
  </section>
  <section class="kpis" aria-label="설비 지표">
    ${kpi('설비 CT [s/개]', `${changed ? `${sec(ef.before.ctS)} → ` : ''}${sec(an.ctS)}`, an.ctBy.kind === 'unit' ? `유닛 점유 시간이 정함: ${esc(an.ctBy.name)}` : an.ctBy.kind === 'resource' ? `자원 부하가 정함: ${esc(an.ctBy.name)}` : '한 번에 1개 → 1개 처리 시간', changed && ef.ctDeltaS < 0 ? false : an.units.some((u) => u.status === 'near'))}
    ${kpi('시간당 처리량 [개/h]', `${changed ? `${int(ef.before.uph)} → ` : ''}${int(an.uph)}`, changed ? `${ef.uphDeltaPct >= 0 ? '+' : ''}${ef.uphDeltaPct.toFixed(1)}%` : '3600 ÷ CT')}
    ${kpi(an.ctBy.kind === 'unit' ? '병목 유닛(점유)' : '병목 자원', esc(an.bottleneck), ef.bottleneckMoved ? `개선 후 ${esc(ef.before.bottleneck)} → ${esc(an.bottleneck)}로 이동` : `병목 후보(CT 대비 ≥ 85%, 자원·유닛) ${an.nearCount}개`, true)}
    ${kpi('1개 처리 시간 [s]', `${changed ? `${sec(ef.before.makespanS)} → ` : ''}${sec(an.makespanS)}`, `선후 관계·자원 점유 반영 · 자원 대기 합 ${sec(an.resourceWaitS)} s`)}
    ${kpi('유닛 밸런스 [%]', pct(an.unitBalance), 'Σ 유닛 점유 ÷ (유닛 수 × CT) · 스테이션 간 일 배분')}
  </section>
  <section class="card" aria-label="간트 차트">
    <div class="head"><h2>1개 처리 일정 · 간트 차트</h2>
      <div class="seg" role="group" aria-label="설비 방식"><button type="button" data-pipe="1" aria-pressed="${state.seqPipeline}">여러 개 동시 진행(인덱스)</button><button type="button" data-pipe="0" aria-pressed="${!state.seqPipeline}">한 번에 1개만</button></div>
      <span class="muted">주황 테두리 = 임계 경로(1개 처리 시간을 정하는 동작 사슬) · 회색 점선 = 자원 대기 · 막대 색: 파랑 자동 · 회색 고정 대기 · 갈색 수작업 · CT ${state.seqPipeline ? '= max(자원 부하, 유닛 점유 ÷ 수용 개수)' : '= 1개 처리 시간'}</span></div>
    <div class="scroll">${ganttSvg(an)}</div>
  </section>
  <section class="card" aria-label="동작 그림">
    <div class="head"><h2>동작 그림 · 병목 위치</h2>
      ${hasImg ? `<div class="seg" role="group" aria-label="그림 종류"><button type="button" data-dv="auto" aria-pressed="${view === 'auto'}">블록 그림</button><button type="button" data-dv="image" aria-pressed="${view === 'image'}">도면</button></div>` : '<span class="muted">도면 이미지를 붙이면 그 위에 병목 위치를 표시합니다</span>'}
      <span class="muted">유닛 테두리: 주황 점선 = 병목 예상 · 갈색 점선 = 병목 후보(CT 대비 ≥ 85%) · 개선값이 있으면 "설계값 → 개선값"</span></div>
    ${view === 'auto' ? `<div class="scroll">${blockSvg(an)}</div>` : `
      <div class="head"><label class="f">위치 지정할 동작 <select id="placeSel"><option value="">선택 안 함</option>${eq.steps.map((st) => `<option value="${esc(st.step)}" ${state.placeStep === st.step ? 'selected' : ''}>${esc(st.step)} · ${esc(st.unit)} / ${esc(st.action)}${st.x === null ? ' (미지정)' : ''}</option>`).join('')}</select></label><span class="muted">동작을 고른 뒤 도면을 누르면 그 자리에 표시합니다</span></div>
      <div class="drw" id="drw"><img id="drwShow" alt="${esc(eq.name)} 도면">${an.units.flatMap((u) => u.steps).filter((st) => st.x !== null).map((st) => { const u = unitStatus.get(resOf(st)); return `<span class="pin ${u.status}" style="left:${st.x}%;top:${st.y}%">${esc(st.action)} ${sec(st.timeS)} s${u.status === 'bottleneck' ? ' · 병목' : u.status === 'near' ? ' · 후보' : ''}</span>`; }).join('')}</div>`}
  </section>
  <section class="card" aria-label="동작별 시간과 개선 입력">
    <div class="head"><h2>동작별 시간 · 개선 입력</h2><span class="muted">개선 후 시간[s]을 넣으면 바로 다시 계산 · 조치 내용까지 적은 행만 기록으로 저장</span>
      <div class="controls"><button type="button" class="btn" id="saveRec">개선 기록 저장</button><button type="button" class="btn ghost" id="clearEd">입력 지우기</button></div></div>
    <div class="head audit" aria-label="조치 이력">
      <strong style="font-size:13px">조치 이력(저장 시 필수)</strong>
      <label class="f">조치 담당자 <input type="text" data-au="owner" maxlength="60" value="${esc(state.audit.owner)}" placeholder="예: 설비기술 홍길동"></label>
      <label class="f">조치 일자 <input type="date" data-au="actionDate" value="${esc(state.audit.actionDate || today())}" max="${today()}"></label>
      <label class="f">업체명(외부 조치 시) <input type="text" data-au="vendor" maxlength="60" value="${esc(state.audit.vendor)}" placeholder="사내 조치면 비움"></label>
      <label class="f">작업 시간 [h] <input type="number" class="cap-in" data-au="workHours" min="0.1" step="0.5" value="${esc(String(state.audit.workHours))}"></label>
    </div>
    <div class="scroll"><table><thead><tr><th>유닛</th><th>자원</th><th>step</th><th>선행 동작</th><th>동작</th><th>분류</th><th>설계값 [s]</th><th>개선 후 [s]</th><th style="min-width:260px">조치 내용</th><th>시작 ~ 끝 [s]</th><th>자원 부하 [s/개]</th><th>자원 부하율 [%]</th><th>상태</th></tr></thead><tbody>
    ${eq.steps.map((st, si) => { const u = unitStatus.get(resOf(st)); const e = edits[st.step] || {}; const sc = an.schedule[si]; return `<tr class="${u.status === 'ok' ? '' : 'warn'}"><td>${esc(st.unit)}</td><td>${esc(resOf(st))}${u.qty > 1 ? ` × ${u.qty}` : ''}</td><td class="mono">${esc(st.step)}</td><td class="mono">${st.after ? esc(st.after.join(', ')) || '–' : si ? esc(eq.steps[si - 1].step) : '–'}</td><td><strong>${esc(st.action)}</strong></td><td>${st.mode === '수작업' ? '<span class="tag manual">✋ 수작업</span>' : st.type === '고정 대기' ? '<span class="tag dwell">고정 대기</span>' : esc(st.type || '–')}</td><td>${sec(st.timeS)}</td>
      <td><input type="number" class="cap-in" min="0.1" step="0.1" data-after="${esc(st.step)}" value="${Number.isFinite(e.afterS) ? e.afterS : ''}" aria-label="${esc(st.action)} 개선 후 시간 [s]"></td>
      <td><input type="text" style="width:100%" maxlength="500" data-note="${esc(st.step)}" value="${esc(e.note || '')}" placeholder="예: 대기 시간 센서 확인 방식으로 변경" aria-label="${esc(st.action)} 조치 내용"></td>
      <td class="${sc.critical ? 'bad' : ''}">${sc.start.toFixed(2)} ~ ${sc.end.toFixed(2)}${sc.waitS > 0 ? ` <span class="muted">(대기 ${sc.waitS.toFixed(2)})</span>` : ''}</td><td>${sec(u.loadS)}</td><td>${pct(u.load, 0)}</td><td class="${u.status === 'ok' ? '' : 'bad'}">${STATUS[u.status]}</td></tr>`; }).join('')}
    </tbody></table></div>
    <div class="head"><label class="f">라인 CAPA 단계 <select id="lineStep">${lineSteps.map((n) => `<option ${n === (state.reflectStep || '⑧ 검사') ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
      <button type="button" class="btn ghost" id="toLine">이 설비 CT를 라인 사이클타임으로 반영 →</button>
      <span class="muted">${sec(an.ctS)} s/개 ÷ 60 [s/min] = ${(an.ctS / 60).toFixed(3)} min/개·대 (설비 1대 기준)</span></div>
    ${(() => { const target = state.steps.find((x) => x.name === (state.reflectStep || '⑧ 검사')); if (!target) return ''; const ratio = an.ctS / 60 / target.ctMin; const far = ratio < 0.5 || ratio > 2; return `<div class="${far ? 'errors' : 'okbox'}" style="list-style:none" role="status">현재 ${esc(target.name)} ${target.ctMin.toFixed(3)} min/개·대 → 반영 시 ${(an.ctS / 60).toFixed(3)} min/개·대 (${ratio.toFixed(2)}배)${far ? ' · 차이가 2배를 넘습니다. 같은 설비·같은 제품 기준인지 확인하세요(예시 설비 D는 동작 분석용 합성 예시라 라인 ⑧ 검사 값과 기준이 다릅니다). 그래도 반영하려면 버튼을 한 번 더 누르세요.' : ''}</div>`; })()}
  </section>
  ${designSection(eq)}
  <section class="card" aria-label="설계 단계 권고">
    <div class="head"><h2>설계 단계 권고 · 과거 개선 기록 ${int(kb.length)}건 검색 · ${state.seqPipeline ? '병목 자원 기준' : '임계 경로 기준'}</h2>
      <span class="muted">설계값 기준 · 같은 설비의 기록은 제외 · 동작 이름 유사도(동의어 포함)로 찾은 규칙 기반 권고이며 LLM 판단이 아님</span>
      <div class="controls"><button type="button" class="btn ghost" id="copyPrompt">LLM용 질문 복사</button></div></div>
    ${rec.items.length ? rec.items.map((it) => `<div class="cause"><span class="rank ${it.level === 'info' ? '' : 'hot'}">${it.level === 'need' ? '!' : it.level === 'watch' ? '?' : 'i'}</span><div style="flex:1">
      <div class="head" style="gap:8px"><strong style="font-size:14px">${esc(it.unit)} / ${esc(it.action)} · ${sec(it.timeS)} s</strong><span class="${LEVEL[it.level][1]}">${LEVEL[it.level][0]}</span><span class="muted">유닛 부하율 ${pct(it.unitLoad, 0)} (${STATUS[it.unitStatus]})${it.estS ? ` · 과거 비율 적용 시 ${sec(it.timeS)} → ${sec(it.estS)} s` : ''}</span></div>
      ${it.level === 'watch' ? '<div class="muted">비슷한 과거 기록이 없습니다. 병목 유닛의 가장 긴 동작이므로 설계 검토 때 시간 근거(모터 속도·대기 시간·측정 시간)를 먼저 확인하세요.</div>' : ''}
      ${it.matches.map((m) => `<div class="muted" style="margin-top:4px">· 유사도 ${pct(m.score, 0)} — ${esc(m.r.equipment)} ${esc(m.r.unit)}/${esc(m.r.action)} ${sec(m.r.beforeS)} → ${sec(m.r.afterS)} s (조치 ${esc(m.r.actionDate || m.r.date)}${m.r.owner ? ` · ${esc(m.r.owner)}` : ''}${m.r.vendor ? ` · ${esc(m.r.vendor)}` : ''}): ${esc(m.r.note)}</div>`).join('')}
    </div></div>`).join('') : '<p class="muted" style="margin:0">권고할 동작이 없습니다.</p>'}
    ${rec.expected ? `<div style="font-size:13px">'개선 필요' 동작에 과거 개선 비율을 적용하면 설비 CT ${sec(rec.analysis.ctS)} → <strong>${sec(rec.expected.ctS)} s/개</strong>, 다음 병목 유닛 <strong>${esc(rec.expected.bottleneck)}</strong> (예상치 · 같은 조치가 이 설비에도 통한다는 가정)</div>` : ''}
    <textarea id="promptBox" class="mono" rows="6" readonly hidden aria-label="LLM용 질문"></textarea>
  </section>
  <section class="card" aria-label="개선 기록">
    <div class="head"><h2>개선 기록 · ${int(state.kb.length)}건</h2><span class="muted">이 브라우저에만 저장 · 팀 공유는 JSON 내보내기/불러오기 · (합성) = 예시 기록</span>
      <div class="controls"><button type="button" class="btn ghost" id="kbOut">JSON 내보내기</button><label class="btn ghost" for="kbIn">JSON 불러오기</label><input id="kbIn" type="file" accept=".json,application/json" hidden><button type="button" class="btn ghost" id="kbReset">예시로 초기화</button></div></div>
    <div class="head" aria-label="이력 검색">
      <label class="f">검색 <input type="search" id="kbQ" value="${esc(state.kbFilter.q)}" placeholder="설비·동작·조치·담당자·업체 (띄어쓰기 = 모두 포함)"></label>
      <label class="f">조치 일자 <input type="date" id="kbFrom" value="${esc(state.kbFilter.from)}"> ~ <input type="date" id="kbTo" value="${esc(state.kbFilter.to)}"></label>
      <span class="muted">${int(shown.length)}건 표시</span>
    </div>
    <div class="scroll"><table><thead><tr><th>조치 일자</th><th>설비</th><th>유닛 / 동작</th><th>개선 전 → 후 [s]</th><th>단축 [%]</th><th>조치 내용</th><th>조치 담당자</th><th>업체</th><th>작업 시간 [h]</th><th>기록일</th></tr></thead><tbody>
    ${shown.map((r) => `<tr><td>${esc(r.actionDate || r.date)}</td><td>${esc(r.equipment)}${r.synthetic ? ' <span class="muted">(합성)</span>' : ''}</td><td>${esc(r.unit)} / ${esc(r.action)}</td><td>${sec(r.beforeS)} → ${sec(r.afterS)}</td><td>${pct(1 - r.afterS / r.beforeS, 0)}</td><td>${esc(r.note)}</td><td>${r.owner ? esc(r.owner) : '<span class="bad">미기록</span>'}</td><td>${r.vendor ? esc(r.vendor) : '<span class="muted">사내</span>'}</td><td>${Number.isFinite(r.workHours) ? f1(r.workHours) : '–'}</td><td>${esc(r.date)}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">조건에 맞는 기록이 없습니다.</td></tr>'}
    </tbody></table></div>
  </section>`;

  bindCapaSeg();
  const img = $main.querySelector('#drwShow');
  if (img) img.src = eq.drawing;
  $main.querySelector('#eqSel').addEventListener('change', (e) => { state.equipSel = e.target.value; state.placeStep = ''; render(); });
  $main.querySelectorAll('[data-dv]').forEach((b) => b.addEventListener('click', () => { state.drawView = b.dataset.dv; render(); }));
  $main.querySelectorAll('[data-pipe]').forEach((b) => b.addEventListener('click', () => { state.seqPipeline = b.dataset.pipe === '1'; render(); }));
  $main.querySelector('#placeSel')?.addEventListener('change', (e) => { state.placeStep = e.target.value; });
  $main.querySelector('#drw')?.addEventListener('click', (ev) => {
    if (!state.placeStep) return;
    const r = $main.querySelector('#drwShow').getBoundingClientRect(); // 표시는 이미지 크기 기준 %이므로 클릭도 이미지 기준
    const st = eq.steps.find((x) => x.step === state.placeStep);
    if (!st) return;
    st.x = Math.round(((ev.clientX - r.left) / r.width) * 1000) / 10;
    st.y = Math.round(((ev.clientY - r.top) / r.height) * 1000) / 10;
    render();
  });
  $main.querySelectorAll('[data-after]').forEach((el) => el.addEventListener('change', () => {
    const e = (editsOf(eq)[el.dataset.after] ||= {});
    const v = el.value === '' ? NaN : Number(el.value);
    if (el.value !== '' && !(v > 0)) { state.seqMsg = { ok: false, lines: ['개선 후 시간[s]은 0보다 커야 합니다.'] }; e.afterS = NaN; } else e.afterS = v;
    render();
  }));
  $main.querySelectorAll('[data-note]').forEach((el) => el.addEventListener('change', () => { (editsOf(eq)[el.dataset.note] ||= {}).note = el.value; }));
  $main.querySelector('#clearEd').addEventListener('click', () => { state.seqEdits[eq.id] = Object.create(null); render(); });
  $main.querySelectorAll('[data-au]').forEach((el) => el.addEventListener('change', () => { state.audit[el.dataset.au] = el.value; }));
  $main.querySelector('#kbQ').addEventListener('change', (e) => { state.kbFilter.q = e.target.value; render(); });
  $main.querySelector('#kbFrom').addEventListener('change', (e) => { state.kbFilter.from = e.target.value; render(); });
  $main.querySelector('#kbTo').addEventListener('change', (e) => { state.kbFilter.to = e.target.value; render(); });
  $main.querySelector('#saveRec').addEventListener('click', () => {
    const lines = [];
    const add = [];
    for (const st of eq.steps) {
      const e = edits[st.step];
      if (!e || !Number.isFinite(e.afterS)) continue;
      const au = state.audit;
      const r = { id: '', equipment: eq.name, unit: st.unit, action: st.action, beforeS: st.timeS, afterS: e.afterS, note: (e.note || '').trim(), date: today(), owner: au.owner.trim(), actionDate: au.actionDate || today(), workHours: au.workHours === '' ? NaN : Number(au.workHours) };
      if (au.vendor.trim()) r.vendor = au.vendor.trim();
      if (st.type) r.type = st.type; // 같은 동작 분류끼리만 권고에 쓰기 위해
      const errs = validateRecord(r, { requireAudit: true });
      if (!r.note) errs.push('조치 내용을 적어 주세요.');
      if (errs.length) lines.push(`${st.step} ${st.action}: ${errs.join(' ')}`); else add.push({ ...r, id: recordId(r) });
    }
    if (!add.length && !lines.length) lines.push('개선 후 시간[s]과 조치 내용을 넣은 행이 없습니다.');
    // 같은 입력을 다시 저장하면 내용 기반 id가 같으므로, 이미 있는 기록은 건너뛴다.
    const have = new Set(state.kb.map((r) => r.id));
    const uniq = add.filter((r) => !have.has(r.id) && have.add(r.id));
    const dupNote = uniq.length < add.length ? [`이미 저장된 기록 ${add.length - uniq.length}건은 건너뛰었습니다.`] : [];
    add.splice(0, add.length, ...uniq);
    if (!uniq.length && !lines.length) lines.push('저장할 새 기록이 없습니다.');
    const room = MAX_RECORDS - state.kb.length;
    if (add.length > room) { lines.push(`기록은 ${int(MAX_RECORDS)}건까지 저장합니다. ${add.length - Math.max(0, room)}건은 저장하지 않았습니다. JSON으로 내보낸 뒤 정리해 주세요.`); add.length = Math.max(0, room); }
    state.kb.push(...add);
    if (add.length) state.kbVersion++;
    const saved = add.length ? saveKb() : true;
    state.seqMsg = { ok: !lines.length && saved, lines: [...(add.length ? [`${add.length}건을 개선 기록에 저장했습니다${saved ? '' : ' — 브라우저 저장소에 쓰지 못해 새로고침하면 사라집니다. JSON으로 내보내 두세요'}.`] : []), ...dupNote, ...lines] };
    render();
  });
  $main.querySelector('#lineStep').addEventListener('change', (e) => { state.reflectStep = e.target.value; state.reflectCheck = null; render(); });
  $main.querySelector('#toLine').addEventListener('click', () => {
    const name = $main.querySelector('#lineStep').value;
    const step = state.steps.find((x) => x.name === name);
    if (!step) return;
    const v = an.ctS / 60; // 반올림하지 않는다(짧은 CT가 0이 되지 않도록). 화면 표시만 반올림
    const ratio = v / step.ctMin;
    const key = `${eq.id}|${name}|${v}`;
    if ((ratio < 0.5 || ratio > 2) && state.reflectCheck !== key) { state.reflectCheck = key; state.seqMsg = { ok: false, lines: [`${name} 사이클타임이 ${ratio.toFixed(2)}배로 바뀝니다. 기준이 같은지 확인 후 한 번 더 누르면 반영합니다.`] }; render(); return; }
    state.reflectCheck = null;
    setCt(step, v);
    state.capaView = 'line';
    render();
  });
  $main.querySelector('#copyPrompt').addEventListener('click', async () => {
    const txt = buildPrompt(eq.name, eq.steps, rec);
    const box = $main.querySelector('#promptBox');
    box.value = txt;
    box.hidden = false;
    try { await navigator.clipboard.writeText(txt); $main.querySelector('#copyPrompt').textContent = '복사했습니다 ✓'; } catch { box.select(); }
  });
  $main.querySelector('#tplCsv').addEventListener('click', () => download('sequence_template.csv', `${SAMPLE_SEQ_C}\n`, 'text/csv'));
  $main.querySelector('#kbOut').addEventListener('click', () => download(`improvement_records_${today()}.json`, JSON.stringify({ records: state.kb }, null, 2), 'application/json'));
  $main.querySelector('#kbReset').addEventListener('click', () => { state.kb = SAMPLE_RECORDS.map((r) => ({ ...r })); state.kbVersion++; saveKb(); state.seqMsg = { ok: true, lines: ['개선 기록을 예시 5건으로 되돌렸습니다.'] }; render(); });
  $main.querySelector('#kbIn').addEventListener('change', (e) => readText(e.target.files[0], (text) => {
    const p = parseKnowledge(text);
    const ids = new Set(state.kb.map((r) => r.id));
    const fresh = p.records.filter((r) => !ids.has(r.id));
    const room = Math.max(0, MAX_RECORDS - state.kb.length);
    const take = fresh.slice(0, room);
    state.kb.push(...take);
    let saved = true;
    if (take.length) { state.kbVersion++; saved = saveKb(); }
    const over = fresh.length - take.length;
    state.seqMsg = { ok: !p.errors.length && !over && saved, lines: [`${take.length}건 추가 (이미 있는 기록 ${p.records.length - fresh.length}건 건너뜀)`, ...(saved ? [] : ['브라우저 저장소에 쓰지 못해 새로고침하면 사라집니다. 필요하면 JSON으로 다시 내보내 두세요.']), ...(over ? [`기록은 ${int(MAX_RECORDS)}건까지라 ${over}건은 넣지 않았습니다.`] : []), ...p.errors.slice(0, 8)] };
    render();
  }, 16));
  $main.querySelector('#seqCsv').addEventListener('change', (e) => readText(e.target.files[0], (text, file) => {
    const p = parseSequenceCsv(text);
    if (p.errors.length) { state.seqMsg = { ok: false, lines: [`${file.name}: 등록하지 않았습니다.`, ...p.errors.slice(0, 8), ...(p.errors.length > 8 ? [`외 ${p.errors.length - 8}건`] : [])] }; render(); return; }
    const name = ($main.querySelector('#eqName').value.trim() || file.name.replace(/\.csv$/i, '')).slice(0, 60);
    const id = `U${state.equips.length + 1}`;
    state.equips.push({ id, name, steps: p.steps, drawing: null });
    state.equipSel = id;
    state.seqMsg = { ok: true, lines: [`'${name}' 등록 · 동작 ${p.steps.length}개 · 아래 설계 단계 권고를 확인하세요.`] };
    render();
  }));
  $main.querySelector('#drwImg').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { state.seqMsg = { ok: false, lines: ['PNG·JPG·WEBP 이미지만 붙일 수 있습니다.'] }; render(); return; }
    if (file.size > 5 * 1024 * 1024) { state.seqMsg = { ok: false, lines: ['이미지가 5 MB를 넘습니다.'] }; render(); return; }
    const reader = new FileReader();
    reader.onload = () => { eq.drawing = reader.result; state.drawView = 'image'; render(); };
    reader.readAsDataURL(file);
  });
}

// 기록 JSON 최대 크기: 2,000건 × (500자 × 3 byte × 4개 문자열 + 들여쓰기) ≈ 13 MB를 넘지 않으므로 16 MB까지 받는다.
function readText(file, done, maxMb = 2) {
  if (!file) return;
  if (file.size > maxMb * 1024 * 1024) { state.seqMsg = { ok: false, lines: [`파일이 ${maxMb} MB를 넘습니다.`] }; render(); return; }
  const reader = new FileReader();
  reader.onload = () => done(String(reader.result), file);
  reader.onerror = () => { state.seqMsg = { ok: false, lines: ['파일을 읽지 못했습니다.'] }; render(); };
  reader.readAsText(file);
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- E. 대형 패키지 휨 ----------
const WARP_FIELDS = [
  ['package', '패키지', [['widthMm', '가로 [mm]', 1], ['lengthMm', '세로 [mm]', 1], ['pitchMm', '볼 피치 [mm]', 0.05]]],
  ['room', '상온 25 ℃ 휨', [['roomWarpUm', '크기 [µm]', 5]]],
  ['test', '시험 온도 휨', [['testTempC', '시험 온도 [℃]', 5], ['testWarpUm', '크기 [µm]', 5]]],
  ['module', '모듈형 소켓', [['modCols', '가로 [개]', 1], ['modRows', '세로 [개]', 1], ['stepUm', '높이 보정 단위 [µm]', 1]]],
  ['press', '누름 조건', [['strokeMm', '스트로크 [mm]', 0.01], ['maxCompMm', '과압 한계 [mm]', 0.01]]],
  ['mc', '합격률 모의', [['cvPct', '패키지 간 휨 산포 [%]', 1], ['packages', '모의 패키지 수 [개]', 10]]],
];
const MODEL_TEXT = `${MODEL.rInf} + ${MODEL.a} × exp(−압축량[mm] ÷ ${MODEL.s0}) (A 화면과 같은 합성 모델)`;
const warpCache = new Map();
function cached(key, fn) {
  if (!warpCache.has(key)) {
    if (warpCache.size > 40) warpCache.clear();
    warpCache.set(key, fn());
  }
  return warpCache.get(key);
}

function rgbRamp(stops, t) {
  const x = Math.max(0, Math.min(0.9999, t)) * (stops.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  return stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * f));
}
const CRES_STOPS = [[37, 99, 235], [191, 219, 254], [254, 202, 202], [220, 38, 38]];
function compColor(s, w) {
  if (s > w.maxCompMm) return [76, 29, 149]; // 과압 한계 초과
  if (s < minStrokeFor(SPEC.internal)) return [124, 45, 18]; // 내부 기준 CRES를 못 지키는 압축량
  const t = (s - w.strokeMm) / (w.maxCompMm - w.strokeMm); // -: 덜 눌림, +: 더 눌림
  return t < 0 ? rgbRamp([[241, 245, 249], [251, 146, 60]], -t) : rgbRamp([[241, 245, 249], [167, 139, 250]], t);
}

function drawHeat(cv, res, w, gap) {
  const R = res.cres.length;
  const C = res.cres[0].length;
  const off = document.createElement('canvas');
  off.width = C;
  off.height = R;
  const og = off.getContext('2d');
  const img = og.createImageData(C, R);
  for (let r = 0, i = 0; r < R; r++) for (let c = 0; c < C; c++, i += 4) {
    const rgb = state.warpView === 'cres'
      ? (res.cres[r][c] > SPEC.usl ? [69, 10, 10] : rgbRamp(CRES_STOPS, (res.cres[r][c] - COLOR_MIN) / (COLOR_MAX - COLOR_MIN)))
      : compColor(res.comp[r][c], w);
    img.data[i] = rgb[0]; img.data[i + 1] = rgb[1]; img.data[i + 2] = rgb[2]; img.data[i + 3] = 255;
  }
  og.putImageData(img, 0, 0);
  const cssW = Math.max(200, cv.parentElement.clientWidth);
  const cssH = (cssW * R) / C;
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(cssW * dpr);
  cv.height = Math.round(cssH * dpr);
  cv.style.aspectRatio = `${C} / ${R}`;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  g.imageSmoothingEnabled = false;
  g.drawImage(off, 0, 0, cssW, cssH);
  // 모듈 경계
  g.strokeStyle = '#0f172a';
  g.lineWidth = 1.5;
  for (let k = 1; k < res.modCols; k++) { const x = (Math.ceil((k * C) / res.modCols) / C) * cssW; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, cssH); g.stroke(); }
  for (let k = 1; k < res.modRows; k++) { const y = (Math.ceil((k * R) / res.modRows) / R) * cssH; g.beginPath(); g.moveTo(0, y); g.lineTo(cssW, y); g.stroke(); }
  cv.onmousemove = (ev) => {
    const rect = cv.getBoundingClientRect();
    const c = Math.floor(((ev.clientX - rect.left) / rect.width) * C);
    const r = Math.floor(((ev.clientY - rect.top) / rect.height) * R);
    if (r < 0 || c < 0 || r >= R || c >= C) { $tip.hidden = true; return; }
    const k = moduleIndex(r, c, R, C, res.modRows, res.modCols);
    $tip.textContent = `${ballName(r, c)} · 모듈 ${k + 1} · 틈 ${f1(gap[r][c])} µm · 높이 설정 ${f1(res.offsets[k])} µm · 압축량 ${res.comp[r][c].toFixed(3)} mm · CRES ${f1(res.cres[r][c])} mΩ`;
    $tip.hidden = false;
    $tip.style.left = `${ev.clientX + 14}px`;
    $tip.style.top = `${ev.clientY + 14}px`;
  };
  cv.onmouseleave = () => { $tip.hidden = true; };
}

function renderWarp() {
  const w = state.warp;
  const errors = validateWarpInput(w);
  const shapeSel = (key) => `<select data-shape="${key}">${Object.entries(SHAPE_INFO).map(([k, v]) => `<option value="${k}" ${w[key] === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select>`;
  const field = ([k, label, step]) => `<label class="f">${label} <input type="number" class="cap-in" data-w="${k}" step="${step}" value="${w[k]}"></label>`;
  const inputs = WARP_FIELDS.map(([id, title, fields]) => `<div class="wgroup"><strong>${title}</strong>
      ${id === 'room' ? `<label class="f">모양 ${shapeSel('roomShape')}</label>` : ''}${id === 'test' ? `<label class="f">모양 ${shapeSel('testShape')}</label>` : ''}
      ${fields.map(field).join('')}</div>`).join('');
  const { rows, cols } = errors.length ? { rows: 0, cols: 0 } : pinGrid(w);

  let body = '';
  let res = null;
  let testGap = null;
  if (errors.length) {
    body = `<ul class="errors" role="alert">${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`;
  } else {
    const key = JSON.stringify(w);
    res = cached(`cmp:${key}`, () => compareSockets(w));
    const alt = cached(`alt:${key}`, () => compareSockets({ ...w, calBasis: w.calBasis === 'test' ? 'room' : 'test' }));
    testGap = cached(`gap:${w.testShape}:${w.testWarpUm}:${rows}:${cols}`, () => gapMap(w.testShape, w.testWarpUm, rows, cols));
    const allowKey = `allow:${w.testShape}:${rows}:${cols}:${w.stepUm}:${w.strokeMm}:${w.maxCompMm}:${w.modCols}:${w.modRows}`;
    const presets = MODULE_PRESETS.some(([c, r]) => c === w.modCols && r === w.modRows) ? MODULE_PRESETS : [...MODULE_PRESETS, [w.modCols, w.modRows]].sort((a, b) => a[0] * a[1] - b[0] * b[1]);
    const allow = cached(allowKey, () => presets.map(([mc, mr]) => ({ mc, mr, um: allowableWarpUm({ shape: w.testShape, rows, cols, modRows: mr, modCols: mc, stepUm: mc * mr > 1 ? w.stepUm : 0, strokeMm: w.strokeMm, maxCompMm: w.maxCompMm }) })));
    const allowOf = (mc, mr) => allow.find((a) => a.mc === mc && a.mr === mr)?.um;
    const um = (x) => (!Number.isFinite(x) ? '제한 없음(휨 없음)' : x >= LIMITS.warpUm[1] ? `≥ ${int(x)} µm` : `${int(x)} µm`);
    const maxAllow = Math.max(...allow.map((a) => (Number.isFinite(a.um) ? a.um : 0)), w.testWarpUm, 1);
    const sock = [res.mono, res.modular];
    const name = (x) => (x.modRows * x.modCols === 1 ? '일체형' : `모듈형 ${x.modCols} × ${x.modRows}`);
    const pat = (x) => PATTERN_INFO[classifyPattern(x.cres).pattern].label;
    const pats = cached(`pat:${key}`, () => sock.map(pat));
    const sNeed = minStrokeFor(SPEC.internal);
    const cell = (v, bad) => `<td class="${bad ? 'bad' : ''}">${v}</td>`;
    const metric = [
      ['압축량 범위 [µm]', (x) => cell(int(x.stats.rangeUm))],
      ['최소 ~ 최대 압축량 [mm]', (x) => cell(`${x.stats.sMin.toFixed(3)} ~ ${x.stats.sMax.toFixed(3)}`, x.stats.sMin < sNeed || x.stats.sMax > w.maxCompMm)],
      ['최대 CRES [mΩ]', (x) => cell(f1(x.stats.maxCres), x.stats.maxCres > SPEC.usl)],
      [`내부 기준 ${f1(SPEC.internal)} mΩ 초과 [핀]`, (x) => cell(int(x.stats.overInternal), x.stats.overInternal > 0)],
      [`USL ${f1(SPEC.usl)} mΩ 초과 [핀]`, (x) => cell(int(x.stats.overUsl), x.stats.overUsl > 0)],
      [`과압 한계 ${w.maxCompMm} mm 초과 [핀] · 수명 리스크`, (x) => cell(int(x.stats.overComp), x.stats.overComp > 0)],
      ['교체 대상 모듈 [개 / 전체 개]', (x) => cell(`${x.stats.riskModules} / ${x.stats.modules}`, x.stats.riskModules > 0)],
      [`1차 합격률 [%] · 패키지 ${int(w.packages)}개 모의`, (x) => cell(pct(x.fpy), x.fpy < 0.95)],
      ['허용 휨 [µm] · 보정이 맞을 때', (x) => cell(um(allowOf(x.modCols, x.modRows)))],
      ['핀 맵 패턴 판정 (A 화면 규칙)', (x, i) => cell(pats[i])],
    ];
    const basisLabel = (b) => (b === 'test' ? `시험 온도 ${w.testTempC} ℃ 휨` : '상온 25 ℃ 휨');
    const altBasis = w.calBasis === 'test' ? 'room' : 'test';
    const mono = res.mono;
    const mod = res.modular;
    const sentences = [
      `시험 온도 ${w.testTempC} ℃에서 휨 ${int(w.testWarpUm)} µm(${SHAPE_INFO[w.testShape].label})인 ${w.widthMm} × ${w.lengthMm} mm 패키지(${int(rows * cols)}핀)를 일체형 소켓으로 누르면 압축량 범위 ${int(mono.stats.rangeUm)} µm, 과압 ${int(mono.stats.overComp)}핀 · USL 초과 ${int(mono.stats.overUsl)}핀, 1차 합격률 ${pct(mono.fpy)}입니다.`,
      `모듈 ${w.modCols} × ${w.modRows}로 나눠 모듈별 높이를 ${w.stepUm} µm 단위로 맞추면 범위 ${int(mod.stats.rangeUm)} µm, 과압 ${int(mod.stats.overComp)}핀, 1차 합격률 ${pct(mod.fpy)}이고, 허용 휨은 ${um(allowOf(1, 1))} → ${um(allowOf(w.modCols, w.modRows))}입니다.`,
      `같은 소켓을 ${basisLabel(altBasis)}으로 보정하면 1차 합격률은 일체형 ${pct(alt.mono.fpy)} · 모듈형 ${pct(alt.modular.fpy)}입니다. ${w.roomShape !== w.testShape ? '온도에 따라 휨 모양이 바뀌면 높이 보정이 오히려 틈을 키울 수 있어, ' : ''}보정은 실제 시험 온도에서 측정한 휨 지도로 해야 합니다.`,
    ];
    body = `
  <section class="card" aria-label="발표용 요약">
    <div class="head"><h2>발표용 요약 · 지금 입력값 기준</h2><span class="muted">숫자는 입력을 바꾸면 함께 바뀝니다 · 모든 값은 가정값으로 만든 합성 계산</span></div>
    <ol class="summary">${sentences.map((t) => `<li>${esc(t)}</li>`).join('')}</ol>
  </section>
  <section class="card" aria-label="일체형과 모듈형 비교">
    <div class="head"><h2>일체형 vs 모듈형 · 같은 패키지, 같은 누름 조건</h2><span class="muted">보정 기준: ${esc(basisLabel(w.calBasis))} · 평가: 시험 온도 휨 · 압축량은 기하 계산(산포 없음), CRES에는 핀별 산포 4% 포함</span></div>
    <div class="scroll"><table><thead><tr><th>항목</th>${sock.map((x) => `<th>${name(x)}</th>`).join('')}</tr></thead><tbody>
      ${metric.map(([label, fn]) => `<tr><td>${label}</td>${sock.map((x, i) => fn(x, i)).join('')}</tr>`).join('')}
    </tbody></table></div>
    <span class="muted">교체 대상 모듈 = 과압 한계 또는 USL을 넘는 핀이 있는 모듈 · 일체형은 소켓 전체가 1개 모듈 · 허용 휨 = 모든 핀이 내부 기준 CRES(압축량 ≥ ${sNeed.toFixed(3)} mm)와 과압 한계를 함께 지키는 가장 큰 휨</span>
  </section>
  <section class="card" aria-label="핀 맵">
    <div class="head"><h2>핀 맵 · 시험 온도 ${w.testTempC} ℃ · 윗면 보기(A1 = 왼쪽 위)</h2>
      <div class="seg" role="group" aria-label="맵 종류">
        <button type="button" data-wv="comp" aria-pressed="${state.warpView === 'comp'}">압축량 [mm]</button>
        <button type="button" data-wv="cres" aria-pressed="${state.warpView === 'cres'}">CRES [mΩ]</button>
      </div>
      ${rows * cols <= MAX_PINMAP_PINS ? '<button type="button" class="btn ghost" id="toPinmap">일체형 맵을 A 화면에서 분석 →</button>' : `<span class="muted">A 화면 분석은 ${int(MAX_PINMAP_PINS)}핀 이하에서만 가능</span>`}
    </div>
    <div class="row">
      ${sock.map((x, i) => `<div><strong style="font-size:14px">${name(x)}</strong><div class="map-wrap"><canvas class="map" id="wmap${i}" role="img" aria-label="${name(x)} ${state.warpView === 'cres' ? 'CRES' : '압축량'} 맵"></canvas></div></div>`).join('')}
    </div>
    ${state.warpView === 'cres'
      ? `<div class="legend"><span>${COLOR_MIN} mΩ</span><span class="ramp"></span><span>${COLOR_MAX} mΩ</span><span><span class="swatch" style="background:#450a0a"></span> USL ${f1(SPEC.usl)} mΩ 초과</span><span>검은 선 = 모듈 경계</span></div>`
      : `<div class="legend"><span><span class="swatch" style="background:#7c2d12;box-shadow:none"></span> 압축량 &lt; ${sNeed.toFixed(3)} mm(내부 기준 CRES 초과)</span><span class="ramp" style="background:linear-gradient(90deg,#fb923c,#f1f5f9,#a78bfa)"></span><span>덜 눌림 ← 스트로크 ${w.strokeMm} mm → 더 눌림</span><span><span class="swatch" style="background:#4c1d95;box-shadow:none"></span> 과압 한계 ${w.maxCompMm} mm 초과</span></div>`}
  </section>
  <section class="card" aria-label="모듈 수별 허용 휨">
    <div class="head"><h2>모듈 수별 허용 휨 [µm] · ${esc(SHAPE_INFO[w.testShape].label)}</h2><span class="muted">보정이 맞는 최선의 경우 · 세로 선 = 지금 시험 온도 휨 ${int(w.testWarpUm)} µm · 보정 단위 ${w.stepUm} µm 반영(일체형 제외)</span></div>
    <div class="scroll"><table><thead><tr><th>모듈 배치 [가로 × 세로]</th><th>모듈 수 [개]</th><th style="min-width:280px">허용 휨 [µm]</th></tr></thead><tbody>
      ${allow.map((a) => { const fit = a.um >= w.testWarpUm; const wpos = Math.min(100, (w.testWarpUm / maxAllow) * 100); return `<tr class="${fit ? '' : 'warn'}"><td>${a.mc * a.mr === 1 ? '일체형' : `${a.mc} × ${a.mr}`}${a.mc === w.modCols && a.mr === w.modRows ? ' (선택)' : ''}</td><td>${a.mc * a.mr}</td>
        <td><div style="display:flex;align-items:center;gap:8px"><div class="bar wbar"><div style="width:${Number.isFinite(a.um) ? Math.min(100, (a.um / maxAllow) * 100) : 100}%;background:${fit ? 'var(--ok)' : 'var(--warn)'}"></div><span class="vline" style="left:${wpos}%"></span></div><span style="min-width:80px">${um(a.um)}</span></div></td></tr>`; }).join('')}
    </tbody></table></div>
    <p class="muted" style="margin:0">모듈 높이 보정은 모듈 안의 평균 높이 차이만 없애고 모듈 안 기울기는 남깁니다. 휨은 가장자리로 갈수록 가팔라지므로 모듈 수를 늘려도 효과가 점점 줄어듭니다.</p>
  </section>`;
  }

  $main.innerHTML = `
  ${header('대형 패키지 휨 · 일체형 vs 모듈형 소켓')}
  <section class="card notice" aria-label="이 화면의 가정">
    <p style="margin:0;font-size:13px;line-height:1.6"><strong>가정 계산입니다.</strong> AI 반도체 패키지가 커지면 휨이 커지고, 한 번에 누르는 일체형 소켓에서는 핀마다 눌리는 정도가 달라집니다. 이 화면은 <strong>"소켓을 여러 모듈로 나눠 모듈마다 높이를 따로 맞출 수 있다면"</strong>이라는 가정으로 접촉 균일도를 비교합니다. 특정 회사 제품의 구조나 실제 값이 아닙니다.</p>
    <p class="muted mono" style="margin:0">틈[µm] = 휨 크기[µm] × 모양(u, v) · 압축량[mm] = 스트로크[mm] − (틈[µm] − 모듈 높이 설정[µm]) ÷ 1000 · CRES[mΩ] = ${MODEL_TEXT}</p>
  </section>
  <section class="card" aria-label="입력">
    <div class="head"><h2>입력값</h2><span class="muted">핀 배열 ${rows ? `${int(rows)} × ${int(cols)} = ${int(rows * cols)}핀` : '–'} · 휨 크기 = 볼 끝 높이 최댓값 − 최솟값 · 입력을 바꾸면 다시 계산합니다</span>
      <div class="controls"><div class="seg" role="group" aria-label="보정 기준">
        <button type="button" data-basis="test" aria-pressed="${w.calBasis === 'test'}">시험 온도 휨으로 보정</button>
        <button type="button" data-basis="room" aria-pressed="${w.calBasis === 'room'}">상온 휨으로 보정</button>
      </div><button type="button" class="btn ghost" id="wreset">기본값으로</button></div></div>
    <div class="wgrid">${inputs}</div>
  </section>
  ${body}`;

  if (res) {
    sock2Draw(res, w, testGap);
    $main.querySelectorAll('[data-wv]').forEach((b) => b.addEventListener('click', () => { state.warpView = b.dataset.wv; render(); }));
    $main.querySelector('#toPinmap')?.addEventListener('click', () => {
      state.upload = { name: `E 화면 휨 계산 · 일체형 ${w.widthMm} × ${w.lengthMm} mm · ${SHAPE_INFO[w.testShape].label} ${w.testWarpUm} µm`, cond: `스트로크 ${w.strokeMm} mm · 시험 온도 ${w.testTempC} ℃(합성 계산)`, fromWarp: true, grid: res.mono.cres, errors: [] };
      state.view = 'top';
      setTab('pinmap');
    });
  }
  $main.querySelectorAll('input[data-w]').forEach((el) => el.addEventListener('change', () => { state.warp[el.dataset.w] = Number(el.value); render(); }));
  $main.querySelectorAll('select[data-shape]').forEach((el) => el.addEventListener('change', () => { state.warp[el.dataset.shape] = el.value; render(); }));
  $main.querySelectorAll('[data-basis]').forEach((b) => b.addEventListener('click', () => { state.warp.calBasis = b.dataset.basis; render(); }));
  $main.querySelector('#wreset').addEventListener('click', () => { state.warp = { ...DEFAULT_WARP }; render(); });
}

function sock2Draw(res, w, gap) {
  [res.mono, res.modular].forEach((x, i) => drawHeat($main.querySelector(`#wmap${i}`), x, w, gap));
}

function render() {
  $tip.hidden = true;
  ({ overview: renderOverview, pinmap: renderPinmap, trace: renderTrace, capa: renderCapa, mix: renderMix, warp: renderWarp })[state.tab]();
}

let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (state.tab === 'pinmap' || state.tab === 'warp') render(); }, 150); });
render();
