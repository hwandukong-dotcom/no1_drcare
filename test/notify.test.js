import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../store.js';
import { createHandler } from '../server.js';
import { Notifier, authHeader } from '../notify.js';

const silent = { log() {} };

async function start(notifier) {
  const photoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'no1-notify-'));
  const store = new Store(null);
  const server = http.createServer(createHandler({ store, photoDir, notifier }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  return { base, call, close: () => { server.close(); fs.rmSync(photoDir, { recursive: true, force: true }); } };
}

test('authHeader signs date and salt', () => {
  const h = authHeader('K', 'S', { date: '2026-01-01T00:00:00Z', salt: 'x' });
  assert.match(h, /^HMAC-SHA256 apiKey=K, date=2026-01-01T00:00:00Z, salt=x, signature=[0-9a-f]{64}$/);
});

test('stage change with notify sends an alimtalk in dry-run and logs it', async (t) => {
  const sent = [];
  const notifier = new Notifier({
    pfId: 'PF', templates: { decocting: 'TPL_DECOCT' }, log: { log: (...a) => sent.push(a.join(' ')) },
  });
  const env = await start(notifier);
  t.after(() => env.close());
  const rx = await env.call('POST', '/api/prescriptions', { code: 'N-1', patientName: '홍', patientPhone: '01012345678' });
  const r = await env.call('POST', `/api/prescriptions/${rx.json.id}/stages`, { stage: 'decocting', memo: '시작', notify: true });
  assert.equal(r.json.notification.sent, true);
  assert.equal(r.json.notification.dryRun, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /TPL_DECOCT/);
  assert.match(sent[0], /\/track\//);

  const d = await env.call('GET', `/api/prescriptions/${rx.json.id}`);
  assert.equal(d.json.messages.length, 1);
  assert.equal(d.json.messages[0].stageLabel, '탕전 중');
});

test('demo mode shows a sent alimtalk without calling the network', async () => {
  const calls = [];
  const notifier = new Notifier({
    pfId: 'PF', templates: { received: 'T' }, demo: true, log: silent,
    fetchImpl: async (...a) => { calls.push(a); return { ok: true, status: 200 }; },
  });
  const r = await notifier.sendStageNotice({ phone: '01012345678', patientName: '홍', stageKey: 'received', stageLabel: '접수', link: 'x' });
  assert.equal(r.sent, true);
  assert.equal(r.dryRun, false);
  assert.equal(calls.length, 0);
});

test('notify off: no message; missing template: reason is recorded', async (t) => {
  const notifier = new Notifier({ pfId: 'PF', templates: {}, log: silent });
  const env = await start(notifier);
  t.after(() => env.close());
  const rx = await env.call('POST', '/api/prescriptions', { code: 'N-2', patientName: '김', patientPhone: '01011112222' });
  const off = await env.call('POST', `/api/prescriptions/${rx.json.id}/stages`, { stage: 'received', memo: '', notify: false });
  assert.equal(off.json.notification.sent, false);
  const noTpl = await env.call('POST', `/api/prescriptions/${rx.json.id}/stages`, { stage: 'prepared', memo: '', notify: true });
  assert.equal(noTpl.json.notification.sent, false);
  assert.match(noTpl.json.notification.reason, /템플릿/);
  const d = await env.call('GET', `/api/prescriptions/${rx.json.id}`);
  assert.equal(d.json.messages.length, 2); // 저장할 때마다 이력이 남습니다 (발송 안 함 포함)
  assert.equal(d.json.messages[0].skipped, true);
});

test('every stage save is logged; resend sends again and logs a resend row', async (t) => {
  const notifier = new Notifier({ pfId: 'PF', templates: { prepared: 'T' }, demo: true, log: silent });
  const env = await start(notifier);
  t.after(() => env.close());
  const rx = await env.call('POST', '/api/prescriptions', { code: 'R-1', patientName: '윤', patientPhone: '01077778888' });
  const id = rx.json.id;
  await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'received', memo: '', notify: false });
  await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'prepared', memo: '', notify: true });
  let d = await env.call('GET', `/api/prescriptions/${id}`);
  assert.equal(d.json.messages.length, 2);
  assert.equal(d.json.messages[0].skipped, true);
  assert.equal(d.json.messages[1].sent, true);

  const rs = await env.call('POST', `/api/prescriptions/${id}/messages/${d.json.messages[1].id}/resend`);
  assert.equal(rs.status, 201);
  d = await env.call('GET', `/api/prescriptions/${id}`);
  assert.equal(d.json.messages.length, 3);
  assert.equal(d.json.messages[2].resend, true);
  assert.equal((await env.call('POST', `/api/prescriptions/${id}/messages/nope/resend`)).status, 404);
});

test('patients see only public photos; private ones need staff access', async (t) => {
  const env = await start(null);
  t.after(() => env.close());
  const rx = await env.call('POST', '/api/prescriptions', { code: 'P-1', patientName: '박', patientPhone: '01033334444' });
  const id = rx.json.id;
  const token = rx.json.trackUrl.split('/track/')[1];
  const pub = await (await fetch(`${env.base}/api/prescriptions/${id}/photos?stage=decocted&public=1`, { method: 'POST', body: Buffer.from('a'), headers: { 'Content-Type': 'image/jpeg' } })).json();
  const priv = await (await fetch(`${env.base}/api/prescriptions/${id}/photos?stage=decocted&public=0`, { method: 'POST', body: Buffer.from('b'), headers: { 'Content-Type': 'image/jpeg' } })).json();

  const patient = await env.call('GET', `/api/track/${token}?last4=4444`);
  assert.deepEqual(patient.json.photos.map((p) => p.id), [pub.id]);
  assert.equal((await fetch(`${env.base}/api/photos/${priv.id}?t=${token}`)).status, 403);
  assert.equal((await fetch(`${env.base}/api/photos/${pub.id}?t=${token}`)).status, 200);

  const staff = await env.call('GET', `/api/prescriptions/${id}`);
  assert.equal(staff.json.photos.length, 2);
});
