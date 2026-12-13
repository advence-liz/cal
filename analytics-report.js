import { LANGUAGE_KEY, getLanguage, setLanguage, t } from './i18n.js';

const $ = id => document.getElementById(id);
const root = document.documentElement;
const DAY = 86400000;
const make = (tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
let canonical = null, user = null, today = null, snapshot = null;
let pending = null, generation = 0, state = 'loading', errorStatus = 0, invalidRange = false;
try {
  setLanguage(localStorage.getItem(LANGUAGE_KEY));
  const saved = localStorage.getItem('cal:theme');
  if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
} catch { /* Preferences are optional. Account and report data are never persisted. */ }

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const stamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value ? stamp : NaN;
}
const shifted = (value, offset) => new Date(day(value) + offset * DAY).toISOString().slice(0, 10);
function validRange(start, end) {
  return Number.isFinite(day(start)) && Number.isFinite(day(end)) && Number.isFinite(day(today)) && start <= end && end <= today && start >= shifted(today, -89);
}
const counts = row => row && Number.isSafeInteger(row.pv) && row.pv >= 0 && Number.isSafeInteger(row.uv) && row.uv >= 0 && row.uv <= row.pv;
function validateReport(data, start, end) {
  if (!data || (data.partial !== undefined && typeof data.partial !== 'boolean') || data.timezone !== 'Asia/Shanghai' || data.startDate !== start || data.endDate !== end || !counts(data)
    || !Array.isArray(data.daily) || data.daily.length > 90 || !data.daily.every(row => counts(row) && Number.isFinite(day(row.date)) && row.date >= start && row.date <= end)
    || !Array.isArray(data.pages) || data.pages.length > 50 || !data.pages.every(row => counts(row) && typeof row.path === 'string' && row.path.length <= 2048)
    || !Array.isArray(data.sources) || data.sources.length > 50 || !data.sources.every(row => counts(row) && typeof row.referrer === 'string' && row.referrer.length <= 2048)) throw Error('Invalid report');
  return data;
}
function message() {
  const messages = {
    loading: ['正在验证管理员权限…', 'Verifying admin access…'],
    pending: ['正在读取统计… 可取消等待。', 'Loading analytics… You can cancel waiting.'],
    ready: snapshot?.partial ? ['统计已更新；部分日期采集受限，访问量并不完整。', 'Analytics updated; collection was limited on some dates. Counts are incomplete.'] : ['管理员权限已验证，统计已更新。', 'Admin access verified. Analytics updated.'],
    guest: ['请先在主站登录，再返回此页验证权限。', 'Sign in on the main site, then return to verify access.'],
    denied: ['此页仅限通过 GitHub 登录且邮箱匹配并已验证的管理员。', 'Admin access requires GitHub sign-in and a matching verified email.'],
    redirecting: ['正在前往主站私有统计页…', 'Opening private analytics on the main site…'],
    'not-enabled': ['访问统计未启用，不代表访问量为零。', 'Analytics is not enabled. This does not mean there were zero visits.'],
    cancelled: ['已取消等待，未显示统计。请重新验证并刷新。', 'Waiting cancelled. No analytics shown. Verify and refresh to continue.'],
  };
  const errors = {
    400: ['日期范围已失效或请求无效，请重新验证并检查日期。', 'Date range expired or request invalid. Verify access and check the dates.'],
    401: ['登录已过期，请重新登录后验证。', 'Session expired. Sign in again, then verify access.'],
    403: ['没有管理员权限，请确认账户。', 'Admin access denied. Check your account.'],
    429: ['请求过于频繁，请稍后再试。', 'Too many requests. Wait before trying again.'],
    503: ['统计服务暂不可用，不能据此判断访问量。请稍后再试。', 'Analytics service unavailable. Visit counts are unknown. Try again later.'],
    timeout: ['请求超时，未显示统计。请重新验证并刷新。', 'Request timed out. No analytics shown. Verify and refresh.'],
  };
  return t(...(messages[state] || errors[errorStatus] || ['请求未完成或统计响应无效。请重新验证并刷新。', 'Request incomplete or analytics response invalid. Verify and refresh.']));
}
function paintTable(id, rows, key) {
  const body = $(id); body.replaceChildren();
  if (!snapshot) return;
  if (!rows.length) { const row = make('tr'), cell = make('td', t('暂无数据。', 'No data.')); cell.colSpan = 3; row.append(cell); body.append(row); return; }
  for (const entry of rows) {
    const row = make('tr');
    const label = key === 'referrer' && !entry[key] ? t('直接访问 / 无来源', 'Direct / no referrer') : entry[key];
    const name = make('th', label); name.scope = 'row';
    row.append(name, make('td', new Intl.NumberFormat(getLanguage()).format(entry.pv)), make('td', new Intl.NumberFormat(getLanguage()).format(entry.uv)));
    body.append(row);
  }
}
function render() {
  root.lang = getLanguage(); document.title = t('私有访问统计 · 摸鱼日历', 'Private analytics · Moyu Calendar');
  for (const node of document.querySelectorAll('[data-zh][data-en]')) node.textContent = t(node.dataset.zh, node.dataset.en);
  $('analytics-language').textContent = t('EN', '中文');
  $('analytics-language').setAttribute('aria-label', t('Switch to English', '切换到中文'));
  $('analytics-settings').setAttribute('aria-label', t('页面设置', 'Page settings'));
  $('analytics-theme').setAttribute('aria-pressed', String((root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark'));
  $('analytics-status').dataset.state = state; $('analytics-status').textContent = message();
  $('analytics-content').hidden = !snapshot || user?.isAdmin !== true;
  $('analytics-content').setAttribute('aria-busy', String(Boolean(pending)));
  $('analytics-form').hidden = !today || user?.isAdmin !== true;
  $('analytics-filters').disabled = Boolean(pending);
  $('analytics-cancel').hidden = !pending;
  $('analytics-refresh').hidden = Boolean(pending || state === 'redirecting');
  $('analytics-login').hidden = canonical !== location.origin || !(['guest', 'denied'].includes(state) || state === 'error' && [401, 403].includes(errorStatus));
  if (canonical === location.origin) $('analytics-login').href = new URL('/market.html?login=1', canonical).href;
  $('analytics-validation').textContent = invalidRange ? t('请选择有效日期：开始日期不晚于结束日期，且位于服务器最近 90 天内。', 'Choose valid dates: start must not follow end, and both must be within the server’s last 90 days.') : '';
  for (const id of ['analytics-start', 'analytics-end']) $(id).setAttribute('aria-invalid', String(invalidRange));
  const format = new Intl.NumberFormat(getLanguage());
  $('analytics-pv').textContent = snapshot ? format.format(snapshot.pv) : '—';
  $('analytics-uv').textContent = snapshot ? format.format(snapshot.uv) : '—';
  $('analytics-range').textContent = snapshot ? `${snapshot.startDate} — ${snapshot.endDate} · Asia/Shanghai` : '';
  paintTable('analytics-daily', snapshot?.daily, 'date');
  paintTable('analytics-pages', snapshot?.pages, 'path');
  paintTable('analytics-sources', snapshot?.sources, 'referrer');
}
async function request(path, signal) {
  const config = path === 'account-config.json';
  if (!config && canonical !== location.origin) throw Error('Canonical origin required');
  if (path.startsWith('/api/admin/') && user?.isAdmin !== true) throw Error('Admin access required');
  // Mirrors read only their own relative config, with no account credentials.
  // The public analytics config explicitly rejects cookies, including on the canonical site.
  const anonymous = config || path === '/api/analytics/config';
  const target = new URL(path, config ? location.href : location.origin);
  const response = await fetch(target.href, { credentials: anonymous ? 'omit' : 'same-origin', cache: 'no-store', redirect: 'error', signal,
    headers: path.startsWith('/api/admin/') ? { 'X-Cal-Account': user.id } : {} });
  if (!response.ok) {
    let code;
    try {
      const data = await response.json();
      if (response.status === 503 && (path === '/api/analytics/config' || path.startsWith('/api/admin/analytics/'))
        && ['ANALYTICS_DISABLED', 'ANALYTICS_UNAVAILABLE'].includes(data?.code)) code = data.code;
    } catch { /* Proxy errors can be HTML. Never display raw server diagnostics. */ }
    signal.throwIfAborted();
    throw Object.assign(Error('Report request failed'), { status: response.status, code });
  }
  const data = await response.json(); signal.throwIfAborted(); return data;
}
async function refresh(range) {
  if (pending) return;
  const controller = new AbortController(), token = ++generation;
  pending = controller; state = 'loading'; errorStatus = 0; invalidRange = false;
  user = canonical = today = snapshot = null; render();
  const timer = setTimeout(() => controller.abort('timeout'), 12000);
  try {
    const config = await request('account-config.json', controller.signal);
    if (typeof config?.origin !== 'string') throw Error('Invalid config');
    const url = new URL(config.origin);
    if (url.origin !== config.origin || url.username || url.password || !(url.protocol === 'https:' || url.origin === location.origin && ['localhost', '127.0.0.1'].includes(url.hostname))) throw Error('Invalid config');
    canonical = url.origin;
    if (canonical !== location.origin) { state = 'redirecting'; render(); location.replace(new URL('/analytics.html', canonical).href); return; }
    const account = await request('/api/account', controller.signal);
    if (account?.user === null) { state = 'guest'; return; }
    if (!account?.user || typeof account.user.id !== 'string' || !account.user.id || typeof account.user.name !== 'string') throw Error('Invalid account');
    if (account.user.isAdmin !== true) { state = 'denied'; return; }
    user = { id: account.user.id, isAdmin: true };
    const analytics = await request('/api/analytics/config', controller.signal);
    if (!analytics || typeof analytics.enabled !== 'boolean' || analytics.timezone !== 'Asia/Shanghai') throw Error('Invalid analytics config');
    if (!analytics.enabled) { state = 'not-enabled'; return; }
    if (!Number.isFinite(day(analytics.today))) throw Error('Invalid server date');
    today = analytics.today;
    for (const id of ['analytics-start', 'analytics-end']) { $(id).min = shifted(today, -89); $(id).max = today; }
    const start = range?.start ?? shifted(today, -6), end = range?.end ?? today;
    $('analytics-start').value = start; $('analytics-end').value = end;
    if (!validRange(start, end)) { invalidRange = true; throw Object.assign(Error('Invalid dates'), { status: 400 }); }
    state = 'pending'; render();
    const query = new URLSearchParams({ startDate: start, endDate: end });
    const data = validateReport(await request(`/api/admin/analytics/summary?${query}`, controller.signal), start, end);
    controller.signal.throwIfAborted();
    if (token !== generation) return;
    snapshot = data; state = 'ready';
  } catch (error) {
    if (token !== generation) return;
    snapshot = null; state = error.status === 503 && error.code === 'ANALYTICS_DISABLED' ? 'not-enabled' : 'error';
    if (state === 'not-enabled') today = null;
    errorStatus = controller.signal.reason === 'timeout' ? 'timeout' : error.status || 0;
    if ([401, 403].includes(errorStatus)) { user = null; today = null; }
  } finally {
    clearTimeout(timer);
    if (token === generation) { pending = null; render(); }
  }
}
function cancel() {
  if (!pending) return;
  ++generation; pending.abort(); pending = null; user = today = snapshot = null; state = 'cancelled'; render();
}
$('analytics-form').addEventListener('submit', event => {
  event.preventDefault();
  if (pending || user?.isAdmin !== true || !today) return;
  const range = { start: $('analytics-start').value, end: $('analytics-end').value };
  if (!validRange(range.start, range.end)) { invalidRange = true; render(); return; }
  void refresh(range);
});
$('analytics-refresh').addEventListener('click', () => {
  const start = $('analytics-start').value, end = $('analytics-end').value;
  void refresh(start && end ? { start, end } : undefined);
});
$('analytics-cancel').addEventListener('click', cancel);
$('analytics-language').addEventListener('click', () => {
  setLanguage(t('en', 'zh-CN'));
  try { localStorage.setItem(LANGUAGE_KEY, getLanguage()); } catch { /* Optional preference. */ }
  render();
});
$('analytics-theme').addEventListener('click', () => {
  const current = root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  root.dataset.theme = current === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('cal:theme', root.dataset.theme); } catch { /* Optional preference. */ }
  render();
});
window.addEventListener('pagehide', () => { cancel(); user = today = snapshot = null; render(); });
window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
render(); void refresh();
