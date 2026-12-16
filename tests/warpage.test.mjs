import test from 'node:test';
import assert from 'node:assert/strict';
import { shapeAt, gapMap, pinGrid, moduleIndex, moduleOffsets, minStrokeFor, evaluateSocket, allowableWarpUm, firstPassYield, validateWarpInput, compareSockets, DEFAULT_WARP } from '../src/warpage.js';
import { cresAtStroke, SPEC } from '../src/data.js';
import { classifyPattern } from '../src/pinmap.js';

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} ≠ ${b}`);

test('휨 모양: 범위 0~1, 가장 먼저 닿는 곳이 0', () => {
  close(shapeAt('edge', 0, 0), 0); close(shapeAt('edge', 1, 1), 1);
  close(shapeAt('center', 0, 0), 1); close(shapeAt('center', -1, 1), 0);
  close(shapeAt('saddle', 1, 0), 1); close(shapeAt('saddle', 0, 1), 0);
  close(shapeAt('flat', 0.3, 0.7), 0);
  assert.throws(() => shapeAt('twist', 0, 0));
});

test('핀 배열: 부동소수 오차로 줄이 빠지지 않음 (180 ÷ 0.8 = 225)', () => {
  assert.deepEqual(pinGrid({ widthMm: 180, lengthMm: 120, pitchMm: 0.8 }), { rows: 150, cols: 225 });
  assert.deepEqual(pinGrid({ widthMm: 10, lengthMm: 10, pitchMm: 0.3 }), { rows: 33, cols: 33 });
});

test('휨 지도: 최댓값 − 최솟값 = 휨 크기[µm]', () => {
  for (const shape of ['edge', 'center', 'saddle']) {
    const g = gapMap(shape, 120, 21, 31).flat();
    close(Math.max(...g) - Math.min(...g), 120, 1e-9);
  }
});

test('모듈 번호: 경계가 고르게 나뉘고 모든 핀이 한 모듈에 속함', () => {
  const R = 10, C = 9, mr = 2, mc = 3;
  const count = new Array(mr * mc).fill(0);
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) count[moduleIndex(r, c, R, C, mr, mc)]++;
  assert.deepEqual(count, [15, 15, 15, 15, 15, 15]);
  assert.equal(moduleIndex(0, 0, R, C, 1, 1), 0);
});

test('높이 설정: 일체형은 전체 (최솟값+최댓값)/2, 모듈은 보정 단위 배수로 반올림', () => {
  const g = gapMap('edge', 200, 11, 11);
  const [one] = moduleOffsets(g, 1, 1, 10);
  close(one, 100);
  const off = moduleOffsets(g, 2, 2, 10);
  for (const o of off) close((o - 100) / 10, Math.round((o - 100) / 10));
  const raw = moduleOffsets(g, 2, 2, 0);
  for (let k = 0; k < 4; k++) assert.ok(Math.abs(off[k] - raw[k]) <= 5 + 1e-9, '반올림 오차는 단위의 절반 이하');
});

test('minStrokeFor는 cresAtStroke의 역함수', () => {
  const s = minStrokeFor(SPEC.internal);
  close(cresAtStroke(s), SPEC.internal, 1e-9);
  assert.equal(minStrokeFor(10), Infinity, 'R_INF 이하의 한계는 도달 불가');
});

test('일체형 압축량 범위 = 휨 크기, 산포 0이면 CRES가 압축량에서 바로 나옴', () => {
  const g = gapMap('edge', 150, 31, 41);
  const off = moduleOffsets(g, 1, 1, 0);
  const ev = evaluateSocket({ testGap: g, offsets: off, modRows: 1, modCols: 1, strokeMm: 0.3, maxCompMm: 0.4, noisePct: 0 });
  close(ev.stats.rangeUm, 150, 1e-6);
  close(ev.stats.sMin, 0.3 - 0.075, 1e-9);
  close(ev.stats.sMax, 0.3 + 0.075, 1e-9);
  assert.equal(ev.stats.overComp, 0);
  close(ev.stats.maxCres, Math.round(cresAtStroke(0.225) * 10) / 10, 1e-9);
});

test('과압·USL 초과 핀이 있는 모듈만 교체 대상', () => {
  const g = gapMap('edge', 260, 24, 24);
  const off = moduleOffsets(g, 1, 1, 0);
  const ev = evaluateSocket({ testGap: g, offsets: off, modRows: 1, modCols: 1, strokeMm: 0.3, maxCompMm: 0.4, noisePct: 0 });
  assert.ok(ev.stats.overComp > 0, '가운데 핀은 0.43 mm까지 눌림');
  assert.equal(ev.stats.riskModules, 1);
  const off4 = moduleOffsets(g, 4, 4, 0);
  const ev4 = evaluateSocket({ testGap: g, offsets: off4, modRows: 4, modCols: 4, strokeMm: 0.3, maxCompMm: 0.4, noisePct: 0 });
  assert.ok(ev4.stats.rangeUm < ev.stats.rangeUm);
  assert.equal(ev4.stats.overComp, 0);
});

test('허용 휨: 일체형은 2 × min(과압 여유, 덜 눌림 여유), 모듈이 많을수록 커짐', () => {
  const base = { shape: 'edge', rows: 41, cols: 61, strokeMm: 0.3, maxCompMm: 0.4 };
  const one = allowableWarpUm({ ...base, modRows: 1, modCols: 1 });
  const expected = Math.floor(2 * 1000 * Math.min(0.4 - 0.3, 0.3 - minStrokeFor(SPEC.internal)));
  assert.ok(Math.abs(one - expected) <= 1, `${one} vs ${expected}`);
  const m4 = allowableWarpUm({ ...base, modRows: 3, modCols: 4 });
  const m8 = allowableWarpUm({ ...base, modRows: 6, modCols: 8 });
  assert.ok(m4 > one && m8 > m4);
  assert.equal(allowableWarpUm({ ...base, shape: 'flat', modRows: 1, modCols: 1 }), Infinity);
});

test('보정 기준이 틀리면(상온 가운데 뜸 → 시험 온도 가장자리 뜸) 모듈형도 나빠짐', () => {
  const p = { ...DEFAULT_WARP, widthMm: 60, lengthMm: 40, pitchMm: 1, packages: 40 };
  const good = compareSockets(p);
  const bad = compareSockets({ ...p, calBasis: 'room' });
  assert.ok(good.modular.fpy >= good.mono.fpy);
  assert.ok(bad.modular.stats.overUsl > good.modular.stats.overUsl);
  assert.ok(bad.modular.fpy < good.modular.fpy);
});

test('1차 합격률: 휨 0이면 100%, 결과는 시드로 재현', () => {
  const rows = 20, cols = 30;
  const off = moduleOffsets(gapMap('edge', 0, rows, cols), 1, 1, 0);
  const args = { testShape: 'edge', testWarpUm: 0, cvPct: 10, offsets: off, rows, cols, modRows: 1, modCols: 1, strokeMm: 0.3, packages: 50 };
  assert.equal(firstPassYield(args).fpy, 1);
  const g = gapMap('edge', 300, rows, cols);
  const off2 = moduleOffsets(g, 1, 1, 0);
  const a = firstPassYield({ ...args, testWarpUm: 300, offsets: off2, seed: 3 });
  const b = firstPassYield({ ...args, testWarpUm: 300, offsets: off2, seed: 3 });
  assert.deepEqual(a, b);
  assert.ok(a.fpy < 1);
});

test('일체형 휨 맵은 A 화면 규칙으로 가장자리형/중앙형 판정', () => {
  for (const [shape, expected] of [['edge', 'edge'], ['center', 'center']]) {
    const g = gapMap(shape, 220, 40, 60);
    const ev = evaluateSocket({ testGap: g, offsets: moduleOffsets(g, 1, 1, 0), modRows: 1, modCols: 1, strokeMm: 0.3, maxCompMm: 0.4 });
    assert.equal(classifyPattern(ev.cres).pattern, expected);
  }
});

test('입력 점검: 범위·핀 수·과압 한계·보정 기준', () => {
  assert.deepEqual(validateWarpInput(DEFAULT_WARP), []);
  assert.ok(validateWarpInput({ ...DEFAULT_WARP, maxCompMm: 0.3 }).some((e) => e.includes('과압 한계')));
  assert.ok(validateWarpInput({ ...DEFAULT_WARP, pitchMm: 0.3, widthMm: 250, lengthMm: 250 }).some((e) => e.includes('핀 수')));
  assert.ok(validateWarpInput({ ...DEFAULT_WARP, widthMm: Number.NaN }).length > 0);
  assert.ok(validateWarpInput({ ...DEFAULT_WARP, calBasis: 'x' }).length > 0);
  assert.ok(validateWarpInput({ ...DEFAULT_WARP, modCols: 12, widthMm: 10, lengthMm: 10, pitchMm: 1 }).some((e) => e.includes('모듈 개수')));
});

test('리뷰 반영: 모듈 수·패키지 수는 정수, 행 수는 볼 이름 한계 이내', () => {
  assert.ok(validateWarpInput({ ...DEFAULT_WARP, modCols: 6.1 }).some((e) => e.includes('정수')));
  assert.ok(validateWarpInput({ ...DEFAULT_WARP, packages: 50.5 }).some((e) => e.includes('정수')));
  assert.ok(validateWarpInput({ ...DEFAULT_WARP, widthMm: 60, lengthMm: 180, pitchMm: 0.3 }).some((e) => e.includes('행 수')));
});

test('리뷰 반영: 휨이 없어도 기준을 못 지키면 평탄 모양 허용 휨 = 0', () => {
  assert.equal(allowableWarpUm({ shape: 'flat', rows: 11, cols: 11, modRows: 1, modCols: 1, strokeMm: 0.1, maxCompMm: 0.4 }), 0);
});

test('리뷰 반영: 보정 단위 반올림이 있어도 돌려준 허용 휨은 실제로 통과', () => {
  const p = { shape: 'edge', rows: 6, cols: 6, modRows: 2, modCols: 3, stepUm: 10, strokeMm: 0.2, maxCompMm: 0.23 };
  const w = allowableWarpUm(p);
  const g = gapMap('edge', w, 6, 6);
  const ev = evaluateSocket({ testGap: g, offsets: moduleOffsets(g, 2, 3, 10), modRows: 2, modCols: 3, strokeMm: 0.2, maxCompMm: 0.23, noisePct: 0 });
  assert.ok(ev.stats.sMin >= minStrokeFor(SPEC.internal) - 1e-12, `${w} µm에서 덜 눌린 핀 발생`);
  assert.equal(ev.stats.overComp, 0);
});

test('리뷰 반영 2: 짝수 배열도 틈 범위 = 입력 휨 크기, 일체형 압축량 범위도 같음', () => {
  for (const shape of ['edge', 'center', 'saddle']) {
    const g = gapMap(shape, 250, 6, 6).flat();
    close(Math.max(...g) - Math.min(...g), 250, 1e-9);
  }
  const g = gapMap('edge', 250, 6, 6);
  const ev = evaluateSocket({ testGap: g, offsets: moduleOffsets(g, 1, 1, 0), modRows: 1, modCols: 1, strokeMm: 0.3, maxCompMm: 0.5, noisePct: 0 });
  close(ev.stats.rangeUm, 250, 1e-6);
});

test('리뷰 반영 2: 탐색 상한까지 통과하면 무제한이 아니라 상한 값을 돌려줌', () => {
  const v = allowableWarpUm({ shape: 'edge', rows: 11, cols: 11, modRows: 1, modCols: 1, strokeMm: 1.0, maxCompMm: 2.0 });
  assert.ok(Number.isFinite(v));
  assert.equal(v, 1000);
});
