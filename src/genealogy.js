// 배합 이력 추적: 소재 로트 → 배합 배치 → 소켓 LOT·S/N, 커머널리티, 재고·발주.
// 시각 문자열은 'YYYY-MM-DD HH:mm'(현지 시각)으로 받고, 시간 차이만 쓰므로 UTC로 해석한다.

export function parseTime(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) throw new Error(`시각 형식이 잘못되었습니다(YYYY-MM-DD HH:mm): ${s}`);
  const t = Date.parse(`${s.replace(' ', 'T')}:00Z`);
  if (!Number.isFinite(t)) throw new Error(`시각을 해석할 수 없습니다: ${s}`);
  return t;
}

export function hoursBetween(a, b) {
  return (parseTime(b) - parseTime(a)) / 3_600_000;
}

// 이벤트 기록 → 보관 구간 [{ h, tempC }].
// 각 이벤트의 tempC는 그 시각부터 다음 이벤트까지 머문 온도다. 마지막 구간은 endAt(사용 완료 또는 현재 시각)까지.
export function segmentsFromEvents(events, endAt) {
  if (!Array.isArray(events) || !events.length) throw new Error('이벤트 기록이 하나 이상 필요합니다.');
  const segs = [];
  for (let i = 0; i < events.length; i++) {
    const to = i + 1 < events.length ? events[i + 1].at : endAt;
    const h = hoursBetween(events[i].at, to);
    if (h < 0) throw new Error(`이벤트 순서가 시간 순이 아닙니다: ${events[i].type} ${events[i].at} → ${to}`);
    if (!Number.isFinite(events[i].tempC)) throw new Error(`${events[i].type} 이벤트에 온도[℃]가 없습니다.`);
    segs.push({ h, tempC: events[i].tempC });
  }
  return segs;
}

// 배합액의 현재 상태: 마지막 혼합(배합·재혼합) 후 경과 시간[h]과 재혼합 횟수[회].
export function mixState(events, now) {
  const mixes = events.filter((e) => e.type === '배합' || e.type === '재혼합');
  if (!mixes.length || events[0].type !== '배합') throw new Error('첫 이벤트는 배합이어야 합니다.');
  return { sinceMixH: hoursBetween(mixes.at(-1).at, now), remixCount: mixes.length - 1 };
}

// 레시피 목표 투입량[kg]. 입자 부피비 φ에서 질량비 w = φ·ρp ÷ (φ·ρp + (1 − φ)·ρf), LSR A:B = 1:1.
export function recipeTargets(batchKg, recipe) {
  const { volFrac, particleDensity, fluidDensity } = recipe;
  if (!(batchKg > 0)) throw new Error('배합량[kg]은 0보다 커야 합니다.');
  if (!(volFrac > 0 && volFrac < 0.6)) throw new Error('입자 부피비는 0% 초과 60% 미만이어야 합니다.');
  if (!(particleDensity > 0 && fluidDensity > 0)) throw new Error('밀도[g/cm³]는 0보다 커야 합니다.');
  const w = (volFrac * particleDensity) / (volFrac * particleDensity + (1 - volFrac) * fluidDensity);
  const lsr = batchKg * (1 - w);
  return { A: lsr / 2, B: lsr / 2, P: batchKg * w, massFrac: w };
}

// 실투입량과 목표의 편차[%]. 허용 편차는 ±tolPct[%].
export function inputCheck(inputs, targets, tolPct) {
  return ['A', 'B', 'P'].map((k) => {
    const actual = inputs[k].kg;
    const target = targets[k];
    const devPct = ((actual - target) / target) * 100;
    return { kind: k, lot: inputs[k].lot, target, actual, devPct, ok: Math.abs(devPct) <= tolPct };
  });
}

// 소켓 LOT의 S/N 범위별 배합 배치(역추적). 범위는 소켓 순번(0부터) from~to(포함).
export function traceSocketLot(lotId, batches, socketCount) {
  const ranges = batches.flatMap((b) => b.usage.filter((u) => u.socketLot === lotId).map((u) => ({ batchId: b.id, from: u.from, to: u.to })))
    .sort((a, b) => a.from - b.from);
  const covered = new Array(socketCount).fill(0);
  for (const r of ranges) for (let i = r.from; i <= r.to; i++) if (i >= 0 && i < socketCount) covered[i]++;
  const missing = covered.map((c, i) => (c === 0 ? i : -1)).filter((i) => i >= 0);
  const duplicated = covered.map((c, i) => (c > 1 ? i : -1)).filter((i) => i >= 0);
  return { ranges, missing, duplicated };
}

export function batchForSocket(lotId, index, batches) {
  const hits = batches.filter((b) => b.usage.some((u) => u.socketLot === lotId && index >= u.from && index <= u.to));
  return hits.length === 1 ? hits[0] : null; // 0개(미연결)·2개 이상(중복)은 추적 불가로 본다.
}

// 정방향 추적: 소재 로트가 들어간 배합 배치와 소켓 범위(영향 범위).
export function forwardTrace(materialLot, batches) {
  const used = batches.filter((b) => ['A', 'B', 'P'].some((k) => b.inputs[k].lot === materialLot));
  const sockets = used.flatMap((b) => b.usage.map((u) => ({ batchId: b.id, socketLot: u.socketLot, from: u.from, to: u.to, count: u.to - u.from + 1 })));
  return { batches: used.map((b) => b.id), sockets, socketCount: sockets.reduce((a, s) => a + s.count, 0) };
}

// 커머널리티: NG 소켓이 공통으로 가진 인자 찾기.
// sockets: [{ ng, factors: { 인자명: 값 } | null }] (null = 추적 불가)
// 점유율 = 이 값을 가진 NG ÷ 전체 NG, NG율 = 이 값을 가진 소켓 중 NG 비율.
// 의심 = NG율이 전체 NG율의 2배 이상이고 NG 3개 이상.
export function commonality(sockets, { liftMin = 2, ngMin = 3 } = {}) {
  const traced = sockets.filter((s) => s.factors);
  const total = traced.length;
  const totalNg = traced.filter((s) => s.ng).length;
  const overall = total ? totalNg / total : 0;
  const map = new Map();
  for (const s of traced) for (const [factor, value] of Object.entries(s.factors)) {
    const key = `${factor}\u0000${value}`;
    if (!map.has(key)) map.set(key, { factor, value, n: 0, ng: 0 });
    const row = map.get(key);
    row.n++;
    if (s.ng) row.ng++;
  }
  const rows = [...map.values()].map((r) => {
    const rate = r.ng / r.n;
    return { ...r, rate, share: totalNg ? r.ng / totalNg : 0, lift: overall > 0 ? rate / overall : 0, suspect: overall > 0 && rate >= liftMin * overall && r.ng >= ngMin };
  }).sort((a, b) => b.suspect - a.suspect || b.rate - a.rate || b.ng - a.ng);
  return { rows, total, totalNg, overall, untraced: sockets.length - total };
}

// 소재 재고·발주. 최근 windowDays일 배합 사용량으로 하루 사용량을 내고,
// 발주점[kg] = 하루 사용량[kg/일] × (조달 기간[일] + 안전 재고 일수[일]).
export function inventory(materials, batches, { now, windowDays = 7, leadDays, safetyDays = 7, holdLots = [] }) {
  if (!(windowDays > 0)) throw new Error('사용량 집계 기간[일]은 0보다 커야 합니다.');
  if (!(Number.isFinite(safetyDays) && safetyDays >= 0)) throw new Error('안전 재고 일수[일]는 0 이상이어야 합니다.');
  const kinds = [...new Set(materials.map((m) => m.kind))];
  return kinds.map((kind) => {
    const lots = materials.filter((m) => m.kind === kind).map((m) => {
      const usedKg = batches.reduce((a, b) => a + (b.inputs[kind].lot === m.lot ? b.inputs[kind].kg : 0), 0);
      return { ...m, usedKg, remainKg: m.receivedKg - usedKg, hold: holdLots.includes(m.lot) };
    });
    const recent = batches.filter((b) => { const d = hoursBetween(b.mixedAt, now); return d >= 0 && d <= windowDays * 24; });
    const perDay = recent.reduce((a, b) => a + b.inputs[kind].kg, 0) / windowDays;
    const lead = leadDays[kind];
    if (!(Number.isFinite(lead) && lead >= 0)) throw new Error(`${kind} 조달 기간[일]이 필요합니다.`);
    const reorderKg = perDay * (lead + safetyDays);
    const remainKg = lots.reduce((a, l) => a + l.remainKg, 0);
    const usableKg = lots.filter((l) => !l.hold).reduce((a, l) => a + l.remainKg, 0);
    return {
      kind, name: lots[0].name, lots, remainKg, usableKg, perDay, reorderKg,
      daysLeft: perDay > 0 ? usableKg / perDay : Infinity,
      needOrder: usableKg <= reorderKg,
      negative: lots.filter((l) => l.remainKg < 0).map((l) => l.lot),
    };
  });
}
