// 핀 맵 계산: 볼 이름, 방향 변환, CSV 파싱, 통계, 불량 패턴 판정.
// 모든 CRES 단위는 mΩ. DOM을 쓰지 않으므로 Node 테스트에서 그대로 불러 쓴다.

// BGA 볼 이름 관례: 헷갈리기 쉬운 I·O·Q·S·X·Z는 행 문자로 쓰지 않는다.
const ROW_LETTERS = 'ABCDEFGHJKLMNPRTUVWY'.split('');
// 한 글자 20행 + 두 글자 400행. 볼 이름을 만들 수 있는 최대 행 수.
export const MAX_ROWS = ROW_LETTERS.length + ROW_LETTERS.length ** 2;

export function rowName(r) {
  if (!Number.isInteger(r) || r < 0) throw new RangeError(`행 번호가 올바르지 않습니다: ${r}`);
  const n = ROW_LETTERS.length;
  if (r < n) return ROW_LETTERS[r];
  const k = r - n;
  const first = Math.floor(k / n);
  if (first >= n) throw new RangeError(`지원하는 행 수(${n + n * n})를 넘었습니다: ${r + 1}`);
  return ROW_LETTERS[first] + ROW_LETTERS[k % n];
}

export function ballName(r, c) {
  return `${rowName(r)}${c + 1}`;
}

export function parseBallName(name) {
  const m = /^([A-Z]{1,2})(\d+)$/.exec(String(name).trim().toUpperCase());
  if (!m) return null;
  const letters = m[1];
  const col = Number(m[2]) - 1;
  const idx = (ch) => ROW_LETTERS.indexOf(ch);
  let row;
  if (letters.length === 1) {
    row = idx(letters);
  } else {
    const a = idx(letters[0]);
    const b = idx(letters[1]);
    row = a < 0 || b < 0 ? -1 : ROW_LETTERS.length + a * ROW_LETTERS.length + b;
  }
  if (row < 0 || col < 0) return null;
  return { row, col };
}

// 윗면(DUT 쪽)에서 본 행렬을 아랫면(로드보드 쪽) 보기로 바꾸면 열이 좌우 반전된다.
export function toView(grid, view) {
  if (view === 'top') return grid;
  if (view !== 'bottom') throw new Error(`알 수 없는 보기 방향: ${view}`);
  return grid.map((row) => row.slice().reverse());
}

// 이보다 큰 값은 오픈(단선)이거나 단위 착오(Ω, μΩ)로 보고 받지 않는다.
export const MAX_CRES_MOHM = 100000;
export const MAX_PINMAP_PINS = 40000; // A 화면이 다루는 최대 핀 수(CSV·다른 화면에서 보내는 맵 공통)

// CSV 형식: 헤더 ball,cres_mohm 또는 row,col,cres_mohm (row·col은 1부터).
export function parsePinCsv(text) {
  const errors = [];
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) return { grid: null, errors: ['데이터 행이 없습니다. 헤더 아래에 한 줄 이상 필요합니다.'] };
  const header = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const iBall = header.indexOf('ball');
  const iRow = header.indexOf('row');
  const iCol = header.indexOf('col');
  const iVal = header.indexOf('cres_mohm');
  if (iVal < 0 || (iBall < 0 && (iRow < 0 || iCol < 0))) {
    return { grid: null, errors: ['헤더는 "ball,cres_mohm" 또는 "row,col,cres_mohm" 이어야 합니다.'] };
  }
  const cells = new Map();
  let maxR = -1;
  let maxC = -1;
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split(',').map((x) => x.trim());
    const lineNo = i + 1;
    let pos;
    if (iBall >= 0) {
      pos = parseBallName(f[iBall]);
      if (!pos) { errors.push(`${lineNo}행: 볼 이름 "${f[iBall]}"을 읽을 수 없습니다.`); continue; }
    } else {
      const r = Number(f[iRow]);
      const c = Number(f[iCol]);
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 1 || c < 1) { errors.push(`${lineNo}행: row·col은 1 이상의 정수여야 합니다.`); continue; }
      pos = { row: r - 1, col: c - 1 };
    }
    if (pos.row >= MAX_ROWS) { errors.push(`${lineNo}행: 행 번호는 ${MAX_ROWS}까지 지원합니다(볼 이름 A~YY).`); continue; }
    const v = Number(f[iVal]);
    if (f[iVal] === '' || !Number.isFinite(v)) { errors.push(`${lineNo}행: CRES 값이 숫자가 아닙니다.`); continue; }
    if (v < 0) { errors.push(`${lineNo}행: CRES는 음수일 수 없습니다 (${v} mΩ).`); continue; }
    if (v > MAX_CRES_MOHM) { errors.push(`${lineNo}행: CRES ${v} mΩ는 측정 범위(${MAX_CRES_MOHM.toLocaleString('en-US')} mΩ = 100 Ω 이하)를 벗어납니다. 단위(mΩ)를 확인하세요.`); continue; }
    const key = `${pos.row},${pos.col}`;
    if (cells.has(key)) { errors.push(`${lineNo}행: ${ballName(pos.row, pos.col)} 핀이 중복되었습니다.`); continue; }
    cells.set(key, v);
    maxR = Math.max(maxR, pos.row);
    maxC = Math.max(maxC, pos.col);
  }
  if (cells.size === 0) return { grid: null, errors: errors.length ? errors : ['읽은 핀이 없습니다.'] };
  if ((maxR + 1) * (maxC + 1) > MAX_PINMAP_PINS) return { grid: null, errors: [`핀 수가 ${MAX_PINMAP_PINS.toLocaleString('ko-KR')}개를 넘습니다.`] };
  // 빠진 핀은 null로 두고, 계산에서 제외한다(0으로 채우면 평균이 왜곡된다).
  const grid = Array.from({ length: maxR + 1 }, (_, r) => Array.from({ length: maxC + 1 }, (_, c) => {
    const v = cells.get(`${r},${c}`);
    return v === undefined ? null : v;
  }));
  const missing = (maxR + 1) * (maxC + 1) - cells.size;
  if (missing > 0) errors.push(`빈 핀 ${missing}개는 계산에서 제외했습니다.`);
  return { grid, errors };
}

export function values(grid) {
  const out = [];
  for (const row of grid) for (const v of row) if (v !== null && Number.isFinite(v)) out.push(v);
  return out;
}

export function median(arr) {
  if (!arr.length) return NaN;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function summarize(grid, limits) {
  const v = values(grid);
  const n = v.length;
  const mean = n ? v.reduce((s, x) => s + x, 0) / n : NaN;
  const sd = n > 1 ? Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : NaN;
  return {
    n,
    mean,
    sd,
    median: median(v),
    min: n ? Math.min(...v) : NaN,
    max: n ? Math.max(...v) : NaN,
    overInternal: v.filter((x) => x > limits.internal).length,
    overUsl: v.filter((x) => x > limits.usl).length,
  };
}

// 불량 패턴 판정: 위치 영향을 다섯 가지 모양으로 나눈다.
// 각 점수는 0~1이며, 모두 0.35 미만이면 튀는 핀 비율로 '랜덤형'과 '뚜렷한 패턴 없음'을 가른다.
export function classifyPattern(grid) {
  const R = grid.length;
  const C = grid[0]?.length ?? 0;
  if (R < 6 || C < 6) return { pattern: 'insufficient', score: 0, scores: {}, note: '6×6 미만은 패턴을 판정하지 않습니다.' };
  const all = values(grid);
  const med = median(all);
  const mad = median(all.map((x) => Math.abs(x - med))) * 1.4826 || 1e-9;
  const ring = Math.max(1, Math.round(Math.min(R, C) * 0.1));
  const edge = [];
  const inner = [];
  const center = [];
  const rest = [];
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    const v = grid[r][c];
    if (v === null) continue;
    const d = Math.min(r, c, R - 1 - r, C - 1 - c);
    (d < ring ? edge : inner).push(v);
    const dr = (r - (R - 1) / 2) / R;
    const dc = (c - (C - 1) / 2) / C;
    (Math.hypot(dr, dc) < 0.2 ? center : rest).push(v);
  }
  const clamp = (x) => Math.max(0, Math.min(1, x));
  const edgeScore = clamp((median(edge) - median(inner)) / (4 * mad));
  const centerScore = clamp((median(center) - median(rest)) / (4 * mad));

  // 줄무늬형: 한 행이나 한 열이 양옆 줄보다 튄다. 양옆 평균과의 차이를 보므로
  // 가장자리형처럼 완만하게 변하는 기울기에는 반응하지 않는다.
  const lineMedians = (getLine, count) => Array.from({ length: count }, (_, i) => median(getLine(i).filter((x) => x !== null)));
  const rows = lineMedians((i) => grid[i], R);
  const cols = lineMedians((j) => grid.map((row) => row[j]), C);
  // 양옆 줄이 있는 모든 줄(첫 줄·끝 줄 제외)을 본다. 가장자리형처럼 볼록하게 커지는
  // 기울기에서는 이 값이 음수가 되므로 가장자리 근처 줄을 봐도 오판하지 않는다.
  const bump = (arr) => {
    let best = 0;
    for (let i = 1; i < arr.length - 1; i++) {
      const d = arr[i] - (arr[i - 1] + arr[i + 1]) / 2;
      if (d > best) best = d;
    }
    return best;
  };
  const stripeScore = clamp((Math.max(bump(rows), bump(cols)) / mad - 2) / 4);

  // 군집형: 이웃끼리 붙어 있는 이상 핀 덩어리(4핀 이상)의 크기. 맵 전체를 본다.
  // 가장자리형의 바깥 고리처럼 길거나 속이 빈 덩어리는 군집이 아니므로,
  // 테두리 상자 안을 절반 이상 채우고(조밀) 한 변이 맵의 40% 미만인 덩어리만 센다.
  const hot = (r, c) => grid[r][c] !== null && grid[r][c] > med + 4 * mad;
  const seen = new Set();
  const blobs = []; // { size, border }
  let biggest = 0;
  let hotCount = 0;
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) if (hot(r, c)) hotCount++;
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    const key = r * C + c;
    if (seen.has(key) || !hot(r, c)) continue;
    let size = 0;
    let y0 = r, y1 = r, x0 = c, x1 = c;
    const stack = [[r, c]];
    seen.add(key);
    while (stack.length) {
      const [y, x] = stack.pop();
      size++;
      y0 = Math.min(y0, y); y1 = Math.max(y1, y); x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      for (const [dy, dx] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ny = y + dy;
        const nx = x + dx;
        const k = ny * C + nx;
        if (ny < 0 || nx < 0 || ny >= R || nx >= C || seen.has(k) || !hot(ny, nx)) continue;
        seen.add(k);
        stack.push([ny, nx]);
      }
    }
    const h = y1 - y0 + 1;
    const w = x1 - x0 + 1;
    const compact = size / (h * w) >= 0.5 && Math.max(h, w) < 0.4 * Math.min(R, C);
    if (compact) blobs.push({ size, border: y0 === 0 || x0 === 0 || y1 === R - 1 || x1 === C - 1 });
  }
  // 테두리에 닿은 덩어리는 다음 경우 국부 결함이 아니라 테두리 전반의 문제(예: 휨으로 모서리가 덜 눌림)로 보고 군집에서 뺀다.
  //  ① 바깥 줄 전체가 이미 높다(가장자리 점수 ≥ 0.35) ② 테두리에 닿은 4핀 이상 덩어리가 2개 이상이다.
  // 4핀 미만 외톨이 핀은 ②의 개수에 넣지 않는다(진짜 군집 1개를 지우지 않도록).
  const borderBlobs = blobs.filter((b) => b.border && b.size >= 4).length;
  const borderIsEdge = edgeScore >= 0.35 || borderBlobs >= 2;
  for (const b of blobs) if (!b.border || !borderIsEdge) biggest = Math.max(biggest, b.size);
  const clusterScore = biggest >= 4 ? clamp(biggest / 16) : 0;

  const scores = { edge: edgeScore, center: centerScore, cluster: clusterScore, stripe: stripeScore };
  let pattern = 'random';
  let score = 0;
  for (const [k, s] of Object.entries(scores)) if (s > score) { pattern = k; score = s; }
  if (score < 0.35) pattern = hotCount / all.length > 0.003 ? 'random' : 'none';
  return {
    pattern,
    score,
    scores,
    edgeGapPct: (median(edge) / median(inner) - 1) * 100,
    clusterSize: biggest,
    hotCount,
  };
}

// 패턴별 원인 후보. 학습 노트 2-3장 표와 PFMEA를 근거로 정리한 일반론이며 ISC 불량 통계가 아니다.
export const PATTERN_INFO = {
  edge: {
    label: '가장자리형',
    why: '바깥 줄 핀이 덜 눌려 입자 사이 틈이 넓어질 때 나타나는 모양입니다.',
    causes: [
      { name: '고객 패키지 휨 · 스트로크 부족', where: '고객 쪽 · 대형 패키지 가장자리', data: '패키지 휨 측정값, 푸셔 설정' },
      { name: '도전부 돌출 높이 편차', where: '④ 충진량 · ⑦ Burr 제거', data: '위치별 높이 맵, 충진량 기록' },
      { name: '금형 외곽 평탄도 저하', where: '④ 금형 사용 횟수', data: '금형 이력 카드, 평탄도 측정값' },
    ],
  },
  center: {
    label: '중앙형',
    why: '가운데 핀이 덜 눌리거나, 반대로 과하게 눌려 영구 변형됐을 때 나타납니다.',
    causes: [
      { name: '패키지 휨 방향 반전(고온 검사)', where: '고객 쪽 · 검사 온도', data: '온도별 휨 데이터' },
      { name: '경화 부족으로 압축영구줄음 증가', where: '⑥ 가열 경화', data: '히터판 다점 온도, 압축영구줄음 시험' },
      { name: '과도한 누름 힘', where: '고객 쪽 · 푸셔 압력', data: '누름 힘 설정값' },
    ],
  },
  cluster: {
    label: '군집형',
    why: '서로 붙어 있는 핀 몇 개만 높습니다. 국소 결함일 가능성이 큽니다.',
    causes: [
      { name: '금형 강자성 핀 마모·손상', where: '④ 금형', data: '금형 핀 위치와 불량 위치 대조' },
      { name: '보이드(기포)', where: '② 배합 탈포 · ④ 충진', data: '진공도 기록, 단면 샘플' },
      { name: '이물 부착', where: '⑦ 세정', data: '외관 사진, 이물 성분 분석' },
    ],
  },
  stripe: {
    label: '줄무늬형',
    why: '한 행이나 한 열이 통째로 높습니다. 정렬·가공 기준이 한 방향으로 어긋났을 때 나타납니다.',
    causes: [
      { name: '구멍 가공 위치 편차', where: '③ 레이저 가공', data: '구멍 위치 측정값' },
      { name: '조립 정렬 오차', where: '⑦ 프레임·PI 조립', data: '정렬 비전 데이터, 지그 사용 횟수' },
      { name: '검사 프로브 한 줄 마모', where: '⑧ 검사', data: '프로브 사용 횟수, 골든 샘플 재측정' },
    ],
  },
  insufficient: {
    label: '판정 불가 (6×6 미만)',
    why: '핀 맵이 6×6보다 작아 위치 패턴을 판정하지 않습니다. 통계와 규격 초과 여부만 확인하세요.',
    causes: [],
  },
  none: {
    label: '뚜렷한 패턴 없음',
    why: '위치 패턴도, 튀는 핀도 거의 없습니다. 정상 산포 범위로 봅니다.',
    causes: [],
  },
  random: {
    label: '랜덤형',
    why: '위치 패턴 없이 튀는 핀이 흩어져 있습니다. 재료 산포나 측정 오차 쪽을 먼저 봅니다.',
    causes: [
      { name: '입자 분산 불균일 · 침강', where: '② 배합 · 가사시간', data: '배합 후 경과 시간, 입자 부피비' },
      { name: '자장 세기 부족', where: '⑤ 자기장 정렬', data: '가우스미터 실측값' },
      { name: '측정 반복성 부족', where: '⑧ 검사', data: 'Gage R&R 결과' },
    ],
  },
};
