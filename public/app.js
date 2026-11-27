// 접수 화면: 처방 등록, 작업목록 조회, 상세 조회, 단계(메모) 기록, 사진 등록
const $ = (sel) => document.querySelector(sel);
const STAGES = [
  { key: 'received', label: '접수' },
  { key: 'prepared', label: '조제 준비' },
  { key: 'decocting', label: '탕전 중' },
  { key: 'decocted', label: '탕전 완료' },
  { key: 'shipped', label: '포장·출고' },
];
const STATUS_LABEL = { waiting: '대기', in_progress: '진행 중', done: '포장·출고 완료' };
const state = { status: '', rxId: null, latest: -1 }; // latest: 지금까지 기록된 가장 뒤 단계 번호
const BACK_MSG = '이전 단계로는 되돌릴 수 없습니다.\n현재 단계보다 앞의 단계는 선택할 수 없습니다.';
const DUP_MSG = '이미 저장된 단계입니다.\n단계는 처방당 한 번만 저장할 수 있습니다.';
const ORDER_MSG = '단계는 한 단계씩 순서대로만 저장할 수 있습니다.\n다음 단계를 선택해 주세요.';
const blockMsgFor = (idx) => {
  if (idx <= state.latest) return idx === state.latest ? DUP_MSG : BACK_MSG;
  return ORDER_MSG;
};
let pendingFiles = []; // 저장 전에 고른 사진 (최대 5장)
const MAX_PHOTOS = 5;

async function api(path, options = {}) {
  const init = { method: options.method || 'GET', headers: {} };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json; charset=utf-8';
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `요청 실패 (${res.status})`);
  return data;
}

function toast(message, isError = false) {
  const t = $('#toast');
  t.textContent = message;
  t.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = 'toast hidden'; }, 4000);
}

function el(tag, text = '', cls = '') {
  const n = document.createElement(tag);
  n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

function fmt(iso) {
  return iso ? new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
}

function showTab(name) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $('#tab-list').classList.toggle('hidden', name !== 'list');
  $('#tab-new').classList.toggle('hidden', name !== 'new');
  $('#detail').classList.add('hidden');
  if (name === 'list') loadList();
}

document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------- 작업목록 (조회) ----------
document.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => {
  state.status = c.dataset.status;
  document.querySelectorAll('.chip').forEach((x) => x.classList.toggle('active', x === c));
  loadList();
}));
$('#searchBtn').addEventListener('click', loadList);
$('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadList(); });

async function loadList() {
  const list = $('#list');
  list.replaceChildren();
  $('#listEmpty').classList.add('hidden');
  try {
    const params = new URLSearchParams();
    if (state.status) params.set('status', state.status);
    if ($('#q').value.trim()) params.set('q', $('#q').value.trim());
    const rows = await api(`/api/prescriptions?${params}`);
    if (!rows.length) $('#listEmpty').classList.remove('hidden');
    for (const r of rows) {
      const li = document.createElement('li');
      const top = el('div', '', 'item-top');
      top.appendChild(el('span', r.code, 'item-code'));
      top.appendChild(el('span', STATUS_LABEL[r.status], `badge ${r.status}`));
      li.appendChild(top);
      li.appendChild(el('div', `${r.patientName} · ${r.patientPhone}`, 'muted'));
      li.appendChild(el('div', `${r.currentStage} · ${fmt(r.updatedAt)} · 사진 ${r.photoCount}장`, 'muted'));
      li.addEventListener('click', () => openDetail(r.id));
      list.appendChild(li);
    }
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------- 처방 등록 ----------
$('#newForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const msg = $('#newMsg');
  msg.textContent = '등록 중...';
  try {
    const r = await api('/api/prescriptions', {
      method: 'POST',
      body: { code: f.get('code'), patientName: f.get('patientName'), patientPhone: f.get('patientPhone') },
    });
    e.target.reset();
    msg.textContent = '등록했습니다.';
    toast('처방을 등록했습니다.');
    await openDetail(r.id);
  } catch (err) {
    msg.textContent = '등록 실패: ' + err.message;
    toast(err.message, true);
  }
});

// ---------- 상세 ----------
$('#closeDetail').addEventListener('click', () => showTab('list'));

async function openDetail(id) {
  try {
    const d = await api(`/api/prescriptions/${encodeURIComponent(id)}`);
    state.rxId = d.id;
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    $('#tab-list').classList.add('hidden');
    $('#tab-new').classList.add('hidden');
    $('#detail').classList.remove('hidden');
    renderDetail(d);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    toast(err.message, true);
  }
}

function renderDetail(d) {
  $('#dCode').textContent = d.code;
  $('#dInfo').textContent = `${d.patientName} · ${d.patientPhone}`;
  $('#dBadge').textContent = STATUS_LABEL[d.status] || '';
  $('#dTrack').value = d.trackUrl;
  pendingFiles = [];
  $('#photoFile').value = '';
  $('#photoMsg').textContent = '';
  $('#saveMsg').textContent = '';

  // 이미 지나간 단계는 선택할 수 없게 막습니다 (되돌리기 금지).
  const stageSel = $('#stageSelect');
  stageSel.replaceChildren();
  // 단계는 한 번만 저장되고, 저장된 단계와 그 앞 단계는 다시 고를 수 없습니다.
  const latest = Math.max(-1, ...d.stages.map((s, i) => (s.done ? i : -1)));
  state.latest = latest;
  // 다음 단계 하나만 선택할 수 있습니다 (건너뛰기 불가).
  const nextIdx = latest + 1;
  STAGES.forEach((s, i) => {
    const saved = d.stages[i].done;
    const label = saved ? '(저장됨) ' : i < nextIdx ? '(지난 단계) ' : i > nextIdx ? '(다음 단계 아님) ' : '';
    const opt = el('option', label + s.label);
    opt.value = s.key;
    opt.disabled = i !== nextIdx;
    stageSel.appendChild(opt);
  });
  stageSel.value = STAGES[Math.min(nextIdx, STAGES.length - 1)].key;
  $('#saveAll').disabled = nextIdx > STAGES.length - 1;

  const hist = $('#stageHistory');
  hist.replaceChildren();
  for (const s of d.stages) {
    const li = document.createElement('li');
    li.className = s.done ? 'done' : 'todo';
    li.appendChild(el('strong', (s.done ? '✓ ' : '○ ') + s.label));
    for (const e of s.entries) li.appendChild(el('div', `${fmt(e.at)} · ${e.memo || '(메모 없음)'}`, 'muted'));
    hist.appendChild(li);
  }

  const gallery = $('#gallery');
  gallery.replaceChildren();
  if (!d.photos.length) gallery.appendChild(el('p', '등록된 사진이 없습니다.', 'muted'));
  for (const p of d.photos) {
    const fig = document.createElement('figure');
    const img = document.createElement('img');
    img.src = p.url;
    img.alt = p.stageLabel;
    img.loading = 'lazy';
    img.addEventListener('click', () => window.open(p.url, '_blank'));
    fig.appendChild(img);
    fig.appendChild(el('figcaption', `${p.stageLabel} · ${p.public ? '공개' : '비공개'} · ${fmt(p.createdAt)}`));
    gallery.appendChild(fig);
  }

  const msgs = $('#msgHistory');
  msgs.replaceChildren();
  for (const m of d.messages || []) {
    let label;
    if (m.skipped) label = '발송 안 함';
    else if (m.sent) label = m.dryRun ? '테스트 발송' : '발송 성공';
    else label = `미발송 (${m.reason || '사유 없음'})`;
    if (m.resend) label += ' · 재발송';
    const li = document.createElement('li');
    li.className = 'msg-row';
    li.appendChild(el('span', `${fmt(m.at)} · ${m.stageLabel} · ${label}`));
    const btn = el('button', '재발송', 'ghost small');
    btn.type = 'button';
    btn.addEventListener('click', () => resendMessage(m.id, m.stageLabel));
    li.appendChild(btn);
    msgs.appendChild(li);
  }
  if (!(d.messages || []).length) msgs.appendChild(el('li', '알림 발송 이력이 없습니다.', 'muted'));
}

// 알림 이력의 재발송 버튼: 실제로 환자에게 다시 보내므로 한 번 확인합니다.
async function resendMessage(id, stageLabel) {
  if (!window.confirm(`"${stageLabel}" 단계 알림톡을 환자에게 다시 보낼까요?`)) return;
  try {
    const r = await api(`/api/prescriptions/${state.rxId}/messages/${id}/resend`, { method: 'POST' });
    const n = r.notification || {};
    const text = n.sent ? (n.dryRun ? '재발송 처리되었습니다. (테스트 모드)' : '알림톡을 다시 보냈습니다.') : `재발송 실패: ${n.reason || '알 수 없음'}`;
    toast(text, !n.sent);
    await openDetail(state.rxId);
  } catch (err) {
    toast(err.message, true);
  }
}

$('#copyTrack').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#dTrack').value);
    toast('확인 링크를 복사했습니다.');
  } catch {
    $('#dTrack').select();
    toast('링크를 직접 복사해 주세요.', true);
  }
});

// 사진은 고르기만 하고, 페이지 하단 "저장" 버튼을 누를 때 단계 기록과 함께 등록합니다.
$('#photoFile').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  if (files.length > MAX_PHOTOS) {
    window.alert(`사진은 한 번에 최대 ${MAX_PHOTOS}장까지 선택할 수 있습니다.`);
    e.target.value = '';
    pendingFiles = [];
    $('#photoMsg').textContent = '';
    return;
  }
  pendingFiles = files;
  $('#photoMsg').textContent = files.length
    ? `${files.length}장 선택됨 (저장 버튼을 누르면 등록됩니다)`
    : '';
});

// 지난 단계를 고르면 알림창을 띄우고 현재 다음 단계로 되돌립니다.
const stageIndexOf = (key) => STAGES.findIndex((s) => s.key === key);
$('#stageSelect').addEventListener('change', (e) => {
  const idx = stageIndexOf(e.target.value);
  if (idx !== state.latest + 1) {
    window.alert(blockMsgFor(idx));
    e.target.value = STAGES[Math.min(state.latest + 1, STAGES.length - 1)].key;
  }
});

// 하단 저장: 선택한 단계에 메모, 사진, 알림을 한 번에 등록 (사진은 같은 단계에 연결)
$('#saveAll').addEventListener('click', async () => {
  const msg = $('#saveMsg');
  const memo = $('#memo').value.trim();
  if (!memo && !pendingFiles.length) return toast('단계 메모를 입력하거나 사진을 선택하세요.', true);
  const chosenIdx = stageIndexOf($('#stageSelect').value);
  if (chosenIdx !== state.latest + 1) {
    window.alert(blockMsgFor(chosenIdx));
    return;
  }
  msg.textContent = '저장 중...';
  try {
    const stage = $('#stageSelect').value;
    const notify = $('#notifyChk').checked;
    const r = await api(`/api/prescriptions/${state.rxId}/stages`, {
      method: 'POST',
      body: { stage, memo: $('#memo').value, notify },
    });
    const parts = ['단계를 저장했습니다.'];
    if (pendingFiles.length) {
      const isPublic = $('#photoPublic').checked ? 1 : 0;
      for (const file of pendingFiles) {
        const res = await fetch(`/api/prescriptions/${state.rxId}/photos?stage=${encodeURIComponent(stage)}&public=${isPublic}`, {
          method: 'POST',
          body: file,
          headers: { 'Content-Type': file.type || 'image/jpeg' },
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`단계는 저장했지만 사진 등록에 실패했습니다: ${data.error || res.status}`);
      }
      parts.push(`사진 ${pendingFiles.length}장을 등록했습니다.`);
    }
    if (notify) {
      const n = r.notification || {};
      parts.push(n.sent ? (n.dryRun ? '알림톡은 테스트 모드로 처리되었습니다.' : '알림톡을 보냈습니다.') : `알림톡 미발송: ${n.reason || '알 수 없음'}`);
    }
    const text = parts.join(' ');
    msg.textContent = text;
    toast(text);
    $('#memo').value = '';
    pendingFiles = [];
    $('#photoFile').value = '';
    await openDetail(state.rxId);
  } catch (err) {
    msg.textContent = '';
    if (err.message.includes('되돌릴 수 없습니다') || err.message.includes('이미 저장') || err.message.includes('순서대로')) window.alert(err.message);
    else toast(err.message, true);
  }
});

// 처음 화면
showTab('list');
