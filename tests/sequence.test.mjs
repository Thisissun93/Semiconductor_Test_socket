import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSequenceCsv, analyzeSequence, improvementEffect, nameSimilarity, canonicalTags, validateRecord, parseKnowledge, recommend, buildPrompt, recordId, SAMPLE_SEQ_A, SAMPLE_SEQ_B, SAMPLE_RECORDS } from '../src/sequence.js';

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} ≠ ${b}`);

test('Sequence CSV: 예시 A 읽기, 선택 열과 위치', () => {
  const { steps, errors } = parseSequenceCsv(SAMPLE_SEQ_A);
  assert.deepEqual(errors, []);
  assert.equal(steps.length, 6);
  assert.deepEqual(steps[2], { step: 'S3', unit: '정렬', action: 'Align', timeS: 11, qty: 1, x: 75, y: 37 });
  const b = parseSequenceCsv(SAMPLE_SEQ_B);
  assert.deepEqual(b.errors, []);
  assert.equal(b.steps[0].x, null);
});

test('Sequence CSV: 행 번호 오류, 중복 step, 따옴표 안 쉼표, BOM', () => {
  const r = parseSequenceCsv('﻿step,unit,action,time_s,qty\nA,로봇,"Pick, up",2,1\nA,로봇,X,3,1\nB,,Y,0,1\nC,로봇,Z,1,2\nD,로봇,W,1,1.5');
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].action, 'Pick, up');
  assert.ok(r.errors.some((e) => e.startsWith('3행') && e.includes('중복')));
  assert.ok(r.errors.some((e) => e.startsWith('4행') && e.includes('unit') && e.includes('time_s')));
  assert.ok(r.errors.some((e) => e.startsWith('5행') && e.includes('qty가 행마다')));
  assert.ok(r.errors.some((e) => e.startsWith('6행') && e.includes('정수')));
  assert.ok(parseSequenceCsv('step,unit,action\nA,B,C,1').errors[0].includes('time_s'));
  assert.ok(parseSequenceCsv('step,unit,action,time_s,x_pct,y_pct\nA,B,C,1,50,').errors[0].includes('x_pct'));
  assert.ok(parseSequenceCsv('step,unit,action,time_s\n').errors[0].includes('없습니다'));
});

test('분석: CT = 유닛 부하 최댓값, 같은 유닛 동작은 더함, 수량으로 나눔', () => {
  const { steps } = parseSequenceCsv(SAMPLE_SEQ_A);
  const an = analyzeSequence(steps);
  close(an.ctS, 11);
  assert.equal(an.bottleneck, '정렬');
  assert.equal(an.bottleneckStep, 'S3');
  close(an.uph, 3600 / 11);
  const loads = Object.fromEntries(an.units.map((u) => [u.unit, u.loadS]));
  assert.deepEqual(loads, { '이송 로봇': 6, '정렬': 11, '비전': 5, '전기 검사': 10 });
  close(an.balance, (6 + 11 + 5 + 10) / (4 * 11));
  assert.equal(an.units.find((u) => u.unit === '전기 검사').status, 'near'); // 10/11 = 91%
  const two = analyzeSequence(steps.map((s) => (s.unit === '정렬' ? { ...s, qty: 2 } : s)));
  close(two.ctS, 10);
  assert.equal(two.bottleneck, '전기 검사');
  assert.throws(() => analyzeSequence([]));
  assert.throws(() => analyzeSequence(steps, { S1: 0 }));
});

test('개선 효과: Align 11 → 6 s면 병목이 전기 검사로 이동, CT 10 s', () => {
  const { steps } = parseSequenceCsv(SAMPLE_SEQ_A);
  const ef = improvementEffect(steps, { S3: 6 });
  close(ef.after.ctS, 10);
  close(ef.ctDeltaS, -1);
  assert.equal(ef.bottleneckMoved, true);
  assert.equal(ef.after.bottleneck, '전기 검사');
  close(ef.uphDeltaPct, (11 / 10 - 1) * 100, 1e-9);
});

test('이름 유사도: 같은 이름 1, 동의어 0.9, 무관 0', () => {
  assert.equal(nameSimilarity('Put-down', 'put down'), 1);
  assert.equal(nameSimilarity('Align', '얼라인(비전 보정)'), 0.9);
  assert.equal(nameSimilarity('CRES 검사', '접촉저항 측정'), 0.9);
  assert.equal(nameSimilarity('Pick-up', '분류 배출'), 0);
  assert.ok(nameSimilarity('도통 검사', '도통 검사 2') > 0.5);
  assert.deepEqual(canonicalTags('외관 비전'), ['vision']);
  assert.equal(nameSimilarity('', 'x'), 0);
});

test('개선 기록 점검과 JSON 불러오기', () => {
  for (const r of SAMPLE_RECORDS) assert.deepEqual(validateRecord(r), []);
  const bad = { ...SAMPLE_RECORDS[0], note: '짧음', afterS: 0, date: '2026/08/12' };
  assert.equal(validateRecord(bad).length, 3);
  const p = parseKnowledge(JSON.stringify({ records: [SAMPLE_RECORDS[0], bad] }));
  assert.equal(p.records.length, 1);
  assert.ok(p.errors[0].startsWith('2번째'));
  assert.deepEqual(parseKnowledge('{oops').errors, ['JSON 형식이 아닙니다.']);
  assert.ok(parseKnowledge('{"x":1}').errors[0].includes('records'));
});

test('설계 권고: 설계안 B — 병목 테스터(11 s)와 병목 후보 얼라인(10 s, 91%)이 개선 필요', () => {
  const { steps } = parseSequenceCsv(SAMPLE_SEQ_B);
  const rec = recommend(steps, SAMPLE_RECORDS);
  assert.equal(rec.analysis.bottleneck, '테스터');
  assert.deepEqual(rec.items.slice(0, 2).map((i) => [i.step, i.level, i.matches[0].r.id]), [['B5', 'need', 'K3'], ['B3', 'need', 'K1']]);
  close(rec.items[1].estS, 10 * 6 / 11);
  // 핸들러 7 s(64%)는 병목 후보가 아니고, 과거 기록과 유닛 이름도 달라(점수 0.675 < 0.75) 참고에서도 빠짐
  assert.equal(rec.items.find((i) => i.step === 'B2'), undefined);
  // 예상 CT: 테스터 8 × 6/9 + 3 = 8.33 s, 얼라인 5.45 s, 핸들러 7 s → 8.33 s
  close(rec.expected.ctS, 8 * 6 / 9 + 3, 1e-9);
  assert.equal(rec.items.find((i) => i.step === 'B7'), undefined, '기록도 없고 병목도 아닌 동작은 빠짐');
});

test('설계 권고: 과거 기록이 없어도 병목 유닛의 가장 긴 동작은 병목 후보로 표시', () => {
  const { steps } = parseSequenceCsv('step,unit,action,time_s\nA,프레스,가압 유지,20\nB,로더,투입,5');
  const rec = recommend(steps, []);
  assert.deepEqual(rec.items.map((i) => [i.step, i.level]), [['A', 'watch']]);
  assert.equal(rec.expected, null);
});

test('LLM 질문문: CT·병목·근거 기록·가정 문구 포함', () => {
  const { steps } = parseSequenceCsv(SAMPLE_SEQ_B);
  const txt = buildPrompt('설계안 B', steps, recommend(steps, SAMPLE_RECORDS));
  assert.ok(txt.includes('설비 CT 11 s/개'));
  assert.ok(txt.includes('프리얼라인'));
  assert.ok(txt.includes('가정이라고 밝혀'));
});

test('리뷰 반영: id 없는 기록은 내용 기반 id — 다른 파일의 다른 기록이 겹치지 않음', () => {
  const { id, ...a } = SAMPLE_RECORDS[0];
  const b = { ...a, equipment: '다른 설비' };
  const pa = parseKnowledge(JSON.stringify([a])).records[0];
  const pb = parseKnowledge(JSON.stringify([b])).records[0];
  assert.notEqual(pa.id, pb.id);
  assert.equal(pa.id, parseKnowledge(JSON.stringify([a])).records[0].id, '같은 내용은 같은 id');
  assert.match(pa.id, /^R-[0-9a-f]{8}$/);
});

test('리뷰 반영: step 이름 __proto__도 일반 키로 개선값이 반영됨', () => {
  const { steps, errors } = parseSequenceCsv('step,unit,action,time_s\n__proto__,로봇,Pick-up,5\nB,검사,Vision,4');
  assert.deepEqual(errors, []);
  const ov = Object.create(null);
  ov.__proto__ = 2;
  const an = analyzeSequence(steps, ov);
  close(an.ctS, 4);
  assert.equal(an.bottleneck, '검사');
  assert.equal(Object.prototype.afterS, undefined);
});

test('리뷰 반영: 300개 동작 × 기록 2,000건 권고가 2초 안에 끝남', () => {
  const steps = Array.from({ length: 300 }, (_, i) => ({ step: `S${i}`, unit: `유닛 ${i % 12}`, action: ['Pick-up', 'Align', 'Vision', 'CRES 검사', '도통 검사', '분류 배출'][i % 6] + ` ${i}`, timeS: 1 + (i % 7), qty: 1, x: null, y: null }));
  const records = Array.from({ length: 2000 }, (_, i) => ({ ...SAMPLE_RECORDS[i % 5], id: `X${i}`, unit: `${SAMPLE_RECORDS[i % 5].unit} ${i}` }));
  const t = Date.now();
  const rec = recommend(steps, records);
  assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`);
  assert.ok(rec.items.length > 0);
});

test('정밀화: 자원 부하(이송 로봇 11 s)보다 검사 유닛 점유 시간(12 s)이 길면 유닛 점유가 CT를 정함', async () => {
  const { SAMPLE_SEQ_C, schedule } = await import('../src/sequence.js');
  const { steps, errors } = parseSequenceCsv(SAMPLE_SEQ_C);
  assert.deepEqual(errors, []);
  const an = analyzeSequence(steps);
  close(an.units.find((u) => u.unit === '이송 로봇').loadS, 2 + 3 + 2 + 4);
  assert.deepEqual(an.ctBy, { kind: 'unit', name: '전기 검사' });
  assert.equal(an.bottleneck, '전기 검사');
  close(an.ctS, 12); // C5 시작 18 s ~ C7 끝 30 s
  close(an.makespanS, 34);
  // 렌즈 에어 블로(C9)는 비전(C4) 뒤에 병렬로 진행되어 임계 경로가 아님
  const c9 = an.schedule.find((x) => x.step === 'C9');
  assert.equal(c9.start, 18);
  assert.equal(c9.critical, false);
  assert.ok(an.schedule.filter((x) => x.critical).map((x) => x.step).join() === 'C1,C2,C3,C4,C5,C6,C7,C8');
  // 한 번에 1개만 들어가는 설비면 CT = 1개 처리 시간
  close(analyzeSequence(steps, {}, { pipeline: false }).ctS, 34);
  // 같은 자원을 두 동작이 동시에 원하면 자원 대기가 생김
  const sh = schedule(parseSequenceCsv('step,unit,action,time_s,resource,after\nA,u1,x,5,R,\nB,u2,y,3,R,\nC,u3,z,1,Q,A;B').steps);
  assert.deepEqual(sh.items.map((x) => [x.step, x.start, x.end]), [['A', 0, 5], ['B', 5, 8], ['C', 8, 9]]);
  close(sh.resourceWaitS, 5);
  assert.equal(sh.items[1].cause.kind, 'resource');
});

test('정밀화: after가 없으면 파일 순서 사슬, 순환·없는 step은 오류, 자원 qty는 자리 수', async () => {
  const { schedule } = await import('../src/sequence.js');
  const A = parseSequenceCsv(SAMPLE_SEQ_A).steps;
  close(schedule(A).makespan, 2 + 4 + 11 + 5 + 7 + 3);
  assert.ok(parseSequenceCsv('step,unit,action,time_s,after\nA,u,x,1,B\nB,u,y,1,A').errors[0].includes('순환'));
  assert.ok(parseSequenceCsv('step,unit,action,time_s,after\nA,u,x,1,Z').errors[0].includes("'Z'"));
  assert.ok(parseSequenceCsv('step,unit,action,time_s,after\nA,u,x,1,A').errors[0].includes('자기 자신'));
  const two = schedule(parseSequenceCsv('step,unit,action,time_s,qty,resource,after\nA,u,x,4,2,R,\nB,u,y,4,2,R,').steps);
  assert.deepEqual(two.items.map((x) => x.start), [0, 0]);
  assert.ok(parseSequenceCsv('step,unit,action,time_s,qty,resource\nA,u1,x,1,1,R\nB,u2,y,1,2,R').errors[0].includes("자원 'R'"));
});

test('리뷰 반영: 한 번에 1개만 모드는 권고·질문문도 같은 CT(임계 경로 기준)', () => {
  const { steps } = parseSequenceCsv(SAMPLE_SEQ_A);
  const rec = recommend(steps, SAMPLE_RECORDS, { pipeline: false });
  close(rec.analysis.ctS, 32);
  assert.ok(rec.items.filter((i) => i.level === 'need').length >= 3, '임계 경로 위 동작은 모두 개선 대상');
  assert.ok(rec.expected.ctS < 32);
  const txt = buildPrompt('A', steps, rec);
  assert.ok(txt.includes('한 번에 1개만') && txt.includes('설비 CT 32 s/개'));
});

test('세분화 예시 D: 44개 동작, 동시·겹침·지연 관계, CT는 검사부 점유 11.8 s(테스터 부하 7.5 s보다 김)', async () => {
  const { SAMPLE_SEQ_D, designChecks } = await import('../src/sequence.js');
  const { steps, errors } = parseSequenceCsv(SAMPLE_SEQ_D);
  assert.deepEqual(errors, []);
  assert.equal(steps.length, 44);
  const an = analyzeSequence(steps);
  close(an.ctS, 11.8, 1e-9);
  assert.deepEqual(an.ctBy, { kind: 'unit', name: '검사부' });
  close(an.units.find((u) => u.unit === '테스터').loadS, 7.5, 1e-9);
  const at = (id) => an.schedule.find((x) => x.step === id);
  close(at('D03').start, at('D01').start); // D01:S → 동시 시작
  close(at('D05').start, at('D04').end - 0.05, 1e-9); // D04-0.05 → 겹침
  close(at('D25').start, at('D24').end - 0.2, 1e-9);
  close(at('D20').start, at('D19').end, 1e-9); // 비전 PC는 D16 뒤 비어 있음
  assert.ok(at('D22').start >= at('D20').end - 1e-9, '같은 비전 PC는 겹치지 않음');
  assert.equal(at('D43').mode, '수작업');
  close(an.byType['고정 대기'].totalS, 1.6, 1e-9);
  const dc = designChecks(steps);
  assert.equal(dc.items[0].step, 'D27');
  close(dc.items[0].ctGainS, 1.0, 1e-5); // 검사부 점유 안 고정 대기 → CT 직접 감소
  close(dc.items.find((x) => x.step === 'D06').ctGainS, 0, 1e-6); // 이송부 대기는 CT 영향 없음
  assert.ok(dc.items.find((x) => x.step === 'D06').leadGainS > 0, '1개 처리 시간에는 영향');
  close(dc.station.doubledCt, 7.5, 1e-9);
  assert.equal(dc.station.nextLimit, '자원 부하');
  close(dc.station.coreS, 7.5, 1e-9);
});

test('after 관계 문법: +지연 / −겹침 / :S 시작-시작, 잘못된 형식·범위는 행 오류', async () => {
  const { parseAfterToken, schedule } = await import('../src/sequence.js');
  const ids = new Set(['A', 'B-1']);
  assert.deepEqual(parseAfterToken('A', ids), { id: 'A', rel: 'FS', lag: 0 });
  assert.deepEqual(parseAfterToken('A+0.2', ids), { id: 'A', rel: 'FS', lag: 0.2 });
  assert.deepEqual(parseAfterToken('A-0.15', ids), { id: 'A', rel: 'FS', lag: -0.15 });
  assert.deepEqual(parseAfterToken('A:S+0.1', ids), { id: 'A', rel: 'SS', lag: 0.1 });
  assert.deepEqual(parseAfterToken('B-1', ids), { id: 'B-1', rel: 'FS', lag: 0 }, '이름이 그대로 있으면 이름 우선');
  assert.equal(parseAfterToken('A+99999', ids), null);
  const sh = schedule(parseSequenceCsv('step,unit,action,time_s,resource,after\nA,u,x,2,R1,\nB,u,y,1,R2,A:S+0.5\nC,u,z,1,R3,A-5').steps);
  assert.deepEqual(sh.items.map((x) => x.start), [0, 0.5, 0], '겹침이 0 s 앞으로는 못 감');
  assert.ok(parseSequenceCsv('step,unit,action,time_s,after\nA,u,x,1,\nB,u,y,1,A:Q').errors[0].includes('형식'));
  assert.ok(parseSequenceCsv('step,unit,action,time_s,type\nA,u,x,1,점프').errors[0].includes('type'));
  assert.ok(parseSequenceCsv('step,unit,action,time_s,mode\nA,u,x,1,반자동').errors[0].includes('mode'));
});

test('유닛 수용 개수 = 유닛 동작 자원 qty 최솟값 → 점유 시간을 나눔', () => {
  const { steps } = parseSequenceCsv('step,unit,action,time_s,qty,resource\nA,검사부,측정,6,2,테스터\nB,검사부,배출,2,2,셔틀');
  const an = analyzeSequence(steps);
  close(an.unitSpans[0].perPartS, 4);
  close(an.ctS, 4);
});

test('개선 기록 이력: 새 기록은 담당자·조치 일자·작업 시간 필수, 예전 기록은 없어도 읽음, 검색', async () => {
  const { filterRecords } = await import('../src/sequence.js');
  const base = { equipment: '검사기 D', unit: '검사부', action: '접촉 안정화', beforeS: 1, afterS: 0.4, note: '안정화 시간 실측 근거로 단축', date: '2026-12-17' };
  assert.equal(validateRecord(base).length, 0, '예전 형식 허용');
  const need = validateRecord(base, { requireAudit: true });
  assert.ok(need.some((e) => e.includes('담당자')) && need.some((e) => e.includes('조치 일자')) && need.some((e) => e.includes('작업 시간')));
  const ok = { ...base, owner: '설비기술 A', actionDate: '2026-12-16', vendor: '장비사 K', workHours: 2.5 };
  assert.deepEqual(validateRecord(ok, { requireAudit: true }), []);
  assert.ok(validateRecord({ ...ok, actionDate: '2026-12-18' }).some((e) => e.includes('늦을 수 없')));
  assert.ok(validateRecord({ ...ok, actionDate: '2026-02-30' }).some((e) => e.includes('조치 일자')));
  assert.ok(validateRecord({ ...ok, workHours: 0 }).some((e) => e.includes('작업 시간')));
  const p = parseKnowledge(JSON.stringify([ok, base]));
  assert.equal(p.records.length, 2);
  assert.equal(p.records[0].vendor, '장비사 K');
  assert.notEqual(p.records[0].id, p.records[1].id, '이력 필드도 id에 반영');
  const all = [...SAMPLE_RECORDS, ...p.records];
  assert.equal(filterRecords(all, { q: '장비사' }).length, 1);
  assert.equal(filterRecords(all, { q: '설비기술' }).length, 1 + SAMPLE_RECORDS.filter((r) => r.owner.startsWith('설비기술')).length);
  assert.equal(filterRecords(all, { q: '장비사 안정화' }).length, 1, '여러 단어는 모두 포함');
  assert.equal(filterRecords(all, { from: '2026-12-01' }).length, 2);
  assert.equal(filterRecords(all, { to: '2026-08-31' }).length, 2);
  for (const r of SAMPLE_RECORDS) assert.deepEqual(validateRecord(r, { requireAudit: true }), []);
});

test('리뷰 반영: 시작-시작 연결은 앞 동작 시간을 임계 경로에 넣지 않음, 겹침은 한 번만 셈', async () => {
  const { schedule } = await import('../src/sequence.js');
  const sh = schedule(parseSequenceCsv('step,unit,action,time_s,resource,after\nA,u,a,1,R1,\nB,u,b,10,R2,A:S').steps);
  assert.deepEqual(sh.items.map((x) => [x.step, x.critical, x.criticalS]), [['A', false, 0], ['B', true, 10]]);
  const ov = schedule(parseSequenceCsv('step,unit,action,time_s,resource,after\nA,u,a,2,R1,\nB,u,b,3,R2,A-0.5').steps);
  close(ov.items.reduce((s, x) => s + x.criticalS, 0), ov.makespan, 1e-9);
  const D = analyzeSequence(parseSequenceCsv((await import('../src/sequence.js')).SAMPLE_SEQ_D).steps);
  const crit = Object.values(D.byType).reduce((s, v) => s + v.criticalS, 0);
  assert.ok(crit <= D.makespanS + 1e-9, `임계 합 ${crit} ≤ 1개 처리 시간 ${D.makespanS}`);
  const rec = recommend(parseSequenceCsv('step,unit,action,time_s,resource,after\nA,u,Align,1,R1,\nB,u,b,10,R2,A:S').steps, SAMPLE_RECORDS, { pipeline: false });
  assert.ok(!rec.items.some((i) => i.step === 'A' && i.level === 'need'), '시작-시작 앞 동작은 1개 모드 개선 대상 아님');
});

test('리뷰 반영: 같은 유닛에서 동시에 도는 측정은 본 작업 시간에 한 번만 셈', async () => {
  const { designChecks } = await import('../src/sequence.js');
  const { steps } = parseSequenceCsv('step,unit,action,time_s,resource,after,type\nA,검사부,측정1,10,T1,,측정\nB,검사부,측정2,10,T2,A:S,측정\nC,검사부,대기,5,T3,A,고정 대기');
  const dc = designChecks(steps);
  close(dc.station.spanS, 15);
  close(dc.station.coreS, 10);
  assert.ok(dc.station.coreShare <= 1);
});

test('점검 반영: 참고 권고는 같은 기록을 한 동작에만, 분류가 다르면 매칭 안 함, 유닛 밸런스·후보 수', async () => {
  const { SAMPLE_SEQ_D } = await import('../src/sequence.js');
  const steps = parseSequenceCsv(SAMPLE_SEQ_D).steps;
  const rec = recommend(steps, SAMPLE_RECORDS);
  const infoIds = rec.items.filter((i) => i.level === 'info').map((i) => i.matches[0].r.id);
  assert.equal(new Set(infoIds).size, infoIds.length, '참고 기록 중복 없음');
  const needIds = new Set(rec.items.filter((i) => i.level === 'need').flatMap((i) => i.matches.map((m) => m.r.id)));
  assert.ok(infoIds.every((id) => !needIds.has(id)), '개선 필요에 쓴 기록은 참고에 다시 안 씀');
  const typed = SAMPLE_RECORDS.map((r) => (r.id === 'K1' ? { ...r, type: '연산' } : r));
  const one = parseSequenceCsv('step,unit,action,time_s,type\nA,정렬,Align,11,이동').steps;
  assert.equal(recommend(one, typed).items.find((i) => i.step === 'A')?.matches.length ?? 0, 0, '분류 다르면 제외');
  assert.ok(recommend(one, SAMPLE_RECORDS).items[0].matches.length > 0, '기록에 분류가 없으면 이름으로만');
  const an = analyzeSequence(steps);
  close(an.unitBalance, an.unitSpans.reduce((a, x) => a + x.perPartS, 0) / (an.unitSpans.length * an.ctS), 1e-12);
  assert.ok(an.unitBalance > an.balance, '축 단위 자원 밸런스보다 유닛 밸런스가 의미 있게 큼');
  assert.equal(an.nearCount, an.units.filter((u) => u.status === 'near').length + an.unitSpans.filter((x) => x.status === 'near').length);
  assert.ok(validateRecord({ ...SAMPLE_RECORDS[0], type: '점프' }).some((e) => e.includes('동작 분류')));
});

test('동작 분류가 없는 기록은 이전 ID 형식 유지, 있으면 다른 ID', () => {
  const r = { equipment: 'E', unit: 'U', action: 'a', beforeS: 2, afterS: 1, date: '2026-01-01', note: 'n' };
  const key = ['E', 'U', 'a', 2, 1, '2026-01-01', 'n', '', '', '', ''].map((x) => String(x).trim()).join('|');
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  assert.equal(recordId(r), `R-${h.toString(16).padStart(8, '0')}`);
  assert.notEqual(recordId({ ...r, type: '이동' }), recordId(r));
});
