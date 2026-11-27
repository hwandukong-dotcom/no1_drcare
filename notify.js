import crypto from 'node:crypto';

// 솔라피 알림톡 발송 (환자에게 탕전 단계가 바뀔 때 한의원 명의로 조회 링크 전송).
// 키가 없으면 실제 발송 없이 로그만 남기는 테스트 모드(dry-run)로 동작합니다.

export function authHeader(apiKey, apiSecret, { date = new Date().toISOString(), salt = crypto.randomBytes(16).toString('hex') } = {}) {
  const signature = crypto.createHmac('sha256', apiSecret).update(date + salt).digest('hex');
  return `HMAC-SHA256 apiKey=${apiKey}, date=${date}, salt=${salt}, signature=${signature}`;
}

export class Notifier {
  constructor({ apiKey = '', apiSecret = '', pfId = '', base = 'https://api.solapi.com', templates = {}, demo = false, fetchImpl = globalThis.fetch, log = console } = {}) {
    this.demo = demo; // 사내 시연용: 키가 없어도 발송 성공으로 표시 (실제 발송은 하지 않음)
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.pfId = pfId;
    this.base = base;
    this.templates = templates; // { received: 'TPL_ID', ... }
    this.fetch = fetchImpl;
    this.log = log;
    this.dryRun = !apiKey || !apiSecret;
  }

  // 단계 변경 알림. 결과는 항상 객체로 돌려줍니다.
  async sendStageNotice({ phone, patientName, stageKey, stageLabel, link }) {
    const templateId = this.templates[stageKey];
    if (!this.pfId) return { sent: false, reason: '발신프로필(SOLAPI_PFID)이 설정되지 않았습니다.', dryRun: this.dryRun };
    if (!templateId) return { sent: false, reason: `${stageLabel} 단계 템플릿(TPL_${stageKey.toUpperCase()})이 설정되지 않았습니다.`, dryRun: this.dryRun };

    const message = {
      to: String(phone).replace(/\D/g, ''),
      type: 'ATA',
      kakaoOptions: {
        pfId: this.pfId,
        templateId,
        variables: { '#{환자명}': patientName, '#{단계}': stageLabel, '#{링크}': link },
        disableSms: false,
      },
    };
    if (this.dryRun) {
      this.log.log('[dry-run] 알림톡 발송 생략:', JSON.stringify(message));
      if (this.demo) {
        // 시연 모드: 발송 성공처럼 표시하지만 실제로는 보내지 않습니다.
        return { sent: true, dryRun: false, demo: true, reason: '' };
      }
      return { sent: true, dryRun: true, reason: '' };
    }
    const res = await this.fetch(`${this.base}/messages/v4/send-many/detail`, {
      method: 'POST',
      headers: {
        Authorization: authHeader(this.apiKey, this.apiSecret),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ messages: [message] }),
    });
    return { sent: res.ok, dryRun: false, status: res.status, reason: res.ok ? '' : `발송 실패 (${res.status})` };
  }
}
