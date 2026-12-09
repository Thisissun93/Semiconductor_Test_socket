// 배합 LOT 관리: 사용 기한(가사시간), 침강, LOT 판정, 배합량에 따른 Loss.
// 모든 기본값은 가정값이다. 실제 재료의 점도·반응 데이터로 바꿔야 한다.

const G = 9.81; // m/s²

// 온도 T[℃]에서의 사용 기한[h].
// 반응 속도가 10 ℃ 오를 때마다 q10배 빨라진다는 근사(기본 q10 = 2)를 쓴다.
export function potLifeAt(tempC, base25H, q10 = 2) {
  if (!Number.isFinite(tempC) || tempC < -40 || tempC > 80) throw new Error('온도[℃]는 -40 ~ 80 범위여야 합니다.');
  if (!(Number.isFinite(base25H) && base25H > 0)) throw new Error('25 ℃ 기준 사용 기한[h]은 0보다 커야 합니다.');
  if (!(Number.isFinite(q10) && q10 > 1)) throw new Error('Q10은 1보다 커야 합니다.');
  return base25H * q10 ** ((25 - tempC) / 10);
}

// 보관 이력 [{ h, tempC }]로 사용 기한을 얼마나 썼는지(0~1 이상) 계산한다.
// 구간마다 (머문 시간 ÷ 그 온도의 사용 기한)을 더한다(선형 누적).
export function consumedFraction(segments, base25H, q10 = 2) {
  if (!Array.isArray(segments) || !segments.length) throw new Error('보관 이력이 하나 이상 필요합니다.');
  return segments.reduce((sum, s, i) => {
    if (!(Number.isFinite(s.h) && s.h >= 0)) throw new Error(`보관 이력 ${i + 1}번째 시간[h]은 0 이상이어야 합니다.`);
    return sum + s.h / potLifeAt(s.tempC, base25H, q10);
  }, 0);
}

// 입자 침강 속도 [mm/h].
// 스토크스 식 v = 2·Δρ·g·r² / (9·μ)에 입자가 많을 때 서로 방해하는 효과(1−φ)^n을 곱한다(Richardson–Zaki, n = 4.65).
export function settlingMmPerH({ diameterUm, particleDensity, fluidDensity, viscosityPaS, volumeFraction = 0, n = 4.65 }) {
  if (!(Number.isFinite(diameterUm) && diameterUm > 0)) throw new Error('입자 지름[μm]은 0보다 커야 합니다.');
  if (!(Number.isFinite(viscosityPaS) && viscosityPaS > 0)) throw new Error('점도[Pa·s]는 0보다 커야 합니다.');
  if (!(Number.isFinite(particleDensity) && Number.isFinite(fluidDensity) && fluidDensity > 0)) throw new Error('밀도[g/cm³]를 확인하세요.');
  if (!(Number.isFinite(volumeFraction) && volumeFraction >= 0 && volumeFraction < 0.6)) throw new Error('입자 부피비[%]는 0% 이상 60% 미만이어야 합니다.');
  const r = (diameterUm * 1e-6) / 2; // m
  const dRho = (particleDensity - fluidDensity) * 1000; // kg/m³
  const v = (2 * dRho * G * r * r) / (9 * viscosityPaS); // m/s
  return Math.max(0, v * (1 - volumeFraction) ** n) * 1000 * 3600; // mm/h
}

// 허용 침강 거리[mm]에 도달하는 시간 = 재혼합 주기[h]. 침강이 없으면 Infinity.
export function remixIntervalH(settleMmPerH, allowMm) {
  if (!(Number.isFinite(allowMm) && allowMm > 0)) throw new Error('허용 침강 거리[mm]는 0보다 커야 합니다.');
  return settleMmPerH > 0 ? allowMm / settleMmPerH : Infinity;
}

// 배합 LOT 하나를 판정한다. 폐기 사유가 하나라도 있으면 폐기가 우선이다.
export function evaluateBatch(b, rules) {
  const used = consumedFraction(b.segments, rules.base25H, rules.q10);
  const nowTemp = b.segments.at(-1).tempC;
  const remainH = Math.max(0, (1 - used) * potLifeAt(nowTemp, rules.base25H, rules.q10));
  const reasons = [];
  if (used >= 1) reasons.push('사용 기한 초과');
  if (b.remixCount > rules.maxRemix) reasons.push(`재혼합 ${b.remixCount}회 > 허용 ${rules.maxRemix}회`);
  if (b.viscosityPaS > rules.viscMaxPaS) reasons.push(`점도 ${b.viscosityPaS} Pa·s > 상한 ${rules.viscMaxPaS} Pa·s`);
  // 허용 횟수를 다 쓴 뒤 다시 침강 주기가 오면 더 섞을 수 없으므로 폐기(usableLifeH와 같은 경계).
  if (b.remixCount === rules.maxRemix && b.sinceMixH >= rules.remixEveryH) reasons.push(`재혼합 ${rules.maxRemix}회 소진 후 침강 주기 도래`);
  let status;
  if (reasons.length) status = 'discard';
  else if (b.sinceMixH >= rules.remixEveryH) status = 'remix';
  else if (remainH < rules.warnH) status = 'soon';
  else status = 'ok';
  return { used, remainH, status, reasons };
}

export const STATUS_INFO = {
  ok: { label: '사용 가능', action: '선입선출 순서대로 사용' },
  soon: { label: '기한 임박', action: '먼저 사용, 남으면 폐기 준비' },
  remix: { label: '재혼합 필요', action: '자전·공전 혼합 후 재탈포, 재혼합 횟수 기록' },
  discard: { label: '폐기', action: '사용 금지 · 폐기 기록' },
};

// 선입선출: 폐기 대상은 뒤로, 나머지는 배합 시각이 이른 순서.
export function fifoOrder(rows) {
  return [...rows].sort((a, b) => (a.res.status === 'discard') - (b.res.status === 'discard') || a.mixedAt.localeCompare(b.mixedAt));
}

// 한 배합을 쓸 수 있는 시간[h] = min(사용 기한, 재혼합 주기 × (허용 재혼합 횟수 + 1)).
// 재혼합을 허용 횟수만큼 하고 나면 다음 주기에는 폐기해야 하므로, 침강도 사용 시간을 제한한다.
export function usableLifeH(potLifeH, remixEveryH, maxRemix) {
  if (!(potLifeH > 0)) throw new Error('사용 기한[h]은 0보다 커야 합니다.');
  if (!(remixEveryH > 0)) throw new Error('재혼합 주기[h]는 0보다 커야 합니다.');
  if (!(Number.isInteger(maxRemix) && maxRemix >= 0)) throw new Error('재혼합 허용 횟수[회]는 0 이상의 정수여야 합니다.');
  const byRemix = remixEveryH * (maxRemix + 1); // remixEveryH가 Infinity면 Infinity
  return byRemix < potLifeH ? { hours: byRemix, limitBy: 'remix' } : { hours: potLifeH, limitBy: 'potlife' };
}

// 배합량[kg]에 따른 월 Loss.
// 한 배합을 쓰는 시간은 min(배합량 ÷ 소비 속도, 사용 가능 시간). 그때까지 다 못 쓴 양은 폐기된다.
export function batchLoss(p) {
  const { batchKg, useKgPerH, potLifeH, mixMin, remixMin, remixEveryH, maxRemix, hoursPerMonth, gramPerSocket } = p;
  if (!(batchKg > 0)) throw new Error('배합량[kg]은 0보다 커야 합니다.');
  if (!(useKgPerH > 0)) throw new Error('소비 속도[kg/h]는 0보다 커야 합니다.');
  if (!(potLifeH > 0)) throw new Error('사용 기한[h]은 0보다 커야 합니다.');
  if (!(hoursPerMonth > 0)) throw new Error('월 가동 시간[h/월]은 0보다 커야 합니다.');
  if (!(mixMin >= 0 && remixMin >= 0)) throw new Error('혼합 시간[min]은 0 이상이어야 합니다.');
  if (!(gramPerSocket > 0)) throw new Error('소켓 1개당 사용량[g/개]은 0보다 커야 합니다.');
  const life = usableLifeH(potLifeH, remixEveryH, maxRemix);
  // 사용 가능 시간 안에 다 쓰면 사용량 = 배합량(부동소수 오차로 폐기량이 생기지 않게 분기).
  const fits = batchKg / useKgPerH <= life.hours;
  const useH = fits ? batchKg / useKgPerH : life.hours;
  const usedKg = fits ? batchKg : life.hours * useKgPerH;
  const wasteKg = batchKg - usedKg;
  const batches = (hoursPerMonth * useKgPerH) / usedKg; // 회/월
  // 사용 중 재혼합 횟수: 배합 직후는 고르게 섞여 있으므로, 주기가 지날 때마다 1회.
  // 경계에서 useH / remixEveryH가 3.0000000000000004처럼 나와 1회 많게 세지 않도록 작은 허용오차를 빼고, 허용 횟수로 상한을 둔다.
  const remixPerBatch = Number.isFinite(remixEveryH) ? Math.min(maxRemix, Math.max(0, Math.ceil(useH / remixEveryH - 1e-9) - 1)) : 0;
  const wastePerMonthKg = batches * wasteKg;
  return {
    useH, usedKg, wasteKg, batches, lifeH: life.hours, limitBy: life.limitBy,
    wastePerMonthKg,
    wasteRate: wasteKg / batchKg,
    wasteSocketsPerMonth: (wastePerMonthKg * 1000) / gramPerSocket,
    mixMinPerMonth: batches * mixMin,
    remixPerBatch,
    remixMinPerMonth: batches * remixPerBatch * remixMin,
  };
}

// 권장 배합량[kg] = 소비 속도[kg/h] × 사용 가능 시간[h] × 안전계수.
// 사용 가능 시간에는 사용 기한과 재혼합 허용 횟수가 함께 반영돼야 한다(usableLifeH).
export function recommendedBatchKg(useKgPerH, lifeH, safety = 0.8) {
  if (!(safety > 0 && safety <= 1)) throw new Error('안전계수는 0 초과 1 이하여야 합니다.');
  if (!(useKgPerH > 0 && lifeH > 0 && Number.isFinite(lifeH))) throw new Error('소비 속도[kg/h]와 사용 가능 시간[h]은 0보다 커야 합니다.');
  return useKgPerH * lifeH * safety;
}

// 재혼합 주기(remixEveryH)는 침강 계산값을 화면에서 넣는다.
export const DEFAULT_RULES = { base25H: 24, q10: 2, maxRemix: 3, viscMaxPaS: 60, warnH: 4 };
// 허용 침강 0.3 mm → 재혼합 주기 약 2.4 h, 재혼합 3회 허용 → 사용 가능 시간 약 9.6 h(사용 기한 24 h보다 짧음).
export const DEFAULT_SETTLE = { diameterUm: 20, particleDensity: 8.9, fluidDensity: 1.1, viscosityPaS: 30, volumeFraction: 0.1, allowMm: 0.3 };
// 소비 속도 0.15 kg/h ≈ 월 수요 38,500 개/월 × 2.4 g/개 ÷ 600 h/월 (C 화면 기본값, B 화면 충진량과 맞춤).
export const DEFAULT_PLAN = { batchKg: 2, useKgPerH: 0.15, workTempC: 25, mixMin: 15, remixMin: 5, hoursPerMonth: 600, gramPerSocket: 2.4 };
