import { instrumentFor, validInstrumentIds, MAX_FAVORITES } from './market-data.js';

const key = 'cal:market-favorites';
const clean = ids => [...new Set(ids.filter(id => instrumentFor(id)))].slice(0, MAX_FAVORITES);
const valid = validInstrumentIds;

function avatarURL(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://avatars.githubusercontent.com' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

async function jsonRequest(path, body, signal, accountId) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    headers: { ...(accountId ? { 'X-Cal-Account': accountId } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw Object.assign(Error('Account request failed'), { status: response.status });
  return response.json();
}

export function createWatchlist({ origin, storage, request = jsonRequest, onChange = () => {} } = {}) {
  let guest = ['shanghai', 'nasdaq', 'gold'];
  try {
    storage ??= globalThis.localStorage;
    const saved = JSON.parse(storage.getItem(key));
    if (Array.isArray(saved)) guest = clean(saved);
  } catch { /* Storage is optional for guest mode. */ }
  let cloud = [], user = null, ready = false, accountOrigin = null, busy = false, status = 'local', controller;
  const notify = () => onChange();
  const call = (path, body, accountId = user?.id) => request(path, body, controller.signal, accountId);
  const cloudIds = data => { if (!valid(data?.ids)) throw Error('Invalid watchlist'); return clean(data.ids); };
  async function run(task) {
    if (busy) return false;
    busy = true; controller = new AbortController(); notify();
    try { await task(); return true; }
    catch (error) {
      if (error.status === 401 || error.status === 409) { user = null; cloud = []; status = 'expired'; }
      else status = error.status === 429 ? 'wait' : error.status === 422 ? 'limit' : 'error';
      return false;
    } finally { busy = false; notify(); }
  }
  const model = {
    get ids() { return [...(user ? cloud : guest)]; },
    get localIds() { return [...guest]; },
    get user() { return user; },
    get ready() { return Boolean(user && ready); },
    get accountOrigin() { return accountOrigin; },
    get busy() { return busy; },
    get status() { return status; },
    connect() {
      return run(async () => {
        const config = await call('account-config.json');
        if (config?.origin == null) { accountOrigin = null; user = null; cloud = []; status = 'local'; return; }
        const target = new URL(config.origin);
        if (target.origin !== config.origin || !(target.protocol === 'https:' || (target.origin === origin && ['localhost', '127.0.0.1'].includes(target.hostname)))) throw Error('Invalid account origin');
        accountOrigin = target.origin;
        if (accountOrigin !== origin) { user = null; cloud = []; status = 'local'; return; }
        const account = await call('api/account');
        if (account?.user === null) { user = null; cloud = []; status = 'guest'; return; }
        if (typeof account?.user?.id !== 'string' || !account.user.id || typeof account.user.name !== 'string') throw Error('Invalid account');
        if (user?.id !== account.user.id) { cloud = []; ready = false; }
        user = { id: account.user.id, name: account.user.name, image: avatarURL(account.user.image), ...(account.user.isAdmin === true ? { isAdmin: true } : {}) };
        const ids = cloudIds(await call('api/watchlist', undefined, account.user.id));
        cloud = ids; ready = true; status = 'synced';
      });
    },
    async toggle(id) {
      if (!instrumentFor(id)) return false;
      if (!model.ids.includes(id) && model.ids.length >= MAX_FAVORITES) { status = 'limit'; notify(); return false; }
      if (!user) {
        guest = guest.includes(id) ? guest.filter(value => value !== id) : [...guest, id];
        status = 'local';
        try { storage?.setItem(key, JSON.stringify(guest)); } catch { /* Guest changes still work in memory. */ }
        notify(); return true;
      }
      if (!ready) return false;
      return run(async () => { cloud = cloudIds(await call('api/watchlist/item', { id, selected: !cloud.includes(id) })); status = 'synced'; });
    },
    importLocal(ids = guest) {
      if (!user || !ready || !valid(ids)) return Promise.resolve(false);
      return run(async () => { cloud = cloudIds(await call('api/watchlist/import', { ids: clean(ids) })); status = 'synced'; });
    },
    logout() {
      if (!user) return Promise.resolve(false);
      return run(async () => { await call('api/auth/sign-out', {}); user = null; cloud = []; status = 'guest'; });
    },
    async login(importIds = guest) {
      let destination = null;
      if (accountOrigin !== origin) return null;
      await run(async () => {
        const callback = new URL('market.html', `${origin}/`);
        if (valid(importIds)) callback.searchParams.set('import', clean(importIds).join(','));
        const result = await call('api/auth/sign-in/social', { provider: 'github', callbackURL: callback.href });
        const target = new URL(result.url);
        if (target.origin !== 'https://github.com' || target.username || target.password) throw Error('Invalid login redirect');
        destination = target.href;
      });
      return destination;
    },
    // Password operations share the watchlist's one-request gate and cancellation.
    // Wrong credentials are not session expiry; expose only status, never server text.
    async passwordAction(action, body) {
      const paths = {
        signin: 'api/auth/sign-in/email', signup: 'api/auth/sign-up/email',
        recover: 'api/auth/recover-password', reissue: 'api/account/password/recovery-codes',
        github: 'api/auth/recover/github', proof: 'api/auth/recovery-status',
        complete: 'api/auth/recover/github/complete',
      };
      if (!paths[action] || accountOrigin !== origin || busy || (action === 'reissue' && !user)) return { ok: false, status: 0 };
      let result = { ok: false, status: 0 };
      await run(async () => {
        try {
          const data = await call(paths[action], body);
          if (controller.signal.aborted) return;
          if (action === 'github') {
            const target = new URL(data.url);
            if (target.origin !== 'https://github.com' || target.username || target.password) throw Error('Invalid redirect');
            result = { ok: true, url: target.href };
          } else if (action === 'proof') {
            result = { ok: true, ready: data?.ready === true && typeof data.email === 'string', email: typeof data?.email === 'string' ? data.email : '' };
          } else if (['signup', 'recover', 'reissue', 'complete'].includes(action)) {
            if (!Array.isArray(data?.codes) || data.codes.length !== 5 || !data.codes.every(code => typeof code === 'string' && code.length > 0 && code.length <= 128)) throw Error('Invalid codes');
            result = { ok: true, codes: [...data.codes] };
          } else {
            if (data?.ok !== true) throw Error('Invalid response');
            result = { ok: true };
          }
        } catch (error) { result = { ok: false, status: Number(error.status) || 0 }; }
      });
      return result;
    },
    stop() { controller?.abort(); },
  };
  return model;
}
