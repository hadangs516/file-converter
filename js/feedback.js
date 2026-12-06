// 버그 신고·기능 제안 (오른쪽 아래 편지 아이콘)
// 보내는 것: 유형, 내용, (적었다면) 이메일, 보낸 시각, 지금 보고 있는 도구 ID. 변환한 파일·파일 이름·파일 내용은 절대 보내지 않는다.
// 접수 주소는 site.config.json 의 feedbackEndpoint (Google Apps Script 웹 앱 등). 비어 있으면 "아직 연결 안 됨"으로 안내하고 접수됐다고 하지 않는다.
const endpoint = document.querySelector('meta[name="fc-feedback"]')?.content?.trim() || '';
const tool = document.body.dataset.slug || 'page';
const MAX = 2000;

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
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

const fab = el('button', { type: 'button', class: 'fbfab', 'aria-haspopup': 'dialog', 'aria-label': '의견 보내기 (버그 신고·기능 제안)', title: '버그 신고·기능 제안' },
  el('span', { 'aria-hidden': 'true' }, '✉'));
const dlg = el('dialog', { class: 'fbdlg', 'aria-labelledby': 'fbTitle' });
const typeBug = el('input', { type: 'radio', name: 'fbtype', value: 'bug', checked: true });
const typeIdea = el('input', { type: 'radio', name: 'fbtype', value: 'idea' });
const msg = el('textarea', { id: 'fbMsg', name: 'message', required: true, maxlength: String(MAX), rows: '5', placeholder: '어떤 도구에서 무엇을 했을 때 어떻게 됐는지 적어 주세요.' });
const email = el('input', { id: 'fbEmail', name: 'email', type: 'email', autocomplete: 'email', inputmode: 'email', maxlength: '200', placeholder: '선택 사항' });
const trap = el('input', { type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off', class: 'fbtrap', 'aria-hidden': 'true' }); // 자동 등록 봇 거르기
const count = el('span', { class: 'fbcount', 'aria-live': 'off' }, `0 / ${MAX}`);
const status = el('p', { class: 'fbstatus', role: 'status', 'aria-live': 'polite' });
const send = el('button', { type: 'submit', class: 'mb1' }, '보내기');
const closeBtn = el('button', { type: 'button', class: 'mb2', onclick: () => dlg.close() }, '닫기');
const form = el('form', { class: 'fbform', novalidate: true },
  el('div', { class: 'fbhead' }, el('h2', { id: 'fbTitle' }, '의견 보내기'), el('button', { type: 'button', class: 'lbclose', 'aria-label': '닫기', onclick: () => dlg.close() }, '×')),
  el('fieldset', { class: 'fbtypes' }, el('legend', {}, '종류'),
    el('label', {}, typeBug, ' 버그 신고'), el('label', {}, typeIdea, ' 기능 제안')),
  el('label', { for: 'fbMsg', class: 'fblbl' }, '내용 ', el('span', { class: 'req' }, '(필수)')), msg, count,
  el('label', { for: 'fbEmail', class: 'fblbl' }, '답변 받을 이메일 ', el('span', { class: 'opt' }, '(선택)')), email,
  el('p', { class: 'ohint' }, '이메일은 답변을 드릴 때만 써요. 변환한 파일·파일 이름·파일 내용은 보내지 않고, 적어 주신 내용과 지금 보고 있는 도구 이름만 전송돼요.'),
  trap, status, el('div', { class: 'mbtns' }, closeBtn, send));
dlg.append(form);
document.body.append(fab, dlg);
document.body.classList.add('has-fab');

let pendingId = null; // 실패 뒤 다시 보낼 때 같은 번호를 써서 두 번 접수되지 않게
let sending = false;
const setStatus = (t, kind = '') => { status.textContent = t; status.className = `fbstatus ${kind}`; };
msg.addEventListener('input', () => { count.textContent = `${msg.value.length} / ${MAX}`; pendingId = null; });
email.addEventListener('input', () => { pendingId = null; });
fab.addEventListener('click', () => {
  setStatus(endpoint ? '' : '지금은 접수 창구가 아직 연결되지 않은 초안이에요. 내용을 써 볼 수는 있지만 전송되지 않아요.', endpoint ? '' : 'warn');
  dlg.showModal();
  msg.focus();
});
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
dlg.addEventListener('close', () => fab.focus());

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (sending) return; // 두 번 눌러도 한 번만
  const text = msg.value.trim();
  if (!text) { setStatus('내용을 적어 주세요.', 'err'); msg.focus(); return; }
  if (email.value.trim() && !email.checkValidity()) { setStatus('이메일 주소 형식을 확인해 주세요. 비워 둬도 돼요.', 'err'); email.focus(); return; }
  if (trap.value) { setStatus('보냈어요. 고마워요!', 'ok'); return; }
  if (!endpoint) { setStatus('아직 접수 창구가 연결되지 않아서 보내지 못했어요. 적은 내용은 그대로 남아 있어요.', 'err'); return; }
  pendingId ||= uid();
  const payload = { id: pendingId, type: typeIdea.checked ? 'idea' : 'bug', message: text, email: email.value.trim(), tool, ts: new Date().toISOString() };
  sending = true; send.disabled = true; send.textContent = '보내는 중…'; setStatus('보내는 중이에요…');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    // text/plain 으로 보내면 Apps Script 웹 앱이 사전 요청(CORS preflight) 없이 받는다
    const r = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload), signal: ctl.signal, redirect: 'follow' });
    let ok = r.ok;
    try { const j = await r.json(); ok = ok && j?.ok === true; } catch { ok = false; }
    if (!ok) throw new Error('rejected');
    pendingId = null;
    form.reset(); count.textContent = `0 / ${MAX}`;
    setStatus('접수됐어요. 고마워요! 이메일을 남기셨다면 답변을 드릴게요.', 'ok');
  } catch {
    setStatus('보내지 못했어요. 적은 내용은 그대로 있으니 잠시 뒤 다시 "보내기"를 눌러 주세요.', 'err');
  } finally {
    clearTimeout(timer);
    sending = false; send.disabled = false; send.textContent = '보내기';
  }
});
