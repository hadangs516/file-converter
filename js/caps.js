// 무엇을 무엇으로 바꿀 수 있는지: 업로드 후 추천, 양방향 형식 선택기, 전용 도구가 모두 이 함수들로 같은 변환 목록(registry)을 본다.
// 여기서 조합을 따로 적지 않는다. 변환 목록에 한 줄 추가하면 세 곳에 함께 나타난다.

// 형식 선택기에서 보여 줄 묶음 (순서 = 화면 순서)
export const FMT_GROUPS = [
  ['이미지', ['jpg', 'png', 'webp', 'heic', 'avif', 'gif', 'bmp', 'tiff', 'svg', 'ico']],
  ['PDF', ['pdf']],
  ['오디오', ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'wma']],
  ['영상', ['mp4', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'flv']],
  ['문서', ['csv', 'json', 'xlsx', 'xls', 'docx', 'hwpx', 'html', 'txt']],
  ['텍스트', ['text']],
];
// "형식 바꾸기"에 해당하는 종류. 나머지(용량 줄이기·자르기·합치기 등)는 부가 기능으로 따로 보여 준다.
export const FORMAT_KINDS = new Set(['image', 'imgpdf', 'pdfimg', 'pdftext', 'ico', 'audio', 'vidaudio', 'video', 'vidgif', 'data', 'docx', 'hwpx', 'text']);
const IMG_IN = ['heic', 'jpg', 'png', 'webp', 'avif', 'gif', 'bmp', 'tiff', 'svg'];

// 전용 페이지가 받아 주는 입력 (HEIC 페이지는 아이폰이 JPG로 바꿔 넘기는 경우를 위해 JPG·PNG도 받는다)
export const inputsOf = (c) => c.pageInputs || c.inputs;

// 업로드한 파일 확장자들 → 가능한 변환 (같은 종류·결과는 하나만)
// 같은 종류·결과는 하나로 보되, 회전처럼 방향만 다른 도구(delta·transform)는 따로 센다
export const keyOf = (c) => `${c.kind}:${c.output}:${c.delta || c.transform || ''}`;
export function targetsFor(exts, list) {
  const key = keyOf;
  const seen = new Set(), out = [];
  const add = (c) => { if (c && !seen.has(key(c))) { seen.add(key(c)); out.push(c); } };
  // 사진 폴더처럼 이미지 종류가 섞여 있으면 이미지끼리의 변환도 보여준다
  if (exts.length > 1 && exts.every((x) => IMG_IN.includes(x))) {
    for (const o of ['jpg', 'png', 'webp']) add(list.find((x) => x.kind === 'image' && x.output === o));
  }
  for (const c of list) if (exts.length && exts.every((x) => c.inputs.includes(x))) add(c);
  // PDF 합치기는 PDF와 이미지를 섞어서 받는다 (전용 도구와 같은 조건)
  const merge = list.find((c) => c.kind === 'pdfmerge');
  if (merge && exts.length > 1 && exts.includes('pdf') && exts.every((x) => inputsOf(merge).includes(x))) add(merge);
  return out;
}

// 형식 바꾸기 조합 [{ from, to }] (중복 없이)
export function formatPairs(list) {
  const seen = new Set(), out = [];
  for (const c of list) {
    if (!FORMAT_KINDS.has(c.kind)) continue;
    for (const from of c.inputs) {
      const k = `${from}>${c.output}`;
      if (from === c.output || seen.has(k)) continue;
      seen.add(k);
      out.push({ from, to: c.output });
    }
  }
  return out;
}
// 한쪽을 골랐을 때 반대쪽에 남길 형식 (other 가 비어 있으면 조합이 하나라도 있는 형식 전부)
export function choicesFor(side, other, list) {
  const pairs = formatPairs(list);
  const set = new Set(pairs.filter((p) => !other || p[side === 'from' ? 'to' : 'from'] === other).map((p) => p[side]));
  return FMT_GROUPS.map(([g, xs]) => [g, xs.filter((x) => set.has(x))]).filter(([, xs]) => xs.length);
}
// 두 형식을 모두 골랐을 때 들어갈 도구 (그 형식 하나만 받는 전용 변환을 먼저)
export function entryFor(from, to, list) {
  const c = list.filter((x) => FORMAT_KINDS.has(x.kind) && x.inputs.includes(from) && x.output === to);
  return c.find((x) => x.inputs.length === 1 && !x.verb) || c.find((x) => x.inputs.length === 1) || c[0] || null;
}
// 부가 기능: 형식 선택만으로 찾기 어려운 도구 (목표 용량 페이지는 "용량 줄이기" 하나로 묶는다)
export function extraTools(list) {
  return list.filter((c) => !FORMAT_KINDS.has(c.kind) && !c.targetKB);
}
