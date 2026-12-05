// 테스트에 쓸 샘플 파일을 만든다 (tests/.out/fixtures). ffmpeg·python 이 PATH 에 있어야 한다.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const XLSX = require('xlsx');
const JSZip = require('jszip');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIX = path.join(HERE, '.out', 'fixtures');

const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
const p = (...xs) => path.join(FIX, ...xs);
const w = (name, data) => { fs.mkdirSync(path.dirname(p(name)), { recursive: true }); fs.writeFileSync(p(name), data); };

async function docx(name, bodyXml) {
  const z = new JSZip();
  z.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  z.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  z.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`);
  w(name, await z.generateAsync({ type: 'nodebuffer' }));
}
async function hwpx(name, sectionXml) {
  const z = new JSZip();
  z.file('mimetype', 'application/hwp+zip');
  z.file('Contents/section0.xml', sectionXml);
  w(name, await z.generateAsync({ type: 'nodebuffer' }));
}

export async function makeFixtures() {
  fs.rmSync(FIX, { recursive: true, force: true });
  fs.mkdirSync(FIX, { recursive: true });

  // ── 영상·오디오 (정확한 길이)
  ff('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', p('clip2s.mp4'));
  ff('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', p('silent2s.mp4'));
  // 길이가 다른 영상 일괄 컷 편집 확인용 (8초)
  ff('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=44100',
    '-t', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', p('clip8s.mp4'));
  ff('-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '3', '-c:a', 'libmp3lame', '-b:a', '128k', p('tone3s.mp3'));
  // 이미 아주 작은 영상: 다시 압축하면 커진다 → 원본 유지 확인용
  // (CRF 45 로 거칠게 만든 영상: 사이트 설정(CRF 30)으로 다시 만들면 약 2배로 커진다)
  ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25', '-t', '2', '-c:v', 'libx264', '-crf', '45', '-preset', 'veryslow', '-pix_fmt', 'yuv420p', '-an', p('tiny.mp4'));

  // ── 이미지
  ff('-f', 'lavfi', '-i', 'nullsrc=s=2000x1500,geq=random(1)*255:128+random(2)*60:128', '-frames:v', '1', '-q:v', '2', p('noise.jpg'));
  ff('-f', 'lavfi', '-i', 'color=c=red@0.4:s=8x8,format=rgba', '-frames:v', '1', p('alpha-small.png'));
  for (const [c, n] of [['red', 'a-red'], ['lime', 'b-green'], ['blue', 'c-blue']]) ff('-f', 'lavfi', '-i', `color=c=${c}:s=100x60`, '-frames:v', '1', p(`${n}.png`));
  ff('-f', 'lavfi', '-i', 'color=c=yellow:s=200x50', '-frames:v', '1', p('wide-yellow.png'));
  // 같은 이름의 다른 사진 두 장
  fs.mkdirSync(p('dupA'), { recursive: true }); fs.mkdirSync(p('dupB'), { recursive: true });
  ff('-f', 'lavfi', '-i', 'color=c=red:s=40x40', '-frames:v', '1', p('dupA', 'photo.png'));
  ff('-f', 'lavfi', '-i', 'color=c=blue:s=50x40', '-frames:v', '1', p('dupB', 'photo.png'));
  ff('-f', 'lavfi', '-i', 'testsrc=size=80x60:rate=5', '-t', '1', p('anim.gif'));
  w('broken.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 7)]));
  // EXIF 방향 6(시계 방향 90도) 이 붙은 40×20 JPG → 바로 세우면 20×40
  ff('-f', 'lavfi', '-i', 'color=c=green:s=40x20', '-frames:v', '1', '-q:v', '3', p('plain.jpg'));
  {
    const jpg = fs.readFileSync(p('plain.jpg'));
    const tiff = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0]);
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
    w('rotated.jpg', Buffer.concat([jpg.subarray(0, 2), app1, jpg.subarray(2)]));
    fs.rmSync(p('plain.jpg'));
  }

  // ── 엑셀: 1900 / 1904 날짜 체계 (같은 날짜 2024-01-15 가 나와야 함)
  for (const [name, d1904, serial] of [['date1900.xlsx', false, 45306], ['date1904.xlsx', true, 45306 - 1462]]) {
    const ws = { A1: { t: 's', v: '날짜' }, A2: { t: 'n', v: serial, z: 'yyyy-mm-dd' }, '!ref': 'A1:A2' };
    const wb = { SheetNames: ['Sheet1'], Sheets: { Sheet1: ws }, Workbook: { WBProps: { date1904: d1904 } } };
    w(name, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  }

  {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['a'], [1]]), '첫시트');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['b'], [2]]), '둘째');
    w('sheets.xlsx', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  }

  // ── CSV 인코딩
  const csv = '이름,도시\r\n홍길동,서울\r\n김철수,부산\r\n';
  const le = Buffer.from(csv, 'utf16le');
  const be = Buffer.from(le); for (let i = 0; i + 1 < be.length; i += 2) [be[i], be[i + 1]] = [be[i + 1], be[i]];
  w('utf16le.csv', Buffer.concat([Buffer.from([0xff, 0xfe]), le]));
  w('utf16be.csv', Buffer.concat([Buffer.from([0xfe, 0xff]), be]));
  w('utf8bom.csv', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv)]));
  w('cp949.csv', execFileSync('python', ['-I', '-c', 'import sys;sys.stdout.buffer.write(sys.argv[1].encode("cp949"))', csv]));
  // 숫자 정밀도
  w('precise.csv', 'id,code,price,big,ratio,pad\n1,00123,0.0100,12345678901234567890,1.5, 7\n2,042,10,9007199254740993,-0.25,8\n');
  w('quoted.csv', 'name,memo\n"Kim, J","첫 줄\n둘째 줄"\nLee,plain\n');
  // JSON
  w('wrapped.json', JSON.stringify({ total: 2, page: 1, items: [{ a: 1, b: 'x' }, { a: 2, b: 'y' }] }));
  w('multi.json', JSON.stringify({ source: 'api', users: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }, { id: 3, name: 'C' }], tags: [{ tag: 't1' }] }));
  w('empty.txt', '');

  // ── 문서
  await docx('korean.docx', '<w:p><w:r><w:t>안녕하세요 문서입니다</w:t></w:r></w:p>');
  await docx('blank.docx', '<w:p></w:p><w:p><w:r><w:t xml:space="preserve">   </w:t></w:r></w:p>');
  await hwpx('korean.hwpx', '<?xml version="1.0" encoding="UTF-8"?><hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph"><hp:p><hp:run><hp:t>한글 문서 본문</hp:t></hp:run></hp:p></hs:sec>');
  await hwpx('brokenxml.hwpx', '<?xml version="1.0"?><hs:sec xmlns:hs="x"><hp:p><unclosed></hs:sec>');
  w('notzip.hwpx', Buffer.from('HWP Document File V5.00 - this is not a zip'));

  // ── PDF 3쪽 (쪽마다 다른 크기로 순서 확인)
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  [[300, 400], [400, 300], [350, 350]].forEach(([W, H], i) => {
    const pg = pdf.addPage([W, H]);
    pg.drawText(`Page ${i + 1}`, { x: 30, y: H - 60, size: 28, font, color: rgb(0, 0, 0) });
  });
  w('three.pdf', await pdf.save());
  const one = await PDFDocument.create();
  one.addPage([500, 200]).drawText('Solo', { x: 20, y: 100, size: 20, font: await one.embedFont(StandardFonts.Helvetica) });
  w('one.pdf', await one.save());
  return FIX;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  makeFixtures().then((d) => console.log('fixtures in', d, fs.readdirSync(d).join(', ')));
}
