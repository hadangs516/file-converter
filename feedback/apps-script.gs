/**
 * 모두의 파일 변환기 — 의견(버그 신고·기능 제안) 접수용 Google Apps Script
 *
 * 이 파일은 공개 저장소에 있어도 괜찮아요. 비밀번호·키가 들어 있지 않아요.
 * 시트에 붙여 넣고 "웹 앱"으로 배포하는 방법은 같은 폴더의 `설정 방법.md` 를 보세요.
 *
 * 받는 것: {id, type, message, email, tool, ts}  (사이트의 src/feedback.js 가 text/plain 으로 보냄)
 * 기록하는 열: 접수 시각 | 유형 | 내용 | 이메일 | 도구 ID | 접수번호
 * 돌려주는 것: {"ok": true} 또는 {"ok": false, "error": "..."}
 */

var SHEET_NAME = '의견';
var HEADER = ['접수 시각', '유형', '내용', '이메일', '도구 ID', '접수번호'];
var TYPES = { bug: '버그 신고', idea: '기능 제안' };
var MAX_MESSAGE = 2000;

function doPost(e) {
  try {
    var body = (e && e.postData && e.postData.contents) || '';
    if (body.length > 20000) return reply_(false, 'too_large');
    var d = JSON.parse(body);

    var id = clean_(d.id, 80);
    var type = TYPES[d.type];
    var message = clean_(d.message, MAX_MESSAGE);
    var email = clean_(d.email, 200);
    var tool = clean_(d.tool, 80);
    if (!id || !/^[A-Za-z0-9-]{8,80}$/.test(id)) return reply_(false, 'bad_id');
    if (!type) return reply_(false, 'bad_type');
    if (!message) return reply_(false, 'empty');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) email = ''; // 형식이 틀리면 버리고 내용은 받는다
    if (tool && !/^[A-Za-z0-9._-]+$/.test(tool)) tool = '';

    // 같은 접수번호가 두 번 오면(사용자가 다시 누름·네트워크 재시도) 한 번만 적는다
    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      var cache = CacheService.getScriptCache();
      if (cache.get('fb:' + id)) return reply_(true, 'duplicate');
      var sheet = sheet_();
      if (seenInSheet_(sheet, id)) { cache.put('fb:' + id, '1', 21600); return reply_(true, 'duplicate'); }
      var row = [new Date(), type, message, email, tool, id].map(plain_);
      var r = sheet.getLastRow() + 1;
      var range = sheet.getRange(r, 1, 1, row.length);
      range.setNumberFormat('@'); // 모든 칸을 글자로: =, +, -, @ 로 시작해도 수식으로 실행되지 않게
      sheet.getRange(r, 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
      range.setValues([row]);
      cache.put('fb:' + id, '1', 21600);
    } finally {
      lock.releaseLock();
    }
    return reply_(true);
  } catch (err) {
    return reply_(false, 'server');
  }
}

// 주소를 브라우저로 열었을 때 살아 있는지만 알려 준다 (기록은 하지 않음)
function doGet() {
  return reply_(true, 'alive');
}

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADER);
    sh.setFrozenRows(1);
  }
  return sh;
}

function seenInSheet_(sheet, id) {
  var last = sheet.getLastRow();
  if (last < 2) return false;
  var from = Math.max(2, last - 199); // 최근 200건만 확인
  var ids = sheet.getRange(from, 6, last - from + 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return true;
  return false;
}

function clean_(v, max) {
  if (v == null) return '';
  return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// 수식처럼 보이는 글은 앞에 ' 를 붙여 글자로 남긴다 (시트 수식 주입 방지)
function plain_(v) {
  if (typeof v !== 'string') return v;
  return /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

function reply_(ok, note) {
  var out = { ok: ok };
  if (note) out[ok ? 'note' : 'error'] = note;
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
