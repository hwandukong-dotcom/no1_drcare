import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { Notifier } from './notify.js';

// 단계는 접수 → 조제 준비 → 탕전 중 → 탕전 완료 → 포장·출고 순서입니다.
export const STAGES = [
  { key: 'received', label: '접수' },
  { key: 'prepared', label: '조제 준비' },
  { key: 'decocting', label: '탕전 중' },
  { key: 'decocted', label: '탕전 완료' },
  { key: 'shipped', label: '포장·출고' },
];
const LABEL = Object.fromEntries(STAGES.map((s) => [s.key, s.label]));
const stageIndex = (key) => STAGES.findIndex((s) => s.key === key);

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const MAX_PHOTOS_PER_STAGE = 5;
const IMAGE_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const assert = (cond, message) => {
  if (!cond) throw new HttpError(400, message);
};

const maskPhone = (phone) => phone.slice(0, 3) + '-****-' + phone.slice(-4);

async function readJson(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, '요청이 너무 큽니다.');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON 형식이 올바르지 않습니다.');
  }
}

async function readRaw(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, '파일이 너무 큽니다. (최대 8MB)');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const payload = type.startsWith('application/json') ? JSON.stringify(body) : body;
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(payload);
}

export function createHandler({ store, photoDir, notifier = null }) {
  // 처방 한 건의 목록/상세에 쓰는 요약 정보
  function summarize(rx) {
    const stages = store.filter('stages', (s) => s.prescriptionId === rx.id);
    const recorded = new Set(stages.map((s) => s.stage));
    let status = 'waiting';
    if (recorded.has('shipped')) status = 'done';
    else if (stages.length) status = 'in_progress';
    const latest = stages.reduce((best, s) => (!best || stageIndex(s.stage) > stageIndex(best.stage) ? s : best), null);
    return {
      id: rx.id,
      code: rx.code,
      patientName: rx.patientName,
      patientPhone: maskPhone(rx.patientPhone),
      status,
      currentStage: latest ? LABEL[latest.stage] : '처방 등록',
      updatedAt: latest?.at ?? rx.createdAt,
      photoCount: store.filter('photos', (p) => p.prescriptionId === rx.id).length,
    };
  }

  function stageView(rx) {
    const stages = store.filter('stages', (s) => s.prescriptionId === rx.id);
    return STAGES.map((s) => ({
      key: s.key,
      label: s.label,
      done: stages.some((x) => x.stage === s.key),
      entries: stages.filter((x) => x.stage === s.key).map((x) => ({ memo: x.memo, at: x.at })),
    }));
  }

  // 직원용(all): 모든 사진 / 환자용(patient): 공개 설정된 사진만
  function photoList(rx, patient) {
    return store
      .filter('photos', (p) => p.prescriptionId === rx.id && (!patient || p.public))
      .map((p) => ({
        id: p.id,
        stage: p.stage,
        stageLabel: LABEL[p.stage],
        public: p.public,
        createdAt: p.createdAt,
        url: patient ? `/api/photos/${p.id}?t=${encodeURIComponent(rx.token)}` : `/api/photos/${p.id}`,
      }));
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const m = req.method;
    let match;

    if (m === 'GET' && p === '/health') return send(res, 200, { ok: true });

    // 처방 등록
    if (m === 'POST' && p === '/api/prescriptions') {
      const b = await readJson(req);
      assert(typeof b.code === 'string' && b.code.trim(), '처방 번호를 입력하세요.');
      assert(typeof b.patientName === 'string' && b.patientName.trim(), '환자 이름을 입력하세요.');
      const phone = String(b.patientPhone || '').replace(/\D/g, '');
      assert(/^01\d{8,9}$/.test(phone), '휴대폰 번호를 010-0000-0000 형식으로 입력하세요.');
      assert(!store.find('prescriptions', (x) => x.code === b.code.trim()), '이미 등록된 처방 번호입니다.');
      const token = crypto.randomBytes(24).toString('base64url');
      const rx = store.insert('prescriptions', {
        id: Store.uid(),
        code: b.code.trim(),
        patientName: b.patientName.trim(),
        patientPhone: phone,
        token, // 환자에게 보내는 조회 링크에 들어가는 값(테스트용으로 평문 저장)
        createdAt: new Date().toISOString(),
      });
      const base = publicBase(req);
      return send(res, 201, { id: rx.id, trackUrl: `${base}/track/${token}` });
    }

    // 처방 목록 (작업목록): 상태 필터와 검색(처방 번호, 환자 이름)
    if (m === 'GET' && p === '/api/prescriptions') {
      const status = url.searchParams.get('status') || '';
      const q = (url.searchParams.get('q') || '').trim();
      let rows = store.all('prescriptions').map(summarize);
      if (status) rows = rows.filter((r) => r.status === status);
      if (q) rows = rows.filter((r) => r.code.includes(q) || r.patientName.includes(q));
      rows.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
      return send(res, 200, rows);
    }

    // 처방 상세 (직원용)
    if (m === 'GET' && (match = p.match(/^\/api\/prescriptions\/([^/]+)$/))) {
      const rx = store.find('prescriptions', (x) => x.id === match[1]);
      if (!rx) throw new HttpError(404, '처방을 찾을 수 없습니다.');
      const messages = store
        .filter('messages', (x) => x.prescriptionId === rx.id)
        .map((x) => ({
          id: x.id,
          stage: x.stage,
          stageLabel: LABEL[x.stage],
          sent: x.sent,
          dryRun: x.dryRun,
          skipped: Boolean(x.skipped),
          resend: Boolean(x.resend),
          reason: x.reason,
          at: x.at,
        }));
      return send(res, 200, {
        ...summarize(rx),
        patientPhone: rx.patientPhone,
        trackUrl: `${publicBase(req)}/track/${rx.token}`,
        stages: stageView(rx),
        photos: photoList(rx, false),
        messages,
      });
    }

    // 단계 기록 (메모 포함). notify가 true면 환자에게 알림톡 발송
    if (m === 'POST' && (match = p.match(/^\/api\/prescriptions\/([^/]+)\/stages$/))) {
      const rx = store.find('prescriptions', (x) => x.id === match[1]);
      if (!rx) throw new HttpError(404, '처방을 찾을 수 없습니다.');
      const b = await readJson(req);
      assert(stageIndex(b.stage) >= 0, '단계 값이 올바르지 않습니다.');
      // 각 단계는 처방당 한 번만 저장할 수 있습니다.
      const savedStages = store.filter('stages', (s) => s.prescriptionId === rx.id);
      assert(
        !savedStages.some((s) => s.stage === b.stage),
        `${LABEL[b.stage]} 단계는 이미 저장되었습니다. 단계는 한 번만 저장할 수 있습니다.`,
      );
      // 단계는 순서대로 한 단계씩만 저장합니다 (접수 → 조제 준비 → 탕전 중 → 탕전 완료 → 포장·출고).
      const furthest = savedStages.reduce((max, s) => Math.max(max, stageIndex(s.stage)), -1);
      const expected = furthest + 1;
      assert(
        stageIndex(b.stage) === expected,
        `단계는 한 단계씩 순서대로만 저장할 수 있습니다. 다음 단계: ${LABEL[STAGES[expected].key]}`,
      );
      const memo = String(b.memo || '').trim();
      assert(memo.length <= 500, '메모는 500자 이하로 입력하세요.');
      const at = new Date().toISOString();
      store.insert('stages', { id: Store.uid(), prescriptionId: rx.id, stage: b.stage, memo, at });

      let notification = { sent: false, reason: '알림 발송을 선택하지 않았습니다.' };
      if (b.notify === true && notifier) {
        notification = await notifier.sendStageNotice({
          phone: rx.patientPhone,
          patientName: rx.patientName,
          stageKey: b.stage,
          stageLabel: LABEL[b.stage],
          link: `${publicBase(req)}/track/${rx.token}`,
        });
      } else if (b.notify === true) {
        notification = { sent: false, reason: '알림 기능이 연결되지 않았습니다.' };
      }
      // 단계를 저장할 때마다 알림 이력을 남깁니다. 발송하지 않았으면 '발송 안 함'으로 표시합니다.
      const skipped = b.notify !== true;
      store.insert('messages', {
        id: Store.uid(),
        prescriptionId: rx.id,
        stage: b.stage,
        sent: skipped ? false : Boolean(notification.sent),
        dryRun: skipped ? false : Boolean(notification.dryRun),
        skipped,
        reason: skipped ? '알림 발송 안 함 (단계만 저장)' : notification.reason || '',
        at,
      });
      return send(res, 201, { ok: true, notification });
    }

    // 알림톡 재발송: 이력 한 줄의 단계에 대해 현재 조회 링크로 다시 보냅니다.
    if (m === 'POST' && (match = p.match(/^\/api\/prescriptions\/([^/]+)\/messages\/([^/]+)\/resend$/))) {
      const rx = store.find('prescriptions', (x) => x.id === match[1]);
      const old = store.find('messages', (x) => x.id === match[2] && x.prescriptionId === match[1]);
      if (!rx || !old) throw new HttpError(404, '알림 이력을 찾을 수 없습니다.');
      let notification = { sent: false, reason: '알림 기능이 연결되지 않았습니다.' };
      if (notifier) {
        notification = await notifier.sendStageNotice({
          phone: rx.patientPhone,
          patientName: rx.patientName,
          stageKey: old.stage,
          stageLabel: LABEL[old.stage],
          link: `${publicBase(req)}/track/${rx.token}`,
        });
      }
      store.insert('messages', {
        id: Store.uid(),
        prescriptionId: rx.id,
        stage: old.stage,
        sent: Boolean(notification.sent),
        dryRun: Boolean(notification.dryRun),
        skipped: false,
        resend: true,
        reason: notification.reason || '',
        at: new Date().toISOString(),
      });
      return send(res, 201, { ok: true, notification });
    }

    // 사진 업로드 (원본 파일 바이트를 본문으로 전송)
    if (m === 'POST' && (match = p.match(/^\/api\/prescriptions\/([^/]+)\/photos$/))) {
      const rx = store.find('prescriptions', (x) => x.id === match[1]);
      if (!rx) throw new HttpError(404, '처방을 찾을 수 없습니다.');
      const stage = url.searchParams.get('stage') || '';
      assert(stageIndex(stage) >= 0, '사진을 연결할 단계를 선택하세요.');
      const isPublic = url.searchParams.get('public') === '1';
      const type = String(req.headers['content-type'] || '').split(';')[0].trim();
      assert(IMAGE_EXT[type], '이미지 파일(JPG, PNG, GIF, WEBP)만 올릴 수 있습니다.');
      const countInStage = store.filter('photos', (x) => x.prescriptionId === rx.id && x.stage === stage).length;
      assert(countInStage < MAX_PHOTOS_PER_STAGE, `한 단계에는 사진을 최대 ${MAX_PHOTOS_PER_STAGE}장까지 등록할 수 있습니다.`);
      const buf = await readRaw(req, 8 * 1024 * 1024);
      assert(buf.length > 0, '빈 파일입니다.');
      fs.mkdirSync(photoDir, { recursive: true });
      const id = Store.uid();
      const file = path.join(photoDir, `${id}.${IMAGE_EXT[type]}`);
      fs.writeFileSync(file, buf);
      store.insert('photos', {
        id,
        prescriptionId: rx.id,
        stage,
        public: isPublic,
        file,
        contentType: type,
        createdAt: new Date().toISOString(),
      });
      return send(res, 201, { id, public: isPublic });
    }

    // 사진 보기: 직원은 바로, 환자는 조회 토큰(t)이 맞아야 함
    if (m === 'GET' && (match = p.match(/^\/api\/photos\/([^/]+)$/))) {
      const photo = store.find('photos', (x) => x.id === match[1]);
      if (!photo || !fs.existsSync(photo.file)) throw new HttpError(404, '사진을 찾을 수 없습니다.');
      const rx = store.find('prescriptions', (x) => x.id === photo.prescriptionId);
      const t = url.searchParams.get('t');
      if (t !== null && (t !== rx.token || !photo.public)) throw new HttpError(403, '접근 권한이 없습니다.');
      res.writeHead(200, { 'Content-Type': photo.contentType, 'Cache-Control': 'no-store' });
      fs.createReadStream(photo.file).pipe(res);
      return;
    }

    // 환자 조회 페이지
    if (m === 'GET' && p.match(/^\/track\/[A-Za-z0-9_-]+$/)) {
      return serveFile(res, path.join(PUBLIC_DIR, 'track.html'));
    }

    // 환자 확인 API: 휴대폰 뒤 4자리 확인 후 상세 내용 제공
    if (m === 'GET' && (match = p.match(/^\/api\/track\/([A-Za-z0-9_-]+)$/))) {
      const rx = store.find('prescriptions', (x) => x.token === match[1]);
      if (!rx) throw new HttpError(404, '조회 링크가 올바르지 않습니다.');
      const last4 = url.searchParams.get('last4') || '';
      if (last4 !== rx.patientPhone.slice(-4)) throw new HttpError(403, '휴대폰 번호 뒤 4자리가 일치하지 않습니다.');
      return send(res, 200, {
        code: rx.code,
        patientName: rx.patientName,
        stages: stageView(rx),
        photos: photoList(rx, true),
      });
    }

    // 직원 화면 (정적 파일)
    if (m === 'GET' && !p.startsWith('/api/')) {
      const rel = p === '/' ? 'index.html' : decodeURIComponent(p.slice(1));
      const file = path.resolve(PUBLIC_DIR, rel);
      if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        throw new HttpError(404, '페이지를 찾을 수 없습니다.');
      }
      return serveFile(res, file);
    }

    throw new HttpError(404, '찾을 수 없습니다.');
  }

  return async function handler(req, res) {
    try {
      await handle(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        send(res, err.status, { error: err.message });
      } else {
        console.error(err);
        send(res, 500, { error: '서버 오류가 발생했습니다. 서버 로그를 확인하세요.' });
      }
    }
  };
}

function serveFile(res, file) {
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

// 조회 링크를 만들 때 쓰는 주소: 배포 환경(https)과 로컬(http)을 자동으로 구분합니다.
function publicBase(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

// 직접 실행할 때만 서버를 띄웁니다 (테스트에서는 createHandler만 사용).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const dataDir = process.env.DATA_DIR || path.join(ROOT, 'data');
  const store = new Store(path.join(dataDir, 'db.json'));
  const photoDir = path.join(dataDir, 'photos');
  const templates = {
    received: process.env.TPL_RECEIVED || '',
    prepared: process.env.TPL_PREPARED || '',
    decocting: process.env.TPL_DECOCTING || '',
    decocted: process.env.TPL_DECOCTED || '',
    shipped: process.env.TPL_SHIPPED || '',
  };
  const notifier = new Notifier({
    apiKey: process.env.SOLAPI_API_KEY || '',
    apiSecret: process.env.SOLAPI_API_SECRET || '',
    pfId: process.env.SOLAPI_PFID || '',
    templates,
    demo: process.env.NOTIFY_DEMO === '1',
  });
  http.createServer(createHandler({ store, photoDir, notifier })).listen(port, () => {
    console.log(`no1_drcare listening on :${port} (data: ${dataDir}, 알림톡 ${notifier.dryRun ? '테스트 모드' : '실제 발송'})`);
  });
}
