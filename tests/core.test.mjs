import test from 'node:test';
import assert from 'node:assert/strict';
import { rowName, ballName, parseBallName, toView, parsePinCsv, summarize, classifyPattern, PATTERN_INFO, MAX_CRES_MOHM, MAX_ROWS } from '../src/pinmap.js';
import { imrLimits, checkRules, limitOrderWarning } from '../src/spc.js';
import { stepCapacity, lineCapacity, scenario, validateStep, DEFAULT_STEPS, DEFAULT_HOURS, DEFAULT_DEMAND } from '../src/capa.js';
import { generateSocket, generateLot, baselineSocketMax, cresAtStroke, defectSeverity, rng, LOT_DEFS, SPEC, TRACE } from '../src/data.js';
import { evaluate } from '../src/trace.js';

test('볼 이름: I·O·Q·S·X·Z를 건너뛰고 21번째 행부터 두 글자', () => {
  assert.equal(rowName(0), 'A');
  assert.equal(rowName(7), 'H');
  assert.equal(rowName(8), 'J'); // I 건너뜀
  assert.equal(rowName(19), 'Y');
  assert.equal(rowName(20), 'AA');
  assert.equal(rowName(31), 'AM');
  assert.equal(ballName(0, 0), 'A1');
  assert.equal(ballName(31, 31), 'AM32');
  assert.throws(() => rowName(-1));
});

test('볼 이름 왕복 변환', () => {
  for (let r = 0; r < 60; r++) assert.deepEqual(parseBallName(ballName(r, 4)), { row: r, col: 4 });
  assert.equal(parseBallName('I3'), null); // 쓰지 않는 문자
  assert.equal(parseBallName('A0'), null);
  assert.equal(parseBallName('12'), null);
});

test('아랫면 보기는 좌우 반전, 윗면은 그대로', () => {
  const g = [[1, 2, 3], [4, 5, 6]];
  assert.deepEqual(toView(g, 'top'), g);
  assert.deepEqual(toView(g, 'bottom'), [[3, 2, 1], [6, 5, 4]]);
  assert.deepEqual(g, [[1, 2, 3], [4, 5, 6]], '원본을 바꾸지 않음');
  assert.throws(() => toView(g, 'side'));
});

test('CSV: ball 형식과 row,col 형식', () => {
  const a = parsePinCsv('ball,cres_mohm\nA1,40\nA2,41\nB1,42\nB2,43');
  assert.deepEqual(a.grid, [[40, 41], [42, 43]]);
  assert.deepEqual(a.errors, []);
  const b = parsePinCsv('﻿row,col,cres_mohm\r\n1,1,40\r\n2,2,43\r\n');
  assert.deepEqual(b.grid, [[40, null], [null, 43]]);
  assert.match(b.errors[0], /빈 핀 2개/);
});

test('CSV: 잘못된 입력은 행 번호와 함께 알려 주고 건너뜀', () => {
  const r = parsePinCsv('ball,cres_mohm\nA1,40\nA1,41\nB1,abc\nB2,-3\nI1,30\nA2,');
  assert.deepEqual(r.grid, [[40]]);
  assert.ok(r.errors.some((e) => e.includes('3행') && e.includes('중복')));
  assert.ok(r.errors.some((e) => e.includes('4행') && e.includes('숫자')));
  assert.ok(r.errors.some((e) => e.includes('5행') && e.includes('음수')));
  assert.ok(r.errors.some((e) => e.includes('6행') && e.includes('볼 이름')));
  assert.ok(r.errors.some((e) => e.includes('7행')));
  assert.equal(parsePinCsv('pin,value\n1,2').grid, null);
  assert.equal(parsePinCsv('ball,cres_mohm').grid, null);
});

test('요약 통계: 빈 핀(null)은 제외하고 규격 초과를 따로 센다', () => {
  const s = summarize([[50, 58], [null, 61]], { internal: 57, usl: 60 });
  assert.equal(s.n, 3);
  assert.equal(s.overInternal, 2);
  assert.equal(s.overUsl, 1);
  assert.equal(s.max, 61);
});

test('패턴 판정: 합성 데이터 5종을 각각 맞힌다', () => {
  const cases = { edge: 0.1, center: 0.09, cluster: 0.03, stripe: 0.03, random: 0.03, stable: 0.02 };
  const expect = { stable: 'none' };
  for (const [p, w] of Object.entries(cases)) {
    for (let seed = 1; seed <= 10; seed++) {
      const r = classifyPattern(generateSocket({ pattern: p, warpMm: w, seed }));
      assert.equal(r.pattern, expect[p] ?? p, `${p} seed ${seed}`);
    }
  }
});

test('패턴 판정: 작은 맵은 판정하지 않고, 모든 패턴에 설명이 있다', () => {
  assert.equal(classifyPattern([[1, 2], [3, 4]]).pattern, 'insufficient');
  for (const k of ['edge', 'center', 'cluster', 'stripe', 'random', 'none', 'insufficient']) assert.ok(PATTERN_INFO[k].label);
  assert.ok(PATTERN_INFO[classifyPattern([[1, 2], [3, 4]]).pattern], '작은 맵의 판정 결과에도 화면 설명이 있다');
});

test('I-MR 관리한계: CL ± 2.66 × MR̄', () => {
  const L = imrLimits([10, 12, 11, 13]);
  assert.equal(L.cl, 11.5);
  assert.ok(Math.abs(L.mrBar - 5 / 3) < 1e-12);
  assert.ok(Math.abs(L.ucl - (11.5 + 2.66 * 5 / 3)) < 1e-12);
  assert.throws(() => imrLimits([1]));
});

test('관리도 규칙: 한계 이탈과 6점 연속 상승', () => {
  const L = { ucl: 10, lcl: 0 };
  const f = checkRules([5, 11, 1, 2, 3, 4, 5, 6, 3, -1], L);
  assert.deepEqual(f[1], ['UCL 초과']);
  assert.ok(f[2].includes('6점 연속 상승') && f[7].includes('6점 연속 상승'));
  assert.deepEqual(f[8], []);
  assert.deepEqual(f[9], ['LCL 미만']);
});

test('관리한계와 규격의 순서 점검', () => {
  assert.equal(limitOrderWarning({ ucl: 55 }, { internal: 57, usl: 60 }), null);
  assert.match(limitOrderWarning({ ucl: 58 }, { internal: 57, usl: 60 }), /내부 기준/);
  assert.match(limitOrderWarning({ ucl: 63 }, { internal: 57, usl: 60 }), /공정능력이 부족/);
});

test('기준 구간 관리한계는 내부 기준·USL보다 안쪽', () => {
  const L = imrLimits(baselineSocketMax());
  assert.ok(L.ucl < SPEC.internal && SPEC.internal < SPEC.usl);
});

test('CAPA: 산식과 단위', () => {
  const s = { name: 'x', ctMin: 2, machines: 3, availability: 0.9, reworkRate: 0.05 };
  // 3대 × 600 h/월 × 60 min/h × 0.9 ÷ (2 min/개·대 × 1.05) = 46,285.7 개/월
  assert.ok(Math.abs(stepCapacity(s, 600) - 3 * 600 * 60 * 0.9 / (2 * 1.05)) < 1e-9);
  assert.throws(() => stepCapacity({ ...s, ctMin: 0 }, 600));
  assert.throws(() => stepCapacity(s, 0));
  assert.equal(validateStep({ ...s, machines: 1.5 }).length, 1);
  assert.equal(validateStep({ ...s, availability: 1.2, reworkRate: 1 }).length, 2);
});

test('CAPA: 기본값에서 병목은 ⑦, 설비 추가 시 병목이 ⑤⑥로 이동', () => {
  const base = lineCapacity(DEFAULT_STEPS, DEFAULT_HOURS, DEFAULT_DEMAND);
  assert.equal(base.bottleneck, '⑦ 탈형·후가공');
  const a = scenario(DEFAULT_STEPS, DEFAULT_HOURS, DEFAULT_DEMAND, '⑦ 탈형·후가공', { reworkRate: 0.04 });
  const b = scenario(DEFAULT_STEPS, DEFAULT_HOURS, DEFAULT_DEMAND, '⑦ 탈형·후가공', { machines: 8 });
  assert.ok(a.delta > 0 && b.delta > 0);
  assert.equal(b.next.bottleneck, '⑤⑥ 정렬·경화 프레스');
  assert.throws(() => scenario(DEFAULT_STEPS, DEFAULT_HOURS, DEFAULT_DEMAND, '없는 단계', {}));
});

test('합성 데이터: 같은 시드는 같은 결과, 덜 눌릴수록 CRES 상승', () => {
  assert.deepEqual(generateSocket({ seed: 3 }), generateSocket({ seed: 3 }));
  assert.ok(cresAtStroke(0.2) > cresAtStroke(0.3));
  const lot = generateLot(LOT_DEFS[0], 4, 16);
  assert.equal(lot.length, 4);
  assert.equal(lot[0].grid.length, 16);
});

test('LOT 추적 판정 규칙', () => {
  assert.equal(evaluate({ item: 'a', actual: 74, rule: { type: 'max', limit: 90 } }).ok, true);
  assert.equal(evaluate({ item: 'a', actual: 5, rule: { type: 'min', limit: 6 } }).ok, false);
  const p = evaluate({ item: '자장', target: 1, actual: 0.93, rule: { type: 'pct', tolPct: 5 } });
  assert.equal(p.ok, false);
  assert.ok(Math.abs(p.devPct + 7) < 1e-9);
  const r = evaluate({ item: '온도', actual: [97.4, 100.3, 96.2], rule: { type: 'range', tol: 3 } });
  assert.equal(r.ok, false);
  assert.ok(Math.abs(r.range - 4.1) < 1e-9);
  assert.throws(() => evaluate({ item: 'x', target: 0, actual: 1, rule: { type: 'pct', tolPct: 1 } }));
  assert.throws(() => evaluate({ item: 'x', actual: 1, rule: { type: 'zzz' } }));
  for (const row of TRACE['RS-261203-014'].rows) assert.doesNotThrow(() => evaluate(row));
});

test('합성 LOT: 정상 LOT은 관리 상태, drift LOT은 뒤쪽 소켓부터 이탈', () => {
  const L = imrLimits(baselineSocketMax());
  const gpu = generateLot(LOT_DEFS.find((d) => d.profile === 'none'));
  const outGpu = checkRules(gpu.map((s) => s.max), L).filter((f) => f.length).length;
  assert.ok(outGpu <= 2, `정상 LOT 이탈 ${outGpu}개`);
  const drift = generateLot(LOT_DEFS.find((d) => d.profile === 'drift'));
  const flags = checkRules(drift.map((s) => s.max), L);
  assert.ok(flags.slice(0, 8).every((f) => !f.includes('UCL 초과')), '앞쪽 소켓은 관리 상태');
  assert.ok(flags.slice(-4).every((f) => f.includes('UCL 초과')), '뒤쪽 소켓은 UCL 초과');
  assert.throws(() => defectSeverity('zzz', 0, 24, rng(1)));
});

test('줄무늬형: 가장자리 근처 2·3번째 줄의 결함도 찾는다', () => {
  for (const col of [1, 2, 30]) {
    const g = generateSocket({ pattern: 'stable', warpMm: 0.02, seed: 1 }).map((row) => row.map((v, c) => (c === col ? v + 20 : v)));
    assert.equal(classifyPattern(g).pattern, 'stripe', `열 ${col + 1}`);
  }
  const g = generateSocket({ pattern: 'stable', warpMm: 0.02, seed: 2 }).map((row, r) => (r === 1 ? row.map((v) => v + 20) : row));
  assert.equal(classifyPattern(g).pattern, 'stripe', '2번째 행');
});

test('CSV: 측정 범위를 벗어난 큰 값은 받지 않는다', () => {
  const r = parsePinCsv(`ball,cres_mohm\nA1,40\nA2,1e8\nA3,${MAX_CRES_MOHM}`);
  assert.deepEqual(r.grid, [[40, null, MAX_CRES_MOHM]]);
  assert.ok(r.errors.some((e) => e.includes('3행') && e.includes('측정 범위')));
});

test('CSV: 볼 이름을 만들 수 없는 행 번호는 받지 않는다', () => {
  assert.equal(MAX_ROWS, 420);
  assert.equal(rowName(MAX_ROWS - 1), 'YY');
  const r = parsePinCsv(`row,col,cres_mohm\n1,1,40\n${MAX_ROWS + 1},2,41\n${MAX_ROWS},1,42`);
  assert.equal(r.grid.length, MAX_ROWS);
  assert.ok(r.errors.some((e) => e.includes('3행') && e.includes('행 번호')));
  assert.doesNotThrow(() => ballName(r.grid.length - 1, 0));
});

test('군집형: 가장자리 근처의 국소 덩어리도 찾는다', () => {
  for (const [r0, c0] of [[1, 11], [0, 0], [28, 29], [11, 11]]) {
    const g = generateSocket({ pattern: 'stable', warpMm: 0.02, seed: 1 }).map((row, r) => row.map((v, c) => (r >= r0 && r < r0 + 3 && c >= c0 && c < c0 + 3 ? v + 20 : v)));
    const res = classifyPattern(g);
    assert.equal(res.pattern, 'cluster', `행 ${r0 + 1}, 열 ${c0 + 1}`);
    assert.equal(res.clusterSize, 9);
  }
});

test('CAPA: 기준 처리능력이 0이면 증감률은 null', () => {
  const steps = DEFAULT_STEPS.map((s, i) => (i === 0 ? { ...s, machines: 0 } : s));
  const a = scenario(steps, DEFAULT_HOURS, DEFAULT_DEMAND, steps[0].name, { reworkRate: 0 });
  const b = scenario(steps, DEFAULT_HOURS, DEFAULT_DEMAND, steps[0].name, { machines: 1 });
  assert.equal(a.base.capacity, 0);
  assert.equal(a.deltaPct, null);
  assert.equal(b.deltaPct, null);
  assert.ok(b.delta > 0 && Number.isFinite(b.delta));
});

test('군집형: 테두리에 닿은 덩어리 1개는 군집, 네 모서리 동시(휨형)는 군집이 아님', () => {
  const base = () => generateSocket({ pattern: 'stable', warpMm: 0.02, seed: 4 });
  const bump = (g, cells) => { for (const [r, c] of cells) g[r][c] += 25; return g; };
  const block = (r0, c0) => [0, 1, 2].flatMap((dr) => [0, 1, 2].map((dc) => [r0 + dr, c0 + dc]));
  const one = bump(base(), block(0, 10)); // 윗변에 붙은 3×3 덩어리 1개
  assert.equal(classifyPattern(one).pattern, 'cluster');
  const corners = bump(base(), [...block(0, 0), ...block(0, 29), ...block(29, 0), ...block(29, 29)]);
  assert.notEqual(classifyPattern(corners).pattern, 'cluster');
});

test('군집형: 테두리 외톨이 핀 1개가 진짜 테두리 군집을 지우지 않음', () => {
  const g = generateSocket({ pattern: 'stable', warpMm: 0.02, seed: 4 });
  for (let r = 0; r < 3; r++) for (let c = 10; c < 13; c++) g[r][c] += 25;
  g[31][25] += 25;
  assert.equal(classifyPattern(g).pattern, 'cluster');
});
