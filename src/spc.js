// I-MR 관리도 계산. 관리한계(공정 산포에서 계산)와 규격한계(사람이 정한 기준)는 따로 다룬다.
// 단위는 입력값의 단위를 그대로 따른다(이 앱에서는 mΩ).

const E2 = 2.66; // 이동범위 n=2일 때 I 관리도 계수 (3 / d2, d2 = 1.128)
const D4 = 3.267; // 이동범위 관리도 상한 계수

export function imrLimits(baseline) {
  const v = baseline.filter((x) => Number.isFinite(x));
  if (v.length < 2) throw new Error('관리한계 계산에는 기준 구간 데이터가 2개 이상 필요합니다.');
  const cl = v.reduce((s, x) => s + x, 0) / v.length;
  let sum = 0;
  for (let i = 1; i < v.length; i++) sum += Math.abs(v[i] - v[i - 1]);
  const mrBar = sum / (v.length - 1);
  return { cl, mrBar, ucl: cl + E2 * mrBar, lcl: cl - E2 * mrBar, mrUcl: D4 * mrBar, n: v.length };
}

// 판정 규칙: (1) 관리한계 밖 1점, (2) 6점 연속 상승 또는 하강.
export function checkRules(series, limits, trendRun = 6) {
  const flags = series.map(() => []);
  series.forEach((x, i) => {
    if (x > limits.ucl) flags[i].push('UCL 초과');
    if (x < limits.lcl) flags[i].push('LCL 미만');
  });
  let up = 1;
  let down = 1;
  for (let i = 1; i < series.length; i++) {
    up = series[i] > series[i - 1] ? up + 1 : 1;
    down = series[i] < series[i - 1] ? down + 1 : 1;
    if (up === trendRun) for (let k = i - trendRun + 1; k <= i; k++) flags[k].push(`${trendRun}점 연속 상승`);
    else if (up > trendRun) flags[i].push(`${trendRun}점 연속 상승`);
    if (down === trendRun) for (let k = i - trendRun + 1; k <= i; k++) flags[k].push(`${trendRun}점 연속 하강`);
    else if (down > trendRun) flags[i].push(`${trendRun}점 연속 하강`);
  }
  return flags.map((f) => [...new Set(f)]);
}

// 관리한계와 규격의 상대 위치를 점검한다. UCL이 내부 기준이나 USL보다 바깥이면
// 공정 산포가 규격 대비 크다는 뜻이므로(공정능력 부족) 경고 문구를 돌려준다.
export function limitOrderWarning(limits, spec) {
  if (limits.ucl > spec.usl) return `UCL ${limits.ucl.toFixed(1)}이 USL ${spec.usl.toFixed(1)}보다 높습니다. 공정 산포가 고객 규격보다 넓어 공정능력이 부족한 상태입니다.`;
  if (limits.ucl > spec.internal) return `UCL ${limits.ucl.toFixed(1)}이 내부 기준 ${spec.internal.toFixed(1)}보다 높습니다. 내부 기준을 지키기 어려운 산포입니다.`;
  return null;
}
