// LOT 추적: 설정값과 실측값을 비교해 판정한다. 규칙의 허용폭은 모두 가정값이다.

export function evaluate(row) {
  const { rule, target, actual } = row;
  switch (rule.type) {
    case 'max':
      return { ok: actual <= rule.limit, shown: `${actual}`, criterion: `≤ ${rule.limit}` };
    case 'min':
      return { ok: actual >= rule.limit, shown: `${actual}`, criterion: `≥ ${rule.limit}` };
    case 'maxAbs': {
      const dev = actual - target;
      return { ok: Math.abs(dev) <= rule.tol, shown: `${actual}`, criterion: `${target} ± ${rule.tol}`, dev };
    }
    case 'pct': {
      if (!target) throw new Error(`${row.item}: 기준값이 0이면 % 편차를 계산할 수 없습니다.`);
      const devPct = (actual / target - 1) * 100;
      return { ok: Math.abs(devPct) <= rule.tolPct, shown: `${actual} (${devPct >= 0 ? '+' : ''}${devPct.toFixed(1)}%)`, criterion: `${target} ± ${rule.tolPct}%`, devPct };
    }
    case 'range': {
      if (!Array.isArray(actual) || actual.length === 0) throw new Error(`${row.item}: 측정점이 없습니다.`);
      const range = Math.max(...actual) - Math.min(...actual);
      const mean = actual.reduce((s, x) => s + x, 0) / actual.length;
      return { ok: range <= rule.tol, shown: `${range.toFixed(1)} (평균 ${mean.toFixed(1)})`, criterion: `편차 ≤ ${rule.tol}`, range, mean };
    }
    default:
      throw new Error(`알 수 없는 판정 규칙: ${rule.type}`);
  }
}
