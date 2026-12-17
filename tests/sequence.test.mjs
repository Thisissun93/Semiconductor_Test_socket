import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSequenceCsv, analyzeSequence, improvementEffect, nameSimilarity, canonicalTags, validateRecord, parseKnowledge, recommend, buildPrompt, SAMPLE_SEQ_A, SAMPLE_SEQ_B, SAMPLE_RECORDS } from '../src/sequence.js';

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
  // 핸들러 7 s(64%)는 병목 후보가 아니므로 픽업·안착은 '참고'
  assert.equal(rec.items.find((i) => i.step === 'B2').level, 'info');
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

test('정밀화: 공유 자원(resource)으로 묶으면 이송 로봇이 병목, 유닛 묶음과 다름', async () => {
  const { SAMPLE_SEQ_C, schedule } = await import('../src/sequence.js');
  const { steps, errors } = parseSequenceCsv(SAMPLE_SEQ_C);
  assert.deepEqual(errors, []);
  const an = analyzeSequence(steps);
  assert.equal(an.bottleneck, '이송 로봇');
  close(an.ctS, 2 + 3 + 2 + 4);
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
