import { LANGUAGE_KEY, setLanguage, getLanguage, t } from './i18n.js';

const groups = [
  { name: ['股指', 'Indices'], items: [
    ['nasdaq', 'NASDAQ:IXIC', '纳斯达克综合指数', 'Nasdaq Composite'],
    ['shanghai', 'SSE:000001', '上证指数', 'Shanghai Composite'],
    ['sp500', 'SP:SPX', '标普 500', 'S&P 500'],
    ['hangseng', 'HSI:HSI', '恒生指数', 'Hang Seng Index'],
  ] },
  { name: ['商品', 'Commodities'], items: [
    ['gold', 'OANDA:XAUUSD', '现货黄金', 'Spot Gold'],
    ['silver', 'OANDA:XAGUSD', '现货白银', 'Spot Silver'],
    ['wti', 'TVC:USOIL', 'WTI 原油', 'WTI Crude Oil'],
  ] },
  { name: ['外汇', 'FX'], items: [
    ['usd-cnh', 'FX_IDC:USDCNH', '美元 / 离岸人民币', 'USD / CNH'],
    ['eur-usd', 'FX:EURUSD', '欧元 / 美元', 'EUR / USD'],
  ] },
];
const instruments = groups.flatMap(({ items }) => items);
const homeIds = ['nasdaq', 'shanghai', 'gold'];
// These indices are available on the source site but reject third-party embeds.
const externalOnly = new Set(['nasdaq', 'sp500']);
const root = document.documentElement;
const darkScheme = matchMedia('(prefers-color-scheme: dark)');
const theme = () => root.dataset.theme || (darkScheme.matches ? 'dark' : 'light');
const providerSymbolUrl = (symbol) => `https://www.tradingview.com/symbols/${symbol.replace(':', '-')}/`;

function widget(instrument, compact = false) {
  const [, symbol, ...name] = instrument;
  const url = new URL(compact ? 'mini-symbol-overview/' : 'symbol-overview/', 'https://www.tradingview-widget.com/embed-widget/');
  url.searchParams.set('locale', t('zh_CN', 'en'));
  const shared = { colorTheme: theme(), isTransparent: true, autosize: true };
  url.hash = encodeURIComponent(JSON.stringify(compact ? { ...shared, symbol } : {
    ...shared, symbols: [[t(...name), `${symbol}|1D`]],
    chartType: 'area', changeMode: 'price-and-percent', valuesTracking: '1',
  }));
  const frame = document.createElement('iframe');
  frame.className = 'market-frame';
  frame.title = `${t(...name)} — ${t('TradingView 行情', 'TradingView quotes')}`;
  frame.referrerPolicy = 'no-referrer';
  if (compact) {
    frame.inert = true;
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    frame.loading = 'lazy';
  }
  frame.src = url.href;
  return frame;
}

function setupHome(home) {
  const list = home.querySelector('.market-snapshot__list');
  const cards = homeIds.map(id => {
    const instrument = instruments.find(([itemId]) => itemId === id);
    const card = document.createElement('div');
    card.className = 'market-snapshot__item';
    const link = document.createElement('a');
    link.href = `market.html#${id}`;
    const note = document.createElement('p');
    note.className = 'market-snapshot__restriction';
    note.hidden = true;
    card.append(note, link);
    list.append(card);
    return { instrument, card, link, note };
  });
  function refresh() {
    home.classList.toggle('market-offline', !navigator.onLine);
    for (const { instrument, card, link, note } of cards) {
      const [id, , ...name] = instrument;
      const restricted = externalOnly.has(id);
      link.textContent = t(...name);
      note.textContent = t('完整报价需在来源站查看', 'Full quotes on the source site');
      note.hidden = !restricted || !navigator.onLine;
      card.querySelector('iframe')?.remove();
      if (navigator.onLine && !restricted) card.prepend(widget(instrument, true));
    }
  }
  new MutationObserver(refresh).observe(root, { attributes: true, attributeFilter: ['lang', 'data-theme'] });
  darkScheme.addEventListener('change', () => { if (!root.dataset.theme) refresh(); });
  window.addEventListener('online', refresh);
  window.addEventListener('offline', refresh);
  refresh();
}

function setupMarket(terminal) {
  try {
    setLanguage(localStorage.getItem(LANGUAGE_KEY));
    const stored = localStorage.getItem('cal:theme');
    if (stored === 'light' || stored === 'dark') root.dataset.theme = stored;
  } catch { /* use defaults when storage is unavailable */ }
  const languageButton = document.querySelector('#market-language');
  const activeName = document.querySelector('#market-active');
  const chart = document.querySelector('#market-chart');
  const nav = document.querySelector('#market-watchlist');
  const fallback = document.querySelector('#market-source');
  const symbolTag = document.querySelector('#market-symbol');
  const links = new Map();
  const labels = [];
  for (const { name, items } of groups) {
    const group = document.createElement('section');
    const label = document.createElement('h3');
    const list = document.createElement('ul');
    labels.push([label, name]);
    for (const [id, , zh, en] of items) {
      const row = document.createElement('li');
      const link = document.createElement('a');
      link.href = `#${id}`;
      labels.push([link, [zh, en]]);
      links.set(id, link);
      row.append(link);
      list.append(row);
    }
    group.append(label, list);
    nav.append(group);
  }
  for (const el of document.querySelectorAll('[data-market-en]')) labels.push([el, [el.textContent, el.dataset.marketEn]]);

  function renderChart() {
    const active = instruments.find(([id]) => location.hash === `#${id}`) || instruments.find(([id]) => id === 'shanghai');
    const [id, symbol, ...name] = active;
    for (const [key, link] of links) {
      if (key === id) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
    }
    activeName.textContent = t(...name);
    symbolTag.textContent = symbol;
    fallback.href = providerSymbolUrl(symbol);
    const restricted = externalOnly.has(id);
    terminal.classList.toggle('market-offline', !navigator.onLine);
    document.querySelector('#market-license').hidden = !navigator.onLine || !restricted;
    chart.hidden = !navigator.onLine || restricted;
    chart.replaceChildren(...(chart.hidden ? [] : [widget(active)]));
  }

  function renderLanguage() {
    root.lang = getLanguage();
    document.title = t('市场行情 | 摸鱼日历', 'Markets | Moyu Calendar');
    for (const [el, label] of labels) el.textContent = t(...label);
    languageButton.textContent = t('English', '简体中文');
    languageButton.lang = t('en', 'zh-CN');
    renderChart();
  }

  languageButton.addEventListener('click', () => {
    setLanguage(t('en', 'zh-CN'));
    try { localStorage.setItem(LANGUAGE_KEY, getLanguage()); } catch { /* optional preference */ }
    renderLanguage();
  });
  window.addEventListener('hashchange', renderChart);
  window.addEventListener('online', renderChart);
  window.addEventListener('offline', renderChart);
  darkScheme.addEventListener('change', () => { if (!root.dataset.theme) renderChart(); });
  renderLanguage();
}

const home = document.querySelector('#market-snapshot');
const terminal = document.querySelector('#market-terminal');
if (home) setupHome(home);
if (terminal) setupMarket(terminal);
