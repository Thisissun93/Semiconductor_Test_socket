// 라인 동적 시뮬레이션(이산사건). 정적 CAPA(capa.js)가 빼먹는 것을 넣는다:
//  - 사이클타임 산포: 감마 분포, 평균 = 사이클타임[min/개·대] × 배치 크기[개], 변동계수 CV[-]
//  - 고장: 설비마다 MTBF·MTTR[min] 지수 분포(달력 시간 기준). MTBF = MTTR × 가동률 ÷ (1 − 가동률) → 장기 가동률은 입력값과 같다.
//          가공 중 고장 나면 멈췄다가 수리 후 남은 시간만큼 이어서 가공한다.
//  - 버퍼: 단계 앞 대기열 최대 개수[개]. 다음 단계 버퍼가 차면 설비는 부품을 든 채로 배출 대기한다(blocked).
//  - 배치: 배치 크기[개]가 모일 때까지 기다렸다가 한 번에 가공(예: 후경화 오븐).
//  - 재작업: 재작업률 확률로 같은 단계에서 한 번 더 가공(단계마다 최대 1회 → 평균 부하 1 + 재작업률, 정적 식과 같은 가정).
//  - 계획 정지(PM·모델 교체 등): 설비마다 월 계획 정지 시간[h/월·대]을 횟수[회/월]로 나눠 정해진 간격으로 멈춘다(설비끼리 엇갈리게).
//    가동률은 계획 정지 + 고장을 모두 포함한 값이고, 고장 몫 가동률 = 가동률 ÷ (1 − 계획 정지 ÷ 월 가동 시간)으로 MTBF를 정한다.
//  - 첫 단계는 자재가 끊기지 않는다고 본다(라인이 낼 수 있는 최대 처리량을 본다).
import { rng } from './data.js';
import { validateStep, lineCapacity } from './capa.js';

export const SIM_DEFAULTS = {
  '② 배합': { cv: 0.2, mttrMin: 30, buffer: 20, batch: 1 },
  '④ 충진': { cv: 0.25, mttrMin: 45, buffer: 10, batch: 1 },
  '⑤⑥ 정렬·경화 프레스': { cv: 0.2, mttrMin: 90, buffer: 10, batch: 1 },
  '⑥ 후경화 오븐': { cv: 0.05, mttrMin: 120, buffer: 60, batch: 40 },
  '⑦ 탈형·후가공': { cv: 0.35, mttrMin: 45, buffer: 10, batch: 1 },
  '⑧ 검사': { cv: 0.25, mttrMin: 60, buffer: 10, batch: 1 },
};
export const SIM_FALLBACK = { cv: 0.25, mttrMin: 60, buffer: 10, batch: 1, plannedH: 0, plannedPerMonth: 0 };
export const withSimDefaults = (s) => { const x = { ...SIM_FALLBACK, ...(SIM_DEFAULTS[s.name] || {}), ...s }; if (!Number.isFinite(x.idealCtMin)) x.idealCtMin = x.ctMin; return x; };

// 계획 정지를 뺀 고장 몫 가동률. hours = 월 가동 시간[h/월]
export function unplannedAvailability(s, hours) {
  const share = hours > 0 ? (s.plannedH || 0) / hours : 0;
  return share >= 1 ? 1 : Math.min(1, s.availability / (1 - share));
}

export function validateSimStep(s, isFirst, hours) {
  const e = validateStep(s);
  if (!(Number.isFinite(s.plannedH) && s.plannedH >= 0)) e.push(`${s.name}: 계획 정지[h/월·대]는 0 이상이어야 합니다.`);
  else if (Number.isFinite(hours) && s.plannedH > 0 && s.plannedH / hours > 1 - s.availability + 1e-9) e.push(`${s.name}: 계획 정지 ${s.plannedH} h/월이 가동률 손실 ${Math.round((1 - s.availability) * hours * 10) / 10} h/월(= (1 − 가동률) × 월 가동 시간)보다 큽니다. 가동률을 낮추거나 계획 정지를 줄여 주세요.`);
  if (!(Number.isInteger(s.plannedPerMonth) && s.plannedPerMonth >= 0 && s.plannedPerMonth <= 1000)) e.push(`${s.name}: 계획 정지 횟수[회/월]는 0~1,000 정수여야 합니다.`);
  else if (s.plannedH > 0 && s.plannedPerMonth === 0) e.push(`${s.name}: 계획 정지 시간이 있으면 횟수[회/월]도 1 이상이어야 합니다.`);
  if (!(Number.isFinite(s.idealCtMin) && s.idealCtMin > 0 && s.idealCtMin <= s.ctMin + 1e-12)) e.push(`${s.name}: 이상 사이클타임[min/개·대]은 0 초과, 사이클타임 이하여야 합니다.`);
  if (!(Number.isFinite(s.cv) && s.cv >= 0 && s.cv <= 2)) e.push(`${s.name}: 사이클타임 CV는 0~2 사이여야 합니다.`);
  if (!(Number.isFinite(s.mttrMin) && s.mttrMin > 0 && s.mttrMin <= 10000)) e.push(`${s.name}: MTTR[min]은 0 초과 10,000 이하여야 합니다.`);
  if (!(Number.isInteger(s.batch) && s.batch >= 1 && s.batch <= 500)) e.push(`${s.name}: 배치 크기[개]는 1~500 정수여야 합니다.`);
  if (!isFirst) {
    if (!(Number.isInteger(s.buffer) && s.buffer >= 1 && s.buffer <= 100000)) e.push(`${s.name}: 앞 버퍼[개]는 1~100,000 정수여야 합니다.`);
    else if (Number.isInteger(s.batch) && s.buffer < s.batch) e.push(`${s.name}: 앞 버퍼[개]가 배치 크기[개]보다 작으면 배치가 영원히 차지 않습니다.`);
  }
  return e;
}

export function validateSim(steps, opts) {
  const e = [];
  if (!steps.length) e.push('단계가 하나 이상 필요합니다.');
  if (steps.length > 30) e.push('단계는 30개까지입니다.');
  steps.forEach((s, i) => e.push(...validateSimStep(s, i === 0, opts.hours)));
  if (!(Number.isFinite(opts.hours) && opts.hours >= 1 && opts.hours <= 2000)) e.push('측정 시간[h/월]은 1~2,000이어야 합니다.');
  if (!(Number.isFinite(opts.warmupHours) && opts.warmupHours >= 0 && opts.warmupHours <= 2000)) e.push('예열 시간[h]은 0~2,000이어야 합니다.');
  if (!(Number.isInteger(opts.reps) && opts.reps >= 2 && opts.reps <= 30)) e.push('반복 횟수[회]는 2~30 정수여야 합니다.');
  return e;
}

// ---------- 난수 ----------
function makeRand(seed) {
  const u = rng(seed);
  const rand = () => Math.min(Math.max(u(), 1e-12), 1 - 1e-12);
  const normal = () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
  const exp = (mean) => -mean * Math.log(rand());
  // 감마(Marsaglia–Tsang). 평균 mean, 변동계수 cv
  const gammaK = (k) => {
    if (k < 1) return gammaK(k + 1) * rand() ** (1 / k);
    const d = k - 1 / 3;
    const c = 1 / Math.sqrt(9 * d);
    for (;;) {
      let x; let v;
      do { x = normal(); v = 1 + c * x; } while (v <= 0);
      v = v * v * v;
      const uu = rand();
      if (uu < 1 - 0.0331 * x ** 4 || Math.log(uu) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
    }
  };
  const gamma = (mean, cv) => (cv <= 0 ? mean : (mean * gammaK(1 / (cv * cv))) / (1 / (cv * cv)));
  return { rand, exp, gamma };
}

// ---------- 사건 큐(이진 힙) ----------
class Heap {
  constructor() { this.a = []; }
  push(e) { const a = this.a; a.push(e); let i = a.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (a[p].t <= e.t) break; a[i] = a[p]; i = p; } a[i] = e; }
  pop() {
    const a = this.a; const top = a[0]; const last = a.pop();
    if (a.length) { let i = 0; for (;;) { const l = 2 * i + 1; if (l >= a.length) break; const r = l + 1; const c = r < a.length && a[r].t < a[l].t ? r : l; if (a[c].t >= last.t) break; a[i] = a[c]; i = c; } a[i] = last; }
    return top;
  }
  get size() { return this.a.length; }
}

// 큐: 앞에서 꺼내고 뒤에 넣는 배열(머리 위치를 옮겨 O(1))
class Fifo {
  constructor() { this.a = []; this.h = 0; }
  get length() { return this.a.length - this.h; }
  push(x) { this.a.push(x); }
  shift() { const x = this.a[this.h++]; if (this.h > 1024 && this.h * 2 > this.a.length) { this.a = this.a.slice(this.h); this.h = 0; } return x; }
  toArray() { return this.a.slice(this.h); }
}

const MODES = ['idle', 'busy', 'blocked', 'down'];

// 한 번 돌리기. steps는 withSimDefaults를 거친 단계 배열. 시간 단위는 min.
export function simulateOnce(steps, { hours, warmupHours = 0, seed = 1, traceEvery = 0 }) {
  // 설비마다 가공·재작업용과 고장용 난수열을 따로 둔다. 설비를 하나 추가해도 나머지 설비의 난수열이 그대로라
  // 기준안과 개선안을 같은 조건(공통 난수)으로 비교할 수 있다.
  const stream = (i, j, kind) => makeRand((seed * 1000003 + i * 7919 + j * 104729 + kind * 15485863) % 2147483647);
  const n = steps.length;
  const warm = warmupHours * 60;
  const end = warm + hours * 60;
  const heap = new Heap();
  const queue = steps.map(() => new Fifo());
  const reworkQ = steps.map(() => new Fifo());
  const qArea = new Array(n).fill(0);
  const qLast = new Array(n).fill(0);
  const qMax = new Array(n).fill(0);
  let t = 0;
  let wip = 0;
  let wipArea = 0;
  let wipLast = 0;
  let exits = 0;
  let ltSum = 0;
  const lts = [];
  const trace = [];
  let nextTrace = warm;

  const clip = (a, b) => Math.max(0, Math.min(b, end) - Math.max(a, warm));
  const qTouch = (i) => { qArea[i] += clip(qLast[i], t) * (queue[i].length + reworkQ[i].length); qLast[i] = t; };
  const qAfter = (i) => { const L = queue[i].length + reworkQ[i].length; if (t >= warm && L > qMax[i]) qMax[i] = L; };
  const wipTouch = () => { wipArea += clip(wipLast, t) * wip; wipLast = t; };

  const machines = [];
  const byStep = steps.map(() => []);
  steps.forEach((s, i) => {
    const au = unplannedAvailability(s, hours);
    const mtbf = au >= 1 ? Infinity : (s.mttrMin * au) / (1 - au);
    const nPm = s.plannedH > 0 ? s.plannedPerMonth : 0;
    const pmGap = nPm ? (hours * 60) / nPm : 0; // 계획 정지 간격[min]
    const pmDur = nPm ? (s.plannedH * 60) / nPm : 0; // 1회 계획 정지[min]
    for (let j = 0; j < s.machines; j++) {
      const m = { i, mode: 'idle', parts: [], endAt: 0, remain: 0, ver: 0, prev: 'idle', last: 0, acc: { idle: 0, busy: 0, blocked: 0, down: 0 }, blockedSince: 0, mtbf, R: stream(i, j, 1), F: stream(i, j, 2), downN: 0, pmAt: 0, pmAcc: 0 };
      machines.push(m);
      byStep[i].push(m);
      if (Number.isFinite(mtbf)) heap.push({ t: m.F.exp(mtbf), type: 'fail', m });
      if (nPm) {
        // 설비 j는 간격의 (j + 0.5) ÷ 대수 지점에서 멈춘다(같은 단계 설비가 동시에 서지 않게). 측정 구간 시작(warm) 기준, 예열 구간에도 같은 주기로 둔다.
        // 시각 0에 이미 진행 중인 정지는 남은 시간만큼 0에서 시작한다(예열이 짧아도 계획 정지 비율 유지).
        const first = warm + (pmGap * (j + 0.5)) / s.machines;
        let t0 = first;
        while (t0 - pmGap > -pmDur) t0 -= pmGap;
        for (let tk = t0; tk < end; tk += pmGap) {
          if (tk + pmDur <= 0) continue;
          heap.push(tk < 0 ? { t: 0, type: 'pmStart', m, dur: pmDur + tk } : { t: tk, type: 'pmStart', m, dur: pmDur });
        }
      }
    }
  });
  const setMode = (m, mode) => { m.acc[m.mode] += clip(m.last, t); m.last = t; m.mode = mode; };

  function tryStart(m) {
    if (m.mode !== 'idle' || m.parts.length) return;
    const s = steps[m.i];
    const B = s.batch;
    if (m.i === 0) {
      // 첫 단계: 재작업 대기 부품을 먼저 넣고, 모자라면 새 자재를 투입한다.
      qTouch(0);
      while (m.parts.length < B && reworkQ[0].length) m.parts.push(reworkQ[0].shift());
      const fresh = B - m.parts.length;
      for (let k = 0; k < fresh; k++) m.parts.push({ t0: t, rw: 0 });
      if (fresh) { wipTouch(); wip += fresh; }
    } else {
      if (queue[m.i].length + reworkQ[m.i].length < B) return;
      qTouch(m.i);
      for (let k = 0; k < B; k++) m.parts.push(reworkQ[m.i].length ? reworkQ[m.i].shift() : queue[m.i].shift());
    }
    setMode(m, 'busy');
    m.endAt = t + m.R.gamma(s.ctMin * B, s.cv);
    heap.push({ t: m.endAt, type: 'finish', m, ver: ++m.ver });
    if (m.i > 0) unblockUpstream(m.i);
  }
  function tryStartStep(i) { for (const m of byStep[i]) { if (m.mode === 'idle') tryStart(m); } }

  // 들고 있는 부품을 다음 단계 버퍼로 넘긴다(다음 단계 설비는 여기서 시작하지 않음). 하나라도 넘겼으면 true.
  // 호출한 쪽이 이 설비의 상태(막힘/빈 상태)를 먼저 정한 뒤 다음 단계를 시작해야,
  // 다음 단계가 버퍼에서 부품을 꺼내며 보내는 '자리 났음' 알림을 놓치지 않는다.
  function pushOut(m) {
    const i = m.i;
    let moved = false;
    while (m.parts.length) {
      const p = m.parts[0];
      if (i === n - 1) {
        m.parts.shift();
        wipTouch(); wip--;
        if (t >= warm) { exits++; const lt = t - p.t0; ltSum += lt; lts.push(lt); }
        continue;
      }
      if (queue[i + 1].length >= steps[i + 1].buffer) break;
      qTouch(i + 1);
      queue[i + 1].push(m.parts.shift());
      qAfter(i + 1);
      moved = true;
    }
    return moved;
  }
  // pushOut 뒤 상태 정리: 다 넘겼으면 빈 상태, 남았으면 막힘. 그다음 다음 단계·자기 자신 시작.
  function settle(m, moved) {
    if (m.parts.length) { if (m.mode !== 'blocked') { setMode(m, 'blocked'); m.blockedSince = t; } } else setMode(m, 'idle');
    if (moved && m.i < n - 1) tryStartStep(m.i + 1);
    if (m.mode === 'idle') tryStart(m);
  }
  function unblockUpstream(i) {
    const ups = byStep[i - 1].filter((x) => x.mode === 'blocked').sort((a, b) => a.blockedSince - b.blockedSince);
    let any = false;
    for (const u of ups) {
      if (queue[i].length >= steps[i].buffer) break;
      if (u.mode !== 'blocked') continue; // 앞선 연쇄 처리에서 이미 풀렸을 수 있음
      const moved = pushOut(u);
      any = any || moved;
      if (!u.parts.length) { setMode(u, 'idle'); tryStart(u); }
    }
    if (any) tryStartStep(i);
  }
  function onFinish(m) {
    const s = steps[m.i];
    const bit = 2 ** m.i;
    const keep = [];
    let rework = false;
    for (const p of m.parts) {
      if (s.reworkRate > 0 && !(p.rw & bit) && m.R.rand() < s.reworkRate) { p.rw |= bit; qTouch(m.i); reworkQ[m.i].push(p); qAfter(m.i); rework = true; } else keep.push(p);
    }
    m.parts = keep;
    settle(m, pushOut(m));
    if (rework) tryStartStep(m.i);
  }

  // 고장과 계획 정지가 겹칠 수 있어 정지 사유 개수(downN)로 관리한다. 0 → 1이면 멈추고, 1 → 0이면 하던 일을 잇는다.
  function enterDown(m) {
    if (m.downN++ > 0) return;
    m.prev = m.mode;
    if (m.mode === 'busy') { m.remain = m.endAt - t; m.ver++; }
    setMode(m, 'down');
  }
  function leaveDown(m) {
    if (--m.downN > 0) return;
    if (m.prev === 'busy') { setMode(m, 'busy'); m.endAt = t + m.remain; heap.push({ t: m.endAt, type: 'finish', m, ver: ++m.ver }); } else if (m.prev === 'blocked') {
      setMode(m, 'blocked');
      m.blockedSince = t;
      settle(m, pushOut(m));
    } else { setMode(m, 'idle'); tryStart(m); }
  }

  for (const m of machines) m.pmAt = -1;
  for (const m of machines) tryStart(m);
  if (traceEvery > 0) nextTrace = warm;
  while (heap.size) {
    const ev = heap.pop();
    if (ev.t > end) break;
    if (traceEvery > 0) {
      while (nextTrace <= ev.t && nextTrace <= end) { trace.push({ h: (nextTrace - warm) / 60, wip, q: queue.map((q, i) => q.length + reworkQ[i].length) }); nextTrace += traceEvery * 60; }
    }
    t = ev.t;
    const m = ev.m;
    if (ev.type === 'finish') {
      if (ev.ver !== m.ver || m.mode !== 'busy') continue;
      onFinish(m);
    } else if (ev.type === 'fail') {
      enterDown(m);
      heap.push({ t: t + m.F.exp(steps[m.i].mttrMin), type: 'repair', m });
    } else if (ev.type === 'repair') {
      heap.push({ t: t + m.F.exp(m.mtbf), type: 'fail', m });
      leaveDown(m);
    } else if (ev.type === 'pmStart') {
      m.pmAt = t;
      enterDown(m);
      heap.push({ t: t + ev.dur, type: 'pmEnd', m });
    } else if (ev.type === 'pmEnd') {
      m.pmAcc += clip(m.pmAt, t);
      m.pmAt = -1;
      leaveDown(m);
    }
  }
  t = end;
  for (const m of machines) { setMode(m, m.mode); if (m.pmAt >= 0) m.pmAcc += clip(m.pmAt, end); }
  for (let i = 0; i < n; i++) qTouch(i);
  wipTouch();
  if (traceEvery > 0) while (nextTrace <= end) { trace.push({ h: (nextTrace - warm) / 60, wip, q: queue.map((q, i) => q.length + reworkQ[i].length) }); nextTrace += traceEvery * 60; }

  const win = end - warm;
  const stepStats = steps.map((s, i) => {
    const tot = byStep[i].length * win;
    const sum = (k) => byStep[i].reduce((a, m) => a + m.acc[k], 0);
    const f = Object.fromEntries(MODES.map((k) => [k, tot > 0 ? sum(k) / tot : 0]));
    const planned = tot > 0 ? byStep[i].reduce((a, m) => a + m.pmAcc, 0) / tot : 0;
    return { name: s.name, starved: f.idle, busy: f.busy, blocked: f.blocked, down: f.down, planned: Math.min(planned, f.down), avgQueue: win > 0 ? qArea[i] / win : 0, maxQueue: qMax[i] };
  });
  lts.sort((a, b) => a - b);
  return {
    throughput: exits, // 측정 시간 동안 완성 수[개]
    perHour: win > 0 ? exits / (win / 60) : 0,
    avgWip: win > 0 ? wipArea / win : 0,
    avgLeadMin: exits ? ltSum / exits : NaN,
    p90LeadMin: exits ? lts[Math.min(lts.length - 1, Math.floor(0.9 * lts.length))] : NaN,
    steps: stepStats,
    trace,
  };
}

// t 분포 0.975 분위수(자유도 1~29)
const T975 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045];
export function meanCi(xs) {
  const n = xs.length;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { mean, half: NaN, sd: NaN };
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  return { mean, sd, half: (T975[Math.min(n - 2, T975.length - 1)] * sd) / Math.sqrt(n) };
}

// 병목 판정: 자재 대기(starved)도 배출 대기(blocked)도 아닌 시간 비율(= 가공 + 고장)이 가장 큰 단계.
export function simBottleneck(stepStats) {
  return stepStats.reduce((a, b) => (b.busy + b.down > a.busy + a.down ? b : a)).name;
}

// 여러 번 돌려 평균과 95% 신뢰구간. seed는 회차마다 seed + k (투자안 비교 때 같은 난수열을 쓰기 위해).
export function simulateLine(rawSteps, { hours, warmupHours = 72, reps = 5, seed = 101, traceEvery = 0 } = {}) {
  const steps = rawSteps.map(withSimDefaults);
  const errs = validateSim(steps, { hours, warmupHours, reps });
  if (errs.length) throw new Error(errs.join(' '));
  const runs = [];
  for (let k = 0; k < reps; k++) runs.push(simulateOnce(steps, { hours, warmupHours, seed: seed + k * 7919, traceEvery: k === 0 ? traceEvery : 0 }));
  const avg = (f) => runs.reduce((a, r) => a + f(r), 0) / reps;
  const stepStats = steps.map((s, i) => ({
    name: s.name,
    starved: avg((r) => r.steps[i].starved), busy: avg((r) => r.steps[i].busy), blocked: avg((r) => r.steps[i].blocked), down: avg((r) => r.steps[i].down), planned: avg((r) => r.steps[i].planned),
    avgQueue: avg((r) => r.steps[i].avgQueue), maxQueue: Math.max(...runs.map((r) => r.steps[i].maxQueue)),
  }));
  const staticRes = lineCapacity(steps, hours, 0);
  const th = meanCi(runs.map((r) => r.throughput));
  return {
    throughput: th, // [개/월] (측정 시간 = 월 가동 시간)
    runs: runs.map((r) => r.throughput),
    perHour: avg((r) => r.perHour),
    avgWip: avg((r) => r.avgWip),
    avgLeadH: avg((r) => r.avgLeadMin) / 60,
    p90LeadH: avg((r) => r.p90LeadMin) / 60,
    steps: stepStats,
    bottleneck: simBottleneck(stepStats),
    staticCapacity: staticRes.capacity,
    staticBottleneck: staticRes.bottleneck,
    gapPct: staticRes.capacity > 0 ? (th.mean / staticRes.capacity - 1) * 100 : null,
    trace: runs[0].trace,
  };
}

// 버퍼 크기별 처리량·WIP·리드타임. 배치 단계 앞 버퍼는 배치 크기보다 작아지지 않게 둔다.
export function bufferSweep(rawSteps, sizes, opts) {
  return sizes.map((b) => {
    const steps = rawSteps.map((s, i) => { const x = withSimDefaults(s); return i === 0 ? x : { ...x, buffer: Math.max(b, x.batch) }; });
    const r = simulateLine(steps, opts);
    return { buffer: b, throughput: r.throughput, avgWip: r.avgWip, avgLeadH: r.avgLeadH, bottleneck: r.bottleneck };
  });
}

// 손실 폭포(한 단계, 설비 전체): 계획 시간에서 손실을 빼 양품 생산 시간까지. 단위 h/월.
//  계획 정지 = 시뮬레이션에서 잰 계획 정지 비율 · 계획 외 정지 = 정지 − 계획 정지
//  자재 대기 = starved · 배출 대기 = blocked
//  가공 시간 중 성능 손실 = 가공 × (1 − 이상 CT ÷ CT) · 재작업 = 가공 × 이상 CT ÷ CT × 재작업률 ÷ (1 + 재작업률)
//  양품 생산 시간 = 가공 × 이상 CT ÷ CT ÷ (1 + 재작업률) → 개/월 = 양품 생산 시간 × 60 ÷ (이상 CT × 배치 크기) × 배치 크기
export function lossWaterfall(rawStep, stepStat, hours) {
  const s = withSimDefaults(rawStep);
  const total = s.machines * hours;
  const busy = stepStat.busy * total;
  const plannedH = stepStat.planned * total;
  const speed = s.ctMin > 0 ? s.idealCtMin / s.ctMin : 1;
  const r = s.reworkRate;
  const bars = [
    { key: 'planned', label: '계획 정지(PM·교체)', h: plannedH },
    { key: 'unplanned', label: '계획 외 정지(고장)', h: Math.max(0, stepStat.down * total - plannedH) },
    { key: 'starved', label: '자재 대기(앞 공정)', h: stepStat.starved * total },
    { key: 'blocked', label: '배출 대기(뒤 공정)', h: stepStat.blocked * total },
    { key: 'speed', label: '성능 손실(이상 CT 대비)', h: busy * (1 - speed) },
    { key: 'rework', label: '재작업', h: (busy * speed * r) / (1 + r) },
  ];
  const goodH = (busy * speed) / (1 + r);
  const perUnitH = s.idealCtMin / 60; // 이상 속도로 1개 만드는 데 드는 설비 시간[h/개·대]
  for (const b of bars) { b.share = total > 0 ? b.h / total : 0; b.units = b.h / perUnitH; }
  return { name: s.name, totalH: total, bars, goodH, goodShare: total > 0 ? goodH / total : 0, goodUnits: goodH / perUnitH };
}
