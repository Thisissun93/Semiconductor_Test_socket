import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTime, hoursBetween, segmentsFromEvents, mixState, recipeTargets, inputCheck, traceSocketLot, batchForSocket, forwardTrace, commonality, inventory } from '../src/genealogy.js';
import { MIX_BATCHES, MATERIAL_LOTS, RECIPES, NOW, LOT_DEFS, generateLot, SPEC } from '../src/data.js';

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} ≠ ${b}`);

test('시각: 형식 검사와 시간 차이[h]', () => {
  close(hoursBetween('2026-12-08 22:00', '2026-12-09 01:30'), 3.5);
  assert.throws(() => parseTime('2026/12/08 22:00'), /형식/);
  assert.throws(() => parseTime('2026-13-40 99:99'), /해석/);
});

test('이벤트 → 보관 구간: 각 이벤트 온도로 다음 이벤트까지, 마지막은 종료 시각까지', () => {
  const ev = [
    { at: '2026-12-08 06:00', type: '배합', tempC: 25 },
    { at: '2026-12-08 07:00', type: '냉동 보관', tempC: -20 },
    { at: '2026-12-09 03:00', type: '냉장 이동', tempC: 5 },
    { at: '2026-12-09 07:00', type: '해동(실온 복귀)', tempC: 25 },
  ];
  assert.deepEqual(segmentsFromEvents(ev, '2026-12-09 09:00'), [{ h: 1, tempC: 25 }, { h: 20, tempC: -20 }, { h: 4, tempC: 5 }, { h: 2, tempC: 25 }]);
  assert.throws(() => segmentsFromEvents([ev[1], ev[0]], '2026-12-09 09:00'), /시간 순/);
  assert.throws(() => segmentsFromEvents(ev, '2026-12-09 06:00'), /시간 순/);
  assert.throws(() => segmentsFromEvents([{ at: '2026-12-08 06:00', type: '배합' }], '2026-12-08 07:00'), /온도/);
});

test('혼합 상태: 마지막 배합·재혼합 후 경과 시간과 재혼합 횟수', () => {
  const ev = [{ at: '2026-12-09 01:00', type: '배합', tempC: 25 }, { at: '2026-12-09 03:00', type: '냉장 이동', tempC: 5 }, { at: '2026-12-09 06:30', type: '재혼합', tempC: 25 }];
  assert.deepEqual(mixState(ev, '2026-12-09 09:00'), { sinceMixH: 2.5, remixCount: 1 });
  assert.throws(() => mixState([ev[1]], '2026-12-09 09:00'), /첫 이벤트/);
});

test('레시피 목표량: 부피비 → 질량비, A:B = 1:1, 합계 = 배합량', () => {
  const t = recipeTargets(2, RECIPES['RC-10V-STD']);
  close(t.massFrac, 0.89 / (0.89 + 0.9 * 1.1), 1e-12);
  close(t.A + t.B + t.P, 2, 1e-12);
  close(t.A, t.B);
  assert.throws(() => recipeTargets(0, RECIPES['RC-10V-STD']), /배합량/);
  assert.throws(() => recipeTargets(1, { ...RECIPES['RC-10V-STD'], volFrac: 0.7 }), /부피비/);
});

test('투입량 점검: 허용 편차를 넘으면 표시', () => {
  const b = MIX_BATCHES.find((x) => x.id === 'MX-1202-04');
  const rows = inputCheck(b.inputs, recipeTargets(b.batchKg, RECIPES[b.recipe]), 2);
  assert.deepEqual(rows.filter((r) => !r.ok).map((r) => r.kind), ['P']);
  assert.ok(rows.find((r) => r.kind === 'P').devPct > 3);
});

test('역추적: S/N 범위별 배합 배치, 빈 곳·중복 검출', () => {
  const t = traceSocketLot('RS-261202-009', MIX_BATCHES, 24);
  assert.deepEqual(t.ranges.map((r) => [r.batchId, r.from, r.to]), [['MX-1202-03', 0, 7], ['MX-1202-04', 8, 23]]);
  assert.deepEqual(t.missing, []);
  const gap = traceSocketLot('X', [{ id: 'b1', usage: [{ socketLot: 'X', from: 0, to: 2 }] }, { id: 'b2', usage: [{ socketLot: 'X', from: 2, to: 3 }] }], 6);
  assert.deepEqual(gap.missing, [4, 5]);
  assert.deepEqual(gap.duplicated, [2]);
  assert.equal(batchForSocket('RS-261202-009', 8, MIX_BATCHES).id, 'MX-1202-04');
  assert.equal(batchForSocket('RS-261202-009', 99, MIX_BATCHES), null);
});

test('합성 데이터: 모든 소켓 LOT이 빈 곳·중복 없이 배합 배치에 연결된다', () => {
  for (const def of LOT_DEFS) {
    const t = traceSocketLot(def.id, MIX_BATCHES, 24);
    assert.deepEqual([t.missing, t.duplicated], [[], []], def.id);
  }
  for (const b of MIX_BATCHES) for (const k of ['A', 'B', 'P']) assert.ok(MATERIAL_LOTS.some((m) => m.lot === b.inputs[k].lot && m.kind === k), `${b.id} ${k}`);
});

test('정방향 추적: 소재 로트가 들어간 소켓 범위', () => {
  const f = forwardTrace('PT-2611-118', MIX_BATCHES);
  assert.deepEqual(f.batches, ['MX-1202-04']);
  assert.equal(f.socketCount, 16);
  assert.equal(forwardTrace('LSR-2612-A08', MIX_BATCHES).socketCount, 0);
});

test('커머널리티: 점유율이 아니라 NG율로 의심 인자를 고른다', () => {
  const s = (ng, lot, batch) => ({ ng, factors: { '소재 로트': lot, '배합 배치': batch } });
  const sockets = [
    ...Array.from({ length: 4 }, () => s(true, 'L1', 'B2')),
    ...Array.from({ length: 4 }, () => s(false, 'L1', 'B2')),
    ...Array.from({ length: 30 }, () => s(false, 'L1', 'B1')),
    s(true, 'L1', 'B1'),
    { ng: true, factors: null },
  ];
  const c = commonality(sockets);
  assert.equal(c.untraced, 1);
  assert.equal(c.totalNg, 5);
  const l1 = c.rows.find((r) => r.value === 'L1');
  assert.equal(l1.share, 1); // 모든 NG가 L1을 썼지만
  assert.equal(l1.suspect, false); // 모든 소켓도 L1이라 구분력 없음
  const b2 = c.rows.find((r) => r.value === 'B2');
  assert.equal(b2.suspect, true);
  close(b2.rate, 0.5);
  assert.equal(c.rows[0].value, 'B2', '의심 인자가 맨 위');
});

test('커머널리티(합성 데이터): NG 소켓은 도전 입자 PT-2611-118 배치에 몰린다', () => {
  const sockets = LOT_DEFS.flatMap((def) => generateLot(def).map((x, i) => {
    const b = batchForSocket(def.id, i, MIX_BATCHES);
    return { ng: x.max > SPEC.usl, factors: { '배합 배치': b.id, '도전 입자 로트': b.inputs.P.lot, 'LSR A제 로트': b.inputs.A.lot } };
  }));
  const c = commonality(sockets);
  const suspects = c.rows.filter((r) => r.suspect).map((r) => r.value).sort();
  assert.deepEqual(suspects, ['MX-1202-04', 'PT-2611-118']);
});

test('재고: 잔량·하루 사용량·발주점, 의심 로트는 사용 가능 잔량에서 제외', () => {
  const inv = inventory(MATERIAL_LOTS, MIX_BATCHES, { now: NOW, leadDays: { A: 14, B: 14, P: 21 }, safetyDays: 7, holdLots: ['PT-2611-118'] });
  const P = inv.find((r) => r.kind === 'P');
  const used = MIX_BATCHES.reduce((a, b) => a + b.inputs.P.kg, 0);
  close(P.remainKg, 30 - used, 1e-9);
  close(P.usableKg, P.lots.find((l) => l.lot === 'PT-2610-112').remainKg, 1e-12);
  const recent = MIX_BATCHES.filter((b) => { const h = hoursBetween(b.mixedAt, NOW); return h >= 0 && h <= 168; });
  close(P.perDay, recent.reduce((a, b) => a + b.inputs.P.kg, 0) / 7, 1e-12);
  close(P.reorderKg, P.perDay * 28, 1e-12);
  assert.equal(P.needOrder, true);
  assert.equal(inv.find((r) => r.kind === 'A').needOrder, false);
  assert.deepEqual(P.negative, []);
  assert.throws(() => inventory(MATERIAL_LOTS, MIX_BATCHES, { now: NOW, leadDays: { A: 14, B: 14 } }), /조달 기간/);
  // 음수 안전 재고가 발주점을 낮춰 발주 필요 판정을 숨기면 안 된다.
  for (const bad of [-21, NaN]) {
    assert.throws(() => inventory(MATERIAL_LOTS, MIX_BATCHES, { now: NOW, leadDays: { A: 14, B: 14, P: 21 }, safetyDays: bad }), /안전 재고/);
  }
});

test('공정 조건 탭(TRACE)의 배합 배치 부피비가 배합 이력 레시피와 일치', async () => {
  const { TRACE } = await import('../src/data.js');
  for (const t of Object.values(TRACE)) {
    for (const node of (t.chain || []).filter((n) => n.kind === '배합 배치')) {
      const b = MIX_BATCHES.find((x) => x.id === node.id);
      if (!b) continue;
      const m = /(\d+(?:\.\d+)?) vol%/.exec(node.note || '');
      if (m) assert.equal(Number(m[1]) / 100, RECIPES[b.recipe].volFrac, node.id);
    }
  }
});
