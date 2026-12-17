import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateLine, simulateOnce, withSimDefaults, validateSim, meanCi, simBottleneck, bufferSweep } from '../src/linesim.js';
import { DEFAULT_STEPS, lineCapacity } from '../src/capa.js';
import { applyOption, evaluateOptions, defaultOptions, validateOption, optionLabel } from '../src/invest.js';

const H = 600;
const det = (s) => ({ ...s, availability: 1, reworkRate: 0, cv: 0, buffer: 1000, batch: 1 });

test('변동·고장·재작업 없음 + 큰 버퍼 → 정적 CAPA와 같은 처리량', () => {
  const steps = DEFAULT_STEPS.map(det);
  const r = simulateLine(steps, { hours: H, warmupHours: 24, reps: 2 });
  const stat = lineCapacity(steps, H, 0).capacity;
  assert.ok(Math.abs(r.throughput.mean - stat) <= 2, `${r.throughput.mean} vs ${stat}`);
});

test('고장만 있을 때 장기 가동률은 입력 가동률에 수렴(MTBF = MTTR × A ÷ (1 − A))', () => {
  const s = [{ name: 'X', ctMin: 1, machines: 3, availability: 0.8, reworkRate: 0, cv: 0, mttrMin: 30, batch: 1 }];
  const r = simulateLine(s, { hours: 2000, warmupHours: 0, reps: 3 });
  assert.ok(Math.abs(r.steps[0].down - 0.2) < 0.02, `down ${r.steps[0].down}`);
  assert.ok(Math.abs(r.throughput.mean / (3 * 2000 * 60 * 0.8) - 1) < 0.03);
});

test('재작업은 평균 부하 1 + 재작업률 (정적 식과 같은 가정), 첫 단계·중간 단계 모두', () => {
  const one = [{ name: 'X', ctMin: 1, machines: 1, availability: 1, reworkRate: 0.25, cv: 0, mttrMin: 30, batch: 1 }];
  const r = simulateLine(one, { hours: 500, warmupHours: 0, reps: 2 });
  assert.ok(Math.abs(r.throughput.mean / (500 * 60 / 1.25) - 1) < 0.02, `${r.throughput.mean}`);
  assert.ok(r.steps[0].avgQueue < 5, '첫 단계 재작업 부품이 쌓이지 않음');
  const two = [{ name: 'A', ctMin: 0.5, machines: 1, availability: 1, reworkRate: 0, cv: 0, mttrMin: 30, batch: 1 }, { ...one[0], buffer: 50 }];
  const r2 = simulateLine(two, { hours: 500, warmupHours: 0, reps: 2 });
  assert.ok(Math.abs(r2.throughput.mean / (500 * 60 / 1.25) - 1) < 0.02, `${r2.throughput.mean}`);
});

test('기본 라인: 산포·고장·버퍼 때문에 시뮬레이션 처리량 < 정적 CAPA, Little 법칙(WIP = 처리율 × 리드타임)', () => {
  const r = simulateLine(DEFAULT_STEPS, { hours: H, warmupHours: 72, reps: 3 });
  assert.ok(r.throughput.mean < r.staticCapacity * 0.97, `${r.throughput.mean} vs ${r.staticCapacity}`);
  assert.ok(Math.abs(r.perHour * r.avgLeadH / r.avgWip - 1) < 0.03);
  for (const st of r.steps) close4(st.busy + st.down + st.blocked + st.starved, 1);
  assert.equal(r.steps[0].starved, 0, '첫 단계는 자재 무한 공급');
  assert.ok(r.steps.find((x) => x.name === '⑥ 후경화 오븐').blocked > 0.1, '배치 오븐은 뒤 버퍼 때문에 막힘');
});
function close4(a, b) { assert.ok(Math.abs(a - b) < 1e-6, `${a} ≠ ${b}`); }

test('같은 seed면 같은 결과(재현), 버퍼가 크면 처리량·WIP 증가', () => {
  const a = simulateOnce(DEFAULT_STEPS.map(withSimDefaults), { hours: 100, warmupHours: 10, seed: 5 });
  const b = simulateOnce(DEFAULT_STEPS.map(withSimDefaults), { hours: 100, warmupHours: 10, seed: 5 });
  assert.deepEqual(a.throughput, b.throughput);
  const sw = bufferSweep(DEFAULT_STEPS, [2, 50], { hours: 300, warmupHours: 48, reps: 2 });
  assert.ok(sw[1].throughput.mean > sw[0].throughput.mean);
  assert.ok(sw[1].avgWip > sw[0].avgWip);
});

test('입력 점검: 버퍼 < 배치는 오류(배치가 영원히 안 참), 범위·정수', () => {
  const steps = DEFAULT_STEPS.map(withSimDefaults);
  steps[3] = { ...steps[3], buffer: 10, batch: 40 };
  assert.ok(validateSim(steps, { hours: 600, warmupHours: 72, reps: 5 }).some((e) => e.includes('배치가 영원히')));
  assert.ok(validateSim(DEFAULT_STEPS.map(withSimDefaults), { hours: 600, warmupHours: 72, reps: 1 }).some((e) => e.includes('반복')));
  const bad = DEFAULT_STEPS.map(withSimDefaults);
  bad[1] = { ...bad[1], cv: -1, mttrMin: 0, buffer: 2.5 };
  assert.equal(validateSim(bad, { hours: 600, warmupHours: 72, reps: 3 }).length, 3);
  assert.throws(() => simulateLine(bad, { hours: 600, reps: 3 }));
});

test('통계 보조: 95% 신뢰구간과 병목 판정(굶음·막힘이 가장 적은 단계)', () => {
  const ci = meanCi([10, 12, 14]);
  assert.equal(ci.mean, 12);
  assert.ok(Math.abs(ci.half - 4.303 * 2 / Math.sqrt(3)) < 1e-9);
  assert.equal(simBottleneck([{ name: 'a', busy: 0.6, down: 0.1 }, { name: 'b', busy: 0.75, down: 0.05 }]), 'b');
});

test('투자안 적용: MTTR 단축은 MTBF를 유지하고 가동률을 올림, 원본 불변', () => {
  const before = JSON.stringify(DEFAULT_STEPS);
  const s = applyOption(DEFAULT_STEPS, { type: 'mttr', step: '⑧ 검사', amount: 50, costM: 1 }).find((x) => x.name === '⑧ 검사');
  const mtbf = (60 * 0.9) / 0.1;
  assert.ok(Math.abs(s.availability - mtbf / (mtbf + 30)) < 1e-12);
  assert.equal(JSON.stringify(DEFAULT_STEPS), before);
  assert.equal(applyOption(DEFAULT_STEPS, { type: 'machine', step: '⑧ 검사', amount: 2, costM: 1 })[5].machines, 7);
  assert.ok(validateOption({ type: 'buffer', step: '② 배합', amount: 5, costM: 1 }, DEFAULT_STEPS.map((x) => x.name))[0].includes('첫 단계'));
  assert.ok(validateOption({ type: 'ct', step: '② 배합', amount: 100, costM: 1 }, DEFAULT_STEPS.map((x) => x.name)).length);
  assert.equal(optionLabel({ type: 'buffer', step: '⑧ 검사', amount: 5 }), '⑧ 검사 앞 버퍼 +5개');
});

test('투자 비교: 버퍼 증설은 정적 효과 0이지만 시뮬레이션에서는 유의한 증가, 수요 한도로 판매 증가 제한', () => {
  const opts = { hours: 300, warmupHours: 48, reps: 3, demand: 38500 / 2, marginWon: 20000 };
  const r = evaluateOptions(DEFAULT_STEPS, [
    { type: 'buffer', step: '⑦ 탈형·후가공', amount: 30, costM: 5 },
    { type: 'machine', step: '② 배합', amount: 1, costM: 80 },
  ], opts);
  const buf = r.rows.find((x) => x.option.type === 'buffer');
  assert.equal(buf.staticDelta, 0);
  assert.ok(buf.simDelta.mean - buf.simDelta.half > 0, '공통 난수로 유의');
  assert.equal(buf.note, '정적 계산에는 안 보이는 효과');
  const cap = Math.min(r.base.throughput.mean + buf.simDelta.mean, opts.demand) - Math.min(r.base.throughput.mean, opts.demand);
  assert.ok(Math.abs(buf.sellGain - cap) < 1e-6);
  assert.ok(r.rows[0].paybackMonths <= r.rows[1].paybackMonths, '회수 기간 순');
  assert.throws(() => evaluateOptions(DEFAULT_STEPS, [], { ...opts, marginWon: 0 }));
  const sim = simulateLine(DEFAULT_STEPS, { hours: 300, warmupHours: 48, reps: 2 });
  assert.ok(defaultOptions(DEFAULT_STEPS, sim).length >= 4);
});

test('리뷰 반영: 배치가 뒤 버퍼보다 클 때 막힘이 풀리지 않던 교착 — 처리량은 뒤 단계 속도로', () => {
  const steps = [
    { name: 'A', ctMin: 1, machines: 1, availability: 1, reworkRate: 0, cv: 0, mttrMin: 30, batch: 2 },
    { name: 'B', ctMin: 2, machines: 1, availability: 1, reworkRate: 0, cv: 0, mttrMin: 30, batch: 1, buffer: 1 },
  ];
  const r = simulateOnce(steps.map(withSimDefaults), { hours: 1, warmupHours: 0, seed: 1 });
  assert.ok(r.throughput >= 28, `1시간 완성 ${r.throughput}개 (B가 2 min/개 → 약 29~30개)`);
  const big = simulateLine(DEFAULT_STEPS.map((s) => (s.name === '⑥ 후경화 오븐' ? withSimDefaults({ ...s, cv: 0, availability: 1 }) : s)), { hours: 300, warmupHours: 48, reps: 2 });
  assert.ok(big.throughput.mean > 0);
});

test('리뷰 반영: 정적 CAPA가 0이면 차이 비율은 null(화면은 계산 불가 표시)', () => {
  const steps = DEFAULT_STEPS.map((s, i) => (i === 2 ? { ...s, machines: 0 } : s));
  const r = simulateLine(steps, { hours: 50, warmupHours: 0, reps: 2 });
  assert.equal(r.gapPct, null);
  assert.equal(r.throughput.mean, 0);
});

test('계획 정지: 정해진 간격으로 멈추고 측정 비율 = 계획 정지 ÷ 월 가동 시간, 고장 몫 MTBF는 가동률에서 계획 정지를 뺀 값', async () => {
  const { unplannedAvailability, lossWaterfall } = await import('../src/linesim.js');
  const one = { name: 'X', ctMin: 1, machines: 2, availability: 0.9, reworkRate: 0, cv: 0, mttrMin: 30, batch: 1, plannedH: 30, plannedPerMonth: 3 };
  close4(unplannedAvailability(one, 600), 0.9 / 0.95);
  const r = simulateLine([one], { hours: 600, warmupHours: 0, reps: 2 });
  assert.ok(Math.abs(r.steps[0].planned - 30 / 600) < 1e-9, `계획 정지 비율 ${r.steps[0].planned}`);
  assert.ok(Math.abs(r.steps[0].down - 0.1) < 0.02, `전체 정지 ${r.steps[0].down}`);
  const only = simulateLine([{ ...one, availability: 0.95 }], { hours: 600, warmupHours: 0, reps: 2 });
  assert.ok(Math.abs(only.steps[0].down - 0.05) < 1e-9, '고장 없이 계획 정지만');
  close4(only.throughput.mean, 2 * 570 * 60);
  assert.ok(validateSim([{ ...one, plannedH: 70 }], { hours: 600, warmupHours: 0, reps: 2 }).some((e) => e.includes('가동률 손실')));
  assert.ok(validateSim([{ ...one, plannedPerMonth: 0 }], { hours: 600, warmupHours: 0, reps: 2 }).some((e) => e.includes('횟수')));
  assert.ok(validateSim([{ ...one, idealCtMin: 2 }], { hours: 600, warmupHours: 0, reps: 2 }).some((e) => e.includes('이상 사이클타임')));
  // 손실 폭포: 막대 합 + 양품 생산 시간 = 계획 시간, 양품 개수 = 처리량
  const w = lossWaterfall({ ...one, idealCtMin: 0.8, reworkRate: 0.25 }, { busy: 0.8, down: 0.1, planned: 0.05, blocked: 0.04, starved: 0.06 }, 600);
  close4(w.bars.reduce((a, b) => a + b.h, 0) + w.goodH, 1200);
  close4(w.bars.find((b) => b.key === 'speed').h, 960 * 0.2);
  close4(w.goodUnits, (960 * 60) / (1 * 1.25));
});

test('계획 정지가 없으면 결과가 이전과 완전히 같음(난수열 불변)', () => {
  const a = simulateOnce(DEFAULT_STEPS.map(withSimDefaults), { hours: 100, warmupHours: 10, seed: 9 });
  const b = simulateOnce(DEFAULT_STEPS.map((s) => withSimDefaults({ ...s, plannedH: 0, plannedPerMonth: 0 })), { hours: 100, warmupHours: 10, seed: 9 });
  assert.equal(a.throughput, b.throughput);
  assert.deepEqual(a.steps.map((x) => x.down), b.steps.map((x) => x.down));
});

test('CT 단축 개선안은 이상 CT도 함께 맞춤(이상 CT ≤ CT 유지)', () => {
  const a = applyOption(DEFAULT_STEPS, { type: 'ct', step: '⑦ 탈형·후가공', amount: 10, costM: 1 }).find((x) => x.name === '⑦ 탈형·후가공');
  assert.ok(Math.abs(a.ctMin - 5.4 * 0.9) < 1e-12 && Math.abs(a.idealCtMin - a.ctMin) < 1e-12);
  const b = applyOption(DEFAULT_STEPS.map((s) => (s.name === '⑦ 탈형·후가공' ? { ...s, idealCtMin: 4.0 } : s)), { type: 'ct', step: '⑦ 탈형·후가공', amount: 10, costM: 1 }).find((x) => x.name === '⑦ 탈형·후가공');
  assert.equal(b.idealCtMin, 4.0);
  const c = applyOption(DEFAULT_STEPS.map((s) => (s.name === '⑦ 탈형·후가공' ? { ...s, idealCtMin: 5.0 } : s)), { type: 'ct', step: '⑦ 탈형·후가공', amount: 10, costM: 1 }).find((x) => x.name === '⑦ 탈형·후가공');
  assert.ok(Math.abs(c.idealCtMin - 4.86) < 1e-12);
  assert.equal(validateSim(applyOption(DEFAULT_STEPS, { type: 'ct', step: '⑦ 탈형·후가공', amount: 10, costM: 1 }), { hours: 600, warmupHours: 0, reps: 2 }).length, 0);
});

test('MTTR 안은 계획 정지를 뺀 고장 몫에만 적용(계획 정지 있는 단계도 검증 통과)', () => {
  const steps = DEFAULT_STEPS.map((s) => (s.name === '⑧ 검사' ? { ...s, plannedH: 34.1, plannedPerMonth: 21 } : s));
  const out = applyOption(steps, { type: 'mttr', step: '⑧ 검사', amount: 50, costM: 1 }, 600);
  const s = out.find((x) => x.name === '⑧ 검사');
  const keep = 1 - 34.1 / 600, au = 0.9 / keep, mtbf = (60 * au) / (1 - au);
  assert.ok(Math.abs(s.availability - (mtbf / (mtbf + 30)) * keep) < 1e-12);
  assert.ok(s.availability < 0.9 + (1 - 0.9) && s.availability > 0.9);
  assert.equal(validateSim(out, { hours: 600, warmupHours: 0, reps: 2 }).length, 0);
});

test('시각 0에 걸친 계획 정지도 남은 시간만큼 반영(예열 0)', () => {
  const steps = [{ name: 'A', machines: 1, ctMin: 1, idealCtMin: 1, availability: 0.2, reworkRate: 0, cv: 0, mttrMin: 60, buffer: 10, batch: 1, plannedH: 80, plannedPerMonth: 1 }];
  const r = simulateLine(steps, { hours: 100, warmupHours: 0, reps: 2, seed: 1 });
  assert.ok(Math.abs(r.steps[0].planned - 0.8) < 1e-9, String(r.steps[0].planned));
  assert.ok(r.throughput.mean <= 20 * 60 + 1, String(r.throughput.mean));
});
