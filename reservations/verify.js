import {createHmac, randomBytes, randomUUID} from 'node:crypto';
import {Decision, minute, slot as readSlot, station as readStation} from '../station/availability.js';
import {arrivalLead} from '../station/timing.js';
import {doorQueue} from './door.js';

// 摘要是 HMAC-SHA256 的前 16 字节（32 个十六进制字符），到场代码本身为 64 位随机数，
// 仅凭摘要与每包随机密钥无法反推或枚举他人代码。
export const digestLength = 32;
const maxRecords = 20;

export function digestOf(secret, key) {
  return createHmac('sha256', secret).update(key).digest('hex').slice(0, digestLength);
}

export function buildKit(site, tickets, now) {
  readStation(site);
  const secret = randomBytes(16).toString('hex');
  const entries = tickets.filter(ticket => ticket.stage === 'booked').map(ticket => {
    const spec = readSlot(ticket.slot);
    return {
      digest: digestOf(secret, ticket.key), key: ticket.key, station: spec.station,
      slot: spec.id, start: spec.start, end: spec.end, revision: ticket.revision,
    };
  });
  return {id: randomUUID(), site, secret, now, entries};
}

// 发往浏览器的核验包去掉服务端留档的 key，仅保留摘要与班次快照。
export function publicKit(kit) {
  return {
    id: kit.id, site: kit.site, now: kit.now, secret: kit.secret,
    entries: kit.entries.map(({key, ...entry}) => entry),
  };
}

const rejected = (digest, reason, message) => ({digest, status: 'rejected', reason, message});

// 复网批量核正：逐条对照线上最新预约决定，单条冲突不影响同批其他记录入账。
export function reconcileBatch(input, kits, tickets) {
  const records = input.records;
  if (!Array.isArray(records) || records.length === 0 || records.length > maxRecords) {
    throw new Decision('bad_batch', '请提供需要核正的离线签到记录', 400);
  }
  const changed = [];
  const seen = new Set();
  const results = records.map(record => {
    const digest = typeof record?.digest === 'string' ? record.digest : '';
    try {
      if (!/^[a-f0-9]{32}$/u.test(digest)) throw new Decision('bad_digest', '核验摘要格式不正确', 400);
      if (seen.has(digest)) throw new Decision('duplicate_record', '同一批离线记录不得重复核正', 409);
      seen.add(digest);
      const kit = kits.get(String(record.pkg));
      if (!kit) throw new Decision('unknown_package', '本机核验包已失效，请重新获取后再核正', 404);
      const snap = kit.entries.find(entry => entry.digest === digest);
      if (!snap) throw new Decision('unknown_ticket', '核验包中找不到这张票', 404);
      const ticket = tickets.find(item => item.key === snap.key);
      if (!ticket) throw new Decision('unknown_ticket', '这张预约已经不存在', 404);
      if (ticket.stage === 'cancelled') {
        return rejected(digest, 'remote_cancel', '该预约已在场外取消，离线签到冲突驳回');
      }
      if (ticket.slot !== snap.slot) {
        const next = readSlot(ticket.slot);
        const where = next.station === snap.station ? '该预约已改签到其他班次' : '该预约已改签到其他服务点';
        return rejected(digest, 'remote_move', where + '，离线签到冲突驳回');
      }
      if (ticket.stage !== 'booked') {
        if (ticket.number == null) throw new Decision('bad_stage', '当前预约状态无法核正', 409);
        // 本人已在网端完成同站同班签到：归并既有排队号，不发双号、不回退状态。
        return {digest, status: 'merged', number: ticket.number};
      }
      const checkedAt = minute(record.checkedAt, '离线核验时点');
      const spec = readSlot(snap.slot);
      if (checkedAt < spec.start - arrivalLead || checkedAt > spec.end) {
        throw new Decision('window_invalid', '离线核验时点不在合法签到窗内', 409);
      }
      // 以离线核验时点入队，即便复网此刻已跨过班次结束时刻。
      const rows = doorQueue(spec.station, tickets);
      const number = (rows.at(-1)?.number ?? 0) + 1;
      Object.assign(ticket, {
        stage: 'queued', number, revision: ticket.revision + 1,
        events: [...ticket.events,
          {kind: 'arrive', at: checkedAt, slot: spec.id, number, offline: true}],
      });
      changed.push(ticket);
      return {digest, status: 'enqueued', number};
    } catch (error) {
      if (error instanceof Decision) return rejected(digest || null, error.code, error.message);
      throw error;
    }
  });
  return {results, changed};
}
