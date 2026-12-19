import { LANGUAGE_KEY, setLanguage, getLanguage, t } from './i18n.js';
import { INSTRUMENTS, fetchQuotes, fetchHistory, convertGold, instrumentFor, validInstrumentIds, MAX_FAVORITES, quoteAgeDays, FX_MAX_AGE_MS, isFreshFxPublication } from './market-data.js';
import { createWatchlist } from './watchlist.js';
import { setupDiscovery } from './market-discovery.js';
import { setupPasswordMenu } from './account-password.js';

const root = document.documentElement;
const darkScheme = matchMedia('(prefers-color-scheme: dark)');
const theme = () => root.dataset.theme || (darkScheme.matches ? 'dark' : 'light');
const price = (instrument, value) => new Intl.NumberFormat(getLanguage(), { minimumFractionDigits: instrument.digits, maximumFractionDigits: instrument.digits }).format(value);
const make = (tag, className, text) => { const el = document.createElement(tag); if (className) el.className = className; if (text !== undefined) el.textContent = text; return el; };
const freshPublication = quote => isFreshFxPublication(quote?.asOf);

// One feed per page. At most two quote requests at once, never overlapping
// refreshes; bounded requests, abort on hide/navigation, no persisted fake quotes.
function createFeed(render, instruments = INSTRUMENTS, afterRefresh = () => {}) {
  const state = { quotes: new Map(), missing: new Set(), loading: false, received: 0 };
  let running = false, timer, controller, expiryTimer, pending = false;
  const selection = () => typeof instruments === 'function' ? instruments() : instruments;
  function paint() {
    clearTimeout(expiryTimer);
    const exchange = state.quotes.get('usd-cnh');
    if (exchange && freshPublication(exchange)) expiryTimer = setTimeout(paint, Date.parse(`${exchange.asOf}T00:00:00Z`) + FX_MAX_AGE_MS - Date.now());
    render(state);
  }
  async function refresh() {
    if (!running || document.hidden) return;
    if (state.loading) { pending = true; return; }
    if (!navigator.onLine) { paint(); return; }
    pending = false;
    const requested = selection();
    clearTimeout(timer);
    controller = new AbortController();
    const signal = controller.signal;
    state.loading = true;
    paint();
    try {
      const result = await fetchQuotes({ signal, instruments: requested });
      if (signal.aborted) return;
      state.missing = new Set(requested.filter(i => !result.quotes.has(i.id)).map(i => i.id));
      const retained = new Set(selection().map(instrument => instrument.id));
      for (const id of state.quotes.keys()) if (!retained.has(id)) state.quotes.delete(id);
      for (const [id, q] of result.quotes) if (retained.has(id)) state.quotes.set(id, q);
      state.received = Date.now();
    } finally {
      state.loading = false;
      if (!signal.aborted) { paint(); afterRefresh(); }
      if (running && !document.hidden) timer = setTimeout(refresh, signal.aborted || pending ? 0 : 60000);
    }
  }
  function start() {
    running = true;
    paint();
    if (!state.received || Date.now() - state.received >= 60000) void refresh();
    else { clearTimeout(timer); timer = setTimeout(refresh, 60000 - (Date.now() - state.received)); }
  }
  function stop() { running = false; clearTimeout(timer); clearTimeout(expiryTimer); controller?.abort(); }
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(timer); clearTimeout(expiryTimer); controller?.abort(); } else if (running) start(); });
  window.addEventListener('offline', () => { controller?.abort(); state.missing = new Set(selection().map(i => i.id)); paint(); });
  window.addEventListener('online', () => { if (running) void refresh(); });
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', event => { if (event.persisted) start(); });
  return { state, start, stop, refresh };
}
function quoteStatus(state, id) {
  if (!navigator.onLine) return state.quotes.has(id) ? t('离线 · 保留上次报价', 'Offline · Last quote') : t('离线 · 暂无报价', 'Offline · No quote');
  if (state.missing.has(id)) return state.quotes.has(id) ? t('更新失败 · 保留上次报价', 'Update failed · Last quote') : t('报价暂不可用', 'Quote unavailable');
  if (!state.quotes.has(id)) return t('加载中…', 'Loading…');
  const instrument = instrumentFor(id);
  if (instrument?.daily) {
    const quote = state.quotes.get(id);
    if (!isFreshFxPublication(quote?.asOf)) return t('参考数据已过期 · 保留上次报价', 'Reference expired · Last quote');
    return quote.asOf === new Date(Date.now()).toISOString().slice(0, 10)
      ? t('日频参考 · 非实时汇率', 'Daily reference · Not live FX')
      : t('日频参考 · 最新已发布快照', 'Daily reference · Latest published snapshot');
  }
  const label = instrument?.kind === 'yield' ? t('日频参考', 'Daily reference') : t('可能延迟', 'May be delayed');
  const days = quoteAgeDays(instrument,state.quotes.get(id));
  return days >= 3 ? `${label} · ${t(`源日期距今 ${days} 天（可能休市）`,`Source date ${days} days ago (market may be closed)`)}` : label;
}
function dailyChange(instrument, q) {
  const value = instrument.kind === 'yield' ? q?.changeBp : q?.changePercent;
  if (value == null) return '—';
  const formatted = new Intl.NumberFormat(getLanguage(), { minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero' }).format(value);
  return `${formatted}${instrument.kind === 'yield' ? ' BP' : '%'}`;
}

function setupHome(container) {
  const defaults = ['shanghai', 'nasdaq', 'gold'].map(id => INSTRUMENTS.find(i => i.id === id));
  const list = make('dl', 'market-home-list');
  const rows = defaults.map(instrument => {
    const row = make('div', 'market-home-row');
    const name = make('dt');
    const value = make('dd', '', '—');
    row.append(name, value); list.append(row);
    return { instrument, name, value };
  });
  const status = document.querySelector('#market-home-status');
  container.replaceChildren(list);
  function render(state) {
    for (const { instrument, name, value } of rows) {
      name.textContent = t(...instrument.name);
      const q = state.quotes.get(instrument.id);
      value.textContent = q ? price(instrument, q.price) : '—';
      value.title = q ? `${t(...instrument.unit)} · ${q.asOf} (${instrument.timeZone}) · ${quoteStatus(state, instrument.id)}` : quoteStatus(state, instrument.id);
    }
    status.textContent = !navigator.onLine ? t('离线', 'Offline') : state.missing.size ? t('部分报价更新失败', 'Some quotes unavailable') : t('可能延迟', 'May be delayed');
  }
  const feed = createFeed(render, defaults);
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) feed.start(); else feed.stop();
  });
  observer.observe(container.parentElement);
  new MutationObserver(() => render(feed.state)).observe(root, { attributes: true, attributeFilter: ['lang'] });
  render(feed.state);
}

// The current daily bar may still be open.
function renderHistory(container, points, instrument) {
  container.replaceChildren();
  const heading = make('h3', '', t('最近 60 个交易日日线走势', 'Last 60 trading-day prices'));
  container.append(heading);
  if (points.length < 2) { container.append(make('p', 'hint', t('历史数据暂不可用', 'History unavailable'))); return; }
  if (instrument.kind === 'security') container.append(make('p','hint',t('未复权日线，不含分红再投；拆股、分红等可能产生价格跳变。','Unadjusted daily prices; excludes reinvested dividends. Splits and distributions may cause price jumps.')));
  const values = points.map(p => p.close), min = Math.min(...values), max = Math.max(...values), span = max - min || 1;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const width = Math.max(300, Math.min(680, container.clientWidth));
  svg.setAttribute('viewBox', `0 0 ${width} 240`);
  svg.setAttribute('role', 'group');
  svg.setAttribute('aria-label', `${t(...instrument.name)} ${t('日线走势', 'daily prices')}`);
  const x = i => 58 + i / (points.length - 1) * (width - 74);
  const y = value => 202 - (value - min) / span * 182;
  const part = (tag, attributes, text) => {
    const el = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, value);
    if (text !== undefined) el.textContent = text;
    svg.append(el); return el;
  };
  for (const value of [min, (min + max) / 2, max]) {
    part('line', { x1: 58, x2: width - 16, y1: y(value), y2: y(value), class: 'market-gridline' });
    part('text', { x: 52, y: y(value) + 4, 'text-anchor': 'end', class: 'market-axis' }, new Intl.NumberFormat(getLanguage(), { maximumFractionDigits: instrument.group === 2 ? instrument.digits : 0 }).format(value));
  }
  part('path', { d: points.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p.close)}`).join(' '), class: 'market-history-line' });
  const crosshair = part('line', { x1: 0, x2: 0, y1: 16, y2: 204, class: 'market-crosshair', visibility: 'hidden' });
  const tooltip = make('output', 'market-chart-tooltip', t('触碰数据点查看日期和日线价格', 'Point to a date to see its daily price'));
  points.forEach((p, i) => {
    const hit = part('circle', { cx: x(i), cy: y(p.close), r: 8, tabindex: 0, class: 'market-history-hit', 'aria-label': `${p.date}: ${price(instrument, p.close)}` });
    function show() { tooltip.textContent = `${p.date} · ${price(instrument, p.close)} ${t(...instrument.unit)}`; crosshair.setAttribute('x1', x(i)); crosshair.setAttribute('x2', x(i)); crosshair.setAttribute('visibility', 'visible'); }
    hit.addEventListener('pointerenter', show); hit.addEventListener('focus', show); hit.addEventListener('click', show);
  });
  part('text', { x: 58, y: 229, class: 'market-axis' }, points[0].date);
  part('text', { x: width - 16, y: 229, 'text-anchor': 'end', class: 'market-axis' }, points.at(-1).date);
  const details = make('details', 'market-data-table');
  details.append(make('summary', '', t('查看日线数据', 'View daily price data')));
  const table = make('table');
  const header = make('tr'); header.append(make('th', '', t('日期', 'Date')), make('th', '', `${t('收盘 / 最新', 'Close / latest')} (${t(...instrument.unit)})`));
  const thead = make('thead'); thead.append(header); const tbody = make('tbody');
  for (const p of [...points].reverse()) { const row = make('tr'); row.append(make('td', '', p.date), make('td', '', price(instrument, p.close))); tbody.append(row); }
  table.append(thead, tbody); details.append(table);
  container.append(svg, tooltip, make('p', 'hint', t('当日未收盘时，最后一点为最新价；其余为历史收盘价。', 'When the session is open, the last point is the latest price; other points are historical closes.')), details);
}

function setupAccountHeader(onChange = () => {}) {
  let passwordUI;
  const model = createWatchlist({ origin: location.origin, onChange: () => { render(); onChange(); } });
  const incoming = new URLSearchParams(location.search).get('import');
  const handedOff = incoming ? incoming.split(',') : [];
  let imported = incoming !== null && incoming.length <= 2048 && validInstrumentIds(handedOff) ? [...new Set(handedOff)] : null;
  const login = document.querySelector('#market-account-login');
  const sync = document.querySelector('#market-account-sync');
  const importButton = document.querySelector('#market-account-import');
  const logout = document.querySelector('#market-account-logout');
  const accountStatus = document.querySelector('#market-account-status');
  const accountNote = document.querySelector('#market-account-note');
  const host = document.querySelector('.account-header');
  const avatar = document.querySelector('#market-account-avatar');
  const initial = make('span');
  initial.setAttribute('aria-hidden', 'true');
  const image = make('img');
  image.alt = '';
  image.width = image.height = 40;
  image.referrerPolicy = 'no-referrer';
  image.hidden = true;
  image.addEventListener('load', () => { image.hidden = image.currentSrc !== model.user?.image || !image.naturalWidth; });
  image.addEventListener('error', () => { image.hidden = true; });
  avatar.append(initial, image);
  const menu = document.querySelector('#market-account-menu');
  const adminLink = make('a');
  adminLink.href = 'admin.html';
  adminLink.hidden = true;
  function close(focus = false) {
    if (passwordUI && !passwordUI.canClose()) return;
    passwordUI?.closed();
    menu.hidden = true;
    avatar.setAttribute('aria-expanded', 'false');
    login.setAttribute('aria-expanded', 'false');
    if (focus) (model.user ? avatar : login).focus();
  }
  function toggle() {
    if (!menu.hidden && passwordUI && !passwordUI.canClose()) return;
    const open = menu.hidden;
    menu.hidden = !open;
    (model.user ? avatar : login).setAttribute('aria-expanded', String(open));
    if (!open) passwordUI?.closed();
    if (open) {
      // Proof lookup temporarily disables controls; keep focus on a stable target.
      menu.tabIndex = -1;
      menu.focus();
      void passwordUI?.opened().then(() => {
        if (!menu.hidden && document.activeElement === menu) menu.querySelector('input:not(:disabled), button:not([hidden]):not(:disabled)')?.focus();
      });
    }
  }
  avatar.addEventListener('click', toggle);
  document.addEventListener('click', event => { if (!host.contains(event.target)) close(); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) { event.preventDefault(); close(true); }
  });
  host.addEventListener('focusout', event => { if (event.relatedTarget && !host.contains(event.relatedTarget)) close(); });
  function render() {
    const signedOut = !model.user && !avatar.hidden;
    const remote = model.accountOrigin && model.accountOrigin !== location.origin;
    login.hidden = Boolean(model.user);
    avatar.hidden = !model.user;
    initial.textContent = Array.from(model.user?.name.trim() || '?')[0].toLocaleUpperCase();
    const source = model.user?.image ?? null;
    if (image.getAttribute('src') !== source) {
      image.hidden = true;
      if (source) image.src = source;
      else image.removeAttribute('src');
    }
    avatar.setAttribute('aria-label', model.user ? `${model.user.name} · ${t('账户菜单', 'Account menu')}` : t('账户菜单', 'Account menu'));
    importButton.hidden = logout.hidden = !model.user;
    adminLink.hidden = model.user?.isAdmin !== true;
    if (adminLink.hidden) adminLink.remove();
    else if (!adminLink.isConnected) menu.querySelector('.account-menu__actions').append(adminLink);
    adminLink.textContent = t('管理后台', 'Admin console');
    // The menu trigger stays focusable even while its request gate is busy.
    login.disabled = false;
    for (const button of [sync, importButton, logout]) button.disabled = model.busy || !navigator.onLine;
    importButton.disabled ||= !model.ready;
    document.querySelector('#market-account-login-label').textContent = t('登录', 'Sign in');
    login.setAttribute('aria-label', remote ? t('前往账户登录与云同步', 'Open account sign-in and cloud sync') : t('账户菜单', 'Account menu'));
    login.title = login.getAttribute('aria-label');
    sync.textContent = model.user ? t('同步自选', 'Sync favorites') : t('检查连接', 'Check connection');
    importButton.textContent = imported ? t('导入原站点自选', 'Import favorites from the original site') : t('导入本机自选', 'Import this browser’s favorites');
    logout.textContent = t('退出登录', 'Sign out');
    accountNote.textContent = model.user ? t('自选仅同步品种；账号与会话单独保存。退出后恢复本机自选，不自动覆盖或合并。', 'Only favorite IDs are synced; account and session records are stored separately. Signing out restores guest favorites; imports are explicit.') : remote ? t('登录将在独立的云同步站点完成；当前本机自选可随跳转带入，登录后再确认导入。', 'Sign-in opens the separate cloud-sync site. You can confirm importing these guest favorites after signing in.') : t('无需登录也能使用；账户服务未配置或不可用时，本机自选不受影响。', 'Guest mode works without sign-in, even when the account service is unconfigured or unavailable.');
    accountStatus.textContent = !navigator.onLine ? model.user ? t('离线 · 云端自选只读，联网后重新同步', 'Offline · Cloud favorites are read-only until reconnected') : t('离线 · 使用本机自选', 'Offline · Using guest favorites') : model.busy ? t('正在连接或同步…', 'Connecting or syncing…') : model.status === 'limit' ? t(`最多 ${MAX_FAVORITES} 项，请先移除再导入或添加。`, `Limit of ${MAX_FAVORITES} favorites. Remove some before importing or adding.`) : model.status === 'error' ? model.user ? t('同步失败 · 未确认保存，请重试', 'Sync failed · Save unconfirmed; retry') : t('账户连接失败 · 本机自选仍可使用', 'Account unavailable · Guest favorites still work') : model.status === 'expired' ? t('登录已过期 · 已恢复本机自选，请重新登录', 'Session expired · Guest favorites restored; sign in again') : model.user ? `${model.user.name} · ${t('自选已同步', 'Favorites synced')}` : model.accountOrigin ? t('未登录 · 使用本机自选', 'Signed out · Using guest favorites') : t('本机自选 · 云同步尚未配置', 'Guest favorites · Cloud sync is not configured');
    if (new URLSearchParams(location.search).get('login') === 'error' && !model.user) accountStatus.textContent = t('GitHub 登录未完成，请重试；本机自选不受影响。', 'GitHub sign-in did not complete. Retry; guest favorites are unchanged.');
    if (new URLSearchParams(location.search).get('recovery') === 'error' && !model.user) accountStatus.textContent = t('GitHub 邮箱验证未完成，请重新发起找回。', 'GitHub email verification did not complete. Restart recovery.');
    passwordUI?.render();
    if (!menu.hidden) (model.user ? avatar : login).setAttribute('aria-expanded', 'true');
    if (signedOut && !menu.hidden) close(host.contains(document.activeElement));
  }
  passwordUI = setupPasswordMenu({ menu, model, close, githubLogin: async () => {
    const target = await model.login(imported ?? model.localIds);
    if (target) location.assign(target);
    else accountStatus.textContent = t('GitHub 登录未完成，请稍后重试。', 'GitHub sign-in did not complete. Try again later.');
    return Boolean(target);
  } });
  login.addEventListener('click', () => {
    if (model.accountOrigin && model.accountOrigin !== location.origin) {
      const target = new URL('market.html', `${model.accountOrigin}/`);
      target.searchParams.set('import', model.localIds.join(','));
      location.assign(target.href);
    } else toggle();
  });
  sync.addEventListener('click', () => { void model.connect(); });
  importButton.addEventListener('click', async () => {
    if (await model.importLocal(imported ?? model.localIds)) {
      imported = null;
      const url = new URL(location.href);
      url.searchParams.delete('import');
      history.replaceState(null, '', url);
      render();
    }
  });
  logout.addEventListener('click', async () => { if (await model.logout()) close(true); });
  window.addEventListener('offline', render);
  window.addEventListener('online', () => { void model.connect(); });
  window.addEventListener('pagehide', () => model.stop());
  document.addEventListener('visibilitychange', () => { if (document.hidden) model.stop(); });
  window.addEventListener('pageshow', event => { if (event.persisted) void model.connect(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void model.connect(); });
  new MutationObserver(render).observe(root, { attributes: true, attributeFilter: ['lang'] });
  render();
  void model.connect().then(() => {
    const recovery = new URLSearchParams(location.search).get('recovery');
    if (!model.user && model.accountOrigin === location.origin && ['github', 'error'].includes(recovery) && menu.hidden) toggle();
  });
  return model;
}

function setupOverview(model, instruments) {
  let showAll = false, latestState;
  const body = document.querySelector('#market-overview-rows');
  const favoriteFilter = document.querySelector('#market-filter-favorites');
  const allFilter = document.querySelector('#market-filter-all');
  const rows = new Map();
  function addRow(instrument) {
    const row = make('tr'); row.dataset.instrument = instrument.id;
    const heading = make('th'); heading.scope = 'row';
    const link = make('a'); link.href = `#${instrument.id}`;
    link.addEventListener('click', () => { if (location.hash === link.hash) document.querySelector('#market-active').focus(); });
    const timestamp = make('small'); timestamp.title = instrument.timeZone;
    heading.append(link, timestamp);
    const quoteCell = make('td'), value = make('span', 'market-overview-price'), unit = make('small');
    quoteCell.append(value, unit);
    const dailyCell = make('td'), change = make('span', 'market-overview-change'), status = make('small');
    dailyCell.append(change, status);
    const favoriteCell = make('td'), button = make('button'); button.type = 'button'; button.dataset.favoriteId = instrument.id;
    button.addEventListener('click', async () => {
      await model.toggle(instrument.id);
      if (row.hidden || !row.isConnected) favoriteFilter.focus();
    });
    favoriteCell.append(button); row.append(heading, quoteCell, dailyCell, favoriteCell); body.append(row);
    rows.set(instrument.id, { row, link, timestamp, value, unit, change, status, button });
  }
  function render(state) {
    latestState = state;
    const favorites = new Set(model.ids), selection = instruments();
    const ids = new Set(selection.map(instrument => instrument.id));
    for (const [id, elements] of rows) if (!ids.has(id)) { elements.row.remove(); rows.delete(id); }
    for (const instrument of selection) {
      if (!rows.has(instrument.id)) addRow(instrument);
      const {row,link,timestamp,value,unit,change,status,button} = rows.get(instrument.id);
      const q = state.quotes.get(instrument.id), selected = favorites.has(instrument.id);
      row.hidden = !showAll && !selected;
      link.textContent = t(...instrument.name);
      timestamp.textContent = q?.asOf || '—';
      value.textContent = q ? price(instrument, q.price) : '—';
      unit.textContent = t(...instrument.unit);
      change.textContent = dailyChange(instrument, q);
      status.textContent = quoteStatus(state, instrument.id);
      button.disabled = Boolean(model.user && (!model.ready || model.busy || !navigator.onLine)) || (!selected && instrument.kind === 'security' && (!q || !navigator.onLine));
      button.textContent = selected ? t('已选', 'Saved') : t('添加', 'Add');
      button.setAttribute('aria-pressed', String(selected));
      button.setAttribute('aria-label', `${selected ? t('取消自选', 'Remove favorite') : t('加入自选', 'Add favorite')} · ${t(...instrument.name)}`);
    }
    document.querySelector('#market-watchlist-status').textContent = model.status === 'limit' ? t(`最多 ${MAX_FAVORITES} 项，请先移除再添加或导入。`,`Limit of ${MAX_FAVORITES} favorites. Remove some before adding or importing.`) : model.status === 'error' && model.user ? t('保存未确认，请在账户菜单重试同步。','Save unconfirmed. Retry sync in the account menu.') : `${favorites.size} / ${MAX_FAVORITES} · ${model.user ? t('云端自选','Cloud favorites') : t('本机自选','Guest favorites')}`;
    favoriteFilter.setAttribute('aria-pressed', String(!showAll));
    allFilter.setAttribute('aria-pressed', String(showAll));
    document.querySelector('#market-overview-empty').hidden = showAll || favorites.size > 0 || Boolean(model.user && !model.ready);
  }
  favoriteFilter.addEventListener('click', () => { showAll = false; render(latestState); });
  allFilter.addEventListener('click', () => { showAll = true; render(latestState); });
  return render;
}

function setupGoldConverter() {
  const grams = document.querySelector('#market-gold-grams');
  const perGram = document.querySelector('#market-gold-per-gram');
  const total = document.querySelector('#market-gold-total');
  const status = document.querySelector('#market-gold-status');
  const times = document.querySelector('#market-gold-times');
  let latestState;
  function render(state) {
    latestState = state;
    const gold = state.quotes.get('gold'), exchange = state.quotes.get('usd-cnh');
    const expired = exchange && !freshPublication(exchange);
    const unavailable = expired || !navigator.onLine || ['gold', 'usd-cnh'].some(id => state.missing.has(id));
    const rate = !unavailable && gold && exchange ? convertGold(gold.price, exchange.price, 1) : null;
    const amount = rate ? convertGold(gold.price, exchange.price, grams.valueAsNumber) : null;
    const format = value => new Intl.NumberFormat(getLanguage(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
    perGram.textContent = rate ? format(rate.perGram) : '—';
    total.textContent = amount ? format(amount.total) : '—';
    if (!navigator.onLine) status.textContent = t('离线，暂不换算；联网后自动更新。', 'Offline; conversion is paused until reconnected.');
    else if (expired) status.textContent = t('汇率快照已超过 48 小时未更新，暂不换算；等待最新快照。', 'FX snapshot is over 48 hours old. Conversion paused until a newer snapshot is available.');
    else if (unavailable) status.textContent = t('金价或汇率更新失败，暂不换算，避免混用新旧报价。', 'Gold or FX update failed. Conversion paused to avoid mixing old and new quotes.');
    else if (!rate) status.textContent = state.loading ? t('正在获取金价和汇率…', 'Loading gold and FX quotes…') : t('金价或离岸汇率暂不可用。', 'Gold or offshore FX quote unavailable.');
    else if (!amount) status.textContent = t('请输入大于 0 克的有效重量。', 'Enter a valid weight greater than 0 grams.');
    else status.textContent = state.loading ? t('正在更新，当前为上次估算。', 'Updating; showing the previous estimate.') : t('采用离岸汇率日频参考值估算，非实时换汇价。', 'Estimated using a daily offshore FX reference, not a live exchange rate.');
    times.textContent = `${t('金价时间', 'Gold time')}: ${gold?.asOf || '—'} (Asia/Shanghai)\n${t('USD/CNH 数据发布日期 (UTC)', 'USD/CNH publication date (UTC)')}: ${exchange?.asOf || '—'}\n${t('发布日期不是市场报价时刻；两项来源并非同一时刻。', 'Publication dates are not market quote times; sources are not synchronized.')}`;
  }
  grams.addEventListener('input', () => render(latestState));
  return render;
}

function setupMarket(terminal) {
  try {
    setLanguage(localStorage.getItem(LANGUAGE_KEY));
    const stored = localStorage.getItem('cal:theme');
    if (stored === 'light' || stored === 'dark') root.dataset.theme = stored;
  } catch { /* preferences are optional */ }
  const nav = document.querySelector('#market-watchlist');
  const languageButton = document.querySelector('#market-language');
  const chart = document.querySelector('#market-chart');
  const fallback = document.querySelector('#market-source');
  const labels = [...document.querySelectorAll('[data-market-en]')].map(el => [el, [el.textContent, el.dataset.marketEn]]);
  let feed, renderDiscovery = () => {}, favoriteIds;
  const model = setupAccountHeader(() => {
    if (!feed) return;
    renderQuote(feed.state); renderDiscovery();
    const ids = model.ids.join(',');
    if (ids !== favoriteIds) { favoriteIds = ids; void feed.refresh(); }
  });
  const active = () => instrumentFor(location.hash.slice(1),feed?.state.quotes.get(location.hash.slice(1))) || INSTRUMENTS[1];
  const selection = () => [...new Set([...INSTRUMENTS.map(instrument=>instrument.id),...model.ids,active().id])].map(id=>instrumentFor(id,feed?.state.quotes.get(id)));
  const renderOverview = setupOverview(model,selection);
  const renderGold = setupGoldConverter();
  const links = new Map();
  const historyCache = new Map();
  let historyRequest, generation = 0;
  for (const [index, name] of [['0', ['股指','Indices']], ['1',['商品','Commodities']], ['2',['外汇','FX']], ['3',['国债收益率','Treasury yields']]]) {
    const group = make('section'), heading = make('h3'), list = make('ul');
    labels.push([heading, name]);
    for (const instrument of INSTRUMENTS.filter(i => i.group === Number(index))) {
      const row = make('li'), link = make('a'); link.href = `#${instrument.id}`;
      link.addEventListener('click', () => { if (location.hash === link.hash) document.querySelector('#market-active').focus(); });
      labels.push([link, instrument.name]); links.set(instrument.id, link); row.append(link); list.append(row);
    }
    group.append(heading, list); nav.append(group);
  }
  const securities = make('section'), securitiesHeading = make('h3'), securitiesList = make('ul');
  securities.append(securitiesHeading,securitiesList); nav.append(securities);
  labels.push([securitiesHeading,['证券与基金','Securities and funds']]);
  function syncSecurities() {
    const instruments = selection().filter(instrument=>instrument.kind==='security');
    const ids = new Set(instruments.map(instrument=>instrument.id));
    for (const [id,link] of links) if (instrumentFor(id)?.kind==='security' && !ids.has(id)) { link.closest('li').remove(); links.delete(id); historyCache.delete(id); }
    for (const instrument of instruments) {
      if (!links.has(instrument.id)) {
        const row = make('li'), link = make('a'); link.href=`#${instrument.id}`;
        link.addEventListener('click',()=>{if(location.hash===link.hash)document.querySelector('#market-active').focus();});
        row.append(link); securitiesList.append(row); links.set(instrument.id,link);
      }
      links.get(instrument.id).textContent=t(...instrument.name);
    }
    securities.hidden = !instruments.length;
  }
  function renderQuote(state) {
    syncSecurities();
    renderOverview(state);
    renderGold(state);
    const instrument = active(), q = state.quotes.get(instrument.id);
    document.querySelector('#market-active').textContent = t(...instrument.name);
    document.querySelector('#market-symbol').textContent = instrument.code;
    fallback.href = instrument.sourceUrl; fallback.textContent = `${t('来源','Source')}: ${t(...instrument.source)}`;
    document.querySelector('#market-price').textContent = q ? price(instrument, q.price) : '—';
    document.querySelector('#market-unit').textContent = t(...instrument.unit);
    if (instrument.kind === 'yield') {
      document.querySelector('#market-daily').textContent = q?.changeBp != null ? `${t('较上一有效数据日', 'vs previous observation')} ${dailyChange(instrument, q)} (${q.previousAsOf})` : t('暂无可比前值', 'No previous observation');
      document.querySelector('#market-quote-time').textContent = q ? `${t('数据日期', 'Observation date')}: ${q.asOf}` : '';
    } else {
      const baseline = instrument.id === 'wti' ? t('较前结算', 'vs previous settlement') : t('较前收盘', 'vs previous close');
      document.querySelector('#market-daily').textContent = q?.changePercent != null ? `${baseline} ${q.change >= 0 ? '+' : ''}${price(instrument, q.change)} (${q.changePercent >= 0 ? '+' : ''}${q.changePercent.toFixed(2)}%)` : t('暂无可比前值', 'No previous observation');
      document.querySelector('#market-quote-time').textContent = q ? instrument.daily ? `${t('数据发布日期 (UTC)', 'Publication date (UTC)')}: ${q.asOf}` : `${t('报价时间', 'Quote time')}: ${q.asOf} (${instrument.timeZone})` : '';
    }
    document.querySelector('#market-quote-status').textContent = quoteStatus(state, instrument.id);
    document.querySelector('#market-refresh').disabled = state.loading || !navigator.onLine;
  }
  feed = createFeed(renderQuote, selection, () => {
    const instrument = active(), cached = historyCache.get(instrument.id);
    if (instrument.history && !historyRequest && (!cached || Date.now() - cached.at >= 300000)) void renderChart();
  });
  async function renderChart() {
    const instrument = active(), current = ++generation;
    historyRequest?.abort();
    historyRequest = null;
    chart.replaceChildren();
    if (instrument.history) {
      if (instrument.kind === 'security' && !instrument.historyCode) { chart.append(make('p','hint',feed.state.missing.has(instrument.id) ? t('报价身份未验证，暂不加载历史；可刷新重试。','Quote identity unverified; history is paused. Refresh to retry.') : t('等待验证品种代码后加载历史…','Waiting for verified identity before loading history…'))); return; }
      const cached = historyCache.get(instrument.id);
      if (cached && Date.now() - cached.at < 300000) { renderHistory(chart, cached.points, instrument); return; }
      chart.append(make('p', 'hint', t('加载每日收盘数据…', 'Loading daily closes…')));
      historyRequest = new AbortController();
      try {
        const points = await fetchHistory(instrument, { signal: historyRequest.signal });
        if (current !== generation) return;
        if (points.length) historyCache.set(instrument.id, { points, at: Date.now() });
        renderHistory(chart, points, instrument);
      } catch { if (current === generation) chart.replaceChildren(make('p', 'hint', t('历史数据加载失败；可刷新重试或查看来源。', 'History unavailable. Refresh to retry or open the source.'))); }
      finally { if (current === generation) historyRequest = null; }
    } else if (instrument.kind === 'yield') {
      chart.append(make('p', 'hint', t('日频参考年化收益率，并非债券价格或实时成交。BP 为基点：1 BP = 0.01 个百分点；变化相对上一有效数据日。', 'Daily reference annual yield, not a bond price or live trade. One basis point (BP) is 0.01 percentage point; changes compare the previous valid observation.')));
    } else if (instrument.chartSymbol) {
      chart.append(make('p', 'hint', t('以下为 TradingView 参考图，供应商可能不同；图内涨跌随所选区间变化。', 'Reference chart from TradingView; provider may differ. Chart change follows its selected range.')));
      const url = new URL('https://www.tradingview-widget.com/embed-widget/symbol-overview/');
      url.searchParams.set('locale', t('zh_CN','en'));
      url.hash = encodeURIComponent(JSON.stringify({ symbols:[[t(...instrument.name), `${instrument.chartSymbol}|1D`]], colorTheme:theme(), isTransparent:true, autosize:true }));
      const frame = make('iframe', 'market-frame'); frame.src = url.href; frame.title = `${t(...instrument.name)} TradingView`; frame.referrerPolicy = 'no-referrer'; chart.append(frame);
    } else {
      chart.append(make('p', 'hint', instrument.id === 'wti' ? t('这是纽约 WTI 原油期货报价，不是现货或 CFD。接口未提供合约月份，此处不绘制跨合约走势。', 'New York WTI futures quote, not spot or CFD. No contract month is supplied, so no cross-contract chart is drawn.') : t('此来源暂未提供可用历史走势；最新报价仍可查看。', 'History is unavailable from this source; the latest quote is shown above.')));
    }
  }
  function select() {
    const instrument = active();
    syncSecurities();
    for (const [id, link] of links) { if (id === instrument.id) link.setAttribute('aria-current','true'); else link.removeAttribute('aria-current'); }
    document.querySelector('#market-active').textContent = t(...instrument.name);
    document.querySelector('#market-symbol').textContent = instrument.code;
    fallback.href = instrument.sourceUrl; fallback.textContent = `${t('来源', 'Source')}: ${t(...instrument.source)}`;
    renderQuote(feed.state); void renderChart();
  }
  function renderLanguage() {
    root.lang = getLanguage(); document.title = t('市场行情与股票 ETF 自选 · 摸鱼日历', 'Market quotes, stocks and ETF watchlist · Moyu Calendar');
    for (const [el, name] of labels) el.textContent = t(...name);
    languageButton.textContent = t('English','简体中文'); languageButton.lang = t('en','zh-CN'); select();
  }
  languageButton.addEventListener('click', () => { setLanguage(t('en','zh-CN')); try { localStorage.setItem(LANGUAGE_KEY,getLanguage()); } catch { /* optional */ } renderLanguage(); });
  document.querySelector('#market-refresh').addEventListener('click', () => { void feed.refresh(); historyCache.delete(active().id); void renderChart(); });
  window.addEventListener('hashchange', () => { select(); if (!feed.state.quotes.has(active().id)) void feed.refresh(); document.querySelector('#market-active').focus(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { generation++; historyRequest?.abort(); } else void renderChart(); });
  window.addEventListener('offline', () => { generation++; historyRequest?.abort(); chart.replaceChildren(make('p','hint',t('离线，走势暂不可用','Offline; history unavailable'))); });
  window.addEventListener('online', () => { void renderChart(); });
  window.addEventListener('pagehide', () => historyRequest?.abort());
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { const instrument = active(), cached = historyCache.get(instrument.id); if (instrument.history && cached) renderHistory(chart, cached.points, instrument); }, 100);
  });
  darkScheme.addEventListener('change', () => { if (active().chartSymbol) void renderChart(); });
  renderDiscovery = setupDiscovery(model,(instrument,quote,choose)=>{
    const existing = feed.state.quotes.get(instrument.id);
    if (quote && (!existing || quote.asOf >= existing.asOf)) { feed.state.quotes.set(instrument.id,quote); feed.state.missing.delete(instrument.id); }
    if (choose) {
      if (location.hash === `#${instrument.id}`) select();
      else location.hash=instrument.id;
      document.querySelector('#market-active').focus();
    }
  });
  renderLanguage(); feed.start();
}

const terminal = document.querySelector('#market-terminal');
if (terminal) setupMarket(terminal);
const home = document.querySelector('#market-home-quote');
if (home) { setupAccountHeader(); setupHome(home); }
