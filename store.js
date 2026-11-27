import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// 간단한 JSON 파일 저장소. dataFile을 주지 않으면 메모리에서만 동작합니다(테스트용).
export class Store {
  constructor(dataFile = null) {
    this.file = dataFile;
    this.data = { prescriptions: [], stages: [], photos: [], messages: [] };
    if (dataFile && fs.existsSync(dataFile)) {
      this.data = { ...this.data, ...JSON.parse(fs.readFileSync(dataFile, 'utf8')) };
    }
  }

  static uid() {
    return crypto.randomUUID();
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  insert(collection, record) {
    this.data[collection].push(record);
    this.save();
    return record;
  }

  find(collection, predicate) {
    return this.data[collection].find(predicate) || null;
  }

  filter(collection, predicate) {
    return this.data[collection].filter(predicate);
  }

  all(collection) {
    return this.data[collection];
  }
}
