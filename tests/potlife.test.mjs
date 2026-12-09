import test from 'node:test';
import assert from 'node:assert/strict';
import { potLifeAt, consumedFraction, settlingMmPerH, remixIntervalH, usableLifeH, evaluateBatch, fifoOrder, batchLoss, recommendedBatchKg, DEFAULT_RULES, DEFAULT_SETTLE, DEFAULT_PLAN } from '../src/potlife.js';
import { MIX_BATCHES, NOW } from '../src/data.js';
import { segmentsFromEvents, mixState } from '../src/genealogy.js';

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} ≠ ${b}`);

test('사용 기한: 10 ℃ 낮을 때마다 Q10배 길어진다', () => {
  close(potLifeAt(25, 24), 24);
  close(potLifeAt(5, 24), 96);
  close(potLifeAt(35, 24), 12);
  close(potLifeAt(15, 24, 3), 72);
  assert.throws(() => potLifeAt(120, 24), /온도/);
  assert.throws(() => potLifeAt(25, 0), /사용 기한/);
  assert.throws(() => potLifeAt(25, 24, 1), /Q10/);
});

test('누적 소모율: 구간별 (시간 ÷ 그 온도 기한)의 합', () => {
  close(consumedFraction([{ h: 12, tempC: 25 }], 24), 0.5);
  close(consumedFraction([{ h: 6, tempC: 25 }, { h: 48, tempC: 5 }], 24), 0.25 + 0.5);
  assert.throws(() => consumedFraction([], 24));
  assert.throws(() => consumedFraction([{ h: -1, tempC: 25 }], 24), /0 이상/);
});

test('침강 속도: 스토크스 식 손계산과 일치하고, 입자가 많으면 느려진다', () => {
  // r = 10 μm, Δρ = 7,800 kg/m³, μ = 30 Pa·s → v = 2·7800·9.81·1e-10 / 270 m/s
  const stokes = ((2 * 7800 * 9.81 * 1e-10) / 270) * 1000 * 3600;
  close(settlingMmPerH({ diameterUm: 20, particleDensity: 8.9, fluidDensity: 1.1, viscosityPaS: 30 }), stokes, 1e-12);
  const hindered = settlingMmPerH({ ...DEFAULT_SETTLE });
  close(hindered, stokes * 0.9 ** 4.65, 1e-12);
  assert.ok(settlingMmPerH({ ...DEFAULT_SETTLE, diameterUm: 40 }) > hindered * 3.9, '지름 2배 → 약 4배');
  assert.equal(settlingMmPerH({ ...DEFAULT_SETTLE, particleDensity: 1.0 }), 0, '입자가 더 가벼우면 가라앉지 않음');
  assert.throws(() => settlingMmPerH({ ...DEFAULT_SETTLE, viscosityPaS: 0 }), /점도/);
  assert.throws(() => settlingMmPerH({ ...DEFAULT_SETTLE, volumeFraction: 0.7 }), /부피비/);
});

test('재혼합 주기 = 허용 침강 거리 ÷ 침강 속도', () => {
  close(remixIntervalH(0.1, 0.2), 2);
  assert.equal(remixIntervalH(0, 0.2), Infinity);
  assert.throws(() => remixIntervalH(0.1, 0), /허용 침강/);
});

test('LOT 판정: 폐기 사유가 재혼합·기한 임박보다 우선', () => {
  const rules = { ...DEFAULT_RULES, remixEveryH: 2 };
  const base = { segments: [{ h: 6, tempC: 25 }], sinceMixH: 0.5, remixCount: 0, viscosityPaS: 30 };
  assert.equal(evaluateBatch(base, rules).status, 'ok');
  close(evaluateBatch(base, rules).remainH, 18);
  assert.equal(evaluateBatch({ ...base, sinceMixH: 2 }, rules).status, 'remix');
  assert.equal(evaluateBatch({ ...base, segments: [{ h: 21, tempC: 25 }] }, rules).status, 'soon');
  const over = evaluateBatch({ ...base, segments: [{ h: 30, tempC: 25 }], sinceMixH: 3, remixCount: 4, viscosityPaS: 70 }, rules);
  assert.equal(over.status, 'discard');
  assert.equal(over.reasons.length, 3);
  assert.equal(over.remainH, 0);
  // 재혼합 횟수를 다 쓴 LOT: 주기 전에는 사용 가능, 주기가 오면 폐기(Codex 리뷰 반영)
  const spent = { ...base, remixCount: rules.maxRemix };
  assert.equal(evaluateBatch({ ...spent, sinceMixH: 1 }, rules).status, 'ok');
  const due = evaluateBatch({ ...spent, sinceMixH: 2 }, rules);
  assert.equal(due.status, 'discard');
  assert.match(due.reasons[0], /소진/);
  // 남은 시간은 현재(마지막 구간) 온도 기준: 냉장 중이면 4배 길게 남는다.
  close(evaluateBatch({ ...base, segments: [{ h: 6, tempC: 25 }, { h: 0, tempC: 5 }] }, rules).remainH, 72);
});

test('선입선출: 폐기 대상은 뒤로, 나머지는 배합 시각 순', () => {
  const rows = [
    { mixedAt: '12-08 10:00', res: { status: 'ok' } },
    { mixedAt: '12-07 10:00', res: { status: 'discard' } },
    { mixedAt: '12-07 12:00', res: { status: 'remix' } },
  ];
  assert.deepEqual(fifoOrder(rows).map((r) => r.mixedAt), ['12-07 12:00', '12-08 10:00', '12-07 10:00']);
});

test('사용 가능 시간: 사용 기한과 재혼합 한도 중 짧은 쪽', () => {
  assert.deepEqual(usableLifeH(24, 2.4, 3), { hours: 2.4 * 4, limitBy: 'remix' });
  assert.deepEqual(usableLifeH(24, 10, 3), { hours: 24, limitBy: 'potlife' });
  assert.deepEqual(usableLifeH(24, Infinity, 0), { hours: 24, limitBy: 'potlife' });
  assert.throws(() => usableLifeH(24, 2, 1.5), /정수/);
  assert.throws(() => usableLifeH(24, 0, 2), /재혼합 주기/);
});

test('배합량 Loss: 사용 가능 시간 안에 다 쓰면 폐기 0, 넘치면 남은 양이 폐기', () => {
  const p = { ...DEFAULT_PLAN, batchKg: 5, potLifeH: 24, remixEveryH: Infinity, maxRemix: 3 };
  const big = batchLoss(p); // 5 kg, 0.15 kg/h × 24 h = 3.6 kg 사용
  assert.equal(big.limitBy, 'potlife');
  close(big.usedKg, 3.6, 1e-12);
  close(big.wasteKg, 1.4, 1e-12);
  close(big.wasteRate, 0.28, 1e-12);
  close(big.batches, 25, 1e-9); // 600 h × 0.15 kg/h ÷ 3.6 kg
  close(big.wastePerMonthKg, 35, 1e-9);
  close(big.wasteSocketsPerMonth, (35 * 1000) / 2.4, 1e-6);
  assert.equal(big.remixPerBatch, 0);
  const rec = recommendedBatchKg(0.15, 24);
  close(rec, 2.88, 1e-12);
  const small = batchLoss({ ...p, batchKg: rec });
  assert.equal(small.wasteKg, 0, '부동소수 오차로 폐기량이 생기면 안 됨');
  assert.ok(small.mixMinPerMonth > big.mixMinPerMonth, '작게 나누면 배합 횟수(시간)는 늘어난다');
});

test('배합량 Loss: 재혼합 한도가 사용 시간을 제한하면 권장값도 그 기준(Codex 리뷰 반영)', () => {
  // 재혼합 주기 2 h, 허용 2회 → 사용 가능 6 h. 사용 기한 24 h보다 짧다.
  const p = { ...DEFAULT_PLAN, batchKg: 5, potLifeH: 24, remixEveryH: 2, maxRemix: 2 };
  const r = batchLoss(p);
  assert.equal(r.limitBy, 'remix');
  close(r.useH, 6, 1e-12);
  close(r.usedKg, 0.9, 1e-12); // 0.15 kg/h × 6 h
  close(r.wasteKg, 4.1, 1e-12);
  assert.equal(r.remixPerBatch, 2, '재혼합 횟수가 허용 횟수를 넘지 않음');
  const rec = recommendedBatchKg(p.useKgPerH, usableLifeH(24, 2, 2).hours);
  close(rec, 0.72, 1e-12);
  const recLoss = batchLoss({ ...p, batchKg: rec });
  assert.equal(recLoss.wasteKg, 0);
  assert.ok(recLoss.remixPerBatch <= p.maxRemix, '권장 배합량은 같은 화면의 폐기 기준을 어기지 않음');
});

test('배합량 Loss: 경계의 부동소수 오차로 재혼합 횟수가 허용 횟수를 넘지 않음(Codex 리뷰 반영)', () => {
  const remixEveryH = 2.7996776680692337; // 점도 35 Pa·s일 때 재혼합 주기
  const p = { ...DEFAULT_PLAN, batchKg: 2, potLifeH: 24, remixEveryH, maxRemix: 2 };
  const r = batchLoss(p);
  assert.equal(r.limitBy, 'remix');
  assert.equal(r.remixPerBatch, 2);
  close(r.remixMinPerMonth, r.batches * 2 * p.remixMin, 1e-9);
});

test('배합량 Loss 입력 검증', () => {
  const p = { ...DEFAULT_PLAN, potLifeH: 24, remixEveryH: 2, maxRemix: 2 };
  assert.throws(() => batchLoss({ ...p, batchKg: 0 }), /배합량/);
  assert.throws(() => batchLoss({ ...p, useKgPerH: 0 }), /소비 속도/);
  assert.throws(() => batchLoss({ ...p, gramPerSocket: 0 }), /사용량/);
  assert.throws(() => batchLoss({ ...p, remixEveryH: 0 }), /재혼합 주기/);
  assert.throws(() => recommendedBatchKg(1, 1, 1.2), /안전계수/);
  assert.throws(() => recommendedBatchKg(1, Infinity), /사용 가능 시간/);
});

test('합성 배합 LOT: 판정 4종이 모두 나타난다', () => {
  const rules = { ...DEFAULT_RULES, remixEveryH: remixIntervalH(settlingMmPerH(DEFAULT_SETTLE), DEFAULT_SETTLE.allowMm) };
  const active = MIX_BATCHES.filter((b) => b.events.at(-1).type !== '사용 완료');
  const got = new Set(active.map((b) => evaluateBatch({ segments: segmentsFromEvents(b.events, NOW), ...mixState(b.events, NOW), viscosityPaS: b.viscosityPaS }, rules).status));
  assert.deepEqual([...got].sort(), ['discard', 'ok', 'remix', 'soon']);
});
