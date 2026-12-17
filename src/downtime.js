// 비가동 상세 분석: 작업 지침(정기 PM·모델 교체·소모품 교체 등)을 작업 단위로 나눠
// 지침 시간이 어떻게 배분되는지, 실측과 얼마나 다른지, 설비를 세우지 않고 할 수 있는 작업(SMED 외부 작업),
// 자동 교체(Auto kit) 후보와 회수 기간, 가동률 개선분을 계산한다.
//
// 월 비가동[h/월]      = Σ 지침별 ( 내부 작업 시간[min] × 수행 횟수[회/월] ) ÷ 60
//                        (내부 작업 = 설비를 세운 상태에서만 할 수 있는 작업. 실측이 있으면 실측, 없으면 지침 시간)
// 비가동률[%]          = 월 비가동[h/월] ÷ 월 계획 가동 시간[h/월]
// 실측 ÷ 지침          < 0.5  → 관련 고장·불량 있으면 '수행 강화', 없으면 '지침 시간 축소 검토'
//                      > 1.3  → '방법 개선·지침 현실화'
// SMED 외부화          = 내부 작업 중 '미리 할 수 있음' 표시된 작업 → 설비 정지 시간에서 뺌
// Auto kit 후보        = 모델 교체·소모품 교체의 수작업 내부 작업(외부화 대상 제외) → 자동화 후 남는 비율[%]만큼만 남김
// 수행 강화 증가분     = '수행 강화' 작업은 지침대로 하면 실측 → 지침 시간으로 늘어남 → 개선 후 정지 시간에 더한다
// Auto kit 회수 기간[월] = 투자비[백만원] × 1,000,000 ÷ ( 절감 시간[h/월] × 시간당 정지 손실[원/h] )

export const DT_CATEGORIES = ['정기 PM', '모델 교체', '소모품 교체', '고장 수리', '품질 확인', '기타'];
export const CHANGE_CATEGORIES = ['모델 교체', '소모품 교체'];
export const MAX_DT_ROWS = 500;
export const RATIO = { low: 0.5, high: 1.3, minSamples: 3 };

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}
const yn = (v) => (v === '' ? null : /^(y|yes|o|예|1|true)$/i.test(v) ? true : /^(n|no|x|아니오|0|false)$/i.test(v) ? false : undefined);

// 머리글(필수): instruction,category,task,std_min,mode,internal,freq_per_month
// 머리글(선택): actual_min,samples,externalizable,auto_kit,issues,note
//   auto_kit: Y = 자동 교체로 없앨 수 있음, N = 자동화 대상 아님(청소·FAI 등), 비우면 규칙(교체 지침의 설비 정지 중 수작업)
export function parseDowntimeCsv(text) {
  const errors = [];
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const head = splitCsvLine(lines[0] || '').map((h) => h.toLowerCase());
  const col = (n) => head.indexOf(n);
  for (const need of ['instruction', 'category', 'task', 'std_min', 'mode', 'internal', 'freq_per_month']) if (col(need) < 0) errors.push(`머리글에 ${need} 열이 없습니다. (필수: instruction,category,task,std_min,mode,internal,freq_per_month · 선택: actual_min,samples,externalizable,auto_kit,issues,note)`);
  if (errors.length) return { tasks: [], errors };
  const tasks = [];
  const freqOf = new Map();
  const catOf = new Map();
  const seen = new Set();
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const n = i + 1;
    if (tasks.length >= MAX_DT_ROWS) { errors.push(`작업은 ${MAX_DT_ROWS}개까지만 읽습니다. ${n}행부터 무시했습니다.`); break; }
    const f = splitCsvLine(lines[i]);
    const get = (k) => (col(k) >= 0 ? f[col(k)] ?? '' : '');
    const e = [];
    const instruction = get('instruction');
    const category = get('category');
    const task = get('task');
    const stdMin = Number(get('std_min'));
    const mode = get('mode');
    const internal = yn(get('internal'));
    const freq = Number(get('freq_per_month'));
    if (!instruction) e.push('instruction이 비어 있습니다');
    if (!task) e.push('task가 비어 있습니다');
    if ([instruction, task].some((x) => x.length > 80)) e.push('이름은 80자 이하여야 합니다');
    if (instruction && task && seen.has(`${instruction}\u0000${task}`)) e.push(`같은 지침에 같은 작업 '${task}'이 중복입니다`);
    if (!DT_CATEGORIES.includes(category)) e.push(`category는 ${DT_CATEGORIES.join('·')} 중 하나여야 합니다`);
    if (!(Number.isFinite(stdMin) && stdMin > 0 && stdMin <= 10000)) e.push('std_min[min]은 0 초과 10,000 이하여야 합니다');
    if (mode !== '자동' && mode !== '수작업') e.push('mode는 자동 또는 수작업이어야 합니다');
    if (internal === null || internal === undefined) e.push('internal은 Y 또는 N이어야 합니다(설비 정지 중에만 할 수 있으면 Y)');
    if (!(Number.isFinite(freq) && freq > 0 && freq <= 1000)) e.push('freq_per_month[회/월]은 0 초과 1,000 이하여야 합니다');
    else if (instruction && freqOf.has(instruction) && freqOf.get(instruction) !== freq) e.push(`지침 '${instruction}'의 freq_per_month가 행마다 다릅니다`);
    if (instruction && catOf.has(instruction) && catOf.get(instruction) !== category) e.push(`지침 '${instruction}'의 category가 행마다 다릅니다`);
    let actualMin = null;
    if (get('actual_min') !== '') { actualMin = Number(get('actual_min')); if (!(Number.isFinite(actualMin) && actualMin >= 0 && actualMin <= 10000)) e.push('actual_min[min]은 0~10,000이어야 합니다'); }
    let samples = null;
    if (get('samples') !== '') { samples = Number(get('samples')); if (!(Number.isInteger(samples) && samples >= 0 && samples <= 100000)) e.push('samples[회]는 0 이상 정수여야 합니다'); }
    if (actualMin !== null && !(samples >= 1)) e.push('actual_min이 있으면 samples[회]도 1 이상으로 넣어야 합니다(실측 근거)');
    const ext = yn(get('externalizable'));
    if (ext === undefined) e.push('externalizable은 Y 또는 N이어야 합니다');
    if (ext === true && internal === false) e.push('이미 외부 작업(internal=N)이면 externalizable은 비우거나 N이어야 합니다');
    const autoKit = yn(get('auto_kit'));
    if (autoKit === undefined) e.push('auto_kit은 Y 또는 N이어야 합니다');
    if (autoKit === true && (internal === false || ext === true)) e.push('auto_kit=Y는 설비 정지 중 작업(internal=Y)이고 외부화 대상이 아닐 때만 의미가 있습니다');
    let issues = null;
    if (get('issues') !== '') { issues = Number(get('issues')); if (!(Number.isInteger(issues) && issues >= 0 && issues <= 100000)) e.push('issues[건]는 0 이상 정수여야 합니다'); }
    const note = get('note').slice(0, 200);
    if (e.length) { errors.push(`${n}행: ${e.join(', ')}`); continue; }
    seen.add(`${instruction}\u0000${task}`);
    freqOf.set(instruction, freq);
    catOf.set(instruction, category);
    tasks.push({ instruction, category, task, stdMin, actualMin, samples, mode, internal, externalizable: ext === true, autoKit: autoKit ?? null, freq, issues, note, order: tasks.length });
  }
  if (!tasks.length && !errors.length) errors.push('작업 행이 없습니다.');
  return { tasks, errors };
}

// 작업 하나의 판정
export function judgeTask(t) {
  const flags = [];
  const ratio = t.actualMin !== null && t.stdMin > 0 ? t.actualMin / t.stdMin : null;
  if (ratio !== null && (t.samples ?? 0) < RATIO.minSamples) flags.push({ code: 'few', label: '실측 부족', detail: `실측 ${t.samples ?? 0}회 < ${RATIO.minSamples}회 — 판정 보류` });
  else if (ratio !== null && ratio < RATIO.low) {
    if ((t.issues ?? 0) > 0) flags.push({ code: 'enforce', label: '수행 강화', detail: `실측이 지침의 ${Math.round(ratio * 100)}%인데 관련 고장·불량 ${t.issues}건 — 생략·약식 수행 의심, 체크 항목·확인 방법(사진·측정값 기록) 강화` });
    else if (t.issues === null) flags.push({ code: 'check', label: '확인 필요', detail: `실측이 지침의 ${Math.round(ratio * 100)}% — 관련 고장·불량 이력을 넣어야 축소/강화 판단 가능` });
    else flags.push({ code: 'shorten', label: '지침 시간 축소 검토', detail: `실측이 지침의 ${Math.round(ratio * 100)}%이고 관련 고장·불량 0건 — 지침 시간 현실화로 정지 시간 단축` });
  } else if (ratio !== null && ratio > RATIO.high) flags.push({ code: 'improve', label: '방법 개선·지침 현실화', detail: `실측이 지침의 ${Math.round(ratio * 100)}% — 지그·공구·순서 개선 또는 지침 시간 재설정` });
  if (t.internal && t.externalizable) flags.push({ code: 'smed', label: '외부 작업 전환', detail: '설비 정지 전·후에 미리 할 수 있는 작업 → 정지 시간에서 제외(SMED)' });
  const autoRule = CHANGE_CATEGORIES.includes(t.category) && t.mode === '수작업';
  if (t.internal && !t.externalizable && (t.autoKit === true || (t.autoKit == null && autoRule))) flags.push({ code: 'auto', label: 'Auto kit 후보', detail: '교체 시 반복되는 설비 정지 중 수작업 → 자동 교체(Auto kit·퀵 체인지 지그) 검토' });
  return { ratio, flags };
}

export function effectiveMin(t) { return t.actualMin !== null && (t.samples ?? 0) >= 1 ? t.actualMin : t.stdMin; }

// 분석. autoRemainPct: Auto kit 적용 후 남는 시간 비율[%], planHours: 월 계획 가동 시간[h/월]
export function analyzeDowntime(tasks, { planHours, autoRemainPct = 20 } = {}) {
  if (!tasks.length) throw new Error('작업이 하나 이상 필요합니다.');
  if (!(Number.isFinite(planHours) && planHours > 0)) throw new Error('월 계획 가동 시간[h/월]은 0보다 커야 합니다.');
  if (!(Number.isFinite(autoRemainPct) && autoRemainPct >= 0 && autoRemainPct <= 100)) throw new Error('Auto kit 적용 후 남는 비율[%]은 0~100이어야 합니다.');
  const map = new Map();
  for (const t of tasks) {
    const j = judgeTask(t);
    const eff = effectiveMin(t);
    let g = map.get(t.instruction);
    if (!g) { g = { instruction: t.instruction, category: t.category, freq: t.freq, tasks: [], stdMin: 0, effMin: 0, internalStdMin: 0, internalEffMin: 0, manualInternalMin: 0, smedMin: 0, autoMin: 0, enforceAddMin: 0 }; map.set(t.instruction, g); }
    g.tasks.push({ ...t, ...j, effMin: eff });
    g.stdMin += t.stdMin;
    g.effMin += eff;
    if (t.internal) {
      g.internalStdMin += t.stdMin;
      g.internalEffMin += eff;
      if (t.mode === '수작업') g.manualInternalMin += eff;
      if (t.externalizable) g.smedMin += eff;
      if (j.flags.some((f) => f.code === 'auto')) g.autoMin += eff;
      if (j.flags.some((f) => f.code === 'enforce')) g.enforceAddMin += Math.max(0, t.stdMin - eff);
    }
  }
  const groups = [...map.values()].map((g) => {
    const afterSmed = g.internalEffMin - g.smedMin;
    const autoSave = g.autoMin * (1 - autoRemainPct / 100);
    const afterAuto = afterSmed - autoSave + g.enforceAddMin; // 수행 강화로 늘어나는 시간을 다시 더함
    return {
      ...g, afterSmedMin: afterSmed, afterAutoMin: afterAuto, autoSaveMin: autoSave,
      monthlyH: (g.internalEffMin * g.freq) / 60, monthlyStdH: (g.internalStdMin * g.freq) / 60,
      smedSaveH: (g.smedMin * g.freq) / 60, autoSaveH: (autoSave * g.freq) / 60, enforceAddH: (g.enforceAddMin * g.freq) / 60, afterH: (afterAuto * g.freq) / 60,
    };
  });
  groups.sort((a, b) => b.monthlyH - a.monthlyH);
  const sum = (k) => groups.reduce((a, g) => a + g[k], 0);
  const byCategory = DT_CATEGORIES.map((c) => ({ category: c, monthlyH: groups.filter((g) => g.category === c).reduce((a, g) => a + g.monthlyH, 0) })).filter((x) => x.monthlyH > 0).sort((a, b) => b.monthlyH - a.monthlyH);
  const monthlyH = sum('monthlyH');
  const afterH = sum('afterH');
  return {
    groups, byCategory, monthlyH, monthlyStdH: sum('monthlyStdH'), smedSaveH: sum('smedSaveH'), autoSaveH: sum('autoSaveH'), enforceAddH: sum('enforceAddH'), afterH,
    eventsPerMonth: groups.reduce((a, g) => a + g.freq, 0),
    downRate: monthlyH / planHours, afterRate: afterH / planHours, availabilityGain: (monthlyH - afterH) / planHours,
    flagCounts: tasks.reduce((acc, t) => { for (const f of judgeTask(t).flags) acc[f.code] = (acc[f.code] || 0) + 1; return acc; }, {}),
  };
}

// Auto kit 회수 기간[월]
export function autoKitPayback({ saveHoursPerMonth, lossWonPerHour, investM }) {
  if (!(Number.isFinite(lossWonPerHour) && lossWonPerHour > 0)) throw new Error('시간당 정지 손실[원/h]은 0보다 커야 합니다.');
  if (!(Number.isFinite(investM) && investM >= 0)) throw new Error('투자비[백만원]는 0 이상이어야 합니다.');
  const gainWon = saveHoursPerMonth * lossWonPerHour;
  return { gainWon, months: gainWon > 0 ? (investM * 1e6) / gainWon : Infinity };
}

// ---------- 예시(합성): 소켓 검사기 D 작업 지침 ----------
export const SAMPLE_DT = `instruction,category,task,std_min,actual_min,samples,mode,internal,externalizable,auto_kit,freq_per_month,issues,note
정기 PM(월 1회),정기 PM,교체 부품·공구 준비,30,25,12,수작업,Y,Y,,1,0,정지 전에 준비 가능
정기 PM(월 1회),정기 PM,LOTO·전원 차단·잔압 제거,15,12,12,수작업,Y,N,,1,0,안전 필수
정기 PM(월 1회),정기 PM,상부 커버·안전 펜스 분리,20,18,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,Picker pad 알코올 보루 세척,10,3,12,수작업,Y,N,,1,4,흡착 미스 알람 4건(6개월)
정기 PM(월 1회),정기 PM,진공 라인 필터 교체,20,15,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,진공 압력·도달 시간 측정,15,6,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,로봇 볼스크류·LM가이드 그리스 주입,40,35,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,타이밍 벨트 장력 측정·조정,30,28,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,비전 카메라 렌즈·조명 청소,15,5,12,수작업,Y,N,,1,2,비전 오판정 2건(6개월)
정기 PM(월 1회),정기 PM,조명 밝기 캘리브레이션(기준 차트),30,32,12,자동,Y,N,,1,0,
정기 PM(월 1회),정기 PM,정렬 스테이지 원점·반복정밀도 확인,40,55,12,수작업,Y,N,,1,0,기준 지그 세팅에 시간 소요
정기 PM(월 1회),정기 PM,4단자 프로브 표준저항 측정,30,30,12,자동,Y,N,,1,0,
정기 PM(월 1회),정기 PM,프레스 Z축 하중·평행도 측정,40,50,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,이오나이저 밸런스 측정,15,4,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,센서·인터록 동작 확인,30,25,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,커버 조립·공운전 20회,50,45,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,골든 샘플 검사·FAI,30,30,12,수작업,Y,N,,1,0,
정기 PM(월 1회),정기 PM,PM 체크시트·MES 기록,20,10,12,수작업,Y,Y,,1,0,재가동 후 작성 가능
모델 교체(소켓 교체),모델 교체,신규 소켓·공구 출고 준비,15,15,40,수작업,Y,Y,,12,0,교체 전에 준비 가능
모델 교체(소켓 교체),모델 교체,레시피·검사 프로그램 변경,5,4,40,자동,Y,N,,12,0,
모델 교체(소켓 교체),모델 교체,기존 테스트 소켓 분리(볼트 4개),10,12,40,수작업,Y,N,Y,12,0,
모델 교체(소켓 교체),모델 교체,소켓 장착부 이물 청소,5,3,40,수작업,Y,N,N,12,1,교체 직후 이물 불량 1건
모델 교체(소켓 교체),모델 교체,신규 소켓 장착·토크 체결,12,14,40,수작업,Y,N,Y,12,0,
모델 교체(소켓 교체),모델 교체,4단자 핀 블록 교체(모델별 피치),20,25,40,수작업,Y,N,Y,12,0,
모델 교체(소켓 교체),모델 교체,Z 높이 티칭·평탄도 확인,15,20,40,수작업,Y,N,Y,12,0,
모델 교체(소켓 교체),모델 교체,골든 샘플 검사·FAI,10,10,40,수작업,Y,N,N,12,0,
모델 교체(소켓 교체),모델 교체,교체 기록 작성,5,5,40,수작업,Y,Y,,12,0,
4단자 핀 교체(접촉 횟수 도달),소모품 교체,신규 핀 블록 외관·저항 사전 측정,15,8,30,수작업,Y,Y,,8,0,교체 전에 측정 가능
4단자 핀 교체(접촉 횟수 도달),소모품 교체,기존 핀 블록 분리,10,12,30,수작업,Y,N,Y,8,0,
4단자 핀 교체(접촉 횟수 도달),소모품 교체,신규 핀 블록 장착·체결,10,10,30,수작업,Y,N,Y,8,0,
4단자 핀 교체(접촉 횟수 도달),소모품 교체,표준저항 측정·검증,10,10,30,자동,Y,N,,8,0,`;
