// 개선안 투자 비교. 정적 CAPA 증가분과 동적 시뮬레이션 증가분을 나란히 보고, 팔 수 있는 양(수요 한도) 기준으로 회수 기간을 계산한다.
//
// 판매 가능 증가[개/월] = min(개선 후 처리량, 수요) − min(기준 처리량, 수요)
// 월 이익 증가[원/월]  = 판매 가능 증가[개/월] × 개당 공헌이익[원/개]
// 회수 기간[월]        = 투자비[백만원] × 1,000,000 ÷ 월 이익 증가[원/월]
//
// 기준과 개선안은 같은 난수열(같은 seed)로 돌려 비교한다(공통 난수). 회차별 차이로 95% 신뢰구간을 낸다.
import { lineCapacity } from './capa.js';
import { simulateLine, withSimDefaults, meanCi, unplannedAvailability } from './linesim.js';

export const OPTION_TYPES = {
  machine: { label: '설비 추가', unit: '대', hint: '설비 대수[대] + 값' },
  ct: { label: '사이클타임 단축', unit: '%', hint: '사이클타임 × (1 − 값 ÷ 100)' },
  mttr: { label: '수리 시간(MTTR) 단축', unit: '%', hint: 'MTBF는 그대로, MTTR × (1 − 값 ÷ 100) → 가동률 상승' },
  rework: { label: '재작업률 감소', unit: '%', hint: '재작업률 × (1 − 값 ÷ 100)' },
  buffer: { label: '앞 버퍼 증설', unit: '개', hint: '이 단계 앞 버퍼[개] + 값 (정적 CAPA는 변화 없음)' },
};

// 단계별 설비 1대 가정 단가[백만원] — 화면에서 바꿀 수 있는 예시값
export const MACHINE_COST = { '② 배합': 80, '④ 충진': 120, '⑤⑥ 정렬·경화 프레스': 250, '⑥ 후경화 오븐': 150, '⑦ 탈형·후가공': 100, '⑧ 검사': 200 };

export function validateOption(o, stepNames) {
  const e = [];
  const name = `${o.step} ${OPTION_TYPES[o.type]?.label ?? o.type}`;
  if (!OPTION_TYPES[o.type]) e.push(`알 수 없는 개선 종류: ${o.type}`);
  if (!stepNames.includes(o.step)) e.push(`단계를 찾을 수 없습니다: ${o.step}`);
  if (!(Number.isFinite(o.costM) && o.costM >= 0 && o.costM <= 100000)) e.push(`${name}: 투자비[백만원]는 0~100,000이어야 합니다.`);
  const pctType = o.type === 'ct' || o.type === 'mttr' || o.type === 'rework';
  if (pctType && !(Number.isFinite(o.amount) && o.amount > 0 && o.amount < 100)) e.push(`${name}: 값[%]은 0 초과 100 미만이어야 합니다.`);
  if (!pctType && !(Number.isInteger(o.amount) && o.amount >= 1 && o.amount <= 1000)) e.push(`${name}: 값[${OPTION_TYPES[o.type]?.unit ?? ''}]은 1~1,000 정수여야 합니다.`);
  if (o.type === 'buffer' && stepNames.indexOf(o.step) === 0) e.push(`${name}: 첫 단계 앞에는 버퍼가 없습니다(자재 무한 공급 가정).`);
  return e;
}

// 개선안을 단계 배열에 적용(원본은 바꾸지 않음)
// hours[h/월]: 계획 정지 비율 계산용(기본 600). MTTR 안은 고장 몫 가동률에만 적용하고 계획 정지 비율은 그대로 다시 곱한다.
export function applyOption(rawSteps, o, hours = 600) {
  return rawSteps.map((raw) => {
    const s = withSimDefaults(raw);
    if (s.name !== o.step) return s;
    switch (o.type) {
      case 'machine': return { ...s, machines: s.machines + o.amount };
      case 'ct': {
        // 이상 CT는 사이클타임을 넘을 수 없다: 같게 두었으면 같이 줄이고, 아니면 새 CT 이하로 맞춘다.
        const ct = s.ctMin * (1 - o.amount / 100);
        const same = Math.abs(s.idealCtMin - s.ctMin) < 1e-12;
        return { ...s, ctMin: ct, idealCtMin: same ? ct : Math.min(s.idealCtMin, ct) };
      }
      case 'rework': return { ...s, reworkRate: s.reworkRate * (1 - o.amount / 100) };
      case 'buffer': return { ...s, buffer: s.buffer + o.amount };
      case 'mttr': {
        const au = unplannedAvailability(s, hours);
        if (au >= 1) return s;
        const mtbf = (s.mttrMin * au) / (1 - au);
        const mttr = s.mttrMin * (1 - o.amount / 100);
        const keep = hours > 0 ? 1 - (s.plannedH || 0) / hours : 1; // 계획 정지 뺀 비율
        return { ...s, mttrMin: mttr, availability: (mtbf / (mtbf + mttr)) * keep };
      }
      default: throw new Error(`알 수 없는 개선 종류: ${o.type}`);
    }
  });
}

export function optionLabel(o) {
  const t = OPTION_TYPES[o.type];
  return o.type === 'machine' ? `${o.step} 설비 +${o.amount}대` : o.type === 'buffer' ? `${o.step} 앞 버퍼 +${o.amount}개` : `${o.step} ${t.label} ${o.amount}%`;
}

// 시뮬레이션 결과로 기본 개선안 목록을 만든다(사용자가 수정하는 출발점).
export function defaultOptions(rawSteps, sim) {
  const steps = rawSteps.map(withSimDefaults);
  const busy = [...sim.steps].sort((a, b) => b.busy + b.down - (a.busy + a.down));
  const bn = steps.find((s) => s.name === sim.bottleneck);
  const opts = [];
  const add = (o) => { if (!opts.some((x) => x.type === o.type && x.step === o.step)) opts.push(o); };
  for (const st of busy.slice(0, 2)) add({ type: 'machine', step: st.name, amount: 1, costM: MACHINE_COST[st.name] ?? 100 });
  add({ type: 'machine', step: sim.staticBottleneck, amount: 1, costM: MACHINE_COST[sim.staticBottleneck] ?? 100 });
  add({ type: 'ct', step: bn.name, amount: 10, costM: 30 });
  add({ type: 'mttr', step: bn.name, amount: 50, costM: 20 });
  if (bn.reworkRate > 0) add({ type: 'rework', step: bn.name, amount: 40, costM: 30 });
  // 가장 많이 막히는 단계 → 그 다음 단계 앞 버퍼를 늘리는 안
  const blockedMost = [...sim.steps].sort((a, b) => b.blocked - a.blocked)[0];
  const bi = steps.findIndex((s) => s.name === blockedMost.name);
  if (blockedMost.blocked > 0.05 && bi >= 0 && bi < steps.length - 1) add({ type: 'buffer', step: steps[bi + 1].name, amount: 30, costM: 5 });
  return opts;
}

const sellable = (x, demand) => Math.min(x, demand);

export function evaluateOptions(rawSteps, options, { hours, demand, marginWon, reps = 4, warmupHours = 72, seed = 101 }) {
  if (!(Number.isFinite(marginWon) && marginWon > 0)) throw new Error('개당 공헌이익[원/개]은 0보다 커야 합니다.');
  if (!(Number.isFinite(demand) && demand >= 0)) throw new Error('월 수요[개/월]는 0 이상이어야 합니다.');
  const names = rawSteps.map((s) => s.name);
  const errs = options.flatMap((o) => validateOption(o, names));
  if (errs.length) throw new Error(errs.join(' '));
  const simOpts = { hours, warmupHours, reps, seed };
  const base = simulateLine(rawSteps, simOpts);
  const baseStatic = lineCapacity(rawSteps.map(withSimDefaults), hours, demand).capacity;
  const rows = options.map((o) => {
    const steps = applyOption(rawSteps, o, hours);
    const sim = simulateLine(steps, simOpts);
    const stat = lineCapacity(steps, hours, demand).capacity;
    const diff = meanCi(sim.runs.map((v, k) => v - base.runs[k]));
    const sellGain = sellable(sim.throughput.mean, demand) - sellable(base.throughput.mean, demand);
    const gainWon = sellGain * marginWon;
    const paybackMonths = gainWon > 0 ? (o.costM * 1e6) / gainWon : Infinity;
    const staticDelta = stat - baseStatic;
    const significant = diff.mean - diff.half > 0;
    let note = '';
    if (staticDelta > 0 && (!significant || diff.mean < 0.5 * staticDelta)) note = '정적 계산이 효과를 과대평가';
    else if (staticDelta <= 0 && significant) note = '정적 계산에는 안 보이는 효과';
    else if (!significant) note = '효과가 산포 범위 안(유의하지 않음)';
    return {
      option: o, label: optionLabel(o), staticDelta, simDelta: diff, newThroughput: sim.throughput.mean, newBottleneck: sim.bottleneck,
      sellGain, gainWon, paybackMonths, note, avgLeadH: sim.avgLeadH, avgWip: sim.avgWip,
    };
  });
  rows.sort((a, b) => a.paybackMonths - b.paybackMonths || b.simDelta.mean - a.simDelta.mean);
  return { base, baseStatic, rows };
}
