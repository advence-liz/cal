import { LANGUAGE_KEY, getLanguage, setLanguage, t } from './i18n.js';

const $ = id => document.getElementById(id);
const root = document.documentElement;
const make = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
let user = null, canonical = null, pending = null, generation = 0;
let state = 'loading', errorStatus = 0, uncertain = false;
let stats = null, users = [], events = [], usersNext = null, auditNext = null;
let usersCursor = null, auditCursor = null;
try {
  setLanguage(localStorage.getItem(LANGUAGE_KEY));
  const saved = localStorage.getItem('cal:theme');
  if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
} catch { /* Preferences are optional; never persist account data. */ }
const count = n => Number.isSafeInteger(n) && n >= 0;
const cursor = value => value === null || (typeof value === 'string' && value.length > 0);
const date = value => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? new Intl.DateTimeFormat(getLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(parsed) : '—';
};
function clearData() { stats = null; users = []; events = []; usersNext = auditNext = usersCursor = auditCursor = null; }
function message() {
  if (state === 'loading') return t('正在验证管理员权限…', 'Verifying admin access…');
  if (state === 'pending') return t('正在处理… 可取消等待。', 'Working… You can cancel waiting.');
  if (state === 'ready') return t('管理员权限已验证。', 'Admin access verified.');
  if (state === 'guest') return t('请先在主站登录，再返回此页验证权限。', 'Sign in on the main site, then return to verify access.');
  if (state === 'denied') return t('此页仅限通过 GitHub 登录且邮箱匹配并已验证的管理员。', 'Admin access requires GitHub sign-in and a matching verified email.');
  if (state === 'redirecting') return t('正在前往主站管理后台…', 'Opening the admin console on the main site…');
  if (state === 'cancelled') return uncertain ? t('已取消等待，操作结果未确认。请刷新核实，不要重复操作。', 'Waiting cancelled; operation outcome unconfirmed. Refresh to verify before repeating it.') : t('已取消等待。请重新验证并刷新。', 'Waiting cancelled. Verify and refresh to continue.');
  const errors = {
    401: ['登录已过期，请重新登录后验证。', 'Session expired. Sign in again, then verify access.'],
    403: ['没有管理员权限，请确认账户。', 'Admin access denied. Check your account.'],
    409: ['账户状态已变化，请重新验证并刷新。', 'Account state changed. Verify and refresh.'],
    429: ['请求过于频繁，请稍后再试。', 'Too many requests. Wait before trying again.'],
    503: ['账户服务暂不可用，请稍后再试。', 'Account service unavailable. Try again later.'],
    timeout: ['请求超时，请重新验证并刷新。', 'Request timed out. Verify and refresh.'],
  };
  return t(...(errors[errorStatus] || ['请求未完成，请重新验证并刷新。', 'Request not completed. Verify and refresh.'])) + (uncertain ? t(' 操作结果未确认，刷新核实后再操作。', ' Operation outcome unconfirmed. Refresh to verify before repeating it.') : '');
}
function detail(dl, label, value) { const group = make('div'); group.append(make('dt', label), make('dd', value)); dl.append(group); }
function paintUsers() {
  $('admin-users').replaceChildren();
  if (!users.length) $('admin-users').append(make('li', t('暂无用户。', 'No users on this page.')));
  for (const account of users) {
    const row = make('li'); row.dataset.user = account.id;
    const heading = make('div', undefined, 'admin-user-heading');
    heading.append(make('h3', account.name || t('未命名用户', 'Unnamed user')), make('span', account.isAdmin ? t('管理员', 'Admin') : account.disabled ? t('已禁用', 'Disabled') : t('正常', 'Active')));
    const dl = make('dl', undefined, 'admin-details');
    detail(dl, t('用户 ID', 'User ID'), account.id);
    detail(dl, t('邮箱', 'Email'), account.email || '—');
    detail(dl, t('邮箱验证', 'Email verification'), account.emailVerified ? t('已验证', 'Verified') : t('未验证', 'Not verified'));
    detail(dl, t('注册时间', 'Created'), date(account.createdAt));
    detail(dl, t('会话数', 'Sessions'), account.sessionCount);
    detail(dl, t('CLI 授权数', 'CLI credentials'), account.cliCredentialCount);
    const actions = make('div', undefined, 'admin-user-actions');
    for (const action of ['status', 'revoke']) {
      const label = action === 'revoke' ? t('撤销会话与 CLI 授权', 'Revoke sessions and CLI credentials') : account.disabled ? t('解禁用户', 'Enable user') : t('禁用用户', 'Disable user');
      const button = make('button', label); button.type = 'button'; button.dataset.action = action;
      button.disabled = Boolean(pending || account.id === user?.id || account.isAdmin === true);
      button.setAttribute('aria-label', `${label}: ${account.name || account.id}`);
      if (account.id === user?.id || account.isAdmin === true) button.title = t('管理员账户不可操作', 'Admin accounts are protected');
      button.addEventListener('click', () => void operate(account, action)); actions.append(button);
    }
    row.append(heading, dl, actions); $('admin-users').append(row);
  }
}
function paintAudit() {
  $('admin-audit').replaceChildren();
  if (!events.length) $('admin-audit').append(make('li', t('暂无审计记录。', 'No audit events on this page.')));
  const actionNames = {
    disable: ['禁用用户', 'User disabled'], enable: ['解禁用户', 'User enabled'],
    revoke: ['撤销会话与 CLI 授权', 'Sessions and CLI credentials revoked'],
  };
  for (const event of events) {
    const row = make('li'), dl = make('dl', undefined, 'admin-details');
    row.append(make('strong', actionNames[event.action] ? t(...actionNames[event.action]) : event.action));
    detail(dl, t('事件 ID', 'Event ID'), event.id);
    detail(dl, t('操作人 ID', 'Actor ID'), event.actorId || '—');
    detail(dl, t('目标 ID', 'Target ID'), event.targetId || '—');
    detail(dl, t('时间', 'Time'), date(event.createdAt)); row.append(dl); $('admin-audit').append(row);
  }
}
function render() {
  root.lang = getLanguage(); document.title = t('管理后台 · 摸鱼日历', 'Admin console · Moyu Calendar');
  for (const node of document.querySelectorAll('[data-zh][data-en]')) node.textContent = t(node.dataset.zh, node.dataset.en);
  $('admin-language').textContent = t('EN', '中文');
  $('admin-language').setAttribute('aria-label', t('Switch to English', '切换到中文'));
  $('admin-settings').setAttribute('aria-label', t('页面设置', 'Page settings'));
  $('admin-theme').setAttribute('aria-pressed', String((root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark'));
  $('admin-status').textContent = message(); $('admin-status').dataset.state = state;
  $('admin-content').hidden = !stats || user?.isAdmin !== true;
  $('admin-content').setAttribute('aria-busy', String(Boolean(pending)));
  $('admin-cancel').hidden = !pending;
  $('admin-retry').hidden = Boolean(pending || state === 'redirecting');
  $('admin-login').hidden = !canonical || !['guest', 'denied'].includes(state) && !(state === 'error' && [401, 403].includes(errorStatus));
  if (canonical) $('admin-login').href = new URL('/market.html?login=1', canonical).href;
  $('admin-stats').replaceChildren();
  if (stats) for (const [key, labels] of [['users', ['用户数', 'Users']], ['disabled', ['已禁用', 'Disabled users']], ['sessions', ['会话数', 'Sessions']], ['cliCredentials', ['CLI 授权数', 'CLI credentials']]]) detail($('admin-stats'), t(...labels), stats[key]);
  paintUsers(); paintAudit();
  $('admin-users-next').disabled = Boolean(pending || !usersNext);
  $('admin-audit-next').disabled = Boolean(pending || !auditNext);
  $('admin-users-first').disabled = Boolean(pending || !usersCursor);
  $('admin-audit-first').disabled = Boolean(pending || !auditCursor);
}
async function request(path, signal, body) {
  // Only the config request may run before canonical origin has been established.
  if (path !== '/account-config.json' && canonical !== location.origin) throw Error('Canonical origin required');
  if (path.startsWith('/api/admin/') && user?.isAdmin !== true) throw Error('Admin access required');
  const target = new URL(path.replace(/^\//, ''), location.href);
  const response = await fetch(target.href, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    headers: { ...(user?.id ? { 'X-Cal-Account': user.id } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw Object.assign(Error('Admin request failed'), { status: response.status });
  const data = await response.json(); signal.throwIfAborted(); return data;
}
function validateStats(data) { if (!data || !['users', 'disabled', 'sessions', 'cliCredentials'].every(key => count(data[key]))) throw Error('Invalid stats'); return data; }
function validateUsers(data) {
  if (!Array.isArray(data?.users) || !cursor(data.nextCursor) || !data.users.every(a => typeof a.id === 'string' && a.id && typeof a.name === 'string' && (a.email === null || typeof a.email === 'string') && typeof a.createdAt === 'string' && ['emailVerified', 'disabled', 'isAdmin'].every(key => typeof a[key] === 'boolean') && count(a.sessionCount) && count(a.cliCredentialCount))) throw Error('Invalid users');
  return data;
}
function validateAudit(data) {
  if (!Array.isArray(data?.events) || !cursor(data.nextCursor) || (data.nextCursor !== null && !/^\d+$/.test(data.nextCursor)) || !data.events.every(e => (typeof e.id === 'string' || Number.isSafeInteger(e.id)) && (typeof e.actorId === 'string' || e.actorId === null) && (e.targetId === null || typeof e.targetId === 'string') && typeof e.action === 'string' && typeof e.createdAt === 'string')) throw Error('Invalid audit');
  return data;
}
async function refresh(signal) {
  // Sequential requests bound concurrency to one. Publish only a complete snapshot.
  const s = validateStats(await request('/api/admin/stats', signal));
  const u = validateUsers(await request('/api/admin/users', signal));
  const a = validateAudit(await request('/api/admin/audit', signal));
  stats = s; users = u.users; events = a.events; usersNext = u.nextCursor; auditNext = a.nextCursor; usersCursor = auditCursor = null;
}
async function run(task, { write = false, initial = false } = {}) {
  if (pending) return;
  const controller = new AbortController(), token = ++generation;
  pending = controller; state = initial ? 'loading' : 'pending'; uncertain = write; errorStatus = 0; render();
  const timer = setTimeout(() => controller.abort('timeout'), 12000);
  try {
    await task(controller.signal);
    controller.signal.throwIfAborted();
    if (token !== generation) return;
    uncertain = false;
    if (state === 'pending' || state === 'loading') state = 'ready';
  } catch (error) {
    if (token !== generation) return;
    errorStatus = controller.signal.reason === 'timeout' ? 'timeout' : error.status || 0;
    state = 'error'; clearData();
    if ([401, 403, 409].includes(errorStatus)) user = null;
  } finally {
    clearTimeout(timer);
    if (token === generation) { pending = null; render(); }
  }
}
function cancel() {
  if (!pending) return;
  ++generation; pending.abort(); pending = null; clearData(); state = 'cancelled'; render();
}
async function bootstrap() {
  await run(async signal => {
    user = null; canonical = null; clearData(); render();
    const config = await request('/account-config.json', signal);
    const url = new URL(config.origin);
    if (url.origin !== config.origin || url.username || url.password || !(url.protocol === 'https:' || url.origin === location.origin && ['localhost', '127.0.0.1'].includes(url.hostname))) throw Error('Invalid config');
    canonical = url.origin;
    if (canonical !== location.origin) { state = 'redirecting'; render(); location.replace(new URL('/admin.html', canonical).href); return; }
    const account = await request('/api/account', signal);
    if (account.user === null) { state = 'guest'; return; }
    if (!account.user || typeof account.user.id !== 'string' || !account.user.id || typeof account.user.name !== 'string') throw Error('Invalid account');
    if (account.user.isAdmin !== true) { state = 'denied'; return; }
    user = { id: account.user.id, isAdmin: true }; await refresh(signal);
  }, { initial: true });
}
async function operate(account, action) {
  if (pending || user?.isAdmin !== true || account.id === user.id || account.isAdmin === true || !users.includes(account)) return;
  const prompt = action === 'revoke' ? t(`撤销 ${account.name}（${account.id}）的所有会话与 CLI 授权？该用户需要重新登录和授权。`, `Revoke all sessions and CLI credentials for ${account.name} (${account.id})? They will need to sign in and authorize again.`) : account.disabled ? t(`解禁 ${account.name}（${account.id}）？该用户将可以重新登录。`, `Enable ${account.name} (${account.id})? They will be able to sign in again.`) : t(`禁用 ${account.name}（${account.id}）？该用户将无法登录。`, `Disable ${account.name} (${account.id})? They will not be able to sign in.`);
  if (!window.confirm(prompt)) return;
  await run(async signal => {
    const result = await request(`/api/admin/users/${encodeURIComponent(account.id)}/${action}`, signal, action === 'status' ? { disabled: !account.disabled } : {});
    if (result?.ok !== true) throw Error('Unconfirmed operation');
    await refresh(signal);
  }, { write: true });
}
async function paginate(kind, next) {
  if (pending || user?.isAdmin !== true) return;
  const value = next ? kind === 'users' ? usersNext : auditNext : null;
  if (next && !value) return;
  await run(async signal => {
    const path = `/api/admin/${kind}${value === null ? '' : `?cursor=${encodeURIComponent(value)}`}`;
    const data = await request(path, signal);
    if (kind === 'users') { validateUsers(data); users = data.users; usersNext = data.nextCursor; usersCursor = value; }
    else { validateAudit(data); events = data.events; auditNext = data.nextCursor; auditCursor = value; }
  });
}
$('admin-language').addEventListener('click', () => { setLanguage(t('en', 'zh-CN')); try { localStorage.setItem(LANGUAGE_KEY, getLanguage()); } catch { /* Optional preference. */ } render(); });
$('admin-theme').addEventListener('click', () => {
  const current = root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  root.dataset.theme = current === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('cal:theme', root.dataset.theme); } catch { /* Optional preference. */ } render();
});
$('admin-retry').addEventListener('click', () => void bootstrap());
$('admin-cancel').addEventListener('click', cancel);
for (const kind of ['users', 'audit']) for (const direction of ['first', 'next']) $(`admin-${kind}-${direction}`).addEventListener('click', () => void paginate(kind, direction === 'next'));
window.addEventListener('pagehide', () => { cancel(); user = null; clearData(); render(); });
window.addEventListener('pageshow', event => { if (event.persisted) void bootstrap(); });
render(); void bootstrap();
