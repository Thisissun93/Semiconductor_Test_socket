// 합성 데이터 생성기. 실제 라인 데이터가 아니다.
// CRES는 "덜 눌릴수록 입자 사이 틈이 넓어져 저항이 오른다"는 압저항 거동을 단순화한 식으로 만든다.
//   CRES[mΩ] = R_INF + A × exp(−s / S0),  s = 실제 눌린 거리[mm] = 설정 스트로크 − 패키지 휨[mm]
// 계수(R_INF, A, S0)는 그럴듯한 크기를 만들기 위한 가정값이며 특정 제품의 값이 아니다.

export const SPEC = { usl: 60.0, internal: 57.0 }; // mΩ, USL은 고객 규격, internal은 내부 관리 기준(가정)
export const MODEL = { rInf: 30, a: 150, s0: 0.1, strokeMm: 0.3, noisePct: 4 };

export function rng(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rand) {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

export function cresAtStroke(sMm, model = MODEL) {
  return model.rInf + model.a * Math.exp(-Math.max(0, sMm) / model.s0);
}

// pattern: edge | center | cluster | stripe | random | stable, warpMm: 휨 크기[mm]
export function generateSocket({ rows = 32, cols = 32, pattern = 'random', warpMm = 0.03, seed = 1 } = {}) {
  const rand = rng(seed);
  const hr = (rows - 1) / 2;
  const hc = (cols - 1) / 2;
  const cluster = { r: Math.floor(rows * 0.3 + rand() * rows * 0.3), c: Math.floor(cols * 0.5 + rand() * cols * 0.2) };
  const stripeCol = Math.floor(cols * 0.35 + rand() * cols * 0.3);
  const grid = [];
  for (let r = 0; r < rows; r++) {
    const row = [];
    for (let c = 0; c < cols; c++) {
      const q = Math.max(Math.abs(r - hr) / hr, Math.abs(c - hc) / hc); // 0 = 가운데, 1 = 가장자리
      let warp = 0;
      if (pattern === 'edge') warp = warpMm * q ** 4;
      else if (pattern === 'center') warp = warpMm * (1 - q ** 2);
      else warp = warpMm * 0.3 * q ** 2;
      let v = cresAtStroke(MODEL.strokeMm - warp) * (1 + (MODEL.noisePct / 100) * gauss(rand));
      if (pattern === 'cluster' && Math.abs(r - cluster.r) <= 1 && Math.abs(c - cluster.c) <= 1) v += 20;
      if (pattern === 'stripe' && c === stripeCol) v += 12;
      if (pattern === 'random' && rand() < 0.01) v += 15;
      row.push(Math.round(v * 10) / 10);
    }
    grid.push(row);
  }
  return grid;
}

export function socketMax(grid) {
  let m = -Infinity;
  for (const row of grid) for (const v of row) if (v !== null && v > m) m = v;
  return m;
}

// 정상 소켓: 모든 패키지에 있는 작은 휨(0.03 mm 안팎)만 받는 상태.
const NORMAL_WARP_MM = 0.03;

// LOT 5개 × 소켓 24개. 소켓은 측정 순서대로 놓이며, 불량 모양은 일부 소켓에만 나타난다.
// profile: drift(뒤로 갈수록 심해짐) · onset(중간부터 시작) · sporadic(드문드문) · partial(가운데 구간) · none
export const LOT_DEFS = [
  { id: 'RS-261203-014', product: 'Server CPU', pattern: 'edge', warpMm: 0.12, profile: 'drift', seed: 14 },
  { id: 'RS-261203-011', product: 'Memory', pattern: 'random', warpMm: 0.03, profile: 'sporadic', seed: 11 },
  { id: 'RS-261202-009', product: 'AP', pattern: 'cluster', warpMm: 0.03, profile: 'onset', seed: 9 },
  { id: 'RS-261202-006', product: 'GPU', pattern: 'stable', warpMm: 0.03, profile: 'none', seed: 6 },
  { id: 'RS-261201-003', product: 'Server CPU', pattern: 'center', warpMm: 0.1, profile: 'partial', seed: 3 },
];

export function defectSeverity(profile, i, n, rand) {
  switch (profile) {
    case 'drift': return i < n / 2 ? 0 : 0.5 + 0.5 * (i - n / 2) / Math.max(1, n / 2 - 1);
    case 'onset': return i >= n / 3 ? 1 : 0;
    case 'sporadic': return rand() < 0.35 ? 1 : 0;
    case 'partial': return i >= n / 4 && i < (n * 2) / 3 ? 1 : 0;
    case 'none': return 0;
    default: throw new Error(`알 수 없는 profile: ${profile}`);
  }
}

export function generateLot(def, sockets = 24, size = 32) {
  const rand = rng(def.seed * 7919);
  return Array.from({ length: sockets }, (_, i) => {
    const sev = defectSeverity(def.profile, i, sockets, rand);
    const jitter = 0.85 + 0.3 * rand();
    const opts = sev > 0
      ? { pattern: def.pattern, warpMm: (def.pattern === 'edge' || def.pattern === 'center' ? def.warpMm * sev : def.warpMm) * jitter }
      : { pattern: 'edge', warpMm: NORMAL_WARP_MM * jitter };
    const grid = generateSocket({ rows: size, cols: size, ...opts, seed: def.seed * 1000 + i + 1 });
    return { sn: `${def.id.slice(-3)}-${String(i + 1).padStart(2, '0')}`, grid, max: socketMax(grid), defect: sev > 0 };
  });
}

// 관리도 기준 구간: 직전 정상 LOT에서 측정한 소켓 20개(정상 소켓과 같은 조건).
export function baselineSocketMax(count = 20, size = 32) {
  const rand = rng(424242);
  return Array.from({ length: count }, (_, i) => socketMax(generateSocket({ rows: size, cols: size, pattern: 'edge', warpMm: NORMAL_WARP_MM * (0.85 + 0.3 * rand()), seed: 50000 + i })));
}

// LOT 추적 화면의 단계별 조건(합성). rule 종류는 trace.js의 evaluate 참고.
export const TRACE = {
  'RS-261203-014': {
    chain: [
      { kind: 'LSR A·B제 로트', id: 'LSR-2611-A07', note: '개봉 2026-11-28 · 냉장 보관' },
      { kind: '도전 입자 로트', id: 'PT-2610-112', note: '금 도금 두께 0.21 μm (XRF)' },
      { kind: '배합 배치', id: 'MX-1203-05', note: '입자 부피비 10 vol% (RC-10V-STD)' },
      { kind: '금형', id: 'MD-SC-118', note: '누적 사용 1,842회', warn: true },
      { kind: '소켓 LOT', id: 'RS-261203-014', note: '24개' },
    ],
    rows: [
      { step: '② 배합', time: '08:02', item: '진공도', unit: 'kPa', target: -98, actual: -97.6, rule: { type: 'maxAbs', tol: 1.0 } },
      { step: '② 배합', time: '08:12', item: '배합 후 경과 시간(충진 시작까지)', unit: 'min', actual: 74, rule: { type: 'max', limit: 90 } },
      { step: '④ 충진', time: '09:26', item: '충진량(소켓 1개당)', unit: 'g', target: 2.4, actual: 2.47, rule: { type: 'pct', tolPct: 5 } },
      { step: '⑤ 정렬', time: '09:40', item: '자장 세기(가우스미터 실측)', unit: 'T', target: 1.0, actual: 0.93, rule: { type: 'pct', tolPct: 5 } },
      { step: '⑤ 정렬', time: '09:40', item: '반죽 온도', unit: '℃', target: 25, actual: 24.1, rule: { type: 'maxAbs', tol: 2 } },
      { step: '⑥ 경화', time: '09:41', item: '히터판 9점 온도 편차(최대−최소)', unit: '℃', target: 100, actual: [97.4, 99.6, 98.1, 99.8, 100.3, 99.9, 96.2, 99.7, 98.0], rule: { type: 'range', tol: 3.0 } },
      { step: '⑥ 후경화', time: '12:30', item: '오븐 온도', unit: '℃', target: 150, actual: 150.4, rule: { type: 'maxAbs', tol: 3 } },
    ],
  },
};

// D 화면 배합 이력(합성). 기준 시각과 소재 로트·레시피·배합 배치.
export const NOW = '2026-12-09 09:00';

// 소재 로트. kind: A = LSR A제, B = LSR B제, P = 도전 입자(금 도금 니켈).
export const MATERIAL_LOTS = [
  { lot: 'LSR-2611-A07', kind: 'A', name: 'LSR A제', receivedAt: '2026-11-24 10:20', openedAt: '2026-11-28 08:00', expiry: '2027-05-24', receivedKg: 20, storage: '냉장 5 ℃', coa: '점도 45 Pa·s · 비중 1.10' },
  { lot: 'LSR-2612-A08', kind: 'A', name: 'LSR A제', receivedAt: '2026-12-04 14:00', openedAt: null, expiry: '2027-06-04', receivedKg: 20, storage: '냉장 5 ℃', coa: '점도 46 Pa·s · 비중 1.10' },
  { lot: 'LSR-2611-B07', kind: 'B', name: 'LSR B제', receivedAt: '2026-11-24 10:20', openedAt: '2026-11-28 08:00', expiry: '2027-05-24', receivedKg: 20, storage: '냉장 5 ℃', coa: '점도 42 Pa·s · 비중 1.10' },
  { lot: 'LSR-2612-B08', kind: 'B', name: 'LSR B제', receivedAt: '2026-12-04 14:00', openedAt: null, expiry: '2027-06-04', receivedKg: 20, storage: '냉장 5 ℃', coa: '점도 43 Pa·s · 비중 1.10' },
  { lot: 'PT-2610-112', kind: 'P', name: '도전 입자 (Au/Ni)', receivedAt: '2026-10-28 09:00', openedAt: '2026-11-02 08:30', expiry: '2027-10-28', receivedKg: 15, storage: '건조 보관 (데시케이터)', coa: 'Au 0.21 μm · D50 20 μm · D90 31 μm' },
  { lot: 'PT-2611-118', kind: 'P', name: '도전 입자 (Au/Ni)', receivedAt: '2026-11-27 15:30', openedAt: '2026-12-02 13:00', expiry: '2027-11-27', receivedKg: 15, storage: '건조 보관 (데시케이터)', coa: 'Au 0.20 μm · D50 21 μm · D90 44 μm' },
];

export const RECIPES = {
  'RC-10V-STD': { name: '도전 입자 10 vol% 표준', volFrac: 0.1, particleDensity: 8.9, fluidDensity: 1.1, tolPct: 2 },
};

// 배합 배치. inputs = 실투입량[kg], events = 이벤트 기록(tempC = 그 시각부터 머문 온도[℃]),
// usage = 사용한 소켓 LOT과 소켓 순번 범위(0부터, 끝 포함), viscosityPaS = 사용 전 점도[Pa·s].
const lot = (A, B, P, a, b, p) => ({ A: { lot: A, kg: a }, B: { lot: B, kg: b }, P: { lot: P, kg: p } });
const STD = ['LSR-2611-A07', 'LSR-2611-B07'];
export const MIX_BATCHES = [
  { id: 'MX-1201-02', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-11-30 15:00', inputs: lot(...STD, 'PT-2610-112', 0.527, 0.526, 0.948), viscosityPaS: 33,
    events: [{ at: '2026-11-30 15:00', type: '배합', tempC: 25 }, { at: '2026-11-30 15:30', type: '냉동 보관', tempC: -20 }, { at: '2026-12-01 03:30', type: '냉장 이동', tempC: 5 }, { at: '2026-12-01 05:30', type: '해동(실온 복귀)', tempC: 25 }, { at: '2026-12-01 06:00', type: '재혼합', tempC: 25 }, { at: '2026-12-01 06:15', type: '충진 사용 시작', tempC: 25 }, { at: '2026-12-01 12:00', type: '사용 완료', tempC: 25 }],
    usage: [{ socketLot: 'RS-261201-003', from: 0, to: 23 }] },
  { id: 'MX-1202-03', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-02 05:30', inputs: lot(...STD, 'PT-2610-112', 0.526, 0.527, 0.945), viscosityPaS: 32,
    events: [{ at: '2026-12-02 05:30', type: '배합', tempC: 25 }, { at: '2026-12-02 06:00', type: '충진 사용 시작', tempC: 25 }, { at: '2026-12-02 07:50', type: '재혼합', tempC: 25 }, { at: '2026-12-02 12:40', type: '사용 완료', tempC: 25 }],
    usage: [{ socketLot: 'RS-261202-006', from: 0, to: 23 }, { socketLot: 'RS-261202-009', from: 0, to: 7 }] },
  { id: 'MX-1202-04', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-02 13:10', inputs: lot(...STD, 'PT-2611-118', 0.519, 0.521, 0.982), viscosityPaS: 36,
    events: [{ at: '2026-12-02 13:10', type: '배합', tempC: 25 }, { at: '2026-12-02 13:40', type: '충진 사용 시작', tempC: 25 }, { at: '2026-12-02 15:50', type: '재혼합', tempC: 25 }, { at: '2026-12-02 19:30', type: '사용 완료', tempC: 25 }],
    usage: [{ socketLot: 'RS-261202-009', from: 8, to: 23 }] },
  { id: 'MX-1203-05', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-03 08:00', inputs: lot(...STD, 'PT-2610-112', 0.528, 0.525, 0.951), viscosityPaS: 34,
    events: [{ at: '2026-12-03 08:00', type: '배합', tempC: 25 }, { at: '2026-12-03 09:26', type: '충진 사용 시작', tempC: 25 }, { at: '2026-12-03 10:20', type: '재혼합', tempC: 25 }, { at: '2026-12-03 16:30', type: '사용 완료', tempC: 25 }],
    usage: [{ socketLot: 'RS-261203-014', from: 0, to: 23 }, { socketLot: 'RS-261203-011', from: 0, to: 11 }] },
  { id: 'MX-1203-06', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-03 15:40', inputs: lot(...STD, 'PT-2610-112', 0.526, 0.526, 0.946), viscosityPaS: 33,
    events: [{ at: '2026-12-03 15:40', type: '배합', tempC: 25 }, { at: '2026-12-03 16:30', type: '충진 사용 시작', tempC: 25 }, { at: '2026-12-03 21:00', type: '사용 완료', tempC: 25 }],
    usage: [{ socketLot: 'RS-261203-011', from: 12, to: 23 }] },
  // 아래는 현재 보관·사용 중인 배합액(사용 완료 이벤트 없음).
  { id: 'MX-1206-04', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-06 20:00', inputs: lot(...STD, 'PT-2610-112', 0.527, 0.526, 0.947), viscosityPaS: 58,
    events: [{ at: '2026-12-06 20:00', type: '배합', tempC: 25 }, { at: '2026-12-07 02:00', type: '냉장 이동', tempC: 5 }, { at: '2026-12-08 08:00', type: '해동(실온 복귀)', tempC: 25 }, { at: '2026-12-08 08:30', type: '재혼합', tempC: 25 }, { at: '2026-12-08 20:00', type: '냉장 이동', tempC: 5 }, { at: '2026-12-09 07:00', type: '해동(실온 복귀)', tempC: 25 }, { at: '2026-12-09 08:00', type: '재혼합', tempC: 25 }], usage: [] },
  { id: 'MX-1207-01', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-07 09:15', inputs: lot(...STD, 'PT-2610-112', 0.526, 0.527, 0.948), viscosityPaS: 44,
    events: [{ at: '2026-12-07 09:15', type: '배합', tempC: 25 }, { at: '2026-12-07 11:15', type: '냉동 보관', tempC: -20 }, { at: '2026-12-08 11:15', type: '냉장 이동', tempC: 5 }, { at: '2026-12-09 05:00', type: '해동(실온 복귀)', tempC: 25 }, { at: '2026-12-09 05:30', type: '재혼합', tempC: 25 }, { at: '2026-12-09 06:30', type: '재혼합', tempC: 25 }, { at: '2026-12-09 07:30', type: '재혼합', tempC: 25 }, { at: '2026-12-09 08:20', type: '재혼합', tempC: 25 }], usage: [] },
  { id: 'MX-1207-02', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-07 16:40', inputs: lot(...STD, 'PT-2610-112', 0.527, 0.527, 0.946), viscosityPaS: 52,
    events: [{ at: '2026-12-07 16:40', type: '배합', tempC: 25 }, { at: '2026-12-08 06:40', type: '냉장 이동', tempC: 5 }, { at: '2026-12-09 06:30', type: '해동(실온 복귀)', tempC: 25 }, { at: '2026-12-09 06:40', type: '재혼합', tempC: 25 }, { at: '2026-12-09 08:10', type: '재혼합', tempC: 25 }], usage: [] },
  { id: 'MX-1207-03', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-07 22:00', inputs: lot(...STD, 'PT-2610-112', 0.525, 0.528, 0.949), viscosityPaS: 41,
    events: [{ at: '2026-12-07 22:00', type: '배합', tempC: 25 }, { at: '2026-12-08 10:00', type: '냉장 이동', tempC: 5 }, { at: '2026-12-09 04:00', type: '해동(실온 복귀)', tempC: 25 }, { at: '2026-12-09 04:30', type: '재혼합', tempC: 25 }], usage: [] },
  { id: 'MX-1208-01', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-08 06:10', inputs: lot(...STD, 'PT-2610-112', 0.527, 0.526, 0.948), viscosityPaS: 34,
    events: [{ at: '2026-12-08 06:10', type: '배합', tempC: 25 }, { at: '2026-12-08 07:10', type: '냉동 보관', tempC: -20 }, { at: '2026-12-09 03:10', type: '냉장 이동', tempC: 5 }, { at: '2026-12-09 07:10', type: '해동(실온 복귀)', tempC: 25 }, { at: '2026-12-09 08:30', type: '재혼합', tempC: 25 }], usage: [] },
  { id: 'MX-1208-02', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-08 14:30', inputs: lot(...STD, 'PT-2610-112', 0.526, 0.526, 0.947), viscosityPaS: 31,
    events: [{ at: '2026-12-08 14:30', type: '배합', tempC: 25 }, { at: '2026-12-08 15:00', type: '냉동 보관', tempC: -20 }, { at: '2026-12-09 05:00', type: '냉장 이동', tempC: 5 }, { at: '2026-12-09 08:00', type: '해동(실온 복귀)', tempC: 25 }, { at: '2026-12-09 08:20', type: '재혼합', tempC: 25 }], usage: [] },
  { id: 'MX-1208-03', recipe: 'RC-10V-STD', batchKg: 2, mixedAt: '2026-12-08 18:20', inputs: lot(...STD, 'PT-2610-112', 0.526, 0.527, 0.948), viscosityPaS: 63,
    events: [{ at: '2026-12-08 18:20', type: '배합', tempC: 25 }, { at: '2026-12-08 19:20', type: '냉장 이동', tempC: 5 }, { at: '2026-12-09 03:20', type: '해동(실온 복귀)', tempC: 30 }, { at: '2026-12-09 06:20', type: '재혼합', tempC: 25 }], usage: [] },
];
