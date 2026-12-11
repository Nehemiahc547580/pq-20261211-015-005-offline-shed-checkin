import {arrivalLead} from '../station/timing.js';

const prefix = 'visit-desk:';
const stateKey = id => prefix + id;
const codePattern = /^[a-f0-9]{16}$/u;

function read(id) {
  try {
    const raw = localStorage.getItem(stateKey(id));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function write(id, state) {
  localStorage.setItem(stateKey(id), JSON.stringify(state));
}

export function loadStore(site) {
  const saved = read(site) ?? {kit: null, pending: [], results: [], clockMinute: null, operation: null};
  return {
    site,
    ...saved,
    save() { write(site, {kit: this.kit, pending: this.pending, results: this.results,
      clockMinute: this.clockMinute, operation: this.operation}); },
    seedClock(minute) { this.clockMinute = minute; this.save(); },
    now() { return this.clockMinute; },
    advance(minute) {
      this.clockMinute = minute;
      this.save();
    },
    clearSynced() {
      this.pending = [];
      this.operation = null;
      this.results = [];
      this.save();
    },
  };
}

async function digest(secret, code) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(code)));
  return Array.from(bytes.slice(0, 16), value => value.toString(16).padStart(2, '0')).join('');
}

const reasons = {
  bad_code: {message: '请输入 16 位到场代码。'},
  no_kit: {message: '尚未获取本站离线核验包，请先联网获取。'},
  unknown: {message: '未知到场代码，不属于本站有效未取消预约。'},
  wrong_station: {message: '非本站预约，请到预约卡标明的服务点办理。'},
  too_early: {message: '未到签到窗，可在班次开始前十分钟签到。'},
  too_late: {message: '已过签到窗，该班次签到时段已结束。'},
  duplicate: {message: '本机已暂存过这张票的离线签到，请勿重复办理。'},
};

// 完全断网下的本地验票：不写入、不回显 16 位原始代码，仅保存摘要与核验时点。
export async function verifyCode(store, code) {
  if (!codePattern.test(code)) return {ok: false, reason: 'bad_code', message: reasons.bad_code.message};
  if (!store.kit) return {ok: false, reason: 'no_kit', message: reasons.no_kit.message};
  const sum = await digest(store.kit.secret, code);
  const entry = store.kit.entries.find(item => item.digest === sum);
  if (!entry) return {ok: false, reason: 'unknown', message: reasons.unknown.message};
  if (entry.station !== store.site) {
    return {ok: false, reason: 'wrong_station', message: reasons.wrong_station.message};
  }
  if (store.pending.some(item => item.digest === sum) ||
      store.results.some(item => item.digest === sum)) {
    return {ok: false, reason: 'duplicate', message: reasons.duplicate.message};
  }
  const at = store.now();
  if (at === null) return {ok: false, reason: 'no_kit', message: reasons.no_kit.message};
  if (at < entry.start - arrivalLead) {
    return {ok: false, reason: 'too_early', message: reasons.too_early.message,
      opens: entry.start - arrivalLead};
  }
  if (at > entry.end) return {ok: false, reason: 'too_late', message: reasons.too_late.message};
  return {ok: true, digest: sum, checkedAt: at, entry};
}

export function stash(store, outcome) {
  store.pending.push({
    digest: outcome.digest, checkedAt: outcome.checkedAt, pkg: store.kit.id,
    slot: outcome.entry.slot, start: outcome.entry.start, end: outcome.entry.end,
  });
  store.save();
}

export function batchOf(store) {
  return {records: store.pending.map(({pkg, digest, checkedAt}) => ({pkg, digest, checkedAt}))};
}

export function applyReconcile(store, rows) {
  const byDigest = new Map(rows.map(row => [row.digest, row]));
  store.results = store.pending.map(item => ({...item, outcome: byDigest.get(item.digest)}));
  store.pending = [];
  store.operation = null;
  store.save();
}
