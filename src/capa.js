// 단계별 처리능력과 병목 계산.
// 월 처리능력[개/월] = 설비 대수[대] × 월 가동 시간[h/월] × 60[min/h] × 가동률[0~1]
//                     ÷ ( 사이클타임[min/개·대] × (1 + 재작업률[0~1]) )

export function validateStep(s) {
  const errs = [];
  if (!(Number.isFinite(s.ctMin) && s.ctMin > 0)) errs.push(`${s.name}: 사이클타임[min/개·대]은 0보다 커야 합니다.`);
  if (!(Number.isInteger(s.machines) && s.machines >= 0)) errs.push(`${s.name}: 설비 대수[대]는 0 이상의 정수여야 합니다.`);
  if (!(Number.isFinite(s.availability) && s.availability > 0 && s.availability <= 1)) errs.push(`${s.name}: 가동률[%]은 0% 초과 100% 이하여야 합니다.`);
  if (!(Number.isFinite(s.reworkRate) && s.reworkRate >= 0 && s.reworkRate < 1)) errs.push(`${s.name}: 재작업률[%]은 0% 이상 100% 미만이어야 합니다.`);
  return errs;
}

export function stepCapacity(s, hoursPerMonth) {
  if (!(Number.isFinite(hoursPerMonth) && hoursPerMonth > 0)) throw new Error('월 가동 시간[h/월]은 0보다 커야 합니다.');
  const errs = validateStep(s);
  if (errs.length) throw new Error(errs.join(' '));
  return (s.machines * hoursPerMonth * 60 * s.availability) / (s.ctMin * (1 + s.reworkRate));
}

export function lineCapacity(steps, hoursPerMonth, demandPerMonth) {
  if (!steps.length) throw new Error('단계가 하나 이상 필요합니다.');
  const rows = steps.map((s) => {
    const cap = stepCapacity(s, hoursPerMonth);
    return { ...s, capacity: cap, load: cap > 0 ? demandPerMonth / cap : Infinity };
  });
  const bottleneck = rows.reduce((a, b) => (b.capacity < a.capacity ? b : a));
  return { rows, capacity: bottleneck.capacity, bottleneck: bottleneck.name, shortfall: Math.max(0, demandPerMonth - bottleneck.capacity) };
}

// 한 단계만 바꾼 시나리오의 결과와 기준 대비 차이.
export function scenario(steps, hoursPerMonth, demandPerMonth, stepName, patch) {
  if (!steps.some((s) => s.name === stepName)) throw new Error(`단계를 찾을 수 없습니다: ${stepName}`);
  const base = lineCapacity(steps, hoursPerMonth, demandPerMonth);
  const changed = steps.map((s) => (s.name === stepName ? { ...s, ...patch } : s));
  const next = lineCapacity(changed, hoursPerMonth, demandPerMonth);
  // 기준 처리능력이 0이면(설비 0대 등) 증감률을 정의할 수 없으므로 null로 둔다.
  const deltaPct = base.capacity > 0 ? (next.capacity / base.capacity - 1) * 100 : null;
  return { base, next, delta: next.capacity - base.capacity, deltaPct };
}

export const DEFAULT_STEPS = [
  { name: '② 배합', ctMin: 1.5, machines: 2, availability: 0.9, reworkRate: 0 },
  { name: '④ 충진', ctMin: 2.0, machines: 3, availability: 0.88, reworkRate: 0.01 },
  { name: '⑤⑥ 정렬·경화 프레스', ctMin: 6.0, machines: 8, availability: 0.85, reworkRate: 0.005 },
  { name: '⑥ 후경화 오븐', ctMin: 1.0, machines: 2, availability: 0.92, reworkRate: 0 },
  { name: '⑦ 탈형·후가공', ctMin: 5.4, machines: 7, availability: 0.9, reworkRate: 0.068 },
  { name: '⑧ 검사', ctMin: 3.0, machines: 5, availability: 0.9, reworkRate: 0.02 },
];
export const DEFAULT_HOURS = 600; // h/월
export const DEFAULT_DEMAND = 38500; // 개/월
