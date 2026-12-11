import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright-core';
import {visits} from '../ledger/session.js';
import {portal} from '../ledger/http.js';
import {standard, trace, phases, stability} from './trace.js';

const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
const browser = await chromium.launch({args: ['--no-sandbox', '--disable-dev-shm-usage']});

async function setup(origin) {
  const post = (action, id, data) => origin + '' && fetch(origin + '/api/actions/' + action, {
    method: 'POST', headers: {'content-type': 'application/json', 'x-operation': id},
    body: JSON.stringify(data),
  }).then(async response => ({status: response.status, body: await response.json()}));
  const bookings = {};
  for (const [name, slot, role] of [
    ['valid', 'grove-b', 'parcel'],
    ['conflict', 'grove-c', 'parcel'],
    ['other', 'hall-a', 'rider'],
  ]) {
    const reply = await post('book', 'seed-' + name, {slot, role});
    assert.equal(reply.status, 201);
    bookings[name] = reply.body.ticket.key;
  }
  // 先推进到合法签到窗内，再断网
  const clock = await post('advance', 'seed-clock', {minute: 475});
  assert.equal(clock.body.now, 475);
  return bookings;
}

async function run(variant) {
  const model = visits(':memory:');
  const service = portal(model, resolve('dist', variant));
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const context = await browser.newContext({viewport: standard.viewport, isMobile: true,
    hasTouch: true, acceptDownloads: true});
  try {
    const origin = 'http://127.0.0.1:' + service.address().port;
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const logger = await trace(context, page, origin);
    const codes = await setup(origin);
    const leaked = [];
    page.on('response', async response => {
      const url = new URL(response.url());
      if (url.pathname.endsWith('/package')) {
        const text = await response.text();
        for (const key of Object.values(codes)) if (text.includes(key)) leaked.push({url: url.pathname, key});
        for (const entry of JSON.parse(text).entries) {
          for (const value of Object.values(entry)) {
            if (typeof value === 'string' && /^[a-f0-9]{16}$/u.test(value)) leaked.push({url: url.pathname, value});
          }
        }
      }
    });

    await page.goto(origin, {waitUntil: 'load'});
    await page.waitForTimeout(300);
    const entryRequests = logger.rows();
    assert.ok(entryRequests.every(row => row.category !== 'package'), '首屏不得拉取核验包');

    logger.boundary('staff');
    await page.getByRole('button', {name: '现场工作台'}).click();
    try {
      await page.locator('[data-desk]').first().waitFor({timeout: 10000});
    } catch (error) {
      console.error('DEBUG task html:', await page.locator('#task').innerHTML().catch(() => 'no-task'));
      console.error('DEBUG requests:', logger.rows().map(row => [row.path, row.status, row.error]));
      console.error('DEBUG errors:', errors);
      throw error;
    }

    logger.boundary('assist');
    await page.getByRole('button', {name: '协助签到'}).click();
    await page.locator('[data-offline-panel="grove"]').waitFor();

    logger.boundary('kit');
    await page.locator('[data-kit]').click();
    const kitResponse = await page.waitForResponse(reply => reply.url().endsWith('/package'));
    assert.equal(kitResponse.status(), 200);
    const kitBody = await kitResponse.json();
    for (const key of Object.values(codes)) assert.ok(!JSON.stringify(kitBody).includes(key));
    await page.getByText(/核验包已就绪/u).waitFor();

    logger.boundary('offline');
    await logger.setOffline(true);
    await page.locator('[data-net="offline"]').waitFor();

    const codeField = page.getByLabel('断网离线票号');
    const verify = async (code) => {
      await codeField.fill(code);
      await page.locator('[data-offline-verify]').click();
    };

    // 合法票：grove-b 签到窗 470–510，本地时钟 475
    await verify(codes.valid);
    await page.locator('[data-offline-ok]').waitFor();
    await page.locator('[data-pending-item]').waitFor();

    // 本机重复暂存拦截
    await verify(codes.valid);
    await page.locator('[data-offline-reject="duplicate"]').waitFor();

    // 未知代码
    await verify('0123456789abcdef');
    await page.locator('[data-offline-reject="unknown"]').waitFor();

    // 非本站票（hall-a 的票在 grove 包中带 station=hall）
    await verify(codes.other);
    await page.locator('[data-offline-reject="wrong_station"]').waitFor();

    // 未到签到窗：grove-c 窗 500–540，当前 475
    await verify(codes.conflict);
    await page.locator('[data-offline-reject="too_early"]').waitFor();

    // 刷新协助页/未清空前不得无故丢失：断网下直接核对浏览器本地存储中的待同步清单
    const persisted = await page.evaluate(() => JSON.parse(localStorage.getItem('visit-desk:grove')));
    assert.equal(persisted.pending.length, 1);
    assert.equal(persisted.pending[0].checkedAt, 475);
    // 本地存储绝不含任何 16 位原始到场代码明文，仅有 32 位摘要
    for (const key of Object.values(codes)) assert.ok(!JSON.stringify(persisted).includes(key));
    for (const item of persisted.pending) {
      for (const value of Object.values(item)) {
        if (typeof value === 'string') assert.ok(!/^[a-f0-9]{16}$/u.test(value), value);
      }
    }
    assert.equal(await page.locator('[data-pending-item]').count(), 1);
    assert.equal(await page.locator('[data-net="offline"]').count(), 1);

    // 推进本地时钟进 grove-c 签到窗后，冲突票通过离线核验并暂存
    await page.getByLabel('推进本地演示时钟').fill('08:25');
    await page.locator('[data-offline-clock]').click();
    await verify(codes.conflict);
    await page.locator('[data-offline-ok]').waitFor();
    assert.equal(await page.locator('[data-pending-item]').count(), 2);

    // 再推进到跨过 grove-b 结束时刻 510
    await page.getByLabel('推进本地演示时钟').fill('08:55');
    await page.locator('[data-offline-clock]').click();

    // 断网期间场外把冲突票改签到下午 hall-d（模拟家属在网端操作）
    const move = await fetch(origin + '/api/actions/move', {
      method: 'POST', headers: {'content-type': 'application/json', 'x-operation': 'family-move'},
      body: JSON.stringify({key: codes.conflict, revision: 0, slot: 'hall-d'}),
    });
    assert.equal(move.status, 201);
    // 复网前把服务器演示时钟也推过 grove-b 结束时刻，证明迟到提交仍按离线核验时点入队
    const late = await fetch(origin + '/api/actions/advance', {
      method: 'POST', headers: {'content-type': 'application/json', 'x-operation': 'server-late'},
      body: JSON.stringify({minute: 525}),
    });
    assert.equal(late.status, 201);

    logger.boundary('reconcile');
    await logger.setOffline(false);
    await page.locator('[data-net="online"]').waitFor();
    const batchRecords = await page.evaluate(() => {
      const raw = localStorage.getItem('visit-desk:grove');
      return JSON.parse(raw).pending.map(({pkg, digest, checkedAt}) => ({pkg, digest, checkedAt}));
    });
    const reconcileWait = page.waitForResponse(reply => reply.url().endsWith('/api/actions/reconcile'));
    await page.locator('[data-reconcile]').click();
    const reconcileResponse = await reconcileWait;
    assert.equal(reconcileResponse.status(), 201);
    const operationId = reconcileResponse.request().headers()['x-operation'];
    const receipt = await reconcileResponse.json();
    assert.deepEqual(receipt.reconcile.map(row => row.status), ['enqueued', 'rejected']);
    assert.equal(receipt.reconcile[0].number, 1);
    assert.equal(receipt.reconcile[1].reason, 'remote_move');
    await page.locator('[data-reconcile-done]').waitFor();
    const statuses = await page.locator('[data-synced-status]').evaluateAll(nodes =>
      nodes.map(node => node.getAttribute('data-synced-status')));
    assert.deepEqual(statuses, ['enqueued', 'rejected']);
    const reasons = await page.locator('[data-synced-reason]').evaluateAll(nodes =>
      nodes.map(node => node.getAttribute('data-synced-reason')));
    assert.deepEqual(reasons, ['remote_move']);

    // 弱网抖动重发同一批：同一 x-operation 幂等，返回原回执，不重复发号
    const replay = await fetch(origin + '/api/actions/reconcile', {
      method: 'POST', headers: {'content-type': 'application/json', 'x-operation': operationId},
      body: JSON.stringify({records: batchRecords}),
    });
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.reused, true);
    assert.deepEqual(replayBody.reconcile, receipt.reconcile);

    // 线上队列只有合法票一个号码，冲突票未在 grove 造席位
    const queue = await (await fetch(origin + '/api/desk/grove')).json();
    assert.deepEqual(queue.waiting.map(row => row.number), [1]);
    assert.equal(queue.waiting[0].key, codes.valid);

    // 预约卡办理记录可追溯离线核正
    const history = await (await fetch(origin + '/api/ticket/' + codes.valid + '/history')).json();
    const arrival = history.find(event => event.kind === 'arrive');
    assert.equal(arrival.at, 475);
    assert.equal(arrival.offline, true);

    // 推进演示时钟越过班次后再导小结，小结须能查清离线核正记录
    await fetch(origin + '/api/actions/advance', {
      method: 'POST', headers: {'content-type': 'application/json', 'x-operation': 'late-clock'},
      body: JSON.stringify({minute: 545}),
    });
    const sheet = await (await fetch(origin + '/api/report/grove/grove-b.txt?from=420&through=545')).text();
    assert.match(sheet, /签到（离线核正） · 1 号/u);

    const ending = await logger.metrics();
    assert.deepEqual(errors, []);
    assert.deepEqual(leaked, []);
    assert.equal(ending.display.viewport, 388);
    assert.equal(ending.display.content, 388);
    assert.ok(stability(ending.display.layout) <= .1);

    const requests = logger.rows();
    const buckets = phases(requests);
    assert.equal(buckets.entry?.package, undefined);
    assert.equal(buckets.assist?.package, undefined);
    assert.ok(requests.some(row => row.phase === 'kit' && row.category === 'package'));
    // 断网阶段不应产生任何成功的 API 网络请求
    const offlineCalls = requests.filter(row => row.phase === 'offline' && row.path.startsWith('/api/'));
    assert.deepEqual(offlineCalls, []);
    // 全程网络包不含 16 位明文到场代码（票面接口除外，该接口本就凭代码查票）
    const wireLeaks = requests.filter(row => row.path.endsWith('/package'));
    assert.ok(wireLeaks.length >= 1);

    return {buckets, layout: stability(ending.display.layout), width: ending.display.viewport,
      reconcile: receipt.reconcile, queue: queue.waiting.map(row => row.number),
      sheet: sheet.replace(/\n/gu, '|'), errors: errors.length, leaked: leaked.length};
  } finally {
    await context.close();
    await new Promise((resolve, reject) => service.close(error => error ? reject(error) : resolve()));
    model.close();
  }
}

try {
  const split = await run('split');
  const single = await run('single');
  const shape = rows => rows.map(({digest, ...row}) => row);
  assert.deepEqual(shape(single.reconcile), shape(split.reconcile));
  assert.deepEqual(single.queue, split.queue);
  assert.equal(single.sheet, split.sheet);
  const splitEntry = split.buckets.entry.script.wire;
  const singleEntry = single.buckets.entry.script.wire;
  assert.ok(splitEntry <= 10500, '拆包首屏脚本超 10500 字节: ' + splitEntry);
  assert.ok(splitEntry < singleEntry * .7, '拆包首屏未低于整包七成');
  const assistChunk = manifest.split.find(item => item.sources.includes('web/assist.js'));
  assert.ok(assistChunk?.url.startsWith('chunks/'));
  assert.ok(assistChunk.sources.includes('web/offline.js'), '离线引擎必须随协助页延迟加载');
  const mainChunk = manifest.split.find(item => item.url === 'main.js');
  assert.ok(!mainChunk.sources.includes('web/offline.js'), '离线引擎不得进入首屏脚本');
  console.log(JSON.stringify({
    standard, entryBytes: {split: splitEntry, single: singleEntry},
    split, single: {...single, sheet: split.sheet}, offlineChunk: assistChunk.url,
  }, null, 2));
} finally {
  await browser.close();
}
