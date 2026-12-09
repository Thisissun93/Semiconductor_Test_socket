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
      { kind: '배합 배치', id: 'MX-1203-05', note: '입자 부피비 30 vol%' },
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

// D 화면 배합 LOT 현황(합성). segments = 배합 후 보관 이력 [{ h: 머문 시간[h], tempC: 온도[℃] }],
// sinceMixH = 마지막 혼합 후 경과 시간[h], remixCount = 재혼합 횟수[회], viscosityPaS = 사용 전 점도[Pa·s].
export const MIX_BATCHES = [
  { id: 'MX-1208-01', mixedAt: '12-08 06:10', segments: [{ h: 1, tempC: 25 }, { h: 20, tempC: 5 }, { h: 2, tempC: 25 }], sinceMixH: 0.5, remixCount: 1, viscosityPaS: 34 },
  { id: 'MX-1208-02', mixedAt: '12-08 14:30', segments: [{ h: 0.5, tempC: 25 }, { h: 14, tempC: 5 }, { h: 1, tempC: 25 }], sinceMixH: 1.0, remixCount: 0, viscosityPaS: 31 },
  { id: 'MX-1207-03', mixedAt: '12-07 22:00', segments: [{ h: 12, tempC: 25 }, { h: 6, tempC: 5 }, { h: 3, tempC: 25 }], sinceMixH: 2.1, remixCount: 1, viscosityPaS: 41 },
  { id: 'MX-1207-02', mixedAt: '12-07 16:40', segments: [{ h: 19, tempC: 25 }, { h: 2, tempC: 25 }], sinceMixH: 0.8, remixCount: 2, viscosityPaS: 52 },
  { id: 'MX-1206-04', mixedAt: '12-06 20:00', segments: [{ h: 6, tempC: 25 }, { h: 30, tempC: 5 }, { h: 12, tempC: 25 }], sinceMixH: 1.2, remixCount: 1, viscosityPaS: 58 },
  { id: 'MX-1207-01', mixedAt: '12-07 09:15', segments: [{ h: 2, tempC: 25 }, { h: 24, tempC: 5 }, { h: 4, tempC: 25 }], sinceMixH: 0.6, remixCount: 3, viscosityPaS: 44 },
  { id: 'MX-1208-03', mixedAt: '12-08 18:20', segments: [{ h: 1, tempC: 25 }, { h: 8, tempC: 5 }, { h: 3, tempC: 30 }], sinceMixH: 1.4, remixCount: 0, viscosityPaS: 63 },
];
