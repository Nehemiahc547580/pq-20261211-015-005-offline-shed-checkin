import {call, operate, ReplyError} from './api.js';
import {button, el, form, group, h, hour, p, panel, parseHour} from './parts.js';
import {applyReconcile, batchOf, loadStore, stash, verifyCode} from './offline.js';

const labels = {
  booked: '尚未签到', queued: '等候中', called: '正在受理', served: '已办结',
  expired: '已过签到时段', cancelled: '已取消',
};
const outcomeText = {
  enqueued: row => '已入队本站现场队列 · 排队号 ' + row.number,
  merged: row => '已并入既有排队号 ' + row.number + '，未重复发号',
};

export function assist(host, place, signal, send, back) {
  const store = loadStore(place.id);
  const view = el('div', {'aria-live': 'polite'});
  const passCode = el('input', {name: 'code', required: true, pattern: '[a-f0-9]{16}',
    maxlength: 16, autocomplete: 'off', spellcheck: 'false'});
  const search = form(values => look(values.get('code')), el('label', {}, '到场代码', passCode),
    group(el('button', {type: 'submit'}, '核对票证'), button('回现场队列', back, {class: 'alt'})));

  const offlineCode = el('input', {name: 'offline-code', required: true, pattern: '[a-f0-9]{16}',
    maxlength: 16, autocomplete: 'off', spellcheck: 'false', 'aria-label': '断网离线票号'});
  const offlineNote = el('div', {'aria-live': 'polite'});
  const clockValue = el('input', {name: 'offline-minute', type: 'time'});
  const kitState = el('p', {class: 'muted', 'data-kit-state': true});
  const netState = el('p', {'data-net': navigator.onLine ? 'online' : 'offline'});
  const pendingBox = el('div', {});
  const syncedBox = el('div', {});
  const reconcileButton = button('复网批量核正', reconcile, {'data-reconcile': true});
  const verifyForm = form(values => offlineCheck(values.get('offline-code')),
    el('label', {}, '断网离线票号（断网时使用）', offlineCode),
    group(el('button', {type: 'submit', 'data-offline-verify': true}, '离线核验并暂存')));
  const clockForm = form(values => advanceClock(values.get('offline-minute')),
    el('label', {}, '推进本地演示时钟', clockValue),
    group(el('button', {type: 'submit', 'data-offline-clock': true}, '更新本地时间')));
  const offlinePanel = panel(
    h(3, '断网离线核验', {'data-offline-panel': place.id}), netState, kitState,
    group(button('获取/刷新本站核验包', fetchKit, {'data-kit': true, class: 'alt'})),
    clockForm, verifyForm, offlineNote,
    h(3, '待同步清单'), pendingBox, group(reconcileButton),
    group(button('清空已核正记录', clearSynced, {'data-clear-synced': true, class: 'alt'})),
    h(3, '复网核正结果'), syncedBox);

  host.replaceChildren(panel(h(2, place.name + ' · 协助签到'), search), offlinePanel, view);
  host.dataset.assistSite = place.id;
  renderOffline();
  window.addEventListener('online', refreshNet, {signal});
  window.addEventListener('offline', refreshNet, {signal});

  function refreshNet() {
    netState.textContent = navigator.onLine ? '网络已连接，可获取核验包或批量核正。' : '当前完全断网，仅可离线核验暂存。';
    netState.setAttribute('data-net', navigator.onLine ? 'online' : 'offline');
    reconcileButton.disabled = !navigator.onLine || store.pending.length === 0;
  }

  function renderOffline() {
    kitState.textContent = store.kit
      ? '核验包 ' + store.kit.id.slice(0, 8) + ' · 含 ' + store.kit.entries.length +
        ' 张有效预约快照 · 抓取时点 ' + hour(store.kit.now)
      : '尚未获取核验包：断网前请先联网获取，核验包不含任何到场代码明文。';
    clockValue.value = store.now() === null ? '' : hour(store.now());
    pendingBox.replaceChildren(store.pending.length
      ? el('ol', {class: 'timeline'}, ...store.pending.map(item => el('li', {'data-pending-item': item.digest},
        p(item.slot + ' · 核验时点 ' + hour(item.checkedAt)))))
      : p('暂无待同步记录。'));
    syncedBox.replaceChildren(store.results.length
      ? el('ol', {class: 'timeline'}, ...store.results.map(item => {
        const row = item.outcome;
        const text = row.status === 'rejected'
          ? '冲突驳回 · ' + row.message
          : outcomeText[row.status](row);
        return el('li', {'data-synced-item': item.digest,
          'data-synced-status': row.status, ...(row.reason ? {'data-synced-reason': row.reason} : {})},
        p(item.slot + ' · 核验时点 ' + hour(item.checkedAt)), p(text, row.status === 'rejected' ? {class: 'error'} : {}));
      }))
      : p('暂无核正结果。'));
    refreshNet();
  }

  async function fetchKit() {
    try {
      const kit = await call('desk/' + place.id + '/package', {signal});
      store.kit = kit;
      store.seedClock(kit.now);
      renderOffline();
      offlineNote.replaceChildren(p('核验包已就绪，可在完全断网下核验本站票证。'));
    } catch (error) {
      if (!signal.aborted) offlineNote.replaceChildren(p(error.message, {class: 'error'}));
    }
  }

  function advanceClock(value) {
    const minute = Number(parseHour(value));
    if (store.now() === null) {
      offlineNote.replaceChildren(p('请先获取核验包以建立本地时钟。', {class: 'error'}));
      return;
    }
    if (!(minute > store.now())) {
      offlineNote.replaceChildren(p('本地演示时钟只能向后推进。', {class: 'error'}));
      return;
    }
    store.advance(minute);
    renderOffline();
    offlineNote.replaceChildren(p('本地演示时钟已推进至 ' + hour(minute) + '。'));
  }

  async function offlineCheck(code) {
    try {
      const outcome = await verifyCode(store, code.trim().toLowerCase());
      if (!outcome.ok) {
        offlineNote.replaceChildren(p(outcome.message, {class: 'error', 'data-offline-reject': outcome.reason}));
        return;
      }
      stash(store, outcome);
      renderOffline();
      offlineNote.replaceChildren(p('核验通过，已连同核验时点 ' + hour(outcome.checkedAt) +
        ' 暂存进待同步清单。', {'data-offline-ok': true}));
    } catch (error) {
      offlineNote.replaceChildren(p(error.message, {class: 'error'}));
    }
  }

  async function reconcile() {
    if (!navigator.onLine) {
      offlineNote.replaceChildren(p('仍处于断网状态，无法发起批量核正。', {class: 'error'}));
      return;
    }
    if (!store.pending.length) return;
    store.operation ??= crypto.randomUUID();
    store.save();
    reconcileButton.disabled = true;
    try {
      const output = await operate('reconcile', store.operation, batchOf(store));
      applyReconcile(store, output.reconcile);
      renderOffline();
      offlineNote.replaceChildren(p('批量核正完成，结果见下方清单。', {'data-reconcile-done': true}));
    } catch (error) {
      if (error instanceof ReplyError) {
        offlineNote.replaceChildren(p('核正请求未确认：' + error.message + '，可保持同一办理号重试。',
          {class: 'error'}));
      } else if (!signal.aborted) offlineNote.replaceChildren(p(error.message, {class: 'error'}));
      reconcileButton.disabled = false;
    }
  }

  function clearSynced() {
    store.clearSynced();
    renderOffline();
    offlineNote.replaceChildren(p('已清空本机核正记录与待同步清单。'));
  }

  function render(ticket, rule) {
    const same = ticket.place.id === place.id;
    const note = same ? '到场站点与预约一致。' : '此票应在 ' + ticket.place.name + ' 签到。';
    const timing = rule.opens === undefined ? '' : '签到窗口 ' + hour(rule.opens) + '–' + hour(rule.until);
    const status = ticket.number ? '号码 ' + ticket.number + ' · ' + labels[ticket.state] : labels[ticket.state];
    const working = panel(h(3, status, {'data-assist-state': ticket.state}),
      p(note), p(ticket.time + ' · ' + ticket.roleName),
      p(timing, {class: 'muted'}));
    if (same && rule.allowed) {
      working.append(group(button('为此票签到', () => send('arrive',
        {key: ticket.key, station: place.id, revision: ticket.revision}, () => look(ticket.key)),
      {'data-assist-arrive': true})));
    }
    if (same && rule.ahead !== undefined) working.append(p('前方还有 ' + rule.ahead + ' 位。'));
    view.replaceChildren(working);
  }

  let query;
  async function look(key) {
    query?.abort();
    query = new AbortController();
    const active = AbortSignal.any([signal, query.signal]);
    view.textContent = '正在核对预约…';
    try {
      const result = await call('ticket/' + key + '/arrival', {signal: active});
      if (!active.aborted) render(result.ticket, result.arrival);
    } catch (error) {
      if (!active.aborted) view.textContent = error.message;
    }
  }
}
