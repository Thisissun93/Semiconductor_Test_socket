// 대형 패키지 휨 → 핀별 압축량 → CRES. 합성·가정 모델이며 특정 회사 제품의 구조나 값이 아니다.
//
// 틈[µm]      = 휨 크기[µm] × 모양(u, v)              (모양은 0~1, 0 = 가장 먼저 닿는 볼)
// 잔여 틈[µm] = 틈[µm] − 높이 설정[µm]                (모듈마다 하나, 일체형은 소켓 전체에 하나)
// 압축량[mm]  = 스트로크[mm] − 잔여 틈[µm] ÷ 1000[µm/mm]
// CRES[mΩ]    = data.js의 cresAtStroke(압축량)
//
// 높이 설정은 '보정 기준' 휨 지도에서 모듈 안 틈의 (최솟값 + 최댓값) ÷ 2로 정한다.
// 이렇게 하면 모듈 안 잔여 틈이 ±(모듈 안 범위 ÷ 2)로 가장 작아진다. 일체형 = 1 × 1 모듈.
// 높이 설정을 보정 기준 휨으로 정하고 시험 조건 휨으로 평가하므로, 온도에 따라 휨 모양이 바뀌면 보정이 어긋난다.
import { MODEL, SPEC, cresAtStroke, rng } from './data.js';
import { MAX_ROWS } from './pinmap.js';

export const SHAPE_INFO = {
  edge: { label: '가장자리가 뜸', note: '가운데가 먼저 닿고 가장자리가 덜 눌림' },
  center: { label: '가운데가 뜸', note: '가장자리가 먼저 닿고 가운데가 덜 눌림' },
  saddle: { label: '안장형', note: '한 축은 가장자리, 다른 축은 가운데가 뜸' },
  flat: { label: '평탄', note: '휨 없음(비교 기준)' },
};

// u, v: 패키지 중심 0, 가장자리 ±1
export function shapeAt(shape, u, v) {
  switch (shape) {
    case 'edge': return (u * u + v * v) / 2;
    case 'center': return 1 - (u * u + v * v) / 2;
    case 'saddle': return (u * u - v * v + 1) / 2;
    case 'flat': return 0;
    default: throw new Error(`알 수 없는 휨 모양: ${shape}`);
  }
}

export const LIMITS = {
  sizeMm: [10, 250], pitchMm: [0.3, 2], warpUm: [0, 1000], modules: [1, 12],
  stepUm: [0, 50], strokeMm: [0.05, 1], maxPins: 160000, cvPct: [0, 50], packages: [10, 1000],
};

// 입력 점검. 오류 문구 배열을 돌려준다(빈 배열 = 정상).
export function validateWarpInput(p) {
  const e = [];
  const inRange = (v, [lo, hi], name, unit) => {
    if (!Number.isFinite(v) || v < lo || v > hi) e.push(`${name}은(는) ${lo}~${hi} ${unit} 사이여야 합니다.`);
  };
  inRange(p.widthMm, LIMITS.sizeMm, '패키지 가로', 'mm');
  inRange(p.lengthMm, LIMITS.sizeMm, '패키지 세로', 'mm');
  inRange(p.pitchMm, LIMITS.pitchMm, '볼 피치', 'mm');
  inRange(p.roomWarpUm, LIMITS.warpUm, '상온 휨 크기', 'µm');
  inRange(p.testWarpUm, LIMITS.warpUm, '시험 온도 휨 크기', 'µm');
  if (!Number.isFinite(p.testTempC) || p.testTempC < -60 || p.testTempC > 200) e.push('시험 온도는 -60~200 ℃ 사이여야 합니다.');
  if (p.calBasis !== 'room' && p.calBasis !== 'test') e.push('보정 기준은 상온 또는 시험 온도여야 합니다.');
  inRange(p.modCols, LIMITS.modules, '모듈 가로 개수', '개');
  inRange(p.modRows, LIMITS.modules, '모듈 세로 개수', '개');
  inRange(p.stepUm, LIMITS.stepUm, '높이 보정 단위', 'µm');
  inRange(p.strokeMm, LIMITS.strokeMm, '스트로크', 'mm');
  inRange(p.cvPct, LIMITS.cvPct, '패키지 간 휨 산포', '%');
  inRange(p.packages, LIMITS.packages, '모의 패키지 수', '개');
  for (const [k, name] of [['modCols', '모듈 가로 개수'], ['modRows', '모듈 세로 개수'], ['packages', '모의 패키지 수']]) {
    if (Number.isFinite(p[k]) && !Number.isInteger(p[k])) e.push(`${name}는 정수여야 합니다.`);
  }
  if (!(p.maxCompMm > p.strokeMm)) e.push('과압 한계[mm]는 스트로크[mm]보다 커야 합니다.');
  for (const k of ['roomShape', 'testShape']) if (!SHAPE_INFO[p[k]]) e.push(`알 수 없는 휨 모양: ${p[k]}`);
  if (!e.length) {
    const { rows, cols } = pinGrid(p);
    if (rows < 6 || cols < 6) e.push('핀 배열이 6 × 6 이상이어야 합니다(패키지 크기 ÷ 볼 피치).');
    if (rows * cols > LIMITS.maxPins) e.push(`핀 수가 ${LIMITS.maxPins.toLocaleString('ko-KR')}개를 넘습니다. 볼 피치를 키워 주세요.`);
    if (rows > MAX_ROWS) e.push(`핀 행 수가 ${MAX_ROWS}줄(볼 이름 A~YY)을 넘습니다. 세로 크기를 줄이거나 볼 피치를 키워 주세요.`);
    if (p.modRows > rows || p.modCols > cols) e.push('모듈 개수가 핀 줄 수보다 많습니다.');
  }
  return e;
}

export function pinGrid({ widthMm, lengthMm, pitchMm }) {
  // 부동소수 오차(180 ÷ 0.8 = 224.999…)로 한 줄이 빠지지 않게 작은 여유를 둔다.
  return { rows: Math.floor(lengthMm / pitchMm + 1e-9), cols: Math.floor(widthMm / pitchMm + 1e-9) };
}

const coord = (i, n) => (n > 1 ? (i - (n - 1) / 2) / ((n - 1) / 2) : 0);

// 핀 위치의 모양 값을 0~1로 다시 맞춘다. 짝수 배열은 한가운데 핀이 없어 최솟값이 0이 아니므로,
// 그대로 쓰면 입력한 휨 크기(최댓값 − 최솟값)보다 작은 휨이 들어간다.
export function unitShape(shape, rows, cols) {
  const g = [];
  let lo = Infinity;
  let hi = -Infinity;
  for (let r = 0; r < rows; r++) {
    const row = new Array(cols);
    const v = coord(r, rows);
    for (let c = 0; c < cols; c++) {
      const x = shapeAt(shape, coord(c, cols), v);
      row[c] = x;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    g.push(row);
  }
  const span = hi - lo;
  return span > 0 ? g.map((row) => row.map((x) => (x - lo) / span)) : g.map((row) => row.map(() => 0));
}

// 휨 지도: 핀마다 틈[µm]. 최댓값 − 최솟값 = 휨 크기[µm]
export function gapMap(shape, warpUm, rows, cols) {
  return unitShape(shape, rows, cols).map((row) => row.map((x) => warpUm * x));
}

export function moduleIndex(r, c, rows, cols, modRows, modCols) {
  return Math.floor((r * modRows) / rows) * modCols + Math.floor((c * modCols) / cols);
}

// 모듈별 높이 설정[µm]. 기준 = 소켓 전체 (최솟값 + 최댓값) ÷ 2, 모듈은 기준에서 보정 단위 배수만큼 올리거나 내린다.
export function moduleOffsets(calGap, modRows, modCols, stepUm = 0) {
  const rows = calGap.length;
  const cols = calGap[0].length;
  const n = modRows * modCols;
  const lo = new Array(n).fill(Infinity);
  const hi = new Array(n).fill(-Infinity);
  let gLo = Infinity;
  let gHi = -Infinity;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const k = moduleIndex(r, c, rows, cols, modRows, modCols);
    const v = calGap[r][c];
    if (v < lo[k]) lo[k] = v;
    if (v > hi[k]) hi[k] = v;
    if (v < gLo) gLo = v;
    if (v > gHi) gHi = v;
  }
  const base = (gLo + gHi) / 2;
  return lo.map((l, k) => {
    const d = (l + hi[k]) / 2 - base;
    return base + (stepUm > 0 ? Math.round(d / stepUm) * stepUm : d);
  });
}

// CRES 한계[mΩ]를 넘지 않는 최소 압축량[mm] (cresAtStroke의 역함수)
export function minStrokeFor(limitMohm, model = MODEL) {
  if (!(limitMohm > model.rInf)) return Infinity;
  return Math.max(0, -model.s0 * Math.log((limitMohm - model.rInf) / model.a));
}

function gauss(rand) {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

// 소켓 1개 평가. 압축량은 기하 계산(산포 없음), CRES에는 핀별 산포(noisePct)를 더한다.
export function evaluateSocket({ testGap, offsets, modRows, modCols, strokeMm, maxCompMm, noisePct = MODEL.noisePct, seed = 7, spec = SPEC }) {
  const rows = testGap.length;
  const cols = testGap[0].length;
  const rand = rng(seed);
  const cres = [];
  const comp = [];
  const nMod = modRows * modCols;
  const riskMod = new Array(nMod).fill(false);
  let sMin = Infinity, sMax = -Infinity, maxCres = -Infinity, overInternal = 0, overUsl = 0, overComp = 0, underInternal = 0;
  const sInternal = minStrokeFor(spec.internal);
  for (let r = 0; r < rows; r++) {
    const cr = new Array(cols);
    const sr = new Array(cols);
    for (let c = 0; c < cols; c++) {
      const k = moduleIndex(r, c, rows, cols, modRows, modCols);
      const s = strokeMm - (testGap[r][c] - offsets[k]) / 1000;
      const v = Math.round(cresAtStroke(s) * (1 + (noisePct / 100) * gauss(rand)) * 10) / 10;
      sr[c] = s;
      cr[c] = v;
      if (s < sMin) sMin = s;
      if (s > sMax) sMax = s;
      if (v > maxCres) maxCres = v;
      if (v > spec.internal) overInternal++;
      if (v > spec.usl) { overUsl++; riskMod[k] = true; }
      if (s > maxCompMm) { overComp++; riskMod[k] = true; }
      if (s < sInternal) underInternal++;
    }
    cres.push(cr);
    comp.push(sr);
  }
  return {
    cres, comp,
    stats: {
      pins: rows * cols, sMin, sMax, rangeUm: (sMax - sMin) * 1000, maxCres, overInternal, overUsl, overComp, underInternal,
      riskModules: riskMod.filter(Boolean).length, modules: nMod,
    },
  };
}

// 허용 휨[µm]: 보정 기준과 시험 조건의 휨이 같다고 둘 때(보정이 맞는 최선의 경우),
// 산포 없이 모든 핀이 '내부 기준 이하 CRES'와 '과압 한계 이하 압축량'을 함께 지키는 가장 큰 휨 크기.
export function allowableWarpUm({ shape, rows, cols, modRows, modCols, stepUm = 0, strokeMm, maxCompMm, limitMohm = SPEC.internal, hiUm = LIMITS.warpUm[1] }) {
  const sNeed = minStrokeFor(limitMohm);
  const unit = gapMap(shape, 1, rows, cols);
  const ok = (w) => {
    const gap = unit.map((row) => row.map((x) => x * w));
    const off = moduleOffsets(gap, modRows, modCols, stepUm);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const s = strokeMm - (gap[r][c] - off[moduleIndex(r, c, rows, cols, modRows, modCols)]) / 1000;
      if (s < sNeed - 1e-12 || s > maxCompMm + 1e-12) return false;
    }
    return true;
  };
  if (!ok(0)) return 0; // 휨이 없어도 기준을 못 지키면 허용 휨 0 (평탄 모양 포함)
  if (shape === 'flat') return Infinity; // 틈이 늘 0이라 휨 크기와 무관
  if (ok(hiUm)) return hiUm; // 탐색 상한까지 통과: '상한 이상'이지 무제한이 아니다(화면은 ≥ 로 표시)
  // 이분 탐색(1 µm 이하까지). 보정 단위가 있으면 반올림 때문에 경계가 단위[µm] 안에서 흔들릴 수 있다.
  let lo = 0;
  let hi = hiUm;
  while (hi - lo > 0.5) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) lo = mid; else hi = mid;
  }
  // 보정 단위 반올림 때문에 판정이 휨 크기에 대해 단조롭지 않을 수 있다.
  // 돌려주는 정수 값은 반드시 다시 확인하고, 실패하면 통과하는 값까지 내려간다.
  let w = Math.floor(lo);
  while (w > 0 && !ok(w)) w--;
  return w;
}

// 1차 합격률: 시험 조건 휨 크기가 패키지마다 산포(cvPct)를 가질 때, 모든 핀 CRES ≤ USL인 패키지 비율.
// 높이 설정(offsets)은 고정(보정 기준으로 한 번 맞춘 상태). 모양은 시험 조건 모양으로 같다고 둔다.
export function firstPassYield({ testShape, testWarpUm, cvPct, offsets, rows, cols, modRows, modCols, strokeMm, packages = 100, noisePct = MODEL.noisePct, seed = 11, usl = SPEC.usl }) {
  const n = rows * cols;
  const unit = new Float64Array(n);
  const off = new Float64Array(n);
  const shapeGrid = unitShape(testShape, rows, cols);
  for (let r = 0, i = 0; r < rows; r++) for (let c = 0; c < cols; c++, i++) {
    unit[i] = shapeGrid[r][c];
    off[i] = offsets[moduleIndex(r, c, rows, cols, modRows, modCols)];
  }
  const rand = rng(seed);
  const sd = noisePct / 100;
  let pass = 0;
  for (let p = 0; p < packages; p++) {
    const w = Math.max(0, testWarpUm * (1 + (cvPct / 100) * gauss(rand)));
    let ok = true;
    for (let i = 0; i < n; i++) {
      const v = cresAtStroke(strokeMm - (w * unit[i] - off[i]) / 1000) * (1 + sd * gauss(rand));
      if (v > usl) { ok = false; break; }
    }
    if (ok) pass++;
  }
  return { fpy: pass / packages, pass, packages };
}

// 모듈 배치 비교(허용 휨). 열 × 행.
export const MODULE_PRESETS = [[1, 1], [2, 2], [3, 2], [4, 3], [6, 4], [8, 6]];

// 기본값은 모두 가정값. 시험 온도에서 가장자리가 뜨고, 상온에서는 반대로 가운데가 뜨는(휨 반전) 경우.
export const DEFAULT_WARP = {
  widthMm: 180, lengthMm: 120, pitchMm: 0.8,
  roomShape: 'center', roomWarpUm: 80,
  testShape: 'edge', testWarpUm: 250, testTempC: 125,
  calBasis: 'test',
  modCols: 6, modRows: 4, stepUm: 10,
  strokeMm: 0.3, maxCompMm: 0.4, cvPct: 10, packages: 100,
};

// 화면 한 번에 필요한 계산을 묶는다: 일체형(1 × 1)과 모듈형을 같은 조건에서 비교.
export function compareSockets(p) {
  const { rows, cols } = pinGrid(p);
  const calGap = p.calBasis === 'room' ? gapMap(p.roomShape, p.roomWarpUm, rows, cols) : gapMap(p.testShape, p.testWarpUm, rows, cols);
  const testGap = gapMap(p.testShape, p.testWarpUm, rows, cols);
  const one = (modRows, modCols, stepUm) => {
    const offsets = moduleOffsets(calGap, modRows, modCols, stepUm);
    const ev = evaluateSocket({ testGap, offsets, modRows, modCols, strokeMm: p.strokeMm, maxCompMm: p.maxCompMm });
    const fy = firstPassYield({ testShape: p.testShape, testWarpUm: p.testWarpUm, cvPct: p.cvPct, offsets, rows, cols, modRows, modCols, strokeMm: p.strokeMm, packages: p.packages });
    return { modRows, modCols, offsets, ...ev, fpy: fy.fpy };
  };
  return { rows, cols, mono: one(1, 1, 0), modular: one(p.modRows, p.modCols, p.stepUm) };
}
