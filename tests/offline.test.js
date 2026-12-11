import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import {local, operations, temp, web} from './harness.js';

function bookBatch(ops, pairs) {
  return pairs.map(([slot, role]) => ops.book(slot, role));
}

function storedKit(desk) {
  const exposed = desk.kit('grove');
  return {exposed, stored: desk.packageForTest(exposed.id)};
}

const digestOf = (kit, key) => kit.entries.find(entry => entry.key === key).digest;

test('station verification kit exposes HMAC digests but never raw arrival codes', t => {
  const desk = local(t);
  const ops = operations(desk);
  const [grove, hall] = bookBatch(ops, [['grove-b', 'parcel'], ['hall-a', 'rider']]);
  const exposed = desk.kit('grove');
  assert.equal(exposed.site, 'grove');
  assert.equal(exposed.now, 420);
  assert.match(exposed.id, /^[a-f0-9-]{36}$/u);
  assert.equal(exposed.entries.length, 2);
  const snapshot = JSON.stringify(exposed);
  assert.ok(!snapshot.includes(grove.key));
  assert.ok(!snapshot.includes(hall.key));
  assert.ok(exposed.entries.every(entry => !Object.hasOwn(entry, 'key')));
  for (const entry of exposed.entries) assert.match(entry.digest, /^[a-f0-9]{32}$/u);
  assert.ok(exposed.entries.some(entry => entry.station === 'grove' && entry.slot === 'grove-b'));
  assert.ok(exposed.entries.some(entry => entry.station === 'hall' && entry.slot === 'hall-a'));
  const stored = desk.packageForTest(exposed.id);
  assert.equal(stored.entries.length, 2);
  assert.ok(stored.entries.every(entry => Object.hasOwn(entry, 'key')));
  const fresh = desk.kit('grove');
  assert.notEqual(fresh.secret, exposed.secret);
  assert.throws(() => desk.kit('missing'), {code: 'missing_station'});
});

test('kit served over HTTP keeps every 16-bit code out of the wire payload', async t => {
  const {submit, read, fetchAt} = await web(t);
  const {value: {ticket}} = await submit('book', {role: 'parcel', slot: 'grove-b'});
  const response = await fetchAt('/api/desk/grove/package');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  assert.ok(!text.includes(ticket.key));
  const kit = JSON.parse(text);
  assert.equal(kit.entries[0].digest.length, 32);
  // 任何字段都不得是恰好 16 位的十六进制到场代码明文
  for (const entry of kit.entries) {
    for (const value of Object.values(entry)) {
      if (typeof value === 'string') assert.ok(!/^[a-f0-9]{16}$/u.test(value), value);
    }
  }
  const missing = await read('/api/desk/missing/package');
  assert.equal(missing.status, 404);
});

test('reconcile enqueues frozen offline arrivals after the shift has already ended', t => {
  const desk = local(t);
  const ops = operations(desk);
  const [first, second] = bookBatch(ops, [['grove-b', 'parcel'], ['grove-c', 'driver']]);
  const kit = storedKit(desk);
  ops.advance(575);
  const firstDigest = digestOf(kit.stored, first.key);
  const secondDigest = digestOf(kit.stored, second.key);
  const result = desk.submit('reconcile', 'offline-batch-one', {records: [
    {pkg: kit.stored.id, digest: firstDigest, checkedAt: 475},
    {pkg: kit.stored.id, digest: secondDigest, checkedAt: 512},
  ]});
  assert.deepEqual(result.reconcile.map(row => [row.status, row.number]),
    [['enqueued', 1], ['enqueued', 2]]);
  const queue = desk.door('grove');
  assert.deepEqual(queue.waiting.map(row => row.number), [1, 2]);
  const arrived = desk.read(first.key);
  assert.equal(arrived.state, 'queued');
  assert.equal(arrived.number, 1);
  const events = desk.history(first.key);
  const offlineEvent = events.find(event => event.kind === 'arrive');
  assert.equal(offlineEvent.at, 475);
  assert.equal(offlineEvent.offline, true);
  assert.equal(offlineEvent.number, 1);
  // 同一 x-operation 弱网重发不会重复发号
  const replay = desk.submit('reconcile', 'offline-batch-one', {records: [
    {pkg: kit.stored.id, digest: firstDigest, checkedAt: 475},
    {pkg: kit.stored.id, digest: secondDigest, checkedAt: 512},
  ]});
  assert.equal(replay.reused, true);
  assert.deepEqual(replay.reconcile, result.reconcile);
  assert.deepEqual(desk.door('grove').waiting.map(row => row.number), [1, 2]);
});

test('reconcile merges an online self check-in instead of issuing a second number', t => {
  const desk = local(t);
  const ops = operations(desk);
  const ticket = ops.book('grove-b');
  const kit = storedKit(desk);
  ops.advance(480);
  const online = ops.stage('arrive', ticket);
  assert.equal(online.number, 1);
  const digest = digestOf(kit.stored, ticket.key);
  const result = desk.submit('reconcile', 'merge-existing-number', {
    records: [{pkg: kit.stored.id, digest, checkedAt: 478}],
  });
  assert.deepEqual(result.reconcile, [{digest, status: 'merged', number: 1}]);
  assert.equal(desk.read(ticket.key).number, 1);
  assert.equal(desk.door('grove').waiting.length, 1);
  assert.deepEqual(desk.history(ticket.key).map(event => event.kind), ['book', 'arrive']);
});

test('reconcile rejects remote cancels and moves while sibling records still enqueue', t => {
  const desk = local(t);
  const ops = operations(desk);
  const cancelled = ops.book('grove-b');
  const moved = ops.book('grove-c');
  const valid = ops.book('grove-d', 'driver');
  const movedOther = ops.book('grove-a', 'rider');
  const kit = storedKit(desk);
  ops.send('cancel', {key: cancelled.key, revision: 0});
  ops.send('move', {key: moved.key, revision: 0, slot: 'hall-c'});
  ops.send('move', {key: movedOther.key, revision: 0, slot: 'grove-b'});
  const result = desk.submit('reconcile', 'mixed-offline-batch', {records: [
    {pkg: kit.stored.id, digest: digestOf(kit.stored, cancelled.key), checkedAt: 475},
    {pkg: kit.stored.id, digest: digestOf(kit.stored, moved.key), checkedAt: 505},
    {pkg: kit.stored.id, digest: digestOf(kit.stored, valid.key), checkedAt: 535},
    {pkg: kit.stored.id, digest: digestOf(kit.stored, movedOther.key), checkedAt: 472},
  ]});
  assert.deepEqual(result.reconcile.map(row => [row.status, row.reason ?? null]), [
    ['rejected', 'remote_cancel'],
    ['rejected', 'remote_move'],
    ['enqueued', null],
    ['rejected', 'remote_move'],
  ]);
  assert.match(result.reconcile[1].message, /其他服务点/u);
  assert.match(result.reconcile[3].message, /其他班次/u);
  const queue = desk.door('grove');
  assert.deepEqual(queue.waiting.map(row => row.key), [valid.key]);
  assert.equal(queue.waiting[0].number, 1);
  assert.equal(desk.read(cancelled.key).state, 'cancelled');
  assert.equal(desk.read(moved.key).place.id, 'hall');
  assert.equal(desk.read(movedOther.key).slot, 'grove-b');
  assert.deepEqual(desk.door('hall').waiting, []);
});

test('reconcile refuses checks outside the frozen window and unknown packages', t => {
  const desk = local(t);
  const ops = operations(desk);
  const early = ops.book('grove-b');
  const late = ops.book('grove-c');
  const kit = storedKit(desk);
  const result = desk.submit('reconcile', 'bad-window-batch', {records: [
    {pkg: kit.stored.id, digest: digestOf(kit.stored, early.key), checkedAt: 469},
    {pkg: kit.stored.id, digest: digestOf(kit.stored, late.key), checkedAt: 541},
    {pkg: 'unknown-package', digest: 'b'.repeat(32), checkedAt: 480},
    {pkg: kit.stored.id, digest: 'a'.repeat(32), checkedAt: 480},
  ]});
  assert.deepEqual(result.reconcile.map(row => [row.status, row.reason]), [
    ['rejected', 'window_invalid'],
    ['rejected', 'window_invalid'],
    ['rejected', 'unknown_package'],
    ['rejected', 'unknown_ticket'],
  ]);
  assert.deepEqual(desk.door('grove').waiting, []);
  assert.throws(() => desk.submit('reconcile', 'empty-batch', {records: []}), {code: 'bad_batch'});
  assert.throws(() => desk.submit('reconcile', 'oversized-batch',
    {records: Array.from({length: 21}, () => ({pkg: kit.stored.id, digest: digestOf(kit.stored, early.key), checkedAt: 480}))}),
    {code: 'bad_batch'});
});

test('reconcile never rewinds issued numbers or in-progress and served tickets', t => {
  const desk = local(t);
  const ops = operations(desk);
  const served = ops.book('grove-b');
  const called = ops.book('grove-c');
  const kit = storedKit(desk);
  ops.advance(503);
  const first = ops.stage('arrive', served);
  const second = ops.stage('arrive', called);
  ops.stage('call', desk.read(served.key));
  const finished = ops.stage('finish', desk.read(served.key));
  assert.equal(finished.state, 'served');
  ops.stage('call', desk.read(called.key));
  const result = desk.submit('reconcile', 'protect-progress', {records: [
    {pkg: kit.stored.id, digest: digestOf(kit.stored, served.key), checkedAt: 475},
    {pkg: kit.stored.id, digest: digestOf(kit.stored, called.key), checkedAt: 503},
  ]});
  assert.deepEqual(result.reconcile.map(row => row.status), ['merged', 'merged']);
  assert.deepEqual(result.reconcile.map(row => row.number), [1, 2]);
  const door = desk.door('grove');
  assert.deepEqual(door.done.map(row => row.number), [1]);
  assert.deepEqual(door.active.map(row => row.number), [2]);
  ops.advance(575);
  const brief = desk.brief('grove', 'grove-b', 420, 575);
  assert.ok(brief.events.every(event => !event.offline));
});

test('offline arrivals appear in shift register, brief and printable card', t => {
  const desk = local(t);
  const ops = operations(desk);
  const ticket = ops.book('grove-b');
  const kit = storedKit(desk);
  desk.submit('reconcile', 'printed-offline-arrival', {
    records: [{pkg: kit.stored.id, digest: digestOf(kit.stored, ticket.key), checkedAt: 477}],
  });
  const register = desk.register('grove');
  const slot = register.slots.find(row => row.id === 'grove-b');
  assert.equal(slot.queued, 1);
  ops.advance(500);
  const brief = desk.brief('grove', 'grove-b', 420, 500);
  const arrival = brief.events.find(event => event.kind === 'arrive');
  assert.equal(arrival.at, 477);
  assert.equal(arrival.offline, true);
  const card = desk.printable(ticket.key);
  assert.match(card, /离线核正/u);
});

test('reconcile refuses a duplicate digest inside the same batch', t => {
  const desk = local(t);
  const ops = operations(desk);
  const ticket = ops.book('grove-b');
  const kit = storedKit(desk);
  const digest = digestOf(kit.stored, ticket.key);
  const result = desk.submit('reconcile', 'duplicate-in-batch', {records: [
    {pkg: kit.stored.id, digest, checkedAt: 475},
    {pkg: kit.stored.id, digest, checkedAt: 476},
  ]});
  assert.deepEqual(result.reconcile.map(row => row.status), ['enqueued', 'rejected']);
  assert.equal(result.reconcile[1].reason, 'duplicate_record');
  assert.deepEqual(desk.door('grove').waiting.map(row => row.number), [1]);
});

test('reconcile survives restart because kits and receipts persist in the database', async t => {
  const file = join(await temp(t), 'desk.sqlite');
  const {visits} = await import('../ledger/session.js');
  const first = visits(file);
  let key;
  let packageId;
  let digest;
  try {
    const made = first.submit('book', 'restart-book', {role: 'parcel', slot: 'grove-b'});
    key = made.ticket.key;
    const exposed = first.kit('grove');
    packageId = exposed.id;
    digest = digestOf(first.packageForTest(packageId), key);
  } finally {
    first.close();
  }
  const reopened = local(t, file);
  const output = reopened.submit('reconcile', 'restart-reconcile', {
    records: [{pkg: packageId, digest, checkedAt: 475}],
  });
  assert.equal(output.reconcile[0].status, 'enqueued');
  assert.equal(output.reconcile[0].number, 1);
  assert.equal(reopened.read(key).number, 1);
});
