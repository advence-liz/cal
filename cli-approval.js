import { LANGUAGE_KEY, getLanguage, setLanguage, english, t } from './i18n.js';

const element = id => document.getElementById(`cli-${id}`);
const original = [...document.querySelectorAll('[data-en]')].map(node => [node, node.textContent]);
const params = new URLSearchParams(location.search), code = params.get('code');
const validCode = /^[A-F0-9]{5}-[A-F0-9]{5}$/.test(code || '') && params.getAll('code').length === 1;
let user, scopes = [], credentials = [], busy = false, ready = false, state = 'loading';
const controller = new AbortController();
try {
  setLanguage(localStorage.getItem(LANGUAGE_KEY));
  const theme = localStorage.getItem('cal:theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
} catch {}
const scopeText = values => values.map(value => value === 'watchlist:read' ? t('读取自选', 'Read favorites') : value === 'watchlist:write' ? t('修改自选', 'Modify favorites') : t('未知权限，请拒绝', 'Unknown permission; deny this request')).join(' / ');
function render() {
  document.documentElement.lang = getLanguage();
  document.title = t('终端授权 · 摸鱼日历', 'Terminal authorization · Moyu Calendar');
  for (const [node, zh] of original) node.textContent = t(zh, node.dataset.en);
  element('language').textContent = english() ? '简体中文' : 'English';
  element('user').textContent = user?.name || '';
  element('login').hidden = state !== 'signed_out';
  element('login').disabled = busy;
  element('confirmation').hidden = !code;
  element('code').textContent = validCode ? code : '—';
  element('approve').disabled = element('deny').disabled = !user || !ready || busy;
  element('refresh').disabled = !user || busy;
  element('scopes').replaceChildren();
  if (scopes.length) { const item = document.createElement('li'); item.textContent = scopeText(scopes); element('scopes').append(item); }
  const messages = {
    loading: ['正在检查账户与授权请求…', 'Checking account and request…'],
    signed_out: ['请先使用 GitHub 登录，再核对验证码。', 'Sign in with GitHub, then compare the confirmation code.'],
    ready: ['核对验证码和上方当前账户后，再批准。', 'Check the code and the account above before approving.'],
    approved: ['已批准，请回到终端完成登录。', 'Approved. Return to your terminal to finish signing in.'],
    denied: ['已拒绝此请求。', 'Request denied.'],
    expired: ['验证码无效、已使用或已过期，请在终端重新登录。', 'Code invalid, already used or expired. Start login again in your terminal.'],
    error: ['请求未确认，请检查网络后刷新；请勿重复批准不认识的请求。', 'Request unconfirmed. Check your connection and refresh; never approve an unfamiliar request.'],
    account_changed: ['账户已切换，请刷新页面后重新核对，尚未确认此操作。', 'Account changed. Refresh and check again; this operation was not confirmed.'],
    unavailable: ['请前往账户服务管理终端；当前站点不提供账户授权。', 'Open the account service to manage terminals; this site cannot authorize accounts.'],
    managed: ['可随时撤销终端授权；凭据不会显示在此页面。', 'You can revoke terminal access at any time. Credentials are never displayed here.'],
  };
  element('status').textContent = t(...(messages[state] || messages.error));
  element('credentials').replaceChildren();
  for (const credential of credentials) {
    const item = document.createElement('li'), heading = document.createElement('strong'), detail = document.createElement('p'), button = document.createElement('button');
    heading.textContent = scopeText(credential.scopes);
    detail.textContent = `${t('授权', 'Authorized')}: ${new Date(credential.createdAt).toLocaleString(getLanguage())} · ${t('到期', 'Expires')}: ${new Date(credential.expiresAt).toLocaleString(getLanguage())}`;
    button.type = 'button'; button.className = 'language-toggle'; button.textContent = t('撤销此终端', 'Revoke terminal'); button.dataset.cliRevoke = credential.id; button.disabled = busy;
    button.addEventListener('click', () => void operation(async () => { await request('/api/account/cli/revoke', { id: credential.id }); await loadCredentials(); state = 'managed'; }));
    item.append(heading, detail, button); element('credentials').append(item);
  }
  if (user && !credentials.length) { const item = document.createElement('li'); item.textContent = t('暂无已授权终端。', 'No authorized terminals.'); element('credentials').append(item); }
}
async function request(path, body) {
  const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]), headers: { ...(user ? { 'X-Cal-Account': user.id } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) throw Object.assign(Error('Request failed'), { status: response.status });
  return response.json();
}
async function loadCredentials() { credentials = (await request('/api/account/cli/credentials')).credentials; }
async function operation(action) {
  if (busy) return;
  busy = true; render();
  try { await action(); }
  catch (error) {
    state = error.status === 401 ? 'signed_out' : error.status === 409 ? 'account_changed' : error.status === 404 || error.status === 400 ? 'expired' : 'error';
    ready = false;
    if (error.status === 401 || error.status === 409) { user = null; credentials = []; }
  } finally { busy = false; render(); }
}
for (const approved of [true, false]) element(approved ? 'approve' : 'deny').addEventListener('click', () => void operation(async () => {
  await request('/api/account/cli/approval', { code, approved }); ready = false; state = approved ? 'approved' : 'denied';
}));
element('refresh').addEventListener('click', () => void operation(loadCredentials));
element('language').addEventListener('click', () => {
  setLanguage(english() ? 'zh-CN' : 'en');
  try { localStorage.setItem(LANGUAGE_KEY, getLanguage()); } catch {}
  render();
});
element('login').addEventListener('click', () => void operation(async () => {
  const callback = new URL('cli.html', location.href);
  if (validCode) callback.searchParams.set('code', code);
  const data = await request('/api/auth/sign-in/social', { provider: 'github', callbackURL: callback.href });
  const provider = new URL(data.url);
  if (provider.origin !== 'https://github.com' || provider.pathname !== '/login/oauth/authorize' || provider.username || provider.password) throw Error('Invalid provider');
  location.assign(provider.href);
}));
window.addEventListener('pagehide', () => controller.abort());
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
render();
void operation(async () => {
  let config;
  try { config = await request('/account-config.json'); } catch { state = 'unavailable'; return; }
  if (config.origin !== location.origin) {
    state = 'unavailable';
    if (typeof config.origin === 'string') {
      const service = new URL(config.origin);
      if (service.origin === config.origin && service.protocol === 'https:' && !service.username && !service.password) { element('service').href = new URL('/cli.html', service).href; element('service').hidden = false; }
    }
    return;
  }
  user = (await request('/api/account')).user;
  if (!user) { state = 'signed_out'; return; }
  await loadCredentials();
  if (!code) { state = 'managed'; return; }
  if (!validCode) { state = 'expired'; return; }
  scopes = (await request(`/api/account/cli/approval?code=${code}`)).scopes;
  if (!Array.isArray(scopes) || scopes.some(scope => !['watchlist:read', 'watchlist:write'].includes(scope))) throw Error('Unknown scopes');
  ready = true; state = 'ready';
});
