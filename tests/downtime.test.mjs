import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDowntimeCsv, judgeTask, analyzeDowntime, autoKitPayback, effectiveMin, SAMPLE_DT } from '../src/downtime.js';

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} ≠ ${b}`);
const H = 'instruction,category,task,std_min,actual_min,samples,mode,internal,externalizable,auto_kit,freq_per_month,issues,note';

test('예시 지침: 31개 작업, 정기 PM 지침 시간 합 480 min(8 h)', () => {
  const { tasks, errors } = parseDowntimeCsv(SAMPLE_DT);
  assert.deepEqual(errors, []);
  assert.equal(tasks.length, 31);
  close(tasks.filter((t) => t.instruction.startsWith('정기 PM')).reduce((a, t) => a + t.stdMin, 0), 480);
});

test('CSV 점검: 행 번호, 분류·Y/N·횟수 일관성, 중복 작업', () => {
  const bad = `${H}\nPM,정기 PM,A,10,,,수작업,Y,N,,1,,\nPM,정기 PM,A,10,,,수작업,Y,N,,1,,\nPM,정기 PM,B,0,,,반자동,Q,N,,2,,\nX,교정,C,5,3,0,자동,Y,,,1,,\nY,모델 교체,D,5,,,수작업,N,Y,Y,1,,`;
  const { tasks, errors } = parseDowntimeCsv(bad);
  assert.equal(tasks.length, 1);
  assert.ok(errors.some((e) => e.startsWith('3행') && e.includes('중복')));
  assert.ok(errors.some((e) => e.startsWith('4행') && e.includes('std_min') && e.includes('mode') && e.includes('internal') && e.includes('freq_per_month')));
  assert.ok(errors.some((e) => e.startsWith('5행') && e.includes('category') && e.includes('samples')));
  assert.ok(errors.some((e) => e.startsWith('6행') && e.includes('externalizable') && e.includes('auto_kit')));
  assert.ok(parseDowntimeCsv('instruction,task\nA,B').errors[0].includes('category'));
});

test('판정: 실측 짧음 + 관련 문제 있음 → 수행 강화, 문제 0 → 지침 축소, 이력 없음 → 확인 필요, 길면 방법 개선', () => {
  const base = { category: '정기 PM', stdMin: 10, samples: 12, mode: '수작업', internal: true, externalizable: false, autoKit: null };
  assert.equal(judgeTask({ ...base, actualMin: 3, issues: 4 }).flags[0].code, 'enforce');
  assert.equal(judgeTask({ ...base, actualMin: 3, issues: 0 }).flags[0].code, 'shorten');
  assert.equal(judgeTask({ ...base, actualMin: 3, issues: null }).flags[0].code, 'check');
  assert.equal(judgeTask({ ...base, actualMin: 14, issues: 0 }).flags[0].code, 'improve');
  assert.equal(judgeTask({ ...base, actualMin: 3, samples: 2, issues: 4 }).flags[0].code, 'few');
  assert.deepEqual(judgeTask({ ...base, actualMin: 9, issues: 0 }).flags, []);
  close(judgeTask({ ...base, actualMin: 3, issues: 0 }).ratio, 0.3);
});

test('판정: 외부화 가능 → 외부 작업 전환, 교체 지침 수작업 → Auto kit 후보(auto_kit=N이면 제외)', () => {
  const t = { category: '모델 교체', stdMin: 10, actualMin: null, samples: null, mode: '수작업', internal: true, externalizable: false, issues: null };
  assert.ok(judgeTask({ ...t, autoKit: null }).flags.some((f) => f.code === 'auto'));
  assert.ok(!judgeTask({ ...t, autoKit: false }).flags.some((f) => f.code === 'auto'));
  assert.ok(judgeTask({ ...t, category: '정기 PM', autoKit: true }).flags.some((f) => f.code === 'auto'));
  const ext = judgeTask({ ...t, externalizable: true, autoKit: null }).flags.map((f) => f.code);
  assert.deepEqual(ext, ['smed'], '외부화 대상은 자동화 후보에서 빠짐');
  assert.equal(effectiveMin({ stdMin: 10, actualMin: 4, samples: 1 }), 4);
  assert.equal(effectiveMin({ stdMin: 10, actualMin: null, samples: null }), 10);
});

test('월 비가동 = Σ 내부 작업[min] × 횟수[회/월] ÷ 60, SMED·Auto kit 절감과 가동률 개선분', () => {
  const csv = `${H}\n교체,모델 교체,준비,15,,,수작업,Y,Y,,10,,\n교체,모델 교체,분리,10,,,수작업,Y,N,Y,10,,\n교체,모델 교체,FAI,5,,,수작업,Y,N,N,10,,\n교체,모델 교체,기록,5,,,수작업,N,,,10,,`;
  const { tasks, errors } = parseDowntimeCsv(csv);
  assert.deepEqual(errors, []);
  const a = analyzeDowntime(tasks, { planHours: 600, autoRemainPct: 20 });
  const g = a.groups[0];
  close(g.internalEffMin, 30); // 외부 작업(기록 5 min)은 정지 시간 아님
  close(a.monthlyH, 30 * 10 / 60);
  close(a.smedSaveH, 15 * 10 / 60);
  close(a.autoSaveH, 10 * 0.8 * 10 / 60);
  close(a.afterH, (30 - 15 - 8) * 10 / 60);
  close(a.availabilityGain, (a.monthlyH - a.afterH) / 600);
  assert.throws(() => analyzeDowntime(tasks, { planHours: 0 }));
  assert.throws(() => analyzeDowntime(tasks, { planHours: 600, autoRemainPct: 120 }));
});

test('예시 분석: 모델 교체가 비가동 1위, 수행 강화 2건(Picker pad·카메라 렌즈), Auto kit 회수 기간', () => {
  const a = analyzeDowntime(parseDowntimeCsv(SAMPLE_DT).tasks, { planHours: 600 });
  assert.equal(a.byCategory[0].category, '모델 교체');
  assert.equal(a.flagCounts.enforce, 2);
  const pm = a.groups.find((g) => g.instruction.startsWith('정기 PM'));
  const pad = pm.tasks.find((t) => t.task.startsWith('Picker pad'));
  assert.equal(pad.flags[0].code, 'enforce');
  const pb = autoKitPayback({ saveHoursPerMonth: 10, lossWonPerHour: 1_000_000, investM: 50 });
  close(pb.months, 5);
  assert.equal(autoKitPayback({ saveHoursPerMonth: 0, lossWonPerHour: 1, investM: 1 }).months, Infinity);
  assert.throws(() => autoKitPayback({ saveHoursPerMonth: 1, lossWonPerHour: 0, investM: 1 }));
});

test('리뷰 반영: 실측(actual_min)이 있으면 samples 1 이상 필수(지침 시간으로 조용히 바꾸지 않음)', () => {
  const r = parseDowntimeCsv(`${H}\nA,정기 PM,t,10,4,,수작업,Y,N,,60,,`);
  assert.equal(r.tasks.length, 0);
  assert.ok(r.errors[0].includes('samples'));
  const ok = parseDowntimeCsv(`${H}\nA,정기 PM,t,10,4,1,수작업,Y,N,,60,,`);
  close(analyzeDowntime(ok.tasks, { planHours: 600 }).monthlyH, 4);
});

test('수행 강화 작업은 개선 후 정지 시간에 지침 − 실측만큼 다시 더함', () => {
  const csv = `${H}\nPM,정기 PM,패드 세척,10,3,12,수작업,Y,N,,1,4,\nPM,정기 PM,기록,20,10,12,수작업,Y,Y,,1,0,`;
  const a = analyzeDowntime(parseDowntimeCsv(csv).tasks, { planHours: 600 });
  close(a.enforceAddH, 7 / 60);
  close(a.afterH, (13 - 10 + 7) / 60);
  close(a.eventsPerMonth, 1);
  const ex = analyzeDowntime(parseDowntimeCsv(SAMPLE_DT).tasks, { planHours: 600 });
  close(ex.enforceAddH, ((10 - 3) + (15 - 5)) / 60);
  close(ex.eventsPerMonth, 21);
});
