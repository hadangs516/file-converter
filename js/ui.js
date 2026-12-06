import { conversions as ALL, NAMES } from './registry.js';
import { run, normExt, zipAll, cancelRun, gifFrames, uniqueNames, safeBase, readJsonShape } from './engine.js';
import { targetsFor, keyOf, inputsOf, choicesFor, entryFor, FORMAT_KINDS } from './caps.js';

// Claude 아티팩트 안에서 열린 미리보기에서는 외부 CDN(영상·오디오 엔진)을 받을 수 없고, 저장은 아티팩트의 저장 기능으로 해야 한다
const IN_ARTIFACT = typeof window !== 'undefined' && !!window.claude?.use;
const NO_NET_KINDS = new Set(['audio', 'vidaudio', 'video', 'vidgif', 'vidcompress', 'trim', 'vidmute']);
const conversions = IN_ARTIFACT ? ALL.filter((c) => !NO_NET_KINDS.has(c.kind)) : ALL;
const SAVE_OK = new Set(['gif', 'png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm', 'mov', 'txt', 'json', 'md', 'docx', 'pptx', 'epub', 'csv', 'ttf', 'html', 'svg', 'pdf', 'xlsx', 'zip', 'fig']);
let saver = null;
if (IN_ARTIFACT) window.claude.use('downloads').then((d) => { saver = d; }).catch(() => {});

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids) if (kid != null && kid !== false) e.append(kid);
  return e;
};
const nm = (x) => NAMES[x] || String(x).toUpperCase();

const EXT_ACCEPT = { jpg: '.jpg,.jpeg,.jfif', heic: '.heic,.heif', tiff: '.tif,.tiff' };
const acceptFor = (inputs) => inputs.map((x) => EXT_ACCEPT[x] || `.${x}`).join(',');
// 용량 표시는 목표 용량(100KB = 100,000바이트)과 같은 십진수 기준
const fmtSize = (n) => (n < 1000 ? `${n}B` : n < 1e6 ? `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}KB` : `${(n / 1e6).toFixed(1)}MB`);
const fmtDur = (s) => { const m = Math.floor(s / 60), r = s - m * 60; return `${m}:${r < 10 ? '0' : ''}${r.toFixed(1)}`; };
const coarse = matchMedia('(pointer: coarse)').matches;
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const WARN_BIG = (coarse ? 80 : 200) * 1024 * 1024;
const ORDERED = new Set(['pdfmerge', 'imgpdf', 'stitch']); // 파일 순서가 한 결과물 안의 순서가 되는 종류
const MIN_FILES = { pdfmerge: 2, stitch: 2 };
const SIZE_KINDS = new Set(['compress', 'resize', 'pdfcompress', 'vidcompress']); // 용량 변화를 보여줄 종류
const MEDIA_KINDS = new Set(['trim', 'vidgif']); // 원본 길이를 보여 줄 종류
const NATIVE_IMG = new Set(['jpg', 'png', 'webp', 'gif', 'bmp', 'avif', 'svg', 'ico']); // 브라우저가 그대로 그릴 수 있는 이미지

const slug = document.body.dataset.slug;
const isMain = slug === 'main';
const fixed = isMain ? null : conversions.find((c) => c.slug === slug);

const state = { files: [], text: '', entry: fixed, results: [], errors: [], optsGet: null, optsKey: '', grid: null, gridKey: '', gridMsg: '',
  busy: false, done: false, job: 0, zombie: null, json: null, jsonKey: '' };
// 파일마다 붙는 정보: 고유 번호(같은 이름의 사진도 따로), 썸네일 주소, 크기, 길이
const meta = new WeakMap();
let nextId = 1;
const info = (f) => { let m = meta.get(f); if (!m) { m = { id: nextId++ }; meta.set(f, m); } return m; };

// ───────── 화면 요소
const dz = $('#dropzone'), fileInput = $('#file'), listEl = $('#files'), textBox = $('#textbox');
const targetsEl = $('#targets'), optsEl = $('#opts'), goBtn = $('#go'), msgEl = $('#msg'), pickEl = $('.pick', dz);
const resEl = $('#results');
const previewEl = el('div', { id: 'preview', class: 'preview', hidden: true });
optsEl.after(previewEl);

// 카카오톡·인스타그램 같은 앱 안의 브라우저는 파일 저장이 막히는 경우가 많다
if (/KAKAOTALK|NAVER\(inapp|Instagram|FBAN|FBAV|Line\//i.test(navigator.userAgent)) {
  $('.card')?.prepend(el('p', { class: 'notice' }, '앱 안의 브라우저에서는 파일 저장이 안 될 수 있어요. 오른쪽 위 메뉴(⋮)에서 "다른 브라우저로 열기"를 눌러 주세요.'));
}

function setMsg(t, err, link) {
  msgEl.replaceChildren(t || '');
  if (link) msgEl.append(' ', el('a', { href: link.href }, link.text));
  msgEl.className = err ? 'msg err' : 'msg';
}

// ───────── 파일 정보 (썸네일·크기·길이) — 늦게 끝나도 목록 순서는 처음 받은 순서 그대로
function thumbUrl(f) {
  const m = info(f);
  if (m.url === undefined) m.url = NATIVE_IMG.has(normExt(f.name)) ? URL.createObjectURL(f) : null;
  return m.url;
}
function forget(f) { const m = meta.get(f); if (m?.url) URL.revokeObjectURL(m.url); if (m) m.url = undefined; }
// 큰 사진은 읽는 데 시간이 걸리므로, 읽는 중에 다시 불려도 같은 결과를 기다리게 한다
function loadDims(f) {
  const m = info(f);
  if (!m.dimsP) {
    m.dimsP = (async () => {
      if (!NATIVE_IMG.has(normExt(f.name)) || normExt(f.name) === 'svg') return null;
      try { const b = await createImageBitmap(f); const d = { w: b.width, h: b.height }; b.close?.(); return d; } catch { return null; }
    })();
  }
  return m.dimsP;
}
function loadDuration(f) {
  const m = info(f);
  if (m.durP) return m.durP;
  const ext = normExt(f.name);
  const video = ['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext);
  m.durP = new Promise((res) => {
    const me = document.createElement(video ? 'video' : 'audio');
    const url = URL.createObjectURL(f);
    let t;
    const done = (v) => { clearTimeout(t); URL.revokeObjectURL(url); me.removeAttribute('src'); m.dur = v; res(v); };
    t = setTimeout(() => done(null), 15000); // 처음 영상을 열 때 브라우저가 느리게 시작하는 경우가 있어 넉넉히
    me.preload = 'metadata';
    me.onloadedmetadata = () => done(Number.isFinite(me.duration) && me.duration > 0 ? me.duration : null);
    me.onerror = () => done(null);
    me.src = url;
  });
  return m.durP;
}

// ───────── 파일 목록: 번호·썸네일·크게 보기·순서 바꾸기(버튼·끌기·키보드)
const rows = new Map(); // 파일 id → li (다시 그려도 같은 줄을 재사용해서 깜빡이지 않게)
function canReorder() { return state.files.length > 1 && !(state.entry?.kind === 'pdfpages'); }
function moveFile(from, to, focusKey) {
  if (to < 0 || to >= state.files.length || from === to) return;
  const [f] = state.files.splice(from, 1);
  state.files.splice(to, 0, f);
  invalidate(true);
  renderFiles(true, info(f).id);
  renderPreview();
  const li = rows.get(info(f).id);
  if (focusKey && li) {
    const b = li.querySelector(`[data-k="${focusKey}"]`);
    const target = b && !b.disabled ? b : li.querySelector('[data-k="up"]:not(:disabled), [data-k="down"]:not(:disabled), [data-k="grip"]');
    target?.focus();
    if (b && !b.disabled) { b.classList.remove('pulse'); void b.offsetWidth; b.classList.add('pulse'); }
  }
  announce(`${f.name}: ${to + 1}번째로 옮겼어요.`);
}
const live = el('p', { class: 'sr', 'aria-live': 'polite' });
document.body.append(live);
const announce = (t) => { live.textContent = ''; setTimeout(() => { live.textContent = t; }, 30); };

function makeRow(f) {
  const m = info(f);
  const ext = normExt(f.name);
  const url = thumbUrl(f);
  const thumb = url
    ? el('button', { type: 'button', class: 'thumb', 'aria-label': `${f.name} 크게 보기`, onclick: (e) => { e.stopPropagation(); openLightbox(f, e.currentTarget); } },
      el('img', { src: url, alt: '', loading: 'lazy', decoding: 'async' }))
    : el('span', { class: 'thumb badge', 'aria-hidden': 'true' }, (ext || '?').toUpperCase().slice(0, 4));
  const grip = el('button', { type: 'button', class: 'grip', 'data-k': 'grip', 'aria-label': `${f.name} 끌어서 순서 바꾸기 (위·아래 화살표 키로도 옮길 수 있어요)`, title: '끌어서 순서 바꾸기' }, '⠿');
  const up = el('button', { type: 'button', class: 'mv', 'data-k': 'up', title: '위로' }, '▲');
  const down = el('button', { type: 'button', class: 'mv', 'data-k': 'down', title: '아래로' }, '▼');
  const no = el('span', { class: 'fno' });
  const sz = el('span', { class: 'fs' }, fmtSize(f.size));
  const li = el('li', { class: 'fi', 'data-id': String(m.id) },
    grip, no, thumb, el('span', { class: 'fn', title: f.name }, f.name), sz, up, down,
    el('button', { class: 'x', type: 'button', 'aria-label': `${f.name} 빼기`, title: '목록에서 빼기', onclick: (e) => {
      e.stopPropagation();
      const i = state.files.indexOf(f);
      if (i < 0) return;
      state.files.splice(i, 1); forget(f); refresh();
      (rows.get(info(state.files[Math.min(i, state.files.length - 1)])?.id)?.querySelector('.x') || dz).focus();
    } }, '×'));
  const idx = () => state.files.indexOf(f);
  up.addEventListener('click', (e) => { e.stopPropagation(); moveFile(idx(), idx() - 1, 'up'); });
  down.addEventListener('click', (e) => { e.stopPropagation(); moveFile(idx(), idx() + 1, 'down'); });
  grip.addEventListener('click', (e) => e.stopPropagation());
  grip.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); moveFile(idx(), idx() + (e.key === 'ArrowUp' ? -1 : 1), 'grip'); }
  });
  // 손잡이는 바로 끌기, 줄의 다른 곳은 길게 눌러 끌기 (목록 스크롤과 구분)
  grip.addEventListener('pointerdown', (e) => { if (canReorder() && e.button === 0) startDrag(li, f, e, grip); });
  let lp = null;
  li.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || !canReorder() || e.target.closest('button')) return;
    const x0 = e.clientX, y0 = e.clientY;
    const cancel = () => { clearTimeout(lp?.t); li.removeEventListener('pointermove', mv); lp = null; };
    const mv = (ev) => { if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 8) cancel(); };
    lp = { t: setTimeout(() => { cancel(); navigator.vibrate?.(15); startDrag(li, f, e, li); }, 450) };
    li.addEventListener('pointermove', mv);
    li.addEventListener('pointerup', cancel, { once: true });
    li.addEventListener('pointercancel', cancel, { once: true });
  });
  li.addEventListener('touchmove', (e) => { if (li.classList.contains('dragging')) e.preventDefault(); }, { passive: false });
  li.addEventListener('contextmenu', (e) => { if (lp || li.classList.contains('dragging')) e.preventDefault(); });
  li._parts = { grip, up, down, no, sz };
  return li;
}
async function showDuration(f, sz) {
  const d = await loadDuration(f);
  if (d && sz.isConnected) sz.textContent = `${fmtSize(f.size)} · 길이 ${fmtDur(d)}`;
  state.onFilesInfo?.();
}
function startDrag(li, f, ev, cap) {
  if (state.busy) return;
  ev.preventDefault?.();
  const items = [...listEl.querySelectorAll('li.fi')];
  const from = items.indexOf(li);
  if (from < 0) return;
  const rects = items.map((x) => x.getBoundingClientRect());
  const h = rects[from].height;
  const y0 = ev.clientY;
  let to = from;
  li.classList.add('dragging');
  listEl.classList.add('sorting');
  try { cap.setPointerCapture(ev.pointerId); } catch { /* 이미 끝난 포인터 */ }
  const onMove = (e) => {
    const dy = e.clientY - y0;
    li.style.transform = `translateY(${dy}px)`;
    const cy = rects[from].top + h / 2 + dy;
    to = from;
    for (let k = 0; k < from; k++) if (cy < rects[k].top + rects[k].height / 2) { to = k; break; }
    for (let k = rects.length - 1; k > from; k--) if (cy > rects[k].top + rects[k].height / 2) { to = k; break; }
    items.forEach((x, k) => {
      if (x === li) return;
      const s = from < to && k > from && k <= to ? -h : to < from && k >= to && k < from ? h : 0;
      x.style.transform = s ? `translateY(${s}px)` : '';
    });
    // 화면 끝에 닿으면 조금씩 스크롤
    if (e.clientY < 60) scrollBy(0, -8); else if (e.clientY > innerHeight - 60) scrollBy(0, 8);
  };
  const end = () => {
    cap.removeEventListener('pointermove', onMove);
    cap.removeEventListener('pointerup', end);
    cap.removeEventListener('pointercancel', end);
    items.forEach((x) => { x.style.transform = ''; });
    li.classList.remove('dragging');
    listEl.classList.remove('sorting');
    if (to !== from) moveFile(from, to, 'grip');
  };
  cap.addEventListener('pointermove', onMove);
  cap.addEventListener('pointerup', end);
  cap.addEventListener('pointercancel', end);
}

let sortBar = null;
function renderFiles(animate, movedId) {
  const reorder = canReorder();
  const before = new Map();
  if (animate && !reduced()) for (const li of listEl.querySelectorAll('li.fi')) { li.getAnimations().forEach((a) => a.finish()); before.set(li, li.getBoundingClientRect().top); }
  const keep = new Set(state.files.map((f) => info(f).id));
  for (const [id, li] of rows) if (!keep.has(id)) { li.remove(); rows.delete(id); }
  const ordered = ORDERED.has(state.entry?.kind) && state.files.length > 1;
  if (ordered) {
    sortBar ||= el('li', { class: 'sortbar' }, el('span', { class: 'fs' }, '순서'),
      el('button', { class: 'pb wide', type: 'button', onclick: (e) => { e.stopPropagation(); sortBy((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })); } }, '이름순'),
      el('button', { class: 'pb wide', type: 'button', onclick: (e) => { e.stopPropagation(); sortBy((a, b) => a.lastModified - b.lastModified); } }, '날짜순'),
      el('span', { class: 'fs' }, '· 이 순서대로 결과에 들어가요'));
    if (listEl.firstChild !== sortBar) listEl.prepend(sortBar);
  } else sortBar?.remove();
  state.files.forEach((f, i) => {
    const id = info(f).id;
    let li = rows.get(id);
    if (!li) { li = makeRow(f); rows.set(id, li); }
    listEl.append(li); // 이미 있으면 자리만 옮긴다
    const p = li._parts;
    p.no.textContent = `${i + 1}`;
    if (MEDIA_KINDS.has(state.entry?.kind) && !p.durShown) { p.durShown = true; showDuration(f, p.sz); }
    p.grip.hidden = p.up.hidden = p.down.hidden = !reorder;
    p.up.disabled = i === 0; p.down.disabled = i === state.files.length - 1;
    p.up.setAttribute('aria-label', `${f.name} 위로 (지금 ${i + 1}번째)`);
    p.down.setAttribute('aria-label', `${f.name} 아래로 (지금 ${i + 1}번째)`);
  });
  listEl.classList.toggle('reorder', reorder);
  // 자리가 바뀐 줄이 실제로 미끄러져 서로 자리를 바꾸는 모습을 보여 준다.
  // 옮긴 줄은 살짝 떠오르고(그림자), 밀려난 줄은 반대로 움직이며, 두 줄 모두 잠깐 색이 들어온다.
  // 모션 줄이기 설정이면 움직임 없이 색만 잠깐 바뀐다.
  if (animate) {
    const moved = movedId != null ? rows.get(movedId) : null;
    const flash = (li, cls) => { li.classList.remove('swapmain', 'swapother'); void li.offsetWidth; li.classList.add(cls); setTimeout(() => li.classList.remove(cls), 900); };
    for (const [li, top] of before) {
      const dy = top - li.getBoundingClientRect().top;
      if (Math.abs(dy) <= 1) continue;
      const main = li === moved;
      li.animate(main
        ? [{ transform: `translateY(${dy}px) scale(1.03)`, zIndex: 3, boxShadow: '0 8px 22px rgba(0,0,0,.18)' },
          { transform: `translateY(${dy / 2}px) scale(1.04)`, zIndex: 3, boxShadow: '0 10px 26px rgba(0,0,0,.2)', offset: 0.5 },
          { transform: 'none', zIndex: 3, boxShadow: '0 0 0 rgba(0,0,0,0)' }]
        : [{ transform: `translateY(${dy}px)` }, { transform: 'none' }],
      { duration: 380, easing: 'cubic-bezier(.2,.8,.2,1)' });
      if (movedId != null) flash(li, main ? 'swapmain' : 'swapother');
    }
    if (reduced() && moved) flash(moved, 'swapmain');
  }
}
function sortBy(fn) { state.files.sort(fn); invalidate(true); renderFiles(true); renderPreview(); }

// 크게 보기
const lightbox = el('dialog', { class: 'lightbox', 'aria-label': '이미지 크게 보기' });
document.body.append(lightbox);
function openLightbox(f, from) {
  const close = el('button', { type: 'button', class: 'lbclose', 'aria-label': '닫기' }, '닫기 ×');
  lightbox.replaceChildren(el('figure', {}, el('img', { src: thumbUrl(f), alt: f.name }), el('figcaption', {}, `${state.files.indexOf(f) + 1}. ${f.name}`)), close);
  close.addEventListener('click', () => lightbox.close());
  lightbox.onclose = () => from?.isConnected && from.focus();
  lightbox.onclick = (e) => { if (e.target === lightbox) lightbox.close(); };
  lightbox.showModal();
  close.focus();
}

// ───────── 옵션 컨트롤
// mem=true 면 이 도구에서 마지막에 고른 값을 이 브라우저에 기억해 다음에 그 값으로 시작한다 (파일은 저장하지 않는다)
function seg(items, def, onchange, label, mem) {
  const memKey = mem ? `mfc:${state.entry?.kind || ''}:${label}` : '';
  if (memKey) { try { const sv = JSON.parse(localStorage.getItem(memKey)); if (items.some(([v]) => v === sv)) def = sv; } catch { /* 저장소를 못 쓰면 기본값 */ } }
  let val = def;
  const wrap = el('div', { class: 'seg', role: 'group', 'aria-label': label });
  const btns = items.map(([v, text]) => {
    const b = el('button', { type: 'button', class: 'segb' + (v === def ? ' on' : ''), 'aria-pressed': String(v === def) }, text);
    b.addEventListener('click', () => {
      if (v === val) return; // 같은 값을 다시 눌러도 결과를 지우지 않는다
      val = v;
      if (memKey) { try { localStorage.setItem(memKey, JSON.stringify(v)); } catch { /* 무시 */ } }
      btns.forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', String(x === b)); });
      onchange?.(v);
      invalidate(true); renderPreview(); // 값이 실제로 바뀐 경우에만 (같은 값을 다시 누르면 위에서 이미 빠져나간다)
    });
    return b;
  });
  wrap.append(...btns);
  return { el: wrap, get: () => val };
}
const row = (label, ...ctl) => el('div', { class: 'orow' }, el('span', { class: 'olbl' }, label), ...ctl);
const textIn = (ph, val = '', w = '', label = '') => el('input', { type: 'text', class: 'tin' + (w ? ` ${w}` : ''), placeholder: ph, value: val, autocomplete: 'off', 'aria-label': label || ph });
const hint = (t) => el('p', { class: 'ohint' }, t);

function renderOpts() {
  const e = state.entry;
  const key = e ? `${e.kind}:${e.mode || ''}:${e.targetKB || ''}:${e.delta || e.transform || ''}:${e.inputs.join('')}:${e.output}` : '';
  if (key !== state.optsKey) { // 같은 도구면 사용자가 고른 옵션을 그대로 둔다
    state.optsKey = key;
    optsEl.replaceChildren();
    state.optsGet = null;
    state.optsCheck = null;
    state.onFilesInfo = null;
    state.jsonKey = '';
    if (e) buildOpts(e);
  }
  ensureGrid();
  renderJsonOpts();
  renderPreview();
}
function buildOpts(e) {
  const k = e.kind;
  const set = (fn) => { state.optsGet = fn; };
  if (k === 'compress') {
    const out = el('output', {}, '70');
    const r = el('input', { type: 'range', min: '30', max: '95', value: '70', id: 'q', 'aria-label': '화질' });
    r.addEventListener('input', () => { out.textContent = r.value; });
    const q = el('label', { class: 'orow' }, el('span', { class: 'olbl' }, '화질'), r, out, '%');
    // 목표 용량: 숫자와 단위를 직접 넣는다. 정해진 목표 페이지(100KB 이하 등)는 그 값으로 시작한다.
    const kb0 = e.targetKB || 0;
    const num = el('input', { type: 'number', class: 'tin', id: 'tnum', min: '1', step: 'any', inputmode: 'decimal', value: kb0 >= 1024 ? '1' : String(kb0 || 500), style: 'width:96px', 'aria-label': '목표 용량 숫자' });
    const unit = el('select', { id: 'tunit', 'aria-label': '단위' }, el('option', { value: 'KB', selected: kb0 < 1024 }, 'KB'), el('option', { value: 'MB', selected: kb0 >= 1024 }, 'MB'));
    const quick = el('div', { class: 'qbtns' }, ...[['100', 'KB'], ['200', 'KB'], ['500', 'KB'], ['1', 'MB'], ['2', 'MB']].map(([n, u]) =>
      el('button', { type: 'button', class: 'pb', onclick: () => { num.value = n; unit.value = u; check(); } }, `${n}${u}`)));
    const terr = el('p', { class: 'ohint', role: 'status' });
    const tbox = el('div', {}, el('div', { class: 'orow' }, el('span', { class: 'olbl' }, '목표 용량'), num, unit, el('span', { class: 'fs' }, '이하로')), quick, terr);
    const bytes = () => { const v = Number(String(num.value).replace(',', '.')); return Number.isFinite(v) && v > 0 ? Math.floor(v * (unit.value === 'MB' ? 1e6 : 1e3)) : 0; };
    const check = () => {
      const b = bytes();
      terr.className = 'ohint' + (b && b < 10000 ? ' err' : '');
      terr.textContent = !b ? '숫자를 넣어 주세요.' : b < 10000 ? '10KB보다 작게는 사진이 거의 알아볼 수 없게 돼요. 10KB 이상으로 정해 주세요.'
        : `약 ${num.value}${unit.value} 이하로 만들어요. 정확히 그 크기로 맞추긴 어려워서, 넘지 않는 선에서 조금 더 작게 나올 수 있어요.`;
      refreshGo();
    };
    num.addEventListener('input', check); unit.addEventListener('change', check);
    const def = e.targetKB ? 'size' : 'q';
    const show = (v) => { q.hidden = v !== 'q'; tbox.hidden = v !== 'size'; };
    const m = seg([['q', '화질 지정'], ['size', '용량 지정']], def, (v) => { show(v); refreshGo(); }, '줄이는 방법');
    show(def); check();
    optsEl.append(row('줄이는 방법', m.el), q, tbox,
      hint('결과는 JPG로 저장돼요. PNG·WebP의 투명한 배경은 흰색이 되니, 투명 배경이 필요하면 PNG → WebP 변환을 쓰세요. 1KB = 1,000바이트 기준이고, 이미 목표 이하인 파일은 원본 그대로 둬요.'));
    state.optsCheck = () => m.get() !== 'size' || bytes() >= 10000;
    set(() => (m.get() === 'q' ? { quality: +r.value } : { targetBytes: bytes(), targetLabel: `${num.value}${unit.value}` }));
  } else if (k === 'resize') {
    const s = el('select', { id: 'w', 'aria-label': '최대 가로 크기' }, ...[640, 800, 1080, 1280, 1920, 2560].map((w) => el('option', { value: w, selected: w === 1280 }, `가로 ${w}px`)));
    s.addEventListener('change', renderPreview);
    optsEl.append(row('최대 크기', s));
    set(() => ({ width: +s.value }));
  } else if (k === 'ico') {
    const m = seg([['fav', '웹사이트 파비콘 (16·32·48)'], ['full', '윈도우 아이콘 (16~256)']], 'fav', null, '용도');
    optsEl.append(row('용도', m.el));
    set(() => ({ set: m.get() }));
  } else if (k === 'stitch') {
    const m = seg([['v', '세로로 (위→아래)'], ['h', '가로로 (왼쪽→오른쪽)']], 'v', renderPreview, '방향');
    optsEl.append(row('방향', m.el), hint('위 목록의 순서대로 이어붙여요. ▲▼ 버튼이나 ⠿ 손잡이를 끌어서 순서를 바꿀 수 있어요.'));
    set(() => ({ dir: m.get() }));
  } else if (k === 'pdfsplit') {
    const range = textIn('예: 1-3, 5, 8-', '', 'wide', '쪽 범위');
    const join = el('input', { type: 'checkbox', id: 'join' });
    const every = el('input', { type: 'number', class: 'tin', min: '1', value: '2', style: 'width:70px', 'aria-label': '몇 쪽씩' });
    const rangeBox = el('div', { class: 'orow' }, range, el('label', { class: 'chk' }, join, ' 한 파일로 합치기'));
    const everyBox = el('div', { class: 'orow' }, every, '쪽씩');
    const show = (v) => { rangeBox.hidden = v !== 'range'; everyBox.hidden = v !== 'every'; };
    const m = seg([['each', '낱장으로'], ['range', '쪽 범위로 뽑기'], ['every', 'N쪽씩'], ['half', '반으로'], ['parity', '홀수·짝수']], 'each', show, '나누는 방법');
    show('each');
    optsEl.append(row('나누는 방법', m.el), rangeBox, everyBox);
    set(() => ({ mode: m.get(), range: range.value, join: join.checked, every: every.value }));
  } else if (k === 'pdfnum') {
    const pos = el('select', { 'aria-label': '위치' }, ...[['bc', '아래 가운데'], ['br', '아래 오른쪽'], ['bl', '아래 왼쪽'], ['tc', '위 가운데'], ['tr', '위 오른쪽'], ['tl', '위 왼쪽']].map(([v, l]) => el('option', { value: v }, l)));
    const fmt = seg([['n', '1'], ['n/t', '1 / 10'], ['-n-', '- 1 -']], 'n', null, '모양');
    const size = seg([['s', '작게'], ['m', '보통'], ['l', '크게']], 'm', null, '크기');
    const skip = el('input', { type: 'checkbox' });
    optsEl.append(row('위치', pos), row('모양', fmt.el), row('크기', size.el), el('label', { class: 'chk' }, skip, ' 표지는 빼고 2쪽부터 1번'));
    set(() => ({ pos: pos.value, fmt: fmt.get(), size: size.get(), skipCover: skip.checked }));
  } else if (k === 'pdfmark') {
    const text = textIn('워터마크 글자', '제출용 사본', 'wide');
    let img = null;
    const imgName = el('span', { class: 'fs' }, '');
    const pick = el('input', { type: 'file', accept: 'image/*', hidden: true });
    const pickBtn = el('button', { type: 'button', class: 'pb wide', onclick: () => pick.click() }, '이미지로 넣기');
    const imgX = el('button', { type: 'button', class: 'x xtxt', hidden: true, 'aria-label': '넣은 이미지 빼기', title: '이미지 빼기' }, '× 이미지 빼기');
    pick.addEventListener('change', () => { img = pick.files[0] || null; imgName.textContent = img ? img.name : ''; text.disabled = !!img; imgX.hidden = !img; invalidate(true); });
    imgX.addEventListener('click', () => { img = null; pick.value = ''; imgName.textContent = ''; text.disabled = false; imgX.hidden = true; invalidate(true); text.focus(); });
    const op = seg([[0.2, '연하게'], [0.35, '보통'], [0.55, '진하게']], 0.35, null, '진하기', true);
    const lay = seg([['diag', '가운데 대각선'], ['tile', '전체에 반복']], 'diag', null, '배치', true);
    optsEl.append(row('글자', text, pickBtn, imgName, imgX, pick), row('진하기', op.el), row('배치', lay.el));
    set(() => ({ text: text.value, image: img, opacity: op.get(), layout: lay.get() }));
  } else if (k === 'pdfcompress') {
    const m = seg([['small', '많이 줄이기'], ['normal', '보통'], ['high', '화질 유지']], 'normal', null, '줄이는 정도');
    optsEl.append(row('줄이는 정도', m.el), hint('글자를 드래그해서 복사하는 기능은 없어지지만 용량이 크게 줄어요.'));
    set(() => ({ preset: m.get() }));
  } else if (k === 'vidcompress') {
    const m = seg([['msg', '카톡·메신저용'], ['normal', '화질 우선'], ['small', '최대한 작게']], 'msg', null, '용도', true);
    optsEl.append(row('용도', m.el), hint('영상은 시간이 걸려요. 길이가 긴 영상은 기기에 따라 몇 분 걸릴 수 있어요. 줄여도 오히려 커지면 원본을 그대로 돌려드려요.'));
    set(() => ({ preset: m.get() }));
  } else if (k === 'trim') {
    // 컷 편집: 구간을 여러 개 고르면 목록 순서대로 이어 붙인다. 순서 바꾸기·빼기 가능.
    const segs = [];
    const list = el('ol', { class: 'seglist' });
    const precise = el('input', { type: 'checkbox' });
    const preciseLbl = el('label', { class: 'chk' }, precise, ' 정확하게 자르기 (느려요)');
    const sum = el('p', { class: 'ohint', role: 'status' });
    const isVid = e.inputs.some((x) => ['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(x));
    const toSec = (v) => { const t = String(v || '').trim(); if (!t) return null; const n = t.split(':').reduce((a, b) => a * 60 + Number(b), 0); return Number.isFinite(n) ? n : NaN; };
    const fmt = (n) => { const m = Math.floor(n / 60), r = Math.round((n - m * 60) * 10) / 10; return `${m}:${r < 10 ? '0' : ''}${r}`; };
    const update = () => {
      const many = segs.length > 1;
      precise.disabled = many;
      preciseLbl.title = many ? '구간이 2개 이상이면 항상 정확하게 잘라요' : '';
      preciseLbl.classList.toggle('dim', many);
      const dur = state.files.length === 1 ? info(state.files[0]).dur : null;
      let total = 0, ok = true, bad = '';
      segs.forEach((g, i) => {
        const sv = toSec(g.s.value), ev = toSec(g.e.value);
        const a = sv ?? 0, b = ev ?? dur;
        const typo = Number.isNaN(sv) || Number.isNaN(ev) || (sv != null && sv < 0) || (ev != null && ev < 0);
        const reversed = !typo && ev != null && ev <= a;
        const past = !typo && dur != null && a >= dur;
        g.s.setAttribute('aria-invalid', String(typo || reversed || past)); g.e.setAttribute('aria-invalid', String(typo || reversed));
        if (!bad) bad = typo ? `${i + 1}번째 구간에 시간이 아닌 글자가 있어요. 1:30 또는 90 처럼 숫자로 넣어 주세요.`
          : reversed ? `${i + 1}번째 구간은 끝이 시작보다 앞이거나 같아요. 끝을 시작보다 크게 해 주세요.`
            : past ? `${i + 1}번째 구간의 시작이 파일 길이(${fmt(dur)})보다 뒤예요.` : '';
        if (typo || reversed || past || b == null || !Number.isFinite(b) || !Number.isFinite(a)) ok = false;
        else total += Math.min(b, dur ?? b) - a;
      });
      sum.classList.toggle('err', !!bad);
      sum.textContent = bad || (many ? `구간 ${segs.length}개를 위에서부터 순서대로 이어 붙여요. 구간이 2개 이상이면 항상 정확하게 잘라요.` : '1:30 또는 90 처럼 입력해요. 끝을 비우면 파일 끝까지예요. 기본은 빠르게 자르는 방식이라 앞뒤로 1~2초 차이가 날 수 있어요.')
        + (ok && total > 0 ? ` 결과 길이 약 ${fmt(total)}` : '');
    };
    const render = (focus) => {
      list.replaceChildren(...segs.map((g, i) => {
        g.s.setAttribute('aria-label', `${i + 1}번째 구간 시작 시간`);
        g.e.setAttribute('aria-label', `${i + 1}번째 구간 끝 시간`);
        const mk = (key, label, text, fn, dis) => el('button', { type: 'button', class: 'mv', 'data-k': key, 'aria-label': `${i + 1}번째 구간 ${label}`, title: label, disabled: dis, onclick: fn }, text);
        const li = el('li', { class: 'seg' }, el('span', { class: 'fno' }, String(i + 1)), g.s, el('span', { class: 'tilde', 'aria-hidden': 'true' }, '~'), g.e,
          mk('up', '위로', '▲', () => moveSeg(i, -1, 'up'), i === 0),
          mk('down', '아래로', '▼', () => moveSeg(i, 1, 'down'), i === segs.length - 1),
          segs.length > 1 ? mk('del', '빼기', '✕', () => { segs.splice(i, 1); render({ i: Math.min(i, segs.length - 1), k: 'del' }); invalidate(true); }) : null);
        g.li = li;
        return li;
      }));
      if (focus) {
        const li = segs[focus.i]?.li;
        const b = li?.querySelector(`[data-k="${focus.k}"]:not(:disabled)`) || li?.querySelector('[data-k]:not(:disabled)') || li?.querySelector('input');
        b?.focus();
        if (focus.flash && li && !reduced()) { li.classList.remove('swapmain'); void li.offsetWidth; li.classList.add('swapmain'); }
      }
      update();
    };
    const moveSeg = (i, d, k) => {
      const j = i + d;
      if (j < 0 || j >= segs.length) return;
      const before = segs.map((g) => g.li?.getBoundingClientRect().top);
      [segs[i], segs[j]] = [segs[j], segs[i]];
      render({ i: j, k, flash: true });
      // 자리가 바뀐 두 줄을 미끄러지듯 보여 준다
      if (!reduced()) [i, j].forEach((n) => { const g = segs[n]; const from = before[n === j ? i : j]; const dy = from - g.li.getBoundingClientRect().top; if (Math.abs(dy) > 1) g.li.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.2,.8,.2,1)' }); });
      invalidate(true);
    };
    const addSeg = (a = '', b = '') => {
      const g = { s: textIn('0:00', a, 'sm segs', '시작 시간'), e: textIn('끝까지', b, 'sm sege', '끝 시간') };
      for (const x of [g.s, g.e]) x.addEventListener('input', update);
      segs.push(g);
    };
    addSeg();
    const addBtn = el('button', { type: 'button', class: 'pb wide addseg', onclick: () => {
      const last = segs[segs.length - 1];
      addSeg(last?.e.value || '', '');
      render();
      segs[segs.length - 1].s.focus();
      invalidate(true);
    } }, '+ 구간 추가');
    render();
    optsEl.append(el('div', { class: 'orow' }, el('span', { class: 'olbl' }, isVid ? '남길 구간' : '자를 구간')), list, addBtn, preciseLbl, sum);
    state.onFilesInfo = update;
    set(() => ({ segments: segs.map((g) => ({ start: g.s.value, end: g.e.value })), precise: segs.length === 1 && precise.checked }));
  } else if (k === 'vidgif') {
    const w = seg([[320, '작게'], [480, '보통'], [720, '크게']], 480, null, '크기', true);
    const fps = seg([[10, '10fps'], [15, '15fps']], 10, null, '부드러움', true);
    const start = textIn('0:00', '', 'sm', '시작 시간'), len = textIn('15', '15', 'sm', '길이(초)');
    optsEl.append(row('크기', w.el), row('부드러움', fps.el), row('시작', start), row('길이(초)', len));
    set(() => ({ width: w.get(), fps: fps.get(), start: start.value, len: len.value }));
  } else if (k === 'data' && e.inputs[0] === 'csv' && e.output !== 'html') {
    const tip = hint('');
    const tips = {
      num: '값이 한 글자도 바뀌지 않는 숫자만 숫자로 바꿔요. 앞뒤 공백·앞자리 0(00123)·끝자리 0(0.0100)·15자리를 넘는 긴 숫자는 글자 그대로 둬요.',
      raw: '모든 칸을 원래 글자 그대로 둬요. 자릿수·양쪽 공백·앞자리 0이 정확히 남아요.',
    };
    const m = seg([['num', '숫자로 바꾸기'], ['raw', '원문 그대로 유지']], 'num', (v) => { tip.textContent = tips[v]; }, '숫자 처리');
    tip.textContent = tips.num;
    optsEl.append(row('숫자 처리', m.el), tip);
    set(() => ({ numbers: m.get() }));
  } else if (k === 'data' && e.inputs[0] === 'json') {
    optsEl.append(el('div', { class: 'jsonopts' }));
    set(() => ({ ...state.json?.get() }));
  }
  if (k === 'text' && e.output === 'pdf') optsEl.append(hint('글자를 사진처럼 넣어 만드는 PDF라서, 열어 보면 글자를 선택·검색·복사할 수 없어요. 출력하거나 보여 주는 용도로 쓰세요.'));
  if (k === 'pdftext') optsEl.append(hint('스캔하거나 사진으로 만든 PDF는 글자를 꺼낼 수 없어요. (글자 인식 OCR은 지원하지 않아요)'));
  if (k === 'hwpx') optsEl.append(hint('HWPX만 돼요. 구형 한글 파일(.hwp)은 한글에서 "다른 이름으로 저장 → HWPX"로 바꾼 뒤 올려 주세요.'));
  if (NO_NET_KINDS.has(k)) optsEl.append(hint('처음 변환할 때는 변환 엔진(약 32MB)을 내려받느라 시간이 더 걸려요. 그 뒤에는 바로 돼요.'));
}

// JSON → 표: 어떤 배열을 펼칠지, 바깥 값을 넣을지 변환 전에 보여 주고 고르게 한다
async function renderJsonOpts() {
  const e = state.entry, box = optsEl.querySelector('.jsonopts');
  if (!box || !e) return;
  const f = state.files[0];
  const key = f ? `${info(f).id}` : '';
  if (state.jsonKey === key) return;
  state.jsonKey = key;
  state.json = null;
  box.replaceChildren();
  if (!f) return;
  const shape = await readJsonShape(f);
  if (state.jsonKey !== key || !shape || shape.type !== 'object' || !shape.arrays.length) return;
  let arr = shape.arrays[0].key, outer = true;
  const sum = hint('');
  const update = () => {
    const others = shape.arrays.filter((a) => a.key !== arr).map((a) => a.key);
    sum.textContent = `"${arr}" 배열을 표의 행으로 펼쳐요. ` +
      (shape.outer.length ? (outer ? `바깥 값 ${shape.outer.join(', ')}은(는) 각 행에 열로 함께 넣어요. ` : `바깥 값 ${shape.outer.join(', ')}은(는) 표에 넣지 않아요. `) : '') +
      (others.length ? `다른 배열 ${others.join(', ')}은(는) 넣지 않아요.` : '') + (state.files.length > 1 ? ' (첫 파일 기준)' : '');
  };
  if (shape.arrays.length > 1) {
    const m = seg(shape.arrays.map((a) => [a.key, `${a.key} (${a.len}개)`]), arr, (v) => { arr = v; update(); invalidate(true); }, '펼칠 배열');
    box.append(row('펼칠 배열', m.el));
  }
  if (shape.outer.length) {
    const m = seg([[true, '각 행에 넣기'], [false, '넣지 않기']], true, (v) => { outer = v; update(); invalidate(true); }, '바깥 값');
    box.append(row('바깥 값', m.el));
  }
  update();
  box.append(sum);
  state.json = { get: () => ({ jsonArray: arr, jsonOuter: outer }) };
}

// ───────── 변환 결과 미리보기: 실제 결과와 똑같이 보여 줄 수 있는 것(크기·배치)만
async function renderPreview() {
  const e = state.entry;
  const files = state.files;
  const token = (renderPreview.n = (renderPreview.n || 0) + 1);
  const show = (...kids) => { if (token !== renderPreview.n) return; previewEl.replaceChildren(...kids); previewEl.hidden = !kids.length; };
  if (!e || !files.length || !['resize', 'stitch'].includes(e.kind)) { show(); return; }
  if (!files.every((f) => NATIVE_IMG.has(normExt(f.name)) && normExt(f.name) !== 'svg')) { show(); return; }
  const dims = await Promise.all(files.map(loadDims));
  if (token !== renderPreview.n || dims.some((d) => !d)) { show(); return; }
  const head = (scope) => el('p', { class: 'pvh' }, el('b', {}, '변환 결과 미리보기'), ` · ${scope}만 보여 줘요`);
  if (e.kind === 'resize') {
    const maxW = state.optsGet?.().width || 1280;
    show(head('크기'), el('ul', { class: 'pvlist' }, ...files.map((f, i) => {
      const { w, h } = dims[i];
      const r = Math.min(1, maxW / w);
      return el('li', {}, el('span', { class: 'fn' }, `${i + 1}. ${f.name}`),
        el('span', { class: 'fs' }, r >= 1 ? `${w}×${h} 그대로 (이미 ${maxW}px 이하)` : `${w}×${h} → ${Math.round(w * r)}×${Math.round(h * r)}`));
    })));
    return;
  }
  if (files.length < 2) { show(); return; }
  // 이어붙이기: 엔진과 같은 계산 (세로면 가장 넓은 가로 폭, 가로면 가장 큰 높이, 최대 3000px)
  const vertical = (state.optsGet?.().dir ?? 'v') === 'v';
  const common = Math.min(Math.max(...dims.map((d) => (vertical ? d.w : d.h))), 3000);
  const parts = dims.map((d) => { const k = common / (vertical ? d.w : d.h); return { w: Math.round(d.w * k), h: Math.round(d.h * k) }; });
  const total = parts.reduce((a, p) => a + (vertical ? p.h : p.w), 0);
  const W = vertical ? common : total, H = vertical ? total : common;
  const box = 260, s = Math.min(box / W, box / H);
  const cv = el('canvas', { width: String(Math.max(1, Math.round(W * s))), height: String(Math.max(1, Math.round(H * s))), role: 'img', 'aria-label': `이어붙인 결과 배치 미리보기, ${files.length}장, ${vertical ? '세로' : '가로'}로` });
  const g = cv.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
  const imgs = await Promise.all(files.map((f) => new Promise((res) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = thumbUrl(f); })));
  if (token !== renderPreview.n) return;
  let pos = 0;
  imgs.forEach((im, i) => {
    const p = parts[i];
    const [x, y] = vertical ? [0, pos * s] : [pos * s, 0];
    if (im) g.drawImage(im, x, y, p.w * s, p.h * s);
    g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect(x + 2, y + 2, 18, 16);
    g.fillStyle = '#fff'; g.font = '11px sans-serif'; g.fillText(String(i + 1), x + 6, y + 14);
    pos += vertical ? p.h : p.w;
  });
  const tooBig = total > 30000;
  show(head('크기·배치'), cv, el('p', { class: tooBig ? 'ohint err' : 'ohint' }, tooBig ? `결과가 ${W}×${H}px로 너무 커서 만들 수 없어요. 이미지 수를 줄여 주세요.` : `결과 크기 ${W}×${H}px · 화질·용량은 저장할 때 정해져요.`));
}

// PDF 쪽 그리드 (정리·삭제·추출) — 이 도구에서만 필요해서 그때 불러온다
async function ensureGrid() {
  const e = state.entry, f = state.files[0];
  if (!e || e.kind !== 'pdfpages') { dropGrid(); return; }
  if (!f) { dropGrid(); optsEl.replaceChildren(); state.optsGet = null; return; }
  const key = `${info(f).id}|${e.mode}`;
  if (state.gridKey === key && state.grid) {
    if (!optsEl.contains(state.grid.el)) optsEl.replaceChildren(state.grid.el);
    state.optsGet = () => ({ pages: state.grid.pages() });
    return;
  }
  dropGrid();
  state.gridKey = key;
  optsEl.replaceChildren(hint('쪽 미리보기를 만드는 중…'));
  try {
    const { createGrid } = await import('./pdfgrid.js');
    const g = await createGrid(f, e.mode, () => { invalidate(true); refreshGo(); });
    if (state.gridKey !== key) { g.destroy(); return; }
    state.grid = g;
    optsEl.replaceChildren(g.el);
    state.optsGet = () => ({ pages: g.pages() });
  } catch (err) {
    if (state.gridKey === key) { optsEl.replaceChildren(); setMsg(err?.message || 'PDF를 열 수 없어요.', true); }
  }
  refreshGo();
}
function dropGrid() { state.grid?.destroy(); state.grid = null; state.gridKey = ''; }

function renderTargets() {
  if (!isMain) return;
  targetsEl.replaceChildren();
  let ents = [];
  if (state.text.trim() && !state.files.length) ents = conversions.filter((c) => c.kind === 'text');
  else if (state.files.length) {
    const exts = [...new Set(state.files.map((f) => normExt(f.name)))];
    ents = targetsFor(exts, conversions);
    if (!ents.length) {
      setMsg(exts.length > 1 ? `이 파일들(${exts.map((x) => x || '?').join(', ')})은 한 번에 바꿀 수 있는 방법이 없어요. 같은 종류끼리 올리거나, PDF와 이미지는 "PDF 합치기"로 묶을 수 있어요. 맞지 않는 파일은 × 로 빼 주세요.`
        : IN_ARTIFACT && ALL.some((c) => NO_NET_KINDS.has(c.kind) && c.inputs.includes(exts[0])) ? '이 미리보기에서는 영상·오디오 변환을 쓸 수 없어요. (실제 사이트에서는 돼요)'
          : exts[0] ? `.${exts[0]} 파일은 아직 지원하지 않아요.` : '형식을 알 수 없는 파일이에요.', true);
    }
  }
  // 형식 바꾸기(변환)와 그 밖의 도구(부가 기능)를 나눠서 보여 준다
  const conv = ents.filter((c) => FORMAT_KINDS.has(c.kind)), extra = ents.filter((c) => !FORMAT_KINDS.has(c.kind));
  ents = [...conv, ...extra];
  // 파일을 더 올려도 고른 변환은 유지한다
  const prev = state.entry && ents.find((c) => keyOf(c) === keyOf(state.entry));
  state.entry = prev || ents[0] || null;
  const chip = (c) => {
    const label = c.chip || (c.kind === 'text' ? c.toName : c.verb ? c.title.replace(/^이미지 /, '') : c.toName);
    return el('button', {
      class: 'chip' + (c === state.entry ? ' on' : ''), type: 'button', 'aria-pressed': String(c === state.entry),
      onclick: () => { state.entry = c; clearResults(); setMsg(''); renderTargets(); renderFiles(); renderOpts(); refreshGo(); targetsEl.querySelector('.chip.on')?.focus(); },
    }, label);
  };
  if (conv.length) targetsEl.append(el('p', { class: 'lbl', id: 'tlbl' }, '변환'), ...conv.map(chip));
  if (extra.length) targetsEl.append(el('p', { class: 'lbl', id: 'tlbl2' }, '부가 기능'), ...extra.map(chip));
}

function canGo() {
  const e = state.entry;
  if (!e || state.busy) return false;
  if (e.kind === 'text') return !!state.text.trim();
  if (state.files.length < (MIN_FILES[e.kind] || 1)) return false;
  if (e.kind === 'pdfpages') return !!state.grid && !state.grid.error();
  if (state.optsCheck && !state.optsCheck()) return false;
  return true;
}
function refreshGo() {
  const e = state.entry;
  goBtn.disabled = !canGo();
  goBtn.textContent = e ? e.goLabel : '변환하기';
  if (state.busy) return;
  const need = e && state.files.length && state.files.length < (MIN_FILES[e.kind] || 1);
  if (need) { setMsg(`${MIN_FILES[e.kind]}개 이상 올려 주세요.`); state.gridMsg = ''; return; }
  if (e?.kind === 'pdfpages' && state.grid && state.files.length) {
    const er = state.grid.error();
    if (er) { setMsg(er); state.gridMsg = er; }
    else if (state.gridMsg && msgEl.textContent === state.gridMsg) { setMsg(''); state.gridMsg = ''; }
  }
}

function refresh() {
  if (state.busy) return;
  setMsg('');
  clearResults();
  if (!state.files.length) dropGrid();
  renderTargets();
  renderFiles();
  renderOpts();
  state.onFilesInfo?.();
  refreshGo();
  state.onPairRefresh?.();
  const has = state.files.length > 0;
  dz.classList.toggle('has', has);
  // 파일이 있을 때도 눌러서 더 추가할 수 있게 버튼을 남겨 둔다
  if (pickEl) pickEl.textContent = !has ? '파일 선택' : (fixed ? fixed.multi : true) ? '+ 파일 추가' : '다른 파일로 바꾸기';
}

function clearResults() {
  state.results = [];
  state.errors = [];
  state.done = false;
  resEl.replaceChildren();
}
// 옵션·순서가 바뀌면 이전 결과는 더 이상 맞지 않으므로 치운다 (엉뚱한 파일을 받는 일 방지)
function invalidate(quiet) {
  if (!state.done) return;
  clearResults();
  setMsg(quiet ? '순서·옵션이 바뀌어서 이전 결과를 지웠어요. 다시 변환해 주세요.' : '');
  refreshGo();
}

// 움직이는 GIF 를 움직임 없는 형식으로 바꾸려는 경우 미리 알려 준다
const STILL_KINDS = new Set(['image', 'compress', 'resize', 'exif', 'imgpdf', 'stitch', 'ico']);
async function warnAnimated(list) {
  const e = state.entry;
  if (!e || !STILL_KINDS.has(e.kind)) return;
  for (const f of list) {
    if (normExt(f.name) !== 'gif') continue;
    let n = 1;
    try { n = await gifFrames(f); } catch { continue; }
    if (n > 1 && !state.busy && state.files.includes(f) && !msgEl.textContent) {
      setMsg(`움직이는 GIF(${n}장면)예요. 이 변환은 움직임이 없어지고 첫 장면 한 장만 남아요. 움직임을 살리려면 GIF → MP4 변환을 쓰세요.`, false,
        IN_ARTIFACT ? null : { href: fixed ? '../gif-to-mp4/' : 'gif-to-mp4/', text: '바로가기 →' });
      return;
    }
  }
}

function addFiles(fl) {
  if (state.busy || job?.open || lightbox.open) return; // 저장 창·크게 보기 창이 열려 있으면 받지 않는다
  const incoming = [...fl].filter((f) => !f.name.startsWith('.'));
  if (!incoming.length) return;
  let restarted = 0;
  const usable = fixed ? incoming.filter((f) => inputsOf(fixed).includes(normExt(f.name))) : incoming; // 이 도구가 받는 파일이 하나도 없으면 목록을 건드리지 않는다
  if (state.done && usable.length) { restarted = state.files.length; state.files.forEach(forget); state.files = []; dropGrid(); } // 변환이 끝난 뒤 새 파일을 올리면 새로 시작
  const same = (a, b) => a === b || (a.name === b.name && a.size === b.size && a.lastModified === b.lastModified);
  const fresh = incoming.filter((f) => !state.files.some((x) => same(x, f)));
  const dup = incoming.length - fresh.length;
  let note = '';
  if (fixed) {
    const allowed = inputsOf(fixed);
    const ok = fresh.filter((f) => allowed.includes(normExt(f.name)));
    const badExts = [...new Set(fresh.filter((f) => !allowed.includes(normExt(f.name))).map((f) => normExt(f.name) || '?'))];
    if (fixed.multi) state.files.push(...ok);
    else if (ok.length) { state.files.forEach(forget); state.files = [ok[0]]; dropGrid(); }
    refresh();
    if (badExts.length) setMsg(`이 도구는 ${allowed.map(nm).join('·')} 파일만 받아요. (.${badExts.join(', .')} 파일은 넣지 않았어요. 이미 올린 파일은 그대로예요)`, true, { href: '../', text: '그 파일은 메인에서 형식 고르기 →' });
    else if (!fixed.multi && ok.length > 1) note = '이 도구는 파일 하나씩만 돼요. 첫 번째 파일만 올렸어요.';
  } else {
    state.files.push(...fresh);
    refresh();
  }
  if (!note && restarted) note = `새 파일로 다시 시작했어요. (이전 파일 ${restarted}개는 목록에서 뺐어요)`;
  if (!note && dup) note = `이미 목록에 있는 같은 파일 ${dup}개는 다시 넣지 않았어요.`;
  if (note && !msgEl.textContent) setMsg(note);
  warnAnimated(state.files); // refresh() 가 안내를 지우므로 목록 전체를 다시 살핀다
}

// 폴더를 통째로 끌어다 놓아도 안의 파일을 모두 꺼낸다
async function filesFromDrop(dt) {
  const ents = [...(dt.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean); // 이벤트 안에서 동기로 얻어야 함
  if (!ents.some((e) => e.isDirectory)) return [...dt.files];
  const out = [];
  const walk = async (e) => {
    if (e.isFile) out.push(await new Promise((res, rej) => e.file(res, rej)));
    else if (e.isDirectory) {
      const r = e.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => r.readEntries(res, rej));
        for (const c of batch) await walk(c);
      } while (batch.length);
    }
  };
  for (const e of ents) await walk(e);
  return out;
}

// ───────── 이벤트
dz.addEventListener('click', (e) => { if (e.target.closest('button, li.fi, li.sortbar, #files')) return; fileInput.click(); });
dz.addEventListener('keydown', (e) => { if (e.target === dz && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
let dragDepth = 0;
const isFileDrag = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => { if (!isFileDrag(e)) return; dragDepth++; dz.classList.add('drag'); });
window.addEventListener('dragleave', (e) => { if (!isFileDrag(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dz.classList.remove('drag'); });
// 창의 어디에 놓아도 브라우저가 파일을 열어 버리지 않고 받아 준다
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault(); dragDepth = 0; dz.classList.remove('drag');
  if (fixed?.kind === 'text' || e.target.closest?.('.pgrid') || !isFileDrag(e)) return;
  addFiles(await filesFromDrop(e.dataTransfer));
});
window.addEventListener('paste', (e) => {
  const fs = e.clipboardData?.files;
  if (fs && fs.length && !(fixed?.kind === 'text') && !e.target.closest?.('input,textarea')) addFiles(fs);
});
if (textBox) textBox.addEventListener('input', () => { state.text = textBox.value; clearResults(); renderTargets(); renderOpts(); refreshGo(); });
const pasteBox = $('details.paste');
pasteBox?.addEventListener('toggle', () => { if (pasteBox.open) textBox?.focus(); });
for (const ev of ['input', 'change']) optsEl.addEventListener(ev, () => { invalidate(true); renderPreview(); });
optsEl.addEventListener('click', (e) => { if (e.target.closest('button') && !e.target.closest('.pgrid, .segb')) { invalidate(true); renderPreview(); } });

function setBusy(b) {
  state.busy = b;
  for (const x of [listEl, targetsEl, optsEl]) x.toggleAttribute('inert', b);
  dz.classList.toggle('busy', b);
  dz.setAttribute('aria-disabled', String(b));
}

// ───────── 진행·저장 창 (변환 중 → 저장할 파일 이름 / ZIP 준비 중)
const job = $('#job');
const J = job && {
  title: $('#jobTitle', job), work: $('#jobWork', job), msg: $('#jobMsg', job), bar: $('#jobBar', job), save: $('#jobSave', job),
  ask: $('#jobAsk', job), cancel: $('#jobCancel', job), keep: $('#jobKeep', job), stop: $('#jobStop', job), warn: $('.jobwarn', job),
};
let jobPhase = 'idle'; // work | zip | save | idle
let onStop = null;
function openJob(phase, title) {
  jobPhase = phase;
  J.title.textContent = title;
  J.work.hidden = phase === 'save';
  J.save.hidden = phase !== 'save';
  J.ask.hidden = true;
  J.cancel.hidden = false;
  J.warn.hidden = phase === 'save';
  setBar(null);
  J.msg.textContent = '';
  if (!job.open) job.showModal();
}
function closeJob() { jobPhase = 'idle'; onStop = null; if (job.open) job.close(); }
// 진행률은 실제로 알 수 있을 때만 막대로 보여 준다 (모르면 움직이는 줄무늬)
function setBar(p) {
  J.bar.classList.toggle('indet', p == null);
  J.bar.firstElementChild.style.transform = p == null ? '' : `scaleX(${Math.max(0, Math.min(1, p))})`;
  if (p == null) J.bar.removeAttribute('aria-valuenow'); else J.bar.setAttribute('aria-valuenow', String(Math.round(p * 100)));
}
if (job) {
  J.cancel.addEventListener('click', () => { J.ask.hidden = false; J.cancel.hidden = true; J.keep.focus(); });
  J.keep.addEventListener('click', () => { J.ask.hidden = true; J.cancel.hidden = false; J.cancel.focus(); });
  J.stop.addEventListener('click', () => onStop?.());
  // Esc: 작업 중에는 바로 닫지 않고 취소 확인을 띄운다
  job.addEventListener('cancel', (e) => {
    if (jobPhase === 'work' || jobPhase === 'zip') { e.preventDefault(); if (J.ask.hidden) J.cancel.click(); }
    else jobPhase = 'idle';
  });
  // 브라우저에 따라 Esc 를 두 번 누르면 cancel 없이 닫히기도 한다. 작업 중이면 창을 다시 연다.
  job.addEventListener('close', () => { if (jobPhase === 'work' || jobPhase === 'zip') { job.showModal(); if (J.ask.hidden) J.cancel.click(); } });
}

goBtn.addEventListener('click', async () => {
  const e = state.entry;
  if (!e || !canGo()) return;
  if (e.kind !== 'text' && state.files.some((f) => f.size > WARN_BIG) && !confirm('파일이 매우 커서 오래 걸리거나 브라우저가 멈출 수 있어요. 계속할까요?')) return;
  const opts = state.optsGet ? state.optsGet() : {};
  const files = [...state.files];
  // 원본 길이를 이미 알면 불가능한 구간을 파일마다 따져 본다.
  // 모든 파일이 안 되면 엔진을 불러오기 전에 막고, 일부만 안 되면 나머지는 변환하고 안 되는 파일은 결과에 이유를 남긴다.
  if (MEDIA_KINDS.has(e.kind)) {
    const starts = opts.segments ? opts.segments.map((g) => g.start) : [opts.start];
    const secs = starts.map((s) => Number(String(s || '0').split(':').reduce((a, b) => a * 60 + Number(b), 0)));
    const bad = [];
    for (const f of files) {
      const d = info(f).dur;
      if (!(d > 0)) continue;
      const i = secs.findIndex((s) => Number.isFinite(s) && s >= d);
      if (i >= 0) bad.push(`${f.name}: ${starts.length > 1 ? `${i + 1}번째 구간의 ` : ''}시작 시간(${secs[i]}초)이 파일 길이(${d.toFixed(1)}초)와 같거나 길어요.`);
    }
    if (bad.length && bad.length === files.length) {
      setMsg(`${files.length > 1 ? '모든 파일에서 구간이 맞지 않아요. ' : ''}${bad.join(' ')} 위 목록의 길이 안에서 골라 주세요.`, true);
      return;
    }
  }
  clearResults(); setMsg('');
  const my = ++state.job;
  if (state.zombie) { // 취소한 이전 작업이 아직 정리 중이면 끝날 때까지 기다린다
    setBusy(true); openJob('work', '이전 작업을 멈추는 중'); J.cancel.hidden = true;
    onStop = () => { state.job++; closeJob(); setBusy(false); refreshGo(); setMsg('취소했어요.'); };
    await state.zombie.catch(() => {});
    if (my !== state.job) return;
  }
  setBusy(true); refreshGo();
  openJob('work', '변환 중');
  J.msg.textContent = '준비하는 중…';
  const leave = (ev) => { ev.preventDefault(); ev.returnValue = ''; };
  window.addEventListener('beforeunload', leave);
  const p = run(e, { files, text: state.text, opts, onProgress: (v, m) => { if (my !== state.job) return; setBar(v > 0 ? v : null); if (m) J.msg.textContent = m; } });
  onStop = () => {
    // 실제로 멈출 수 있는 작업은 멈추고(영상 엔진 종료 등), 늦게 끝나는 결과는 버린다. 파일·옵션·순서는 그대로 둔다.
    state.job++;
    cancelRun();
    state.zombie = p.then(() => {}, () => {}).finally(() => { state.zombie = null; });
    window.removeEventListener('beforeunload', leave);
    closeJob(); setBusy(false); refreshGo();
    setMsg('취소했어요. 올린 파일과 옵션은 그대로라서 바로 다시 시도할 수 있어요.');
    goBtn.focus();
  };
  try {
    const out = await p;
    if (my !== state.job) return; // 취소한 뒤 늦게 도착한 결과
    showResults(out, files);
    setMsg(out.errors?.length ? `${out.length}개 완료, ${out.errors.length}개는 실패했어요. 실패한 파일과 이유는 아래에 있어요.` : '완료! 저장할 이름을 확인해 주세요.');
    openSave(out.map((_, i) => i));
  } catch (err) {
    if (my !== state.job) return;
    console.error(err);
    closeJob();
    const cancelled = err?.message === '취소했어요.';
    setMsg(err?.message || '변환 중 오류가 발생했어요.', !cancelled);
  } finally {
    if (my === state.job) { window.removeEventListener('beforeunload', leave); setBusy(false); refreshGo(); }
  }
});

// ───────── 저장: 추천 이름을 보여 주고 확장자는 고정한 채 이름만 고치게 한다
const splitName = (n) => { const m = /^(.*?)(\.[^.]+)?$/.exec(n); return { base: m[1], ext: m[2] || '' }; };
function nameRow(o, label) {
  const { base, ext } = splitName(o.name);
  const input = el('input', { type: 'text', class: 'tin nmin', value: base, autocomplete: 'off', spellcheck: 'false', 'aria-label': label, 'data-orig': base });
  const wrap = el('div', { class: 'nmrow' }, input, el('span', { class: 'ext', title: '확장자는 바꿀 수 없어요' }, ext));
  return { wrap, input, ext, base: splitName(o.suggested || o.name).base }; // 비우면 처음 추천 이름으로
}
// 화면에서 고친 이름 → 실제 저장 이름 (쓸 수 없는 글자 정리, 비면 추천 이름, 겹치면 같은 규칙으로 번호)
function finalNames(rowsIn) {
  return uniqueNames(rowsIn.map((r) => safeBase(r.input.value, safeBase(r.base, 'file')) + r.ext));
}
// 저장이 실패하면 저장 창 안에 붉은 안내를 띄운다 (창을 닫지 않아 다시 시도할 수 있다)
function saveFail(err, extra = '') {
  let p = J.save.querySelector('.savefail');
  if (!p) { p = el('p', { class: 'ohint err savefail', role: 'alert' }); J.save.firstElementChild?.append(p); }
  p.textContent = `저장하지 못했어요. ${extra} 다시 눌러 보시고, 계속 안 되면 다른 브라우저를 써 주세요.`.replace(/\s+/g, ' ');
}
function openSave(idxs) {
  const items = idxs.map((i) => state.results[i]);
  if (!items.length) { closeJob(); return; }
  openJob('save', items.length === 1 ? '저장할 파일 이름' : `저장할 파일 이름 (${items.length}개)`);
  J.cancel.hidden = true;
  const note = el('p', { class: 'ohint' }, '확장자는 바꿀 수 없어요. 파일 이름에 쓸 수 없는 글자(\\ / : * ? " < > |)는 _ 로 바뀌고, 이름을 비우면 추천 이름으로 저장해요.');
  const close = el('button', { type: 'button', class: 'mb2', onclick: closeJob }, '닫기');
  const errs = state.errors.length ? el('div', { class: 'saveerr' }, el('p', {}, el('b', {}, `실패한 파일 ${state.errors.length}개`), ' — 아래 파일은 결과가 없어요. 나머지는 저장할 수 있어요.'),
    el('ul', {}, ...state.errors.map((t) => el('li', {}, t)))) : null;
  const done = (t) => { closeJob(); setMsg(t); goBtn.scrollIntoView({ block: 'nearest' }); };
  if (items.length === 1) {
    const o = items[0];
    const r = nameRow(o, '파일 이름');
    const saveBtn = el('button', { type: 'submit', class: 'mb1' }, '저장');
    const form = el('form', { class: 'saveform' }, el('p', { class: 'orig' }, `추천 이름: ${o.suggested || o.name}`), r.wrap, note, errs,
      el('div', { class: 'mbtns' }, close, saveBtn));
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      const [name] = finalNames([r]);
      o.name = name; renderResultNames();
      try { await saveBlob(o.blob, name); } catch (err) { console.error(err); saveFail(err); saveBtn.disabled = false; return; }
      saveBtn.disabled = false;
      done(IN_ARTIFACT ? `${name} 저장을 요청했어요.` : `저장을 시작했어요. 브라우저 다운로드에서 ${name} 을(를) 확인해 주세요.`);
    });
    J.save.replaceChildren(form);
    r.input.focus(); r.input.select();
    return;
  }
  const rs = items.map((o, k) => nameRow(o, `${k + 1}번째 파일 이름`));
  const dupHint = el('p', { class: 'ohint' });
  const checkDup = () => {
    const fin = finalNames(rs);
    const changed = fin.filter((n, k) => n !== safeBase(rs[k].input.value, safeBase(rs[k].base, 'file')) + rs[k].ext);
    dupHint.textContent = changed.length ? `이름이 겹치는 파일은 ${changed.join(', ')} 처럼 번호를 붙여 저장해요.` : '';
  };
  rs.forEach((r) => r.input.addEventListener('input', checkDup));
  checkDup();
  const zipRow = nameRow({ name: 'converted.zip' }, 'ZIP 파일 이름');
  const zipBtn = el('button', { type: 'button', class: 'mb1' }, 'ZIP으로 저장');
  const allBtn = el('button', { type: 'button', class: 'mb2' }, '개별 파일 모두 저장');
  zipBtn.addEventListener('click', async () => {
    const names = finalNames(rs);
    names.forEach((n, k) => { items[k].name = n; });
    renderResultNames();
    const zipName = finalNames([zipRow])[0];
    const my = ++state.job;
    openJob('zip', 'ZIP 준비 중');
    J.msg.textContent = `${items.length}개 파일을 ZIP 하나로 묶는 중…`;
    const p = zipAll(items.map((o) => ({ name: o.name, blob: o.blob })));
    const leave = (ev) => { ev.preventDefault(); ev.returnValue = ''; };
    window.addEventListener('beforeunload', leave);
    onStop = () => { state.job++; window.removeEventListener('beforeunload', leave); closeJob(); setMsg('ZIP 만들기를 취소했어요. 결과 파일은 그대로 있어요.'); };
    try {
      const blob = await p;
      if (my !== state.job) return;
      await saveBlob(blob, zipName);
      done(`저장을 시작했어요. 브라우저 다운로드에서 ${zipName} 을(를) 확인해 주세요.`);
    } catch (err) {
      if (my !== state.job) return;
      console.error(err); closeJob(); setMsg('ZIP 파일을 만들지 못했어요. 개별 파일로 저장해 주세요.', true);
    } finally { window.removeEventListener('beforeunload', leave); }
  });
  allBtn.addEventListener('click', async () => {
    const names = finalNames(rs);
    names.forEach((n, k) => { items[k].name = n; });
    renderResultNames();
    allBtn.disabled = zipBtn.disabled = true;
    for (let k = 0; k < items.length; k++) {
      try { await saveBlob(items[k].blob, items[k].name); } catch (err) { console.error(err); saveFail(err, `${k}개는 저장을 시작했고, ${items[k].name} 부터 실패했어요.`); allBtn.disabled = zipBtn.disabled = false; return; }
      if (!saver) await new Promise((r) => setTimeout(r, 350)); // 한꺼번에 넘기면 브라우저가 막는 경우가 많다
    }
    done(`${items.length}개 파일 저장을 시작했어요. 브라우저 다운로드에서 확인해 주세요. 브라우저가 "여러 파일 다운로드"를 막았다면 허용하거나 ZIP으로 저장해 주세요.`);
  });
  J.save.replaceChildren(el('div', { class: 'saveform' },
    el('ol', { class: 'nmlist' }, ...rs.map((r) => el('li', {}, r.wrap))), dupHint, note, errs,
    el('div', { class: 'ziprow' }, el('span', { class: 'olbl' }, 'ZIP 이름'), zipRow.wrap),
    el('div', { class: 'mbtns' }, zipBtn, allBtn, close),
    el('p', { class: 'ohint' }, '"개별 파일 모두 저장"은 브라우저가 여러 파일 저장을 물어보거나 막을 수 있어요. 그럴 땐 허용하거나 ZIP으로 저장해 주세요.')));
  rs[0].input.focus();
}

// 아티팩트에서는 저장 확인창을 거쳐 저장한다. 허용되지 않는 확장자(ico·bmp 등)는 ZIP 에 담아서 저장한다.
async function saveBlob(blob, name) {
  if (!saver) { download(blob, name); return; }
  let data = blob, fname = name;
  if (!SAVE_OK.has((name.split('.').pop() || '').toLowerCase())) { data = await zipAll([{ name, blob }]); fname = `${name}.zip`; }
  try { await saver.save({ filename: fname, data }); }
  catch (e) { if (e?.code !== 'declined') setMsg(`저장하지 못했어요. (${e?.message || e?.code || '알 수 없는 오류'})`, true); }
}
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function renderResultNames() {
  resEl.querySelectorAll('li[data-r]').forEach((li) => { const o = state.results[+li.dataset.r]; if (o) li.querySelector('.fn').textContent = o.name; });
}
function showResults(out, inputs) {
  state.results = out;
  out.forEach((o) => { o.suggested ??= o.name; });
  state.errors = out.errors || [];
  state.done = true;
  const sizeInfo = SIZE_KINDS.has(state.entry?.kind) && out.length === inputs.length && !state.errors.length;
  const rowsOut = out.map((o, i) => {
    let sz = fmtSize(o.blob.size);
    if (sizeInfo) {
      const before = inputs[i].size;
      const pct = Math.round((1 - o.blob.size / before) * 100);
      sz = `${fmtSize(before)} → ${fmtSize(o.blob.size)}${pct > 0 ? ` (${pct}% 줄었어요)` : ''}`;
    }
    return el('li', { 'data-r': String(i) },
      el('span', { class: 'fn' }, o.name),
      el('span', { class: 'fs' }, sz),
      el('button', { class: 'dl', type: 'button', onclick: () => openSave([i]) }, '저장'),
      o.note ? el('span', { class: 'note' }, o.note) : null);
  });
  resEl.replaceChildren(...rowsOut);
  for (const er of state.errors) resEl.append(el('li', { class: 'errli' }, `실패: ${er}`));
  const acts = el('li', { class: 'zipli' });
  if (out.length > 1) acts.append(el('button', { class: 'zip', type: 'button', onclick: () => openSave(out.map((_, i) => i)) }, `모두 저장하기 (${out.length}개 · ZIP 또는 개별)`));
  acts.append(el('button', { class: 'again', type: 'button', onclick: () => {
    state.files.forEach(forget);
    state.files = []; state.text = ''; if (textBox) textBox.value = '';
    if (isMain) state.entry = null;
    refresh();
    window.scrollTo({ top: 0, behavior: reduced() ? 'auto' : 'smooth' });
  } }, '다른 파일 변환하기'));
  resEl.append(acts);
}

// ───────── 메인: 파일 없이 형식부터 고르기 (변환 전 → 변환 후)
const pp = isMain && $('#pairpick');
if (pp) {
  const sel = { from: '', to: '' };
  const fromBtn = $('#ppFrom', pp), toBtn = $('#ppTo', pp), goPP = $('#ppGo', pp), resetBtn = $('#ppReset', pp), ppMsg = $('#ppMsg', pp);
  const clearBtn = { from: $('#ppFromX', pp), to: $('#ppToX', pp) };
  const ppChoice = el('div', { class: 'ppchoice', hidden: true });
  ppMsg.after(ppChoice);
  const dlg = el('dialog', { class: 'fmtdlg', 'aria-labelledby': 'fmtTitle' });
  document.body.append(dlg);
  const label = (x) => (x === 'text' ? '텍스트 붙여넣기' : nm(x));
  const render = () => {
    for (const side of ['from', 'to']) {
      const b = side === 'from' ? fromBtn : toBtn;
      b.textContent = sel[side] ? label(sel[side]) : '형식 선택';
      b.classList.toggle('set', !!sel[side]);
      b.setAttribute('aria-label', `${side === 'from' ? '변환 전' : '변환 후'} 형식: ${sel[side] ? label(sel[side]) : '선택 안 함'} (눌러서 고르기)`);
      clearBtn[side].hidden = !sel[side];
    }
    const c = sel.from && sel.to ? entryFor(sel.from, sel.to, conversions) : null;
    goPP.disabled = !c;
    resetBtn.hidden = !sel.from && !sel.to;
    ppChoice.replaceChildren(); ppChoice.hidden = true;
    ppMsg.classList.remove('err');
    const n = state.files.length;
    const t = c && n && matchFor(c) ? realTitle(c) : null;
    ppMsg.textContent = !c ? (sel.from || sel.to ? '반대쪽 형식도 골라 주세요. 바꿀 수 있는 형식만 보여요.' : '')
      : !n ? `${c.title} 화면으로 이동해요.`
        : t ? (t.same ? `위에 올린 파일 ${n}개로 바로 ${t.title}을(를) 준비해요. 파일과 순서는 그대로예요.`
          : `올린 파일이 ${t.from} 파일이라서 ${t.title}(으)로 준비해요. 파일 ${n}개와 순서는 그대로예요.`)
          : `위에 올린 파일 ${n}개는 이 변환에 맞지 않아요. 누르면 이유와 선택지를 보여 드려요.`;
    goPP.onclick = c ? () => applyPair(c) : null;
  };
  // 위에 이미 올린 파일로 이 조합을 할 수 있으면, 그 변환 도구 (없으면 null)
  const sameKey = (c) => conversions.filter((x) => keyOf(x) === keyOf(c));
  function matchFor(c) {
    if (!state.files.length || c.kind === 'text') return null;
    const exts = [...new Set(state.files.map((f) => normExt(f.name)))];
    return targetsFor(exts, conversions).find((x) => keyOf(x) === keyOf(c)) || null;
  }
  // 안내에 쓸 이름은 고른 "변환 전"이 아니라 실제로 올린 파일 형식으로 (PNG→WebP를 골라도 JPG를 올렸으면 "JPG WebP 변환")
  function realTitle(c) {
    const exts = [...new Set(state.files.map((f) => normExt(f.name)))];
    const from = exts.map(nm).join('·');
    if (exts.length === 1 && exts[0] === sel.from) return { title: c.title, from, same: true };
    const one = exts.length === 1 && entryFor(exts[0], c.output, conversions);
    return { title: one ? one.title : `${from} → ${nm(c.output)} 변환`, from, same: false };
  }
  // 올린 파일이 없으면 전용 화면으로 이동. 있으면 파일을 버리지 않고 위 변환 화면에서 이어 간다.
  function applyPair(c) {
    if (!state.files.length) { location.href = `${c.slug}/`; return; }
    if (state.busy) { ppMsg.textContent = '변환이 끝난 뒤에 바꿔 주세요.'; return; }
    const m = matchFor(c);
    if (m) {
      state.entry = m;
      clearResults(); setMsg(`${realTitle(c).title}(으)로 맞췄어요. 올린 파일 ${state.files.length}개는 순서 그대로예요. "${m.goLabel}"을 눌러 주세요.`);
      renderTargets(); renderFiles(); renderOpts(); refreshGo();
      render();
      goBtn.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
      (goBtn.disabled ? targetsEl.querySelector('.chip.on') : goBtn)?.focus({ preventScroll: true });
      return;
    }
    // 맞지 않으면 이유를 보여 주고, 파일은 사용자가 고를 때만 뺀다
    const ok = new Set(sameKey(c).flatMap((x) => x.inputs));
    const bad = c.kind === 'text' ? state.files : state.files.filter((f) => !ok.has(normExt(f.name)));
    const good = state.files.filter((f) => !bad.includes(f));
    const names = bad.slice(0, 3).map((f) => f.name).join(', ') + (bad.length > 3 ? ` 외 ${bad.length - 3}개` : '');
    ppMsg.classList.add('err');
    ppMsg.textContent = c.kind === 'text'
      ? `${c.title}은(는) 파일 없이 글자를 붙여넣어 쓰는 기능이에요. 위에 올린 파일 ${state.files.length}개는 그대로 있어요.`
      : bad.length
        ? `${names}은(는) ${c.inputs.map(nm).join('·')} 파일이 아니라서 ${c.title}을(를) 할 수 없어요. 올린 파일은 그대로 있어요.`
        : `올린 파일들을 한 번에 ${c.title}(으)로 바꿀 수 없어요. 올린 파일은 그대로 있어요.`;
    const acts = [];
    if (bad.length && good.length) acts.push(el('button', { type: 'button', class: 'pb wide', onclick: () => {
      bad.forEach(forget);
      state.files = good;
      refresh();
      applyPair(c);
    } }, `맞지 않는 파일 ${bad.length}개 빼고 계속하기`));
    acts.push(el('button', { type: 'button', class: 'pb wide', onclick: () => { location.href = `${c.slug}/`; } }, `올린 파일은 두고 ${c.title} 화면으로 이동`));
    ppChoice.replaceChildren(...acts);
    ppChoice.hidden = false;
    acts[0].focus();
  }
  const openPicker = (side) => {
    const other = sel[side === 'from' ? 'to' : 'from'];
    const groups = choicesFor(side, other, conversions);
    const close = el('button', { type: 'button', class: 'lbclose', onclick: () => dlg.close() }, '닫기 ×');
    const title = side === 'from' ? '변환 전 형식' : '변환 후 형식';
    let picked = false;
    dlg.replaceChildren(el('div', { class: 'fmthead' }, el('h2', { id: 'fmtTitle' }, title), close),
      other ? el('p', { class: 'ohint' }, side === 'from' ? `${label(other)}(으)로 바꿀 수 있는 형식만 보여요.` : `${label(other)}에서 바꿀 수 있는 형식만 보여요.`) : null,
      ...groups.map(([g, xs]) => el('section', { class: 'fmtgrp' }, el('h3', {}, g),
        el('div', { class: 'fmtlist' }, ...xs.map((x) => el('button', {
          type: 'button', class: 'fmtopt' + (sel[side] === x ? ' on' : ''), 'aria-pressed': String(sel[side] === x),
          onclick: () => { sel[side] = x; picked = true; dlg.close(); render(); (side === 'from' && !sel.to ? toBtn : goPP.disabled ? fromBtn : goPP).focus({ preventScroll: true }); },
        }, label(x)))))));
    const y0 = scrollY; // 닫을 때 브라우저가 초점을 되돌리며 화면을 조금 밀 수 있어서 원래 위치로 돌려 놓는다
    dlg.onclose = () => { if (!picked) (side === 'from' ? fromBtn : toBtn).focus({ preventScroll: true }); const back = () => scrollTo({ top: y0, behavior: 'instant' }); back(); requestAnimationFrame(back); setTimeout(back, 120); };
    dlg.showModal();
    scrollTo({ top: y0, behavior: 'instant' }); // 열 때 브라우저가 첫 버튼으로 초점을 옮기며 뒤 화면을 밀지 않게
    (dlg.querySelector('.fmtopt.on') || dlg.querySelector('.fmtopt'))?.focus({ preventScroll: true });
  };
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  fromBtn.addEventListener('click', () => openPicker('from'));
  toBtn.addEventListener('click', () => openPicker('to'));
  clearBtn.from.addEventListener('click', () => { sel.from = ''; render(); fromBtn.focus(); });
  clearBtn.to.addEventListener('click', () => { sel.to = ''; render(); toBtn.focus(); });
  resetBtn.addEventListener('click', () => { sel.from = sel.to = ''; render(); fromBtn.focus(); });
  state.onPairRefresh = render; // 위에서 파일을 올리거나 빼면 안내 문구를 다시 맞춘다
  render();
}

if (fixed) {
  if (fixed.kind !== 'text') fileInput.setAttribute('accept', acceptFor(inputsOf(fixed)));
  if (fixed.multi) fileInput.multiple = true;
}
if (isMain) fileInput.multiple = true;
refresh();
