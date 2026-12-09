import { LANGUAGE_KEY, setLanguage, getLanguage, t } from './i18n.js';
import { INSTRUMENTS, fetchQuotes, fetchHistory } from './market-data.js';

const root = document.documentElement;
const darkScheme = matchMedia('(prefers-color-scheme: dark)');
const theme = () => root.dataset.theme || (darkScheme.matches ? 'dark' : 'light');
const price = (instrument, value) => new Intl.NumberFormat(getLanguage(), { minimumFractionDigits: instrument.digits, maximumFractionDigits: instrument.digits }).format(value);
const make = (tag, className, text) => { const el = document.createElement(tag); if (className) el.className = className; if (text !== undefined) el.textContent = text; return el; };

// One feed per page. At most two quote requests at once, never overlapping
// refreshes; bounded requests, abort on hide/navigation, no persisted fake quotes.
function createFeed(render, instruments = INSTRUMENTS, afterRefresh = () => {}) {
  const state = { quotes: new Map(), missing: new Set(), loading: false, received: 0 };
  let running = false, timer, controller;
  async function refresh() {
    if (!running || document.hidden || state.loading) return;
    if (!navigator.onLine) { render(state); return; }
    clearTimeout(timer);
    controller = new AbortController();
    const signal = controller.signal;
    state.loading = true;
    render(state);
    try {
      const result = await fetchQuotes({ signal, instruments });
      if (signal.aborted) return;
      state.missing = new Set(instruments.filter(i => !result.quotes.has(i.id)).map(i => i.id));
      for (const [id, q] of result.quotes) state.quotes.set(id, q);
      state.received = Date.now();
    } finally {
      state.loading = false;
      if (!signal.aborted) { render(state); afterRefresh(); }
      if (running && !document.hidden) timer = setTimeout(refresh, signal.aborted ? 0 : 60000);
    }
  }
  function start() {
    running = true;
    if (!state.received || Date.now() - state.received >= 60000) void refresh();
    else { clearTimeout(timer); timer = setTimeout(refresh, 60000 - (Date.now() - state.received)); }
  }
  function stop() { running = false; clearTimeout(timer); controller?.abort(); }
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(timer); controller?.abort(); } else if (running) start(); });
  window.addEventListener('offline', () => { controller?.abort(); state.missing = new Set(INSTRUMENTS.map(i => i.id)); render(state); });
  window.addEventListener('online', () => { if (running) void refresh(); });
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', event => { if (event.persisted) start(); });
  return { state, start, stop, refresh };
}
function quoteStatus(state, id) {
  if (!navigator.onLine) return state.quotes.has(id) ? t('离线 · 保留上次报价', 'Offline · Last quote') : t('离线 · 暂无报价', 'Offline · No quote');
  if (state.missing.has(id)) return state.quotes.has(id) ? t('更新失败 · 保留上次报价', 'Update failed · Last quote') : t('报价暂不可用', 'Quote unavailable');
  return state.quotes.has(id) ? t('可能延迟', 'May be delayed') : t('加载中…', 'Loading…');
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
  const links = new Map();
  const historyCache = new Map();
  let historyRequest, generation = 0;
  const active = () => INSTRUMENTS.find(i => location.hash === `#${i.id}`) || INSTRUMENTS[1];
  for (const [index, name] of [['0', ['股指','Indices']], ['1',['商品','Commodities']], ['2',['外汇','FX']]]) {
    const group = make('section'), heading = make('h3'), list = make('ul');
    labels.push([heading, name]);
    for (const instrument of INSTRUMENTS.filter(i => i.group === Number(index))) {
      const row = make('li'), link = make('a'); link.href = `#${instrument.id}`;
      labels.push([link, instrument.name]); links.set(instrument.id, link); row.append(link); list.append(row);
    }
    group.append(heading, list); nav.append(group);
  }
  function renderQuote(state) {
    const instrument = active(), q = state.quotes.get(instrument.id);
    document.querySelector('#market-price').textContent = q ? price(instrument, q.price) : '—';
    document.querySelector('#market-unit').textContent = t(...instrument.unit);
    const baseline = instrument.id === 'wti' ? t('较前结算', 'vs previous settlement') : t('较前收盘', 'vs previous close');
    document.querySelector('#market-daily').textContent = q ? `${baseline} ${q.change >= 0 ? '+' : ''}${price(instrument, q.change)} (${q.changePercent >= 0 ? '+' : ''}${q.changePercent.toFixed(2)}%)` : t('暂无有效报价', 'No valid quote');
    document.querySelector('#market-quote-time').textContent = q ? `${t('报价时间', 'Quote time')}: ${q.asOf} (${instrument.timeZone})` : '';
    document.querySelector('#market-quote-status').textContent = quoteStatus(state, instrument.id);
    document.querySelector('#market-refresh').disabled = state.loading || !navigator.onLine;
  }
  const feed = createFeed(renderQuote, INSTRUMENTS, () => {
    const instrument = active(), cached = historyCache.get(instrument.id);
    if (instrument.history && !historyRequest && (!cached || Date.now() - cached.at >= 300000)) void renderChart();
  });
  async function renderChart() {
    const instrument = active(), current = ++generation;
    historyRequest?.abort();
    historyRequest = null;
    chart.replaceChildren();
    if (instrument.history) {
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
    for (const [id, link] of links) { if (id === instrument.id) link.setAttribute('aria-current','true'); else link.removeAttribute('aria-current'); }
    document.querySelector('#market-active').textContent = t(...instrument.name);
    document.querySelector('#market-symbol').textContent = instrument.code;
    fallback.href = instrument.sourceUrl; fallback.textContent = `${t('来源', 'Source')}: ${t(...instrument.source)}`;
    renderQuote(feed.state); void renderChart();
  }
  function renderLanguage() {
    root.lang = getLanguage(); document.title = t('市场行情 | 摸鱼日历', 'Markets | Moyu Calendar');
    for (const [el, name] of labels) el.textContent = t(...name);
    languageButton.textContent = t('English','简体中文'); languageButton.lang = t('en','zh-CN'); select();
  }
  languageButton.addEventListener('click', () => { setLanguage(t('en','zh-CN')); try { localStorage.setItem(LANGUAGE_KEY,getLanguage()); } catch { /* optional */ } renderLanguage(); });
  document.querySelector('#market-refresh').addEventListener('click', () => { void feed.refresh(); historyCache.delete(active().id); void renderChart(); });
  window.addEventListener('hashchange', select);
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
  renderLanguage(); feed.start();
}

const terminal = document.querySelector('#market-terminal');
if (terminal) setupMarket(terminal);
const home = document.querySelector('#market-home-quote');
if (home) setupHome(home);
