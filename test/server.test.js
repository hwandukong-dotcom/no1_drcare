import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../store.js';
import { createHandler } from '../server.js';

async function start() {
  const photoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'no1-photos-'));
  const store = new Store(null);
  const server = http.createServer(createHandler({ store, photoDir }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 비 JSON 응답 */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  return {
    base,
    call,
    photoDir,
    close: () => {
      server.close();
      fs.rmSync(photoDir, { recursive: true, force: true });
    },
  };
}

test('full staff flow: register → record stages with memo → photo → list → detail', async (t) => {
  const env = await start();
  t.after(() => env.close());

  const rx = await env.call('POST', '/api/prescriptions', { code: 'RX-1', patientName: '홍길동', patientPhone: '010-1234-5678' });
  assert.equal(rx.status, 201);
  const id = rx.json.id;
  assert.match(rx.json.trackUrl, /\/track\/.+/);

  // 단계 기록은 순서대로 (접수 → 조제 준비 → 탕전 중)
  const s1 = await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'received', memo: '접수 완료' });
  assert.equal(s1.status, 201);
  await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'prepared', memo: '' });
  await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'decocting', memo: '탕전 시작 14:20' });

  // 사진 업로드 (단계 연결)
  const up = await fetch(`${env.base}/api/prescriptions/${id}/photos?stage=decocting`, {
    method: 'POST', body: Buffer.from('fakepng'), headers: { 'Content-Type': 'image/png' },
  });
  assert.equal(up.status, 201);

  // 목록: 상태와 현재 단계 확인
  const list = await env.call('GET', '/api/prescriptions');
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].status, 'in_progress');
  assert.equal(list.json[0].currentStage, '탕전 중');
  assert.equal(list.json[0].photoCount, 1);
  assert.equal(list.json[0].patientPhone, '010-****-5678');

  // 상세: 단계별 완료 여부와 메모, 사진
  const detail = await env.call('GET', `/api/prescriptions/${id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.stages.length, 5);
  assert.deepEqual(detail.json.stages.map((s) => s.done), [true, true, true, false, false]);
  assert.equal(detail.json.stages[2].entries[0].memo, '탕전 시작 14:20');
  assert.equal(detail.json.photos.length, 1);
  const img = await fetch(`${env.base}${detail.json.photos[0].url}`);
  assert.equal(img.status, 200);
  assert.equal(await img.text(), 'fakepng');

  // 나머지 단계를 순서대로 끝까지 기록하면 완료 상태
  await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'decocted', memo: '' });
  await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'shipped', memo: '' });
  const done = await env.call('GET', '/api/prescriptions?status=done');
  assert.deepEqual(done.json.map((r) => r.code), ['RX-1']);
});

test('patient: last-4 check gates the detail, photos need the token', async (t) => {
  const env = await start();
  t.after(() => env.close());
  const rx = await env.call('POST', '/api/prescriptions', { code: 'RX-2', patientName: '김영희', patientPhone: '01098765432' });
  const token = rx.json.trackUrl.split('/track/')[1];
  await env.call('POST', `/api/prescriptions/${rx.json.id}/stages`, { stage: 'received', memo: '접수' });
  const up = await fetch(`${env.base}/api/prescriptions/${rx.json.id}/photos?stage=received&public=1`, {
    method: 'POST', body: Buffer.from('img'), headers: { 'Content-Type': 'image/jpeg' },
  });
  assert.equal(up.status, 201);

  assert.equal((await env.call('GET', `/api/track/${token}?last4=0000`)).status, 403);
  assert.equal((await env.call('GET', `/api/track/nope?last4=5432`)).status, 404);

  const ok = await env.call('GET', `/api/track/${token}?last4=5432`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.patientName, '김영희');
  assert.equal(ok.json.stages[0].done, true);
  assert.equal(ok.json.photos.length, 1);

  // 사진 주소는 토큰이 있어야 열린다
  assert.equal((await fetch(`${env.base}${ok.json.photos[0].url}`)).status, 200);
  assert.equal((await fetch(`${env.base}/api/photos/${ok.json.photos[0].url.split('/')[3].split('?')[0]}?t=wrong`)).status, 403);

  // 확인 페이지 자체는 누구나 열 수 있음
  const page = await env.call('GET', `/track/${token}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /한약 진행 확인/);
});

test('stages go one step at a time, start at 접수, and never repeat or go back', async (t) => {
  const env = await start();
  t.after(() => env.close());
  const rx = await env.call('POST', '/api/prescriptions', { code: 'B-1', patientName: '유', patientPhone: '01055550000' });
  const id = rx.json.id;
  // 접수 전에는 다른 단계 불가
  const early = await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'prepared', memo: '' });
  assert.equal(early.status, 400);
  assert.match(early.json.error, /순서대로/);
  assert.equal((await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'received', memo: '' })).status, 201);
  // 건너뛰기 불가 (접수 → 탕전 중)
  const skip = await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'decocting', memo: '' });
  assert.equal(skip.status, 400);
  assert.match(skip.json.error, /다음 단계: 조제 준비/);
  // 같은 단계 반복 불가
  const dup = await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'received', memo: '' });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error, /이미 저장/);
  // 다음 단계는 가능
  assert.equal((await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'prepared', memo: '' })).status, 201);
  // 이전 단계로는 불가
  const back = await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'received', memo: '' });
  assert.equal(back.status, 400);
});

test('a stage accepts at most 5 photos', async (t) => {
  const env = await start();
  t.after(() => env.close());
  const rx = await env.call('POST', '/api/prescriptions', { code: 'PH-1', patientName: '사진', patientPhone: '01044445555' });
  const id = rx.json.id;
  const upload = () => fetch(`${env.base}/api/prescriptions/${id}/photos?stage=received`, {
    method: 'POST', body: Buffer.from('p'), headers: { 'Content-Type': 'image/jpeg' },
  });
  for (let i = 0; i < 5; i++) assert.equal((await upload()).status, 201);
  const sixth = await upload();
  assert.equal(sixth.status, 400);
  assert.match((await sixth.json()).error, /최대 5장/);
});

test('validation: phone format, duplicate code, bad stage, non-image upload', async (t) => {
  const env = await start();
  t.after(() => env.close());
  const body = { code: 'RX-3', patientName: '이', patientPhone: '01011112222' };
  assert.equal((await env.call('POST', '/api/prescriptions', { ...body, patientPhone: '123' })).status, 400);
  assert.equal((await env.call('POST', '/api/prescriptions', body)).status, 201);
  assert.equal((await env.call('POST', '/api/prescriptions', body)).status, 400); // 중복 처방 번호
  const rx = await env.call('GET', '/api/prescriptions');
  const id = rx.json[0].id;
  assert.equal((await env.call('POST', `/api/prescriptions/${id}/stages`, { stage: 'bogus', memo: '' })).status, 400);
  const notImage = await fetch(`${env.base}/api/prescriptions/${id}/photos?stage=received`, {
    method: 'POST', body: Buffer.from('x'), headers: { 'Content-Type': 'text/plain' },
  });
  assert.equal(notImage.status, 400);
  assert.equal((await env.call('GET', '/api/prescriptions/none')).status, 404);
  assert.equal((await env.call('GET', '/nope/path')).status, 404);
});

test('list search matches code or name', async (t) => {
  const env = await start();
  t.after(() => env.close());
  await env.call('POST', '/api/prescriptions', { code: 'RX-A', patientName: '박민수', patientPhone: '01011110000' });
  await env.call('POST', '/api/prescriptions', { code: 'RX-B', patientName: '최지영', patientPhone: '01022220000' });
  assert.deepEqual((await env.call('GET', '/api/prescriptions?q=RX-A')).json.map((r) => r.code), ['RX-A']);
  assert.deepEqual((await env.call('GET', '/api/prescriptions?q=지영')).json.map((r) => r.code), ['RX-B']);
});
