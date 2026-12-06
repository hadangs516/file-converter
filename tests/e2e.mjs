// 브라우저 자동 테스트: 실제로 변환·저장한 파일을 열어서(ffprobe·SheetJS·pdf-lib·픽셀) 확인한다.
// 사용: npm run build && node tests/e2e.mjs [--browsers=chrome,firefox,webkit] [--only=이름일부]
// 크롬은 전체, 파이어폭스·웹킷(사파리 엔진)은 "all" 표시된 공통 항목만 돈다.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright-core';
import { startServer } from './serve.mjs';
import { makeFixtures, FIX } from './fixtures.mjs';

const require = createRequire(import.meta.url);
const XLSX = require('xlsx');
const JSZip = require('jszip');
const { PDFDocument } = require('pdf-lib');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '.out');
const arg = (k, d) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=')[1] || d;
const BROWSERS = arg('browsers', 'chrome').split(',');
const ONLY = arg('only', '');

// ───────── 검사 도구
const fx = (...xs) => path.join(FIX, ...xs);
const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', f]).toString());
const dur = (f) => Number(probe(f).format.duration);
const streams = (f) => probe(f).streams.map((s) => s.codec_type);
const dims = (f) => { const s = probe(f).streams.find((x) => x.codec_type === 'video'); return [s.width, s.height]; };
const pixel = (f, x, y) => [...execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-vf', `format=rgb24,crop=1:1:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).subarray(0, 3)];
const colorOf = ([r, g, b]) => (r > 150 && g < 100 && b < 100 ? 'red' : g > 150 && r < 100 && b < 100 ? 'green' : b > 150 && r < 100 && g < 100 ? 'blue' : r > 150 && g > 150 && b < 100 ? 'yellow' : `rgb(${r},${g},${b})`);
const pdfSizes = async (f) => (await PDFDocument.load(fs.readFileSync(f))).getPages().map((p) => { const { width, height } = p.getSize(); const r = p.getRotation().angle; return `${Math.round(width)}x${Math.round(height)}${r ? `@${r}` : ''}`; });
const sheet = (f) => { const wb = XLSX.readFile(f); return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true }); };
const frame = (f, t) => execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', f, '-frames:v', '1', '-vf', 'scale=32:24,format=gray', '-f', 'rawvideo', '-']);
const fdiff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
const same = (a, b) => Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;
function ok(cond, msg) { if (!cond) throw new Error(msg); }
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}: 기대 ${JSON.stringify(b)}, 실제 ${JSON.stringify(a)}`);
const near = (a, b, tol, msg) => ok(Math.abs(a - b) <= tol, `${msg}: 기대 ${b}±${tol}, 실제 ${a}`);
const overlap = (a, b) => a && b && !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);

// ───────── 페이지 조작
let BASE = '';
let dlDir = '';
async function open(page, slug = '') { await page.goto(BASE + (slug ? `${slug}/` : '')); await page.waitForSelector('#go'); }
async function add(page, files) { await page.setInputFiles('#file', files.map((f) => (typeof f === 'string' ? fx(f) : f))); }
async function fileNames(page) { return page.$$eval('#files li.fi .fn', (xs) => xs.map((x) => x.textContent)); }
async function go(page, timeout = 60000) {
  await page.click('#go');
  await page.waitForFunction(() => {
    const job = document.querySelector('#job'), save = document.querySelector('#jobSave'), msg = document.querySelector('#msg');
    return (job.open && !save.hidden) || (!job.open && msg.classList.contains('err'));
  }, null, { timeout });
  return page.evaluate(() => ({
    saving: document.querySelector('#job').open,
    msg: document.querySelector('#msg').textContent,
    notes: [...document.querySelectorAll('#results .note')].map((n) => n.textContent).join(' '),
    errs: [...document.querySelectorAll('#results .errli')].map((n) => n.textContent),
  }));
}
async function keep(dl) { const f = path.join(dlDir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${dl.suggestedFilename()}`); await dl.saveAs(f); return { file: f, name: dl.suggestedFilename() }; }
async function saveOne(page, name) {
  if (name !== undefined) await page.fill('#jobSave .nmin', name);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#jobSave button[type=submit]')]);
  return keep(dl);
}
async function saveEach(page, n) {
  const got = [];
  const h = (d) => got.push(keep(d));
  page.on('download', h);
  await page.click('#jobSave >> text=개별 파일 모두 저장');
  await page.waitForFunction(() => !document.querySelector('#job').open, null, { timeout: 30000 });
  for (let i = 0; i < 50 && got.length < n; i++) await page.waitForTimeout(100);
  page.off('download', h);
  return Promise.all(got);
}
async function saveZip(page, zipName) {
  if (zipName !== undefined) await page.fill('#jobSave .ziprow .nmin', zipName);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#jobSave >> text=ZIP으로 저장')]);
  return keep(dl);
}
async function chip(page, re) {
  const chips = await page.$$('#targets .chip');
  for (const c of chips) if (re.test(await c.textContent())) { await c.click(); return; }
  throw new Error(`변환 버튼 ${re} 없음: ${await page.$$eval('#targets .chip', (x) => x.map((c) => c.textContent).join(', '))}`);
}
async function seg(page, label) { await page.click(`#opts .segb:text-is("${label}")`); }
const b64 = (f) => fs.readFileSync(fx(f)).toString('base64');

// ───────── 테스트 목록
const T = [];
const test = (name, fn, o = {}) => T.push({ name, fn, all: !!o.all, timeout: o.timeout || 90000, vp: o.vp });

// § 1 홈
test('홈: 파일 선택이 광고보다 먼저, 형식 고르기·부가 기능·모든 기능(접힘)·안내·noindex', async (page) => {
  await open(page);
  const r = await page.evaluate(() => {
    const dz = document.querySelector('#dropzone').getBoundingClientRect();
    // 본문 열과 겹치는 광고만 (PC 양옆 사이드 배너는 옆에 있으니 제외)
    const ads = [...document.querySelectorAll('.adslot')].filter((a) => { const r = a.getBoundingClientRect(); return r.height && r.right > dz.left && r.left < dz.right; }).map((a) => a.getBoundingClientRect().top + scrollY);
    const all = document.querySelector('details.allfeat');
    return { dzTop: dz.top + scrollY, firstAd: Math.min(...ads), pp: !!document.querySelector('#pairpick'), extras: document.querySelectorAll('.extras a').length,
      allOpen: all.open, allN: all.querySelectorAll('a').length, labels: [...all.querySelectorAll('a')].map((a) => a.textContent), privacy: document.querySelector('.privacy')?.textContent || '',
      robots: document.querySelector('meta[name=robots]').content, search: !!document.querySelector('input[type=search]') };
  });
  ok(r.dzTop < r.firstAd, `파일 선택(${r.dzTop})이 첫 광고(${r.firstAd})보다 아래`);
  ok(r.pp, '형식 고르기 없음'); ok(r.extras >= 8, `부가 기능 ${r.extras}개`);
  ok(!r.allOpen && r.allN === 126, `모든 기능 open=${r.allOpen} n=${r.allN}`);
  ok(r.labels[0] === 'HEIC → JPG' && r.labels.includes('MP4 → MP3') && r.labels.includes('이미지 → PDF'), `A → B 표기: ${r.labels.slice(0, 3)}`);
  ok(!r.labels.some((t) => /^\S+ \S+ 변환$/.test(t)), `"변환" 글자가 남음: ${r.labels.filter((t) => /변환$/.test(t))}`);
  ok(r.labels.includes('동영상 컷 편집') && r.labels.includes('PDF 합치기'), '다른 도구 이름이 바뀜');
  ok(/브라우저/.test(r.privacy), '브라우저 처리 안내 없음'); ok(r.robots.includes('noindex'), 'noindex 바뀜'); ok(!r.search, '검색창이 생김');
}, { all: true });

test('홈: 모든 기능 120개 = 부록 B 120개 URL, 모두 200', async (page, ctx) => {
  await open(page);
  const hrefs = await page.$$eval('details.allfeat a', (xs) => xs.map((a) => a.getAttribute('href').replace(/^\.\//, '').replace(/\/$/, '')));
  const doc = fs.existsSync(path.join(OUT, 'appendixB.txt')) ? fs.readFileSync(path.join(OUT, 'appendixB.txt'), 'utf8').trim().split(/\r?\n/) : null;
  if (doc) eq([...hrefs].sort(), [...doc].sort(), '부록 B 목록과 다름');
  for (const h of hrefs) { const res = await ctx.request.get(`${BASE}${h}/`); ok(res.status() === 200, `${h} → ${res.status()}`); }
});

test('홈: 형식 고르기 목록 = 업로드 추천 = 전용 도구 (하나의 기능 목록)', async (page) => {
  await open(page);
  const bad = await page.evaluate(async (base) => {
    const { conversions } = await import(`${base}js/registry.js`);
    const { choicesFor, entryFor, targetsFor, inputsOf } = await import(`${base}js/caps.js`);
    const flat = (g) => g.flatMap(([, xs]) => xs);
    const out = [];
    for (const from of flat(choicesFor('from', '', conversions))) {
      const tos = flat(choicesFor('to', from, conversions));
      if (!tos.length) out.push(`${from}: 바꿀 형식 없음`);
      for (const to of tos) {
        const e = entryFor(from, to, conversions);
        if (!e) { out.push(`${from}→${to}: 도구 없음`); continue; }
        if (from !== 'text' && !inputsOf(e).includes(from)) out.push(`${from}→${to}: ${e.slug} 가 ${from} 을 안 받음`);
        if (e.output !== to) out.push(`${from}→${to}: ${e.slug} 결과가 ${e.output}`);
        if (!flat(choicesFor('from', to, conversions)).includes(from)) out.push(`${from}→${to}: 반대 방향 목록에 없음`);
        if (from !== 'text' && !targetsFor([from], conversions).some((c) => c.output === to)) out.push(`${from}→${to}: 업로드 추천에 없음`);
      }
    }
    return out;
  }, BASE);
  eq(bad, [], '불일치');
}, { all: true });

test('홈: 변환 전→변환 후 고르기·서로 좁히기·하나 지우기·전체 초기화·이동', async (page) => {
  await open(page);
  const pick = async (side, name) => { await page.click(side === 'from' ? '#ppFrom' : '#ppTo'); await page.waitForSelector('dialog.fmtdlg[open]'); await page.click(`dialog.fmtdlg .fmtopt:text-is("${name}")`); };
  const opts = async (side) => { await page.click(side === 'from' ? '#ppFrom' : '#ppTo'); await page.waitForSelector('dialog.fmtdlg[open]'); const xs = await page.$$eval('dialog.fmtdlg .fmtopt', (b) => b.map((x) => x.textContent)); await page.keyboard.press('Escape'); return xs; };
  ok(await page.isDisabled('#ppGo'), '처음부터 이동 버튼이 켜짐');
  await pick('from', 'PNG');
  const tos = await opts('to');
  ok(tos.includes('JPG') && !tos.includes('MP3') && !tos.includes('PNG'), `PNG→ 목록 이상: ${tos}`);
  await pick('to', 'JPG');
  ok(!(await page.isDisabled('#ppGo')), 'PNG→JPG 인데 이동 버튼 꺼짐');
  await page.click('#ppFromX');
  ok(await page.isDisabled('#ppGo'), '변환 전 지웠는데 이동 가능');
  const froms = await opts('from');
  ok(froms.includes('PNG') && froms.includes('HEIC') && !froms.includes('MP3'), `→JPG 목록 이상: ${froms}`);
  await page.click('#ppReset');
  ok((await page.textContent('#ppFrom')).includes('형식 선택') && (await page.textContent('#ppTo')).includes('형식 선택'), '초기화 안 됨');
  await pick('to', 'MP3');
  const froms2 = await opts('from');
  ok(froms2.includes('MP4') && !froms2.includes('PNG'), `→MP3 목록 이상: ${froms2}`);
  await pick('from', 'MP4');
  await Promise.all([page.waitForURL(/\/mp4-to-mp3\/$/), page.click('#ppGo')]);
}, { all: true });

test('QA-10 홈: PDF+PNG → 합치기, 순서대로 쪽이 들어감', async (page) => {
  await open(page);
  await add(page, ['three.pdf', 'a-red.png']);
  await chip(page, /합치기/);
  let r = await go(page); ok(r.saving, r.msg);
  let o = await saveOne(page);
  let s = await pdfSizes(o.file);
  ok(s.length === 4 && s[0] === '300x400' && s[1] === '400x300' && s[2] === '350x350', `쪽 ${s}`);
  // PNG 를 맨 앞으로 옮기면 결과도 바뀌어야 한다
  await page.click('#files li.fi >> nth=1 >> [data-k=up]');
  eq(await fileNames(page), ['a-red.png', 'three.pdf'], '목록 순서');
  ok(!(await page.$('#results li')), '순서를 바꿨는데 이전 결과가 남음');
  r = await go(page); ok(r.saving, r.msg);
  o = await saveOne(page);
  s = await pdfSizes(o.file);
  ok(s.length === 4 && s[1] === '300x400' && s[0] !== '300x400', `순서 바꾼 뒤 쪽 ${s}`);
});

test('홈: 형식이 안 맞는 파일을 더하면 이유를 알리고 아무것도 빼지 않음', async (page) => {
  await open(page);
  await add(page, ['a-red.png']);
  await add(page, ['tone3s.mp3']);
  const msg = await page.textContent('#msg');
  ok(/png|mp3/i.test(msg) && /×/.test(msg), `안내: ${msg}`);
  eq(await fileNames(page), ['a-red.png', 'tone3s.mp3'], '파일이 빠짐');
  await page.click('#files li.fi:has-text("tone3s.mp3") .x');
  ok(await page.$('#targets .chip'), '맞지 않는 파일을 뺀 뒤에도 변환 버튼 없음');
}, { all: true });

test('홈: 파일 올린 뒤 선택지는 "변환"과 "부가 기능"으로 나뉨', async (page) => {
  await open(page);
  await add(page, ['a-red.png']);
  const r = await page.evaluate(() => {
    const out = {}; let cur = '';
    for (const x of document.querySelector('#targets').children) {
      if (x.classList.contains('lbl')) { cur = x.textContent; out[cur] = []; } else if (x.classList.contains('chip')) out[cur].push(x.textContent);
    }
    return out;
  });
  eq(Object.keys(r), ['변환', '부가 기능'], '묶음 이름');
  ok(r['변환'].some((t) => /WebP/i.test(t)) && !r['변환'].some((t) => /줄이기|크기/.test(t)), `변환 묶음: ${r['변환']}`);
  ok(r['부가 기능'].some((t) => /줄이기/.test(t)) && !r['부가 기능'].some((t) => /^WebP$/i.test(t)), `부가 기능 묶음: ${r['부가 기능']}`);
}, { all: true });

test('피드백2-1 홈: 파일을 올린 뒤 형식 고르기 → 파일·순서 그대로 결과 2개 / 안 맞는 파일은 빼지 않고 이유', async (page) => {
  await open(page);
  await add(page, ['b-green.png', 'a-red.png']);
  const pick = async (side, name) => { await page.click(side === 'from' ? '#ppFrom' : '#ppTo'); await page.waitForSelector('dialog.fmtdlg[open]'); await page.click(`dialog.fmtdlg .fmtopt:text-is("${name}")`); };
  await pick('from', 'PNG'); await pick('to', 'WebP');
  ok(/2개/.test(await page.textContent('#ppMsg')), `안내: ${await page.textContent('#ppMsg')}`);
  const url = page.url();
  await page.click('#ppGo');
  eq(page.url(), url, '다른 화면으로 이동함');
  eq(await fileNames(page), ['b-green.png', 'a-red.png'], '파일·순서');
  ok(/WebP/i.test(await page.textContent('#targets .chip.on')), `선택된 변환: ${await page.textContent('#targets .chip.on')}`);
  const r = await go(page); ok(r.saving, r.msg);
  const fs2 = await saveEach(page, 2);
  eq(fs2.map((o) => o.name), ['b-green.webp', 'a-red.webp'], '결과 이름·순서');
  // 맞지 않는 파일이 섞이면: 아무것도 빼지 않고 이유와 선택지
  await open(page);
  await add(page, ['a-red.png', 'tone3s.mp3']);
  await pick('from', 'PNG'); await pick('to', 'WebP');
  await page.click('#ppGo');
  eq(page.url(), url, '안 맞는데 이동함');
  const msg = await page.textContent('#ppMsg');
  ok(/tone3s\.mp3/.test(msg) && /그대로/.test(msg), `이유: ${msg}`);
  eq(await fileNames(page), ['a-red.png', 'tone3s.mp3'], '파일이 빠짐');
  await page.click('.ppchoice button:has-text("빼고 계속")');
  eq(await fileNames(page), ['a-red.png'], '고른 뒤 남은 파일');
  ok(/WebP/i.test(await page.textContent('#targets .chip.on')), '빼고 계속한 뒤 WebP 선택 안 됨');
}, { all: true });

test('홈: JPG를 올리고 PNG → WebP를 골라도 안내는 실제 첨부 형식(JPG)으로', async (page) => {
  await open(page);
  await add(page, ['rotated.jpg']);
  const pick = async (side, name) => { await page.click(side === 'from' ? '#ppFrom' : '#ppTo'); await page.waitForSelector('dialog.fmtdlg[open]'); await page.click(`dialog.fmtdlg .fmtopt:text-is("${name}")`); };
  await pick('from', 'PNG'); await pick('to', 'WebP');
  const pm = await page.textContent('#ppMsg');
  ok(/JPG WebP 변환/.test(pm) && !/PNG WebP/.test(pm), `선택기 안내: ${pm}`);
  await page.click('#ppGo');
  const m = await page.textContent('#msg');
  ok(/JPG WebP 변환/.test(m) && !/PNG WebP/.test(m), `맞춘 뒤 안내: ${m}`);
  const r = await go(page); ok(r.saving, r.msg);
  eq((await saveOne(page)).name, 'rotated.webp', '결과 이름');
}, { all: true });

test('전용 도구: 다른 형식은 넣지 않고 이유·메인 링크를 보여 줌', async (page) => {
  await open(page, 'png-to-jpg');
  await add(page, ['a-red.png', 'precise.csv']);
  const msg = await page.textContent('#msg');
  ok(/csv/i.test(msg) && (await page.$('#msg a')), `안내: ${msg}`);
  eq(await fileNames(page), ['a-red.png'], '목록');
}, { all: true });

// § 2 미리보기·순서
test('순서: 첨부 순서 유지·번호·▲▼(끝 버튼 꺼짐, 초점 유지, 눌린 버튼만 반짝)·키보드·결과 반영', async (page) => {
  await open(page, 'image-merge');
  await add(page, ['a-red.png', 'b-green.png', 'c-blue.png']);
  eq(await fileNames(page), ['a-red.png', 'b-green.png', 'c-blue.png'], '첨부 순서');
  eq(await page.$$eval('#files .fno', (x) => x.map((n) => n.textContent)), ['1', '2', '3'], '번호');
  ok(await page.isDisabled('#files li.fi >> nth=0 >> [data-k=up]') && await page.isDisabled('#files li.fi >> nth=2 >> [data-k=down]'), '끝 버튼이 켜져 있음');
  // 실제로 움직임 애니메이션이 실행되는지 기록한다 (0.4초 만에 끝나서 나중에 보면 이미 없음)
  await page.evaluate(() => { window.__anims = []; const orig = Element.prototype.animate; Element.prototype.animate = function (kf, o) { if (this.matches?.('li.fi')) window.__anims.push(`${this.querySelector('.fn').textContent}:${JSON.stringify(kf[0].transform || '')}:${o?.duration}`); return orig.call(this, kf, o); }; });
  await page.click('#files li.fi >> nth=0 >> [data-k=down]');
  eq(await fileNames(page), ['b-green.png', 'a-red.png', 'c-blue.png'], '▼ 뒤');
  const f = await page.evaluate(() => ({ k: document.activeElement.dataset.k, name: document.activeElement.closest('li')?.querySelector('.fn').textContent,
    pulse: [...document.querySelectorAll('#files .pulse')].map((b) => `${b.closest('li').querySelector('.fn').textContent}:${b.dataset.k}`) }));
  eq(f, { k: 'down', name: 'a-red.png', pulse: ['a-red.png:down'] }, '초점·반짝임');
  const anim = await page.evaluate(() => ({ moves: window.__anims, cls: [...document.querySelectorAll('#files li.fi')].map((li) => (li.classList.contains('swapmain') ? 'main' : li.classList.contains('swapother') ? 'other' : '')) }));
  ok(anim.moves.length === 2 && anim.moves.some((m) => m.startsWith('a-red.png:"translateY(-') && m.includes('scale')) && anim.moves.some((m) => /^b-green\.png:"translateY\(\d/.test(m)), `자리 바뀜 움직임: ${anim.moves}`);
  eq(anim.cls, ['other', 'main', ''], '자리 바뀐 두 줄 강조');
  await page.waitForTimeout(450);
  await page.focus('#files li.fi >> nth=2 >> [data-k=grip]');
  await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
  eq(await fileNames(page), ['c-blue.png', 'b-green.png', 'a-red.png'], '키보드 이동');
  eq(await page.evaluate(() => document.activeElement.dataset.k + ':' + document.activeElement.closest('li').querySelector('.fn').textContent), 'grip:c-blue.png', '키보드 초점');
  await page.waitForFunction(() => /100×180/.test(document.querySelector('#preview').textContent), null, { timeout: 10000 }).catch(() => {});
  const pv = await page.textContent('#preview');
  ok(pv.includes('100×180'), `미리보기: ${pv}`);
  const r = await go(page); ok(r.saving, r.msg);
  const o = await saveOne(page);
  eq(dims(o.file), [100, 180], '결과 크기');
  eq([30, 90, 150].map((y) => colorOf(pixel(o.file, 50, y))), ['blue', 'green', 'red'], '결과 순서');
}, { all: true });

test('순서: 마우스로 손잡이 끌기 / 터치 길게 눌러 끌기', async (page) => {
  await open(page, 'image-merge');
  await add(page, ['a-red.png', 'b-green.png', 'c-blue.png']);
  const g = await page.locator('#files li.fi >> nth=0 >> [data-k=grip]').boundingBox();
  const last = await page.locator('#files li.fi >> nth=2').boundingBox();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, last.y + last.height - 2, { steps: 8 });
  await page.mouse.up();
  eq(await fileNames(page), ['b-green.png', 'c-blue.png', 'a-red.png'], '마우스 끌기');
  await page.waitForTimeout(300); // 자리 바뀜 애니메이션이 끝난 뒤
  await page.evaluate(async () => {
    const lis = [...document.querySelectorAll('#files li.fi')];
    const li = lis[2], r = li.getBoundingClientRect();
    const o = (y) => ({ bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: r.left + r.width / 2, clientY: y });
    li.querySelector('.fn').dispatchEvent(new PointerEvent('pointerdown', o(r.top + r.height / 2)));
    await new Promise((res) => setTimeout(res, 600));
    const top = lis[0].getBoundingClientRect().top;
    li.dispatchEvent(new PointerEvent('pointermove', o(top + 2)));
    li.dispatchEvent(new PointerEvent('pointerup', o(top + 2)));
  });
  eq(await fileNames(page), ['a-red.png', 'b-green.png', 'c-blue.png'], '터치 길게 눌러 끌기');
}, { all: true });

test('미리보기: 이어붙이기 가로 크기·옵션 바꾸면 결과 지움 / 크기 조절 미리보기 = 실제 크기', async (page) => {
  await open(page, 'image-merge');
  await add(page, ['a-red.png', 'wide-yellow.png']);
  await seg(page, '가로로 (왼쪽→오른쪽)');
  await page.waitForFunction(() => /×60px/.test(document.querySelector('#preview').textContent));
  const pv = await page.textContent('#preview');
  ok(pv.includes('340×60'), `가로 미리보기: ${pv}`); // 100×60 + 200×50→240×60
  let r = await go(page); ok(r.saving, r.msg);
  const o = await saveOne(page);
  eq(dims(o.file), [340, 60], '가로 결과 크기');
  ok((await page.$$('#results li[data-r]')).length === 1, '결과 없음');
  await seg(page, '세로로 (위→아래)');
  ok(!(await page.$('#results li[data-r]')), '옵션 바꿨는데 결과가 남음');
  ok((await page.textContent('#msg')).includes('이전 결과'), '결과 지운 안내 없음');

  await open(page, 'image-resize');
  await add(page, ['noise.jpg']);
  await page.selectOption('#w', '640');
  await page.waitForFunction(() => /640×/.test(document.querySelector('#preview').textContent), null, { timeout: 10000 }).catch(() => {});
  const pv2 = await page.textContent('#preview');
  ok(pv2.includes('2000×1500 → 640×480'), `크기 미리보기: ${pv2}`);
  r = await go(page); ok(r.saving, r.msg);
  eq(dims((await saveOne(page)).file), [640, 480], '크기 결과');
}, { all: true });

test('썸네일·크게 보기(닫으면 초점 복귀)·같은 이름 사진은 따로', async (page) => {
  await open(page, 'image-merge');
  await add(page, ['dupA/photo.png']);
  await add(page, ['dupB/photo.png']);
  eq(await fileNames(page), ['photo.png', 'photo.png'], '같은 이름 사진이 합쳐짐');
  ok((await page.$$('#files .thumb img')).length === 2, '썸네일 없음');
  await page.click('#files li.fi >> nth=1 >> .thumb');
  await page.waitForSelector('dialog.lightbox[open] img');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement.classList.contains('thumb'), null, { timeout: 3000 }).catch(() => {}); // 사파리는 close 이벤트가 조금 늦다
  eq(await page.evaluate(() => document.activeElement.classList.contains('thumb') && [...document.querySelectorAll('#files li.fi')].indexOf(document.activeElement.closest('li'))), 1, '초점 복귀');
  const r = await go(page); ok(r.saving, r.msg);
  const o = await saveOne(page);
  eq(dims(o.file), [50, 90], '두 장 모두 들어감'); // 40×40→50×50 + 50×40
}, { all: true });

test('컷 편집: 구간 여러 개를 목록 순서대로 이어 붙임·구간 순서 바꾸기·빼기', async (page) => {
  await open(page, 'video-trim');
  ok((await page.textContent('h1')).includes('컷 편집'), '이름');
  await add(page, ['clip2s.mp4']);
  await page.waitForFunction(() => /길이/.test(document.querySelector('#files .fs').textContent));
  const seg = (i, k) => `#opts .seglist li >> nth=${i} >> ${k}`;
  await page.fill(seg(0, '.segs'), '0');
  await page.fill(seg(0, '.sege'), '0.5');
  await page.click('#opts .addseg');
  await page.fill(seg(1, '.segs'), '1.5');
  await page.fill(seg(1, '.sege'), '2');
  await page.click('#opts .addseg');
  eq(await page.inputValue(seg(2, '.segs')), '2', '새 구간 시작은 앞 구간의 끝');
  await page.fill(seg(2, '.segs'), '1');
  await page.fill(seg(2, '.sege'), '1.2');
  await page.click(seg(2, '[data-k=del]'));
  eq((await page.$$('#opts .seglist li')).length, 2, '빼기');
  ok(await page.isDisabled(seg(0, '[data-k=up]')) && await page.isDisabled(seg(1, '[data-k=down]')), '끝 버튼이 켜져 있음');
  ok(await page.isDisabled('#opts input[type=checkbox]'), '구간 2개 이상인데 빠른 자르기 선택 가능');
  await page.click(seg(1, '[data-k=up]'));
  eq([await page.inputValue(seg(0, '.segs')), await page.inputValue(seg(1, '.segs'))], ['1.5', '0'], '구간 순서 바꾸기');
  ok(/결과 길이 약 0:01/.test(await page.textContent('#opts')), `합계 안내: ${await page.textContent('#opts')}`);
  const r = await go(page, 240000); ok(r.saving, r.msg);
  ok(/구간 2개/.test(r.notes), `안내: ${r.notes}`);
  const o = await saveOne(page);
  near(dur(o.file), 1.0, 0.15, '이어 붙인 길이');
  eq(streams(o.file).sort(), ['audio', 'video'], '스트림');
  const src = fx('clip2s.mp4');
  const a = frame(o.file, 0.2), b = frame(o.file, 0.7);
  ok(fdiff(a, frame(src, 1.7)) < fdiff(a, frame(src, 0.2)), '첫 부분이 1.5~2초 구간이 아님');
  ok(fdiff(b, frame(src, 0.2)) < fdiff(b, frame(src, 1.7)), '둘째 부분이 0~0.5초 구간이 아님');
}, { timeout: 300000 });

test('컷 편집: 둘째 구간 시작이 길이를 넘으면 막음 / 오디오도 여러 구간', async (page) => {
  await open(page, 'video-trim');
  await add(page, ['clip2s.mp4']);
  await page.waitForFunction(() => /길이/.test(document.querySelector('#files .fs').textContent));
  await page.click('#opts .addseg');
  await page.fill('#opts .seglist li >> nth=1 >> .segs', '5');
  let r = await go(page); ok(!r.saving && /2번째 구간/.test(r.msg), r.msg);
  await open(page, 'audio-trim');
  await add(page, ['tone3s.mp3']);
  await page.fill('#opts .seglist li >> nth=0 >> .sege', '1');
  await page.click('#opts .addseg');
  await page.fill('#opts .seglist li >> nth=1 >> .segs', '2');
  r = await go(page, 240000); ok(r.saving, r.msg);
  near(dur((await saveOne(page)).file), 2.0, 0.15, '오디오 이어 붙인 길이');
}, { timeout: 300000 });

test('피드백2-2 컷 편집: 길이가 다른 영상 일괄 — 짧은 영상만 실패, 긴 영상은 저장 / 짧은 영상만이면 막음', async (page) => {
  await open(page, 'video-trim');
  await add(page, ['clip2s.mp4', 'clip8s.mp4']);
  await page.waitForFunction(() => [...document.querySelectorAll('#files .fs')].every((x) => /길이/.test(x.textContent)));
  await page.fill('#opts .seglist li >> nth=0 >> .segs', '0:03');
  await page.fill('#opts .seglist li >> nth=0 >> .sege', '0:06');
  await page.check('#opts input[type=checkbox]');
  let r = await go(page, 240000);
  ok(r.saving, `막힘: ${r.msg}`);
  ok(r.errs.length === 1 && /clip2s\.mp4/.test(r.errs[0]) && /시작 시간/.test(r.errs[0]), `실패 안내: ${r.errs}`);
  const o = await saveOne(page);
  ok(/clip8s/.test(o.name), `결과 이름 ${o.name}`);
  near(dur(o.file), 3.0, 0.2, '긴 영상 결과 길이');
  await page.keyboard.press('Escape').catch(() => {});
  // 여러 구간: 어느 영상의 몇 번째 구간인지
  await open(page, 'video-trim');
  await add(page, ['clip2s.mp4']);
  await page.waitForFunction(() => /길이/.test(document.querySelector('#files .fs').textContent));
  await page.fill('#opts .seglist li >> nth=0 >> .segs', '3');
  r = await go(page);
  ok(!r.saving && /clip2s\.mp4/.test(r.msg) && /시작 시간/.test(r.msg), `짧은 영상만: ${r.msg}`);
  await page.fill('#opts .seglist li >> nth=0 >> .segs', '0');
  await page.click('#opts .addseg');
  await page.fill('#opts .seglist li >> nth=1 >> .segs', '5');
  r = await go(page);
  ok(!r.saving && /clip2s\.mp4/.test(r.msg) && /2번째 구간/.test(r.msg), `여러 구간: ${r.msg}`);
}, { timeout: 300000 });

test('용량 줄이기: 목표 용량을 숫자·단위로 직접 정함 (그 크기 이하)', async (page) => {
  await open(page, 'image-compress');
  await add(page, ['noise.jpg']);
  await seg(page, '용량 지정');
  await page.fill('#tnum', '5');
  ok(await page.isDisabled('#go'), '10KB 미만인데 변환 가능');
  await page.fill('#tnum', '150');
  await page.selectOption('#tunit', 'KB');
  let r = await go(page, 120000); ok(r.saving, r.msg);
  let size = fs.statSync((await saveOne(page)).file).size;
  ok(size <= 150000 && size > 60000, `150KB 목표인데 ${size}바이트`);
  await page.click('#opts .qbtns button:text-is("1MB")');
  eq([await page.inputValue('#tnum'), await page.inputValue('#tunit')], ['1', 'MB'], '빠른 선택');
  await page.fill('#tnum', '0.4');
  r = await go(page, 120000); ok(r.saving, r.msg);
  size = fs.statSync((await saveOne(page)).file).size;
  ok(size <= 400000 && size > 150000, `0.4MB 목표인데 ${size}바이트`);
}, { all: true });

// § 3 진행 창·저장
test('저장: 추천 이름·확장자 고정·쓸 수 없는 글자 정리·빈 이름은 추천 이름·공유 버튼 없음', async (page) => {
  await open(page, 'png-to-jpg');
  await add(page, ['a-red.png']);
  let r = await go(page); ok(r.saving, r.msg);
  eq(await page.textContent('#jobTitle'), '저장할 파일 이름', '창 제목');
  eq(await page.textContent('#jobSave .ext'), '.jpg', '확장자');
  let o = await saveOne(page, 'my:bad/name?. ');
  eq(o.name, 'my_bad_name_.jpg', '정리된 이름');
  ok((await page.textContent('#msg')).includes('저장을 시작했어요'), '저장 안내');
  await page.click('#results .dl');
  o = await saveOne(page, '   ');
  eq(o.name, 'a-red.jpg', '빈 이름');
  ok(!(await page.$('text=공유')), '공유 버튼이 있음');
  ok(colorOf(pixel(o.file, 5, 5)) === 'red', '결과 파일 내용');
}, { all: true });

test('저장(여러 개): 이름 고치기·겹치는 이름 번호·ZIP 이름(.zip 고정)·ZIP/개별 저장', async (page) => {
  await open(page);
  await add(page, ['dupA/photo.png', 'dupB/photo.png', 'b-green.png']);
  await chip(page, /^JPG$/);
  const r = await go(page); ok(r.saving, r.msg);
  ok((await page.textContent('#jobSave')).includes('photo (2).jpg'), '겹침 안내 없음');
  eq(await page.textContent('#jobSave .ziprow .ext'), '.zip', 'ZIP 확장자');
  await page.fill('#jobSave .nmlist li:nth-child(3) .nmin', 'green<1>');
  const z = await saveZip(page, '묶음');
  eq(z.name, '묶음.zip', 'ZIP 이름');
  const zip = await JSZip.loadAsync(fs.readFileSync(z.file));
  eq(Object.keys(zip.files).sort(), ['green_1_.jpg', 'photo (2).jpg', 'photo.jpg'], 'ZIP 안 이름');
  const jpg = path.join(dlDir, 'zip-photo2.jpg'); fs.writeFileSync(jpg, await zip.file('photo (2).jpg').async('nodebuffer'));
  eq(colorOf(pixel(jpg, 5, 5)), 'blue', 'ZIP 안 두 번째 사진 내용');
  await page.click('#results .zip');
  const each = await saveEach(page, 3);
  eq(each.map((x) => x.name).sort(), ['green_1_.jpg', 'photo (2).jpg', 'photo.jpg'], '개별 저장 이름');
}, { all: true });

test('부분 실패: 성공한 파일은 저장, 실패는 따로 표시', async (page) => {
  await open(page);
  await add(page, ['a-red.png', 'broken.png']);
  await chip(page, /^JPG$/);
  const r = await go(page); ok(r.saving, r.msg);
  ok(/1개 완료, 1개는 실패/.test(r.msg), r.msg);
  ok((await page.textContent('#jobSave .saveerr')).includes('broken.png'), '실패 목록 없음');
  const o = await saveOne(page);
  eq(colorOf(pixel(o.file, 5, 5)), 'red', '성공 파일');
}, { all: true });

test('진행 창: 변환 중 상태·화면 끄기 경고·광고가 버튼을 가리지 않음·취소 확인·취소 후 재시도', async (page) => {
  await open(page, 'video-compress');
  await add(page, ['clip2s.mp4']);
  await page.click('#go');
  await page.waitForSelector('#job[open]');
  eq(await page.textContent('#jobTitle'), '변환 중', '제목');
  ok(/화면|앱/.test(await page.textContent('#job .jobwarn')), '경고 없음');
  const boxes = await page.evaluate(() => ['.jobad', '#jobCancel', '#jobMsg'].map((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }));
  if (boxes[0]) ok(!overlap(boxes[0], boxes[1]) && !overlap(boxes[0], boxes[2]), '광고가 버튼·상태를 가림');
  await page.keyboard.press('Escape');
  ok(await page.isVisible('#jobAsk') && (await page.$('#job[open]')), 'Esc 가 확인 없이 닫음');
  await page.click('#jobKeep');
  ok(await page.isHidden('#jobAsk'), '계속하기 안 됨');
  await page.click('#jobCancel'); await page.click('#jobStop');
  await page.waitForFunction(() => !document.querySelector('#job').open);
  ok((await page.textContent('#msg')).includes('취소했어요'), '취소 안내');
  eq(await fileNames(page), ['clip2s.mp4'], '파일 유지');
  ok(!(await page.isDisabled('#go')), '취소 뒤 버튼 꺼짐');
  const r = await go(page, 240000); ok(r.saving, r.msg);
  const o = await saveOne(page);
  ok(streams(o.file).includes('video'), '재시도 결과 영상 아님');
}, { timeout: 300000 });

// § 4 의견 보내기
// 빌드에 실제 접수 주소가 들어 있어도 테스트는 진짜 시트에 쓰지 않는다: 그 주소를 빼고(또는 가짜로 바꾸고), 구글 주소 요청은 막는다
async function setEndpoint(page, ep) {
  await page.route('https://script.google.com/**', (route) => route.abort());
  await page.route(`${BASE}**`, async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const res = await route.fetch();
    let html = (await res.text()).replace(/<meta name="fc-feedback"[^>]*>/g, '');
    if (ep) html = html.replace('</head>', `<meta name="fc-feedback" content="${ep}"></head>`);
    return route.fulfill({ response: res, body: html, headers: { ...res.headers(), 'content-type': 'text/html; charset=utf-8' } });
  });
}
async function withEndpoint(page, handler) {
  const EP = 'https://fb.example.test/exec';
  await setEndpoint(page, EP);
  const reqs = [];
  await page.route(`${EP}**`, async (route) => { reqs.push(route.request().postData()); await handler(route, reqs.length); });
  return reqs;
}
test('의견: 접수 창구 없으면 "연결 안 됨", 글 유지, 전송 없음', async (page) => {
  const sent = [];
  page.on('request', (r) => { if (!r.url().startsWith(BASE)) sent.push(r.url()); });
  await setEndpoint(page, '');
  await open(page);
  await page.click('.fbfab');
  await page.waitForSelector('dialog.fbdlg[open]');
  ok(/연결되지 않은/.test(await page.textContent('.fbstatus')), '미연결 안내 없음');
  await page.fill('#fbMsg', '테스트 내용');
  await page.click('.fbdlg button[type=submit]');
  ok(/보내지 못했어요/.test(await page.textContent('.fbstatus')), '실패 안내 없음');
  ok(!/접수됐어요/.test(await page.textContent('.fbstatus')), '거짓 접수');
  eq(await page.inputValue('#fbMsg'), '테스트 내용', '글 지워짐');
  eq(sent, [], '외부 전송');
}, { all: true });

test('의견: 성공(필드만·파일 이름 없음)·실패 후 같은 번호로 재시도·두 번 눌러도 한 번·필수/이메일 확인', async (page) => {
  let mode = 'fail';
  const reqs = await withEndpoint(page, async (route) => {
    if (mode === 'fail') return route.fulfill({ status: 500, body: 'x' });
    await new Promise((r) => setTimeout(r, 600));
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await open(page, 'png-to-jpg');
  await add(page, [{ name: 'secret-name-123.png', mimeType: 'image/png', buffer: fs.readFileSync(fx('a-red.png')) }]);
  await page.click('.fbfab');
  await page.click('.fbdlg button[type=submit]');
  ok(/내용을 적어/.test(await page.textContent('.fbstatus')) && reqs.length === 0, '빈 내용이 전송됨');
  await page.fill('#fbMsg', '=HYPERLINK("http://x","y") 결과가 이상해요');
  await page.fill('#fbEmail', 'not-an-email');
  await page.click('.fbdlg button[type=submit]');
  ok(/이메일/.test(await page.textContent('.fbstatus')) && reqs.length === 0, '틀린 이메일이 전송됨');
  await page.fill('#fbEmail', '');
  await page.click('.fbdlg button[type=submit]');
  await page.waitForFunction(() => /보내지 못했어요/.test(document.querySelector('.fbstatus').textContent));
  eq(await page.inputValue('#fbMsg'), '=HYPERLINK("http://x","y") 결과가 이상해요', '실패 후 글 유지');
  mode = 'ok';
  await page.evaluate(() => { const b = document.querySelector('.fbdlg button[type=submit]'); b.click(); b.click(); document.querySelector('.fbdlg form').requestSubmit(); });
  await page.waitForFunction(() => /접수됐어요/.test(document.querySelector('.fbstatus').textContent));
  eq(reqs.length, 2, '요청 수 (실패 1 + 성공 1)');
  const [a, b] = reqs.map((x) => JSON.parse(x));
  eq(Object.keys(b).sort(), ['email', 'id', 'message', 'tool', 'ts', 'type'], '보내는 항목');
  eq(a.id, b.id, '재시도 접수번호');
  eq(b.tool, 'png-to-jpg', '도구 ID');
  ok(!reqs.join('').includes('secret-name'), '파일 이름이 전송됨');
  eq(await page.inputValue('#fbMsg'), '', '성공 후 글 비움');
}, { all: true });

// § 5 QA
test('QA-01 자르기: 시작이 길이 이상이면 막음, 끝이 길면 길이까지, 정확 자르기 길이 확인', async (page) => {
  await open(page, 'video-trim');
  await add(page, ['clip2s.mp4']);
  await page.waitForFunction(() => /길이/.test(document.querySelector('#files .fs').textContent));
  await page.fill('#opts .segs', '5');
  let r = await go(page); ok(!r.saving && /시작 시간/.test(r.msg), `시작 초과: ${r.msg}`);
  await page.fill('#opts .segs', '0:01');
  await page.fill('#opts .sege', '10');
  await page.check('#opts input[type=checkbox]');
  r = await go(page, 240000); ok(r.saving, r.msg);
  ok(/길이|끝/.test(r.notes), `안내: ${r.notes}`);
  const o = await saveOne(page);
  near(dur(o.file), 1.0, 0.15, '정확 자르기 길이');
  ok(streams(o.file).includes('video') && streams(o.file).includes('audio'), '스트림');

  await open(page, 'audio-trim');
  await add(page, ['tone3s.mp3']);
  await page.fill('#opts .segs', '1');
  await page.fill('#opts .sege', '9');
  await page.check('#opts input[type=checkbox]');
  r = await go(page, 120000); ok(r.saving, r.msg);
  near(dur((await saveOne(page)).file), 2.0, 0.15, '오디오 자르기 길이');
}, { timeout: 300000 });

test('QA-01 엔진: 길이를 미리 몰라도 시작 초과는 엔진이 막음 (빈 파일 저장 안 함)', async (page) => {
  await open(page, 'video-trim');
  const msg = await page.evaluate(async ([base, data]) => {
    const { run } = await import(`${base}js/engine.js`);
    const { conversions } = await import(`${base}js/registry.js`);
    const f = new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'clip.mp4', { type: 'video/mp4' });
    try { const out = await run(conversions.find((c) => c.slug === 'video-trim'), { files: [f], opts: { start: '5', precise: true } }); return `완료 ${out.length}`; }
    catch (e) { return e.message; }
  }, [BASE, b64('clip2s.mp4')]);
  ok(/길이|시작/.test(msg) && !/완료/.test(msg), msg);
}, { timeout: 240000 });

test('QA-01 GIF: 시작 초과 막음, 길이는 원본 끝까지', async (page) => {
  await open(page, 'mp4-to-gif');
  await add(page, ['clip2s.mp4']);
  await page.waitForFunction(() => /길이/.test(document.querySelector('#files .fs').textContent));
  await page.fill('#opts input[aria-label="시작 시간"]', '3');
  let r = await go(page); ok(!r.saving && /시작 시간/.test(r.msg), r.msg);
  await page.fill('#opts input[aria-label="시작 시간"]', '1');
  r = await go(page, 240000); ok(r.saving, r.msg);
  const o = await saveOne(page);
  near(dur(o.file), 1.0, 0.25, 'GIF 길이');
  ok(Number(probe(o.file).streams[0].nb_frames || 2) > 1, 'GIF 장면 수');
}, { timeout: 300000 });

test('QA-02 엑셀 1904 날짜 체계도 같은 날짜', async (page) => {
  for (const f of ['date1900.xlsx', 'date1904.xlsx']) {
    await open(page, 'xlsx-to-csv');
    await add(page, [f]);
    const r = await go(page); ok(r.saving, r.msg);
    const text = fs.readFileSync((await saveOne(page)).file, 'utf8');
    ok(text.includes('2024-01-15'), `${f}: ${text}`);
  }
}, { all: true });

test('QA-03 UTF-16(LE·BE)·UTF-8 BOM·CP949 CSV를 바로 JSON·XLSX로', async (page) => {
  for (const f of ['utf16le.csv', 'utf16be.csv', 'utf8bom.csv', 'cp949.csv']) {
    await open(page, 'csv-to-json');
    await add(page, [f]);
    const r = await go(page); ok(r.saving, `${f}: ${r.msg}`);
    const j = JSON.parse(fs.readFileSync((await saveOne(page)).file, 'utf8'));
    eq(j[0], { 이름: '홍길동', 도시: '서울' }, f);
  }
  await open(page, 'csv-to-xlsx');
  await add(page, ['utf16le.csv']);
  const r = await go(page); ok(r.saving, r.msg);
  eq(sheet((await saveOne(page)).file)[1], ['홍길동', '서울'], 'XLSX');
}, { all: true });

test('QA-04 CSV 숫자 정밀도·원문 그대로·인용부호/줄바꿈 보존', async (page) => {
  await open(page, 'csv-to-json');
  await add(page, ['precise.csv']);
  let r = await go(page); ok(r.saving, r.msg);
  let j = JSON.parse(fs.readFileSync((await saveOne(page)).file, 'utf8'));
  eq(j[0], { id: 1, code: '00123', price: '0.0100', big: '12345678901234567890', ratio: 1.5, pad: ' 7' }, '숫자로 바꾸기');
  eq(j[1].big, '9007199254740993', '큰 수');
  await seg(page, '원문 그대로 유지');
  r = await go(page); ok(r.saving, r.msg);
  j = JSON.parse(fs.readFileSync((await saveOne(page)).file, 'utf8'));
  eq(j[0], { id: '1', code: '00123', price: '0.0100', big: '12345678901234567890', ratio: '1.5', pad: ' 7' }, '원문 그대로');
  await open(page, 'csv-to-json');
  await add(page, ['quoted.csv']);
  r = await go(page); ok(r.saving, r.msg);
  j = JSON.parse(fs.readFileSync((await saveOne(page)).file, 'utf8'));
  eq(j[0], { name: 'Kim, J', memo: '첫 줄\n둘째 줄' }, '인용부호');
}, { all: true });

test('QA-05 목표 용량(100KB=100,000바이트)을 실제 바이트로 지킴', async (page) => {
  await open(page, 'image-compress-100kb');
  await add(page, ['noise.jpg']);
  const r = await go(page, 120000);
  if (r.saving) { const o = await saveOne(page); ok(fs.statSync(o.file).size <= 100000, `크기 ${fs.statSync(o.file).size}`); }
  else ok(/100KB 이하로 줄이지 못했어요/.test(r.msg), r.msg);
}, { all: true });

test('QA-06 영상 압축이 오히려 크면 원본 유지', async (page) => {
  await open(page, 'video-compress');
  await add(page, ['tiny.mp4']);
  const r = await go(page, 240000); ok(r.saving, r.msg);
  ok(/원본/.test(r.notes), `안내: ${r.notes}`);
  ok(same((await saveOne(page)).file, fx('tiny.mp4')), '원본과 다름');
}, { timeout: 300000 });

test('QA-07 이미 목표 이하인 투명 PNG는 원본(투명도) 그대로', async (page) => {
  await open(page, 'image-compress-100kb');
  await add(page, ['alpha-small.png']);
  const r = await go(page); ok(r.saving, r.msg);
  const o = await saveOne(page);
  ok(o.name.endsWith('.png') && same(o.file, fx('alpha-small.png')), `${o.name} 원본과 다름`);
}, { all: true });

test('QA-08 손상 HWPX·내용 없는 DOCX는 빈 TXT를 만들지 않음 / 정상 파일은 글자', async (page) => {
  for (const f of ['brokenxml.hwpx', 'notzip.hwpx']) {
    await open(page, 'hwpx-to-txt'); await add(page, [f]);
    const r = await go(page); ok(!r.saving && r.msg, `${f}: ${r.msg}`);
  }
  await open(page, 'hwpx-to-txt'); await add(page, ['korean.hwpx']);
  let r = await go(page); ok(r.saving, r.msg);
  ok(fs.readFileSync((await saveOne(page)).file, 'utf8').includes('한글 문서 본문'), 'HWPX 글자');
  await open(page, 'docx-to-txt'); await add(page, ['blank.docx']);
  r = await go(page); ok(!r.saving && /글자/.test(r.msg), `빈 DOCX: ${r.msg}`);
  await open(page, 'docx-to-txt'); await add(page, ['korean.docx']);
  r = await go(page); ok(r.saving, r.msg);
  ok(fs.readFileSync((await saveOne(page)).file, 'utf8').includes('안녕하세요'), 'DOCX 글자');
}, { all: true });

test('QA-09 JSON 감싼 배열: 펼칠 배열·바깥 값 고르기', async (page) => {
  await open(page, 'json-to-csv');
  await add(page, ['multi.json']);
  await page.waitForSelector('.jsonopts .segb');
  ok((await page.textContent('.jsonopts')).includes('tags'), '다른 배열 안내 없음');
  let r = await go(page); ok(r.saving, r.msg);
  let rows = fs.readFileSync((await saveOne(page)).file, 'utf8').trim().split(/\r?\n/);
  eq(rows.length, 4, `users 행: ${rows}`); ok(rows[0].includes('source'), `바깥 값 열: ${rows[0]}`);
  await seg(page, 'tags (1개)');
  await seg(page, '넣지 않기');
  r = await go(page); ok(r.saving, r.msg);
  rows = fs.readFileSync((await saveOne(page)).file, 'utf8').trim().split(/\r?\n/);
  eq(rows, ['tag', 't1'], 'tags·바깥 값 빼기');
  await open(page, 'json-to-csv');
  await add(page, ['wrapped.json']);
  r = await go(page); ok(r.saving, r.msg);
  rows = fs.readFileSync((await saveOne(page)).file, 'utf8').trim().split(/\r?\n/);
  eq(rows.length, 3, `wrapped 행: ${rows}`);
}, { all: true });

test('QA-11 PDF 쪽 고르기: 키보드 선택 후 초점 유지·결과 쪽 확인 / 정리 모드 이동 후 초점', async (page) => {
  await open(page, 'pdf-delete-pages');
  await add(page, ['three.pdf']);
  await page.waitForSelector('.pcard[data-i="1"]');
  await page.focus('.pcard[data-i="1"]');
  await page.keyboard.press('Space');
  eq(await page.evaluate(() => [document.activeElement.dataset.i, document.activeElement.getAttribute('aria-checked')]), ['1', 'true'], '초점·선택');
  let r = await go(page); ok(r.saving, r.msg);
  eq(await pdfSizes((await saveOne(page)).file), ['300x400', '350x350'], '지운 결과');

  await open(page, 'pdf-organize');
  await add(page, ['three.pdf']);
  await page.waitForSelector('.pcard[data-i="0"] [data-k=next]');
  await page.focus('.pcard[data-i="0"] [data-k=next]');
  await page.keyboard.press('Enter');
  eq(await page.evaluate(() => [document.activeElement.dataset.k, document.activeElement.closest('.pcard').dataset.i, document.activeElement.closest('.pcard').dataset.src]), ['next', '1', '0'], '이동 후 초점');
  await page.focus('.pcard[data-i="0"] [data-k=rot]');
  await page.keyboard.press('Enter');
  r = await go(page); ok(r.saving, r.msg);
  eq(await pdfSizes((await saveOne(page)).file), ['400x300@90', '300x400', '350x350'], '정리 결과');
}, { all: true });

// 기존 장점 회귀
test('회귀: 무음 영상 소리 추출은 실패 안내 / 소리 없애기 결과엔 오디오 없음', async (page) => {
  await open(page, 'mp4-to-mp3'); await add(page, ['silent2s.mp4']);
  let r = await go(page, 240000); ok(!r.saving && /소리/.test(r.msg), r.msg);
  await open(page, 'video-mute'); await add(page, ['clip2s.mp4']);
  r = await go(page, 240000); ok(r.saving, r.msg);
  eq(streams((await saveOne(page)).file), ['video'], '스트림');
}, { timeout: 300000 });

test('회귀: 여러 시트 엑셀은 시트마다 CSV / 움직이는 GIF 안내 / EXIF 방향 유지 / 모든 쪽 삭제 막음 / 긴 글 PDF 여러 쪽', async (page) => {
  await open(page, 'xlsx-to-csv'); await add(page, ['sheets.xlsx']);
  let r = await go(page); ok(r.saving, r.msg);
  ok((await page.$$('#jobSave .nmlist li')).length === 2, '시트 수');
  await open(page, 'gif-to-jpg'); await add(page, ['anim.gif']);
  await page.waitForFunction(() => /움직이는 GIF/.test(document.querySelector('#msg').textContent));
  await open(page, 'exif-remove'); await add(page, ['rotated.jpg']);
  r = await go(page); ok(r.saving, r.msg);
  eq(dims((await saveOne(page)).file), [20, 40], 'EXIF 방향');
  await open(page, 'pdf-delete-pages'); await add(page, ['three.pdf']);
  await page.waitForSelector('.pbar button:text-is("전체 선택")');
  await page.click('.pbar button:text-is("전체 선택")');
  ok(await page.isDisabled('#go') && /모든 쪽/.test(await page.textContent('#msg')), '모든 쪽 삭제가 가능');
  await open(page, 'text-to-pdf');
  await page.fill('#textbox', Array.from({ length: 200 }, (_, i) => `${i + 1}번째 줄입니다.`).join('\n'));
  r = await go(page); ok(r.saving, r.msg);
  ok((await pdfSizes((await saveOne(page)).file)).length >= 3, '여러 쪽 아님');
}, { all: true });

// 흑백·회전 (사진 회전·좌우 반전은 갤러리 기본 기능이라 넣지 않음)
test('흑백: 색이 회색이 되고 PNG는 PNG로 저장됨 / 사진 회전·반전 도구는 없음', async (page) => {
  await open(page, 'image-grayscale'); await add(page, ['wide-yellow.png']);
  const r = await go(page); ok(r.saving, r.msg);
  const o = await saveOne(page);
  ok(/\.png$/.test(o.name), `저장 이름 확장자: ${o.name}`);
  const [R, G, B] = pixel(o.file, 20, 20);
  ok(Math.max(R, G, B) - Math.min(R, G, B) <= 3 && R > 150, `회색이 아님: ${[R, G, B]}`);
  eq(dims(o.file), [200, 50], '크기 그대로');
  const res = await page.goto(BASE + 'image-rotate-right/'); ok(res.status() === 404, '사진 회전 페이지가 남아 있음');
}, { timeout: 120000 });

test('PDF 회전: 쪽마다 +90도·왼쪽(270)·180도, 업로드 추천에 3개 모두 보임', async (page) => {
  await open(page, 'pdf-rotate-right'); await add(page, ['three.pdf']);
  let r = await go(page); ok(r.saving, r.msg);
  eq(await pdfSizes((await saveOne(page)).file), ['300x400@90', '400x300@90', '350x350@90'], '오른쪽 90도');
  await open(page, 'pdf-rotate-left'); await add(page, ['three.pdf']);
  r = await go(page); ok(r.saving, r.msg);
  eq((await pdfSizes((await saveOne(page)).file))[0], '300x400@270', '왼쪽 90도');
  await open(page, 'pdf-rotate-180'); await add(page, ['three.pdf']);
  r = await go(page); ok(r.saving, r.msg);
  eq((await pdfSizes((await saveOne(page)).file))[0], '300x400@180', '180도');
  await open(page); await add(page, ['three.pdf']);
  const chips = await page.$$eval('#targets .chip', (xs) => xs.map((x) => x.textContent));
  ok(['오른쪽 회전', '왼쪽 회전', '180도 회전'].every((t) => chips.includes(t)), `추천 칩: ${chips}`);
}, { all: true, timeout: 120000 });

test('영상 회전: 오른쪽·왼쪽으로 돌리면 가로세로가 바뀜 / 추천에 2개 모두 보임', async (page) => {
  const [w, h] = dims(fx('clip2s.mp4'));
  await open(page, 'video-rotate-right'); await add(page, ['clip2s.mp4']);
  let r = await go(page, 240000); ok(r.saving, r.msg);
  eq(dims((await saveOne(page)).file), [h, w], '오른쪽 회전 크기');
  await open(page, 'video-rotate-left'); await add(page, ['clip2s.mp4']);
  r = await go(page, 240000); ok(r.saving, r.msg);
  eq(dims((await saveOne(page)).file), [h, w], '왼쪽 회전 크기');
  await open(page); await add(page, ['clip2s.mp4']);
  const chips = await page.$$eval('#targets .chip', (xs) => xs.map((x) => x.textContent));
  ok(['오른쪽 회전', '왼쪽 회전'].every((t) => chips.includes(t)), `추천 칩: ${chips}`);
}, { timeout: 300000 });

test('UI-10 컷 편집: 끝이 시작보다 앞이거나 글자가 들어가면 빨간 안내', async (page) => {
  await open(page, 'video-trim'); await add(page, ['clip2s.mp4']);
  await page.fill('#opts .segs', '1:00'); await page.fill('#opts .sege', '0:30');
  await page.waitForFunction(() => document.querySelector('#opts .ohint.err')?.textContent.includes('끝이 시작보다'));
  await page.fill('#opts .sege', 'abc');
  await page.waitForFunction(() => document.querySelector('#opts .ohint.err')?.textContent.includes('숫자'));
  await page.fill('#opts .segs', '0'); await page.fill('#opts .sege', '1');
  await page.waitForFunction(() => !document.querySelector('#opts .ohint.err'));
}, { timeout: 120000 });

test('UI-11·UI-06·UI-01: 워터마크 이미지 빼기 / 같은 옵션을 다시 눌러도 결과 유지 / 끝난 뒤 지원 안 하는 파일은 목록을 안 지움', async (page) => {
  await open(page, 'pdf-watermark'); await add(page, ['one.pdf']);
  await page.setInputFiles('#opts input[type=file]', fx('a-red.png'));
  await page.waitForSelector('#opts button.xtxt:not([hidden])');
  ok(await page.isDisabled('#opts input.tin'), '이미지를 넣으면 글자 칸이 꺼져야 함');
  await page.click('#opts button.xtxt');
  ok(!(await page.isDisabled('#opts input.tin')), '이미지를 빼면 글자 칸이 켜져야 함');
  let r = await go(page); ok(r.saving, r.msg);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#job').open);
  const before = await page.$$eval('#results li', (xs) => xs.length);
  await page.click('#opts .seg:first-of-type .segb.on'); // 이미 선택된 옵션을 다시 누름
  eq(await page.$$eval('#results li', (xs) => xs.length), before, '같은 값을 눌렀는데 결과가 지워짐');
  await add(page, ['a-red.png']); // 이 도구가 받지 않는 파일
  eq(await fileNames(page), ['one.pdf'], '지원 안 하는 파일 때문에 목록이 지워짐');
}, { timeout: 120000 });

test('형식 고르기 팝업: 열려 있는 동안 뒤 화면이 스크롤되지 않고, 닫으면 위치 그대로 (PC·모바일 시트)', async (page) => {
  for (const vp of [{ width: 1280, height: 700 }, { width: 360, height: 640 }]) {
    await page.setViewportSize(vp);
    await open(page);
    await page.evaluate(() => window.scrollTo(0, 150));
    await page.click('#ppFrom'); // 버튼이 보이도록 화면이 자동으로 움직일 수 있으니, 팝업이 열린 뒤 위치를 기준으로 한다
    await page.waitForSelector('dialog[open] .fmtopt');
    const y0 = await page.evaluate(() => scrollY);
    ok(y0 > 0, `${vp.width}px: 스크롤할 수 있는 길이가 없음`);
    await page.mouse.move(vp.width / 2, vp.height / 2);
    await page.mouse.wheel(0, 600); await page.mouse.wheel(0, 600);
    await page.waitForTimeout(300);
    eq(await page.evaluate(() => scrollY), y0, `${vp.width}px: 팝업 위에서 휠을 돌렸는데 뒤 화면이 움직임`);
    ok(await page.evaluate(() => getComputedStyle(document.documentElement).overflow === 'hidden'), `${vp.width}px: 뒤 화면 스크롤이 잠기지 않음`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    eq(await page.evaluate(() => scrollY), y0, `${vp.width}px: 닫은 뒤 스크롤 위치`);
  }
}, { all: true });

// 360px
test('360px: 가로 넘침 없음·파일 선택이 첫 화면·의견 버튼이 핵심 버튼을 가리지 않음·형식 목록은 아래 시트', async (page) => {
  await open(page);
  const r = await page.evaluate(() => {
    const rect = (s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, pick: rect('#dropzone .pick'), fab: rect('.fbfab'), h: innerHeight,
      adTop: [...document.querySelectorAll('.adslot')].map((a) => a.getBoundingClientRect()).filter((x) => x.height).reduce((m, x) => (m === null || x.top < m ? x.top : m), null) };
  });
  ok(r.sw <= r.cw, `넘침 ${r.sw}>${r.cw}`);
  ok(r.pick.bottom <= r.h, `파일 선택 버튼이 첫 화면 밖 (${r.pick.bottom}>${r.h})`);
  ok(r.adTop === null || r.adTop > r.pick.bottom, `광고(${r.adTop})가 파일 선택(${r.pick.bottom})보다 위`);
  ok(!overlap(r.pick, r.fab), '의견 버튼이 파일 선택을 가림');
  await add(page, ['a-red.png', 'b-green.png']);
  await page.locator('#go').scrollIntoViewIfNeeded();
  const g = await page.evaluate(() => [document.querySelector('#go'), document.querySelector('.fbfab'), ...document.querySelectorAll('#files button:not([hidden])')].map((e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }));
  ok(!g.slice(2).some((b) => overlap(b, g[1])) && !overlap(g[0], g[1]), '의견 버튼이 목록·변환 버튼을 가림');
  ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), '파일 올린 뒤 넘침');
  await page.click('#ppFrom');
  const d = await page.evaluate(() => { const r = document.querySelector('dialog.fmtdlg').getBoundingClientRect(); return { w: r.width, bottom: r.bottom, h: innerHeight }; });
  ok(d.w >= 355 && Math.abs(d.bottom - d.h) < 2, `아래 시트 아님 ${JSON.stringify(d)}`);
  await page.keyboard.press('Escape');
  for (const slug of ['image-merge', 'pdf-organize', 'csv-to-json', 'video-trim']) {
    await open(page, slug);
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${slug} 넘침`);
  }
}, { all: true, vp: { width: 360, height: 740 } });

// ───────── 실행
const LAUNCH = {
  chrome: () => chromium.launch({ channel: 'chrome' }),
  firefox: () => firefox.launch(),
  webkit: () => webkit.launch(),
};

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (!fs.existsSync(path.join(FIX, 'clip2s.mp4')) || process.argv.includes('--fixtures')) await makeFixtures();
  const { srv, url } = await startServer(path.join(HERE, '..', 'dist'));
  BASE = url;
  const summary = {};
  for (const b of BROWSERS) {
    const browser = await LAUNCH[b]();
    const version = browser.version();
    const results = [];
    for (const t of T) {
      if (ONLY && !t.name.includes(ONLY)) continue;
      if (b !== 'chrome' && !t.all) { results.push({ name: t.name, status: 'skip', why: '크롬 전용 항목' }); continue; }
      dlDir = path.join(OUT, 'downloads', b); fs.mkdirSync(dlDir, { recursive: true });
      const ctx = await browser.newContext({ acceptDownloads: true, viewport: t.vp || { width: 1280, height: 860 }, hasTouch: false });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));
      const t0 = Date.now();
      let status = 'pass', why = '';
      try {
        await Promise.race([t.fn(page, ctx), new Promise((_, rej) => setTimeout(() => rej(new Error(`시간 초과 ${t.timeout / 1000}s`)), t.timeout))]);
        if (pageErrors.length) throw new Error(`페이지 오류: ${pageErrors.join(' | ')}`);
      } catch (e) {
        status = 'fail'; why = String(e.message || e).split('\n')[0].slice(0, 400);
        await page.screenshot({ path: path.join(OUT, `fail-${b}-${T.indexOf(t)}.png`) }).catch(() => {});
      }
      results.push({ name: t.name, status, why, ms: Date.now() - t0 });
      console.log(`[${b}] ${status === 'pass' ? '통과' : '실패'} ${t.name}${why ? `\n      → ${why}` : ''} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      await ctx.close();
    }
    await browser.close();
    summary[b] = { version, results };
    fs.writeFileSync(path.join(OUT, `results-${b}.json`), JSON.stringify(summary[b], null, 2));
  }
  srv.close();
  const md = Object.entries(summary).map(([b, { version, results }]) => {
    const n = (s) => results.filter((r) => r.status === s).length;
    return `## ${b} ${version} — 통과 ${n('pass')} · 실패 ${n('fail')} · 건너뜀 ${n('skip')}\n\n` +
      results.map((r) => `- ${r.status === 'pass' ? '✅' : r.status === 'fail' ? '❌' : '⏭'} ${r.name}${r.why ? ` — ${r.why}` : ''}`).join('\n');
  }).join('\n\n');
  fs.writeFileSync(path.join(OUT, 'report.md'), `# 자동 테스트 결과 (${new Date().toISOString()})\n\n${md}\n`);
  const failed = Object.values(summary).some((s) => s.results.some((r) => r.status === 'fail'));
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
