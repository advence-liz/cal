import { LANGUAGE_KEY, getLanguage, setLanguage, t } from './i18n.js';

const $ = id => document.getElementById(id);
const root = document.documentElement;
const make = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
let user = null, canonical = null, pending = null, generation = 0;
let state = 'loading', errorStatus = 0, uncertain = false;
let stats = null, users = [], events = [], usersNext = null, auditNext = null;
let usersCursor = null, auditCursor = null;
let storageSnapshot = null, platformSnapshot = null, capacitySnapshot = null, operationsError = false;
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
function clearData() { stats = null; users = []; events = []; storageSnapshot = platformSnapshot = capacitySnapshot = null; operationsError = false; usersNext = auditNext = usersCursor = auditCursor = null; }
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
const bytes = value => `${(value / 1048576).toLocaleString(getLanguage(), { maximumFractionDigits: 2 })} MiB`;
function paintOperations() {
  for (const id of ['admin-storage', 'admin-platform', 'admin-capacity']) $(id).replaceChildren();
  const statusLabels = { normal: ['正常采集', 'Collection normal'], warning: ['容量预警', 'Capacity warning'], reduced: ['统计已降级', 'Collection reduced'], paused: ['统计采集已暂停，历史仍可读取', 'Collection paused; history remains readable'] };
  $('admin-operations-status').textContent = operationsError ? t('运营数据暂不可用，账户管理仍可使用。', 'Operations data unavailable; account management remains available.') : storageSnapshot ? t(...statusLabels[storageSnapshot.status]) : t('运营数据尚未读取。', 'Operations data not loaded.');
  if (storageSnapshot) {
    for (const [label, value] of [[t('库分配空间', 'Database allocated space'), bytes(storageSnapshot.databaseBytes)], [t('库治理预算', 'Database budget'), bytes(storageSnapshot.databaseBudgetBytes)], [t('统计分配空间', 'Analytics allocated space'), bytes(storageSnapshot.analyticsBytes)], [t('统计预算', 'Analytics budget'), bytes(storageSnapshot.analyticsBudgetBytes)], [t('采样时间', 'Sampled'), date(storageSnapshot.sampledAt)]]) detail($('admin-storage'), label, value);
  }
  const snapshot = platformSnapshot?.snapshot;
  if (snapshot) {
    detail($('admin-platform'), t('平台计划', 'Plan'), snapshot.plan);
    detail($('admin-platform'), t('分支逻辑大小合计', 'Combined branch logical size'), bytes(snapshot.branchLogicalBytes));
    detail($('admin-platform'), t('单分支逻辑上限', 'Per-branch logical limit'), bytes(snapshot.branchLogicalSizeLimitBytes));
    detail($('admin-platform'), t('分支数', 'Branches'), snapshot.branchCount);
    detail($('admin-platform'), t('恢复历史', 'Restore history'), `${snapshot.historyRetentionSeconds / 3600} ${t('小时', 'hours')}`);
    detail($('admin-platform'), t('计算用量', 'Compute usage'), t('免费计划不可用', 'Unavailable on Free'));
    detail($('admin-platform'), t('流量用量', 'Transfer usage'), t('免费计划不可用', 'Unavailable on Free'));
    detail($('admin-platform'), t('平台采样', 'Platform sample'), `${date(snapshot.sampledAt)}${platformSnapshot.stale ? t('（已过期）', ' (stale)') : ''}`);
  } else detail($('admin-platform'), t('平台监测', 'Platform monitoring'), platformSnapshot?.status === 'not_configured' ? t('尚未配置', 'Not configured') : t('暂不可用', 'Unavailable'));
  if (platformSnapshot?.error) detail($('admin-platform'), t('更新状态', 'Update status'), t('更新失败，保留历史采样', 'Update failed; retaining prior sample'));
  if (capacitySnapshot) {
    detail($('admin-capacity'), t('当前注册用户', 'Registered users'), capacitySnapshot.registeredUsers);
    detail($('admin-capacity'), t('账号相关分配空间', 'Account allocated space'), bytes(capacitySnapshot.coreAllocatedBytes));
    detail($('admin-capacity'), t('校准口径', 'Calibration'), capacitySnapshot.sampleQuality === 'insufficient_sample' ? t('真实样本不足，使用模拟参考', 'Insufficient real sample; using fixture reference') : t('真实人口平均占用（含索引和膨胀）', 'Measured population average, including indexes and bloat'));
    detail($('admin-capacity'), t('普通账号预计还能注册', 'Estimated additional ordinary accounts'), capacitySnapshot.additionalUsers.ordinary);
    detail($('admin-capacity'), t('重度账号预计还能注册', 'Estimated additional heavy accounts'), capacitySnapshot.additionalUsers.heavy);
    detail($('admin-capacity'), t('账号采样时间', 'Account sample'), date(capacitySnapshot.sampledAt));
  }
}
async function refreshOperations(signal) {
  try {
    const s = await request('/api/admin/storage', signal);
    if (!s || !['databaseBytes', 'analyticsBytes', 'databaseBudgetBytes', 'analyticsBudgetBytes'].every(key => count(s[key])) || !['normal', 'warning', 'reduced', 'paused'].includes(s.status) || s.metric !== 'postgres_allocated_bytes' || !Number.isFinite(new Date(s.sampledAt).getTime())) throw Error('Invalid storage');
    const p = await request('/api/admin/operations', signal);
    if (!p || !['ready', 'pending', 'unsupported_plan', 'error', 'not_configured'].includes(p.status) || typeof p.stale !== 'boolean') throw Error('Invalid platform');
    if (p.snapshot && (p.snapshot.plan !== 'free_v3' || !['branchLogicalBytes', 'branchCount', 'branchLogicalSizeLimitBytes', 'historyRetentionSeconds'].every(key => count(p.snapshot[key])) || !Number.isFinite(new Date(p.snapshot.sampledAt).getTime()) || p.snapshot.storageMetric !== 'branch_logical_bytes_not_billable_storage' || p.snapshot.compute?.value !== null || p.snapshot.transfer?.value !== null || p.snapshot.compute?.status !== 'unavailable_free_plan' || p.snapshot.transfer?.status !== 'unavailable_free_plan')) throw Error('Invalid platform sample');
    const c = await request('/api/admin/capacity', signal);
    if (!c || !count(c.registeredUsers) || !count(c.coreAllocatedBytes) || !count(c.additionalUsers?.ordinary) || !count(c.additionalUsers?.heavy) || !['insufficient_sample', 'population_average'].includes(c.sampleQuality) || c.performanceGuarantee !== false || !Number.isFinite(new Date(c.sampledAt).getTime())) throw Error('Invalid capacity');
    storageSnapshot = s; platformSnapshot = p; capacitySnapshot = c; operationsError = false;
  } catch (error) {
    if (signal.aborted || [401, 403, 409].includes(error.status)) throw error;
    storageSnapshot = platformSnapshot = capacitySnapshot = null; operationsError = true;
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
  paintUsers(); paintAudit(); paintOperations();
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
  await refreshOperations(signal);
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
