// feedback/apps-script.gs 를 가짜 구글 시트로 실행해 보는 테스트. 사용: node tests/apps-script.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(HERE, '..', 'feedback', 'apps-script.gs'), 'utf8');

function makeEnv() {
  const rows = [];
  const formats = {};
  const sheet = {
    getLastRow: () => rows.length,
    appendRow: (r) => rows.push(r),
    setFrozenRows: () => {},
    getRange: (r, c, nr = 1, nc = 1) => ({
      setNumberFormat: (f) => { for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) formats[`${r + i},${c + j}`] = f; },
      setValues: (vals) => { vals.forEach((v, i) => { rows[r - 1 + i] = v; }); },
      getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => rows[r - 1 + i]?.[c - 1 + j])),
    }),
  };
  const cache = new Map();
  const ctx = {
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => sheet, insertSheet: () => sheet }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    CacheService: { getScriptCache: () => ({ get: (k) => cache.get(k) ?? null, put: (k, v) => cache.set(k, v) }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (s) => ({ text: s, setMimeType() { return this; } }) },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  const post = (obj) => JSON.parse(ctx.doPost({ postData: { contents: typeof obj === 'string' ? obj : JSON.stringify(obj) } }).text);
  return { rows, formats, post, cache, ctx };
}

const base = { id: '3f1c2a9e-1111-4a2b-9c3d-abcdef012345', type: 'bug', message: '결과가 이상해요', email: 'a@b.co', tool: 'png-to-jpg', ts: '2026-12-05T00:00:00Z' };
const tests = {
  '정상 접수: 머리줄 + 한 줄, 열 순서': () => {
    const e = makeEnv();
    assert.deepEqual(e.post(base), { ok: true });
    assert.equal(e.rows.length, 2);
    assert.deepEqual([...e.rows[0]], ['접수 시각', '유형', '내용', '이메일', '도구 ID', '접수번호']);
    assert.deepEqual([...e.rows[1].slice(1)], ['버그 신고', '결과가 이상해요', 'a@b.co', 'png-to-jpg', base.id]);
    assert.equal(e.formats['2,3'], '@');
  },
  '수식처럼 보이는 글은 글자로': () => {
    const e = makeEnv();
    for (const [i, m] of ['=HYPERLINK("x")', '+1', '-2', '@SUM(A1)'].entries()) e.post({ ...base, id: `${base.id.slice(0, -1)}${i}`, message: m });
    assert.deepEqual(e.rows.slice(1).map((r) => r[2]), ["'=HYPERLINK(\"x\")", "'+1", "'-2", "'@SUM(A1)"]);
  },
  '같은 접수번호는 한 번만 (캐시가 비어도 시트로 확인)': () => {
    const e = makeEnv();
    e.post(base);
    assert.deepEqual(e.post(base), { ok: true, note: 'duplicate' });
    e.cache.clear();
    assert.deepEqual(e.post(base), { ok: true, note: 'duplicate' });
    assert.equal(e.rows.length, 2);
  },
  '빈 내용·잘못된 유형·잘못된 번호·깨진 JSON은 거절': () => {
    const e = makeEnv();
    assert.equal(e.post({ ...base, message: '   ' }).ok, false);
    assert.equal(e.post({ ...base, type: 'x' }).ok, false);
    assert.equal(e.post({ ...base, id: '<script>' }).ok, false);
    assert.equal(e.post('{oops').ok, false);
    assert.equal(e.rows.length, 0);
  },
  '틀린 이메일·이상한 도구 ID는 비우고 내용은 받음, 2000자 제한': () => {
    const e = makeEnv();
    assert.equal(e.post({ ...base, email: 'nope', tool: '../x y', message: 'x'.repeat(5000) }).ok, true);
    assert.equal(e.rows[1][3], '');
    assert.equal(e.rows[1][4], '');
    assert.equal(e.rows[1][2].length, 2000);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`통과 ${name}`); } catch (err) { failed++; console.log(`실패 ${name}\n  → ${err.message}`); }
}
process.exit(failed ? 1 : 0);
