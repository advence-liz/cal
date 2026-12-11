import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { INSTRUMENTS, exactInstruments, instrumentFor, fetchQuotes } from '../market-data.js';

const defaultServer = 'https://moyu-calendar-mcp.onrender.com';
const messages = {
  invalid_input: 'Invalid command or arguments. Run moyu --help.',
  not_authenticated: 'Not signed in, or credential expired. Run moyu login.',
  already_authenticated: 'Already signed in. Run moyu logout before signing in again.',
  forbidden: 'This credential does not allow the requested operation, or authorization was denied.',
  watchlist_limit: 'Watchlist limit reached. Remove an item before adding another.',
  credential_limit: 'Too many authorized terminals. Revoke an unused terminal in the browser, then run moyu login again.',
  busy: 'Service busy. Retry later.',
  unavailable: 'Service unavailable. Check your connection and retry.',
  unsupported: 'This server does not support the CLI API yet.',
  credential_store_unavailable: 'OS credential storage could not be confirmed. Check Authorized terminals in the browser and revoke unused access. No plaintext file fallback is used; headless clients can use a process-only MOYU_TOKEN.',
  expired: 'Login expired or cancelled. Run moyu login again.',
};
const failure = code => Object.assign(Error(messages[code]), { code });
const safeText = value => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
function serverOrigin(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) throw failure('invalid_input');
  return url.origin;
}
async function json(response) {
  const reader = response.body?.getReader();
  if (!reader) throw failure('unavailable');
  let length = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 65536) throw failure('unavailable');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function openBrowser(url) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
  if (!command) return;
  const child = spawn(command, [url], { stdio: 'ignore', timeout: 10000 });
  child.on('error', () => {});
}

export async function runCli(args, { env = process.env, fetcher = fetch, credentials, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text), open = openBrowser, wait = delay, signal = AbortSignal.timeout(660000) } = {}) {
  const machine = args.includes('--json');
  try {
    let parsed;
    try { parsed = parseArgs({ args, allowPositionals: true, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, server: { type: 'string' }, 'read-only': { type: 'boolean' }, 'no-open': { type: 'boolean' } } }); }
    catch { throw failure('invalid_input'); }
    const { values, positionals: parts } = parsed;
    if (values.help || !parts.length) {
      stdout('Moyu Calendar CLI\n\n  moyu login [--read-only] [--no-open]\n  moyu logout\n  moyu whoami\n  moyu market search <name-or-code>\n  moyu watchlist list\n  moyu watchlist add <id-or-code>\n  moyu watchlist remove <id-or-code>\n\nOptions: --json --server <HTTPS-origin>\nEnvironment: MOYU_SERVER; MOYU_TOKEN (process-only, bound to MOYU_SERVER).\nCredentials are stored only in the OS credential manager, never in files.\n');
      return 0;
    }
    const command = parts.slice(0, 2).join(' ');
    const valid = parts.length === 1 && ['login', 'logout', 'whoami'].includes(parts[0]) || parts.length === 2 && command === 'watchlist list' || parts.length === 3 && ['market search', 'watchlist add', 'watchlist remove'].includes(command);
    if (!valid || parts[0] !== 'login' && (values['read-only'] || values['no-open'])) throw failure('invalid_input');
    let origin;
    try { origin = serverOrigin(values.server || env.MOYU_SERVER || defaultServer); } catch { throw failure('invalid_input'); }
    const emit = data => stdout(machine ? `${JSON.stringify(data)}\n` : data.items ? data.items.map(item => `${safeText(item.id)}\t${safeText(item.name)}\t${item.verified ? `${item.price} ${safeText(item.currency || item.unit)}` : 'unverified'}${item.asOf ? `\t${safeText(item.asOf)}` : ''}`).join('\n') + '\n' : data.ids ? data.ids.join('\n') + '\n' : data.user ? `${safeText(data.user.name)} (${safeText(data.user.id)})\n` : data.revoked ? 'Signed out; server credential revoked.\n' : 'Signed in.\n');
    const request = async (path, body, token) => {
      const response = await fetcher(new URL(path, origin), { method: body === undefined ? 'GET' : 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (!response.ok) {
        let limited = false;
        if (response.status === 429 && path === '/api/cli/token') {
          try { limited = (await json(response))?.error === 'credential_limit'; } catch {}
        } else await response.body?.cancel();
        throw failure(limited ? 'credential_limit' : response.status === 400 && path === '/api/cli/token' ? 'expired' : ({ 400: 'invalid_input', 401: 'not_authenticated', 403: 'forbidden', 404: 'unsupported', 422: 'watchlist_limit', 428: 'pending', 429: 'busy' })[response.status] || 'unavailable');
      }
      return json(response);
    };
    if (command === 'market search') {
      const query = parts[2].trim();
      if (!/^[\p{L}\p{N} .&-]{2,40}$/u.test(query)) throw failure('invalid_input');
      const candidates = new Map(INSTRUMENTS.filter(item => [...item.name, item.id, item.code].some(value => value.toLowerCase().includes(query.toLowerCase()))).map(item => [item.id, item]));
      for (const item of exactInstruments(query)) candidates.set(item.id, item);
      let fallback = false;
      try {
        const data = await request(`/api/market/search?q=${encodeURIComponent(query)}`);
        if (!Array.isArray(data.items) || data.items.length > 10) throw failure('unavailable');
        for (const item of data.items) { const instrument = instrumentFor(item?.id); if (instrument?.kind === 'security') candidates.set(instrument.id, instrument); }
      } catch { fallback = true; }
      signal.throwIfAborted();
      if (fallback && !candidates.size) throw failure('unavailable');
      const instruments = [...candidates.values()].slice(0, 10);
      const result = await fetchQuotes({ instruments, fetcher, signal });
      signal.throwIfAborted();
      emit({ items: instruments.map(candidate => {
        const quote = result.quotes.get(candidate.id), instrument = instrumentFor(candidate.id, quote);
        return { id: instrument.id, name: instrument.name[1], type: instrument.securityType || instrument.kind || 'index', currency: quote?.currency ?? null, unit: instrument.unit[1], price: quote?.price ?? null, asOf: quote?.asOf ?? null, timeZone: instrument.timeZone, verified: Boolean(quote) };
      }), fallback });
      return 0;
    }
    let id;
    if (['watchlist add', 'watchlist remove'].includes(command)) {
      const matches = exactInstruments(parts[2]);
      if (matches.length !== 1) throw failure('invalid_input');
      id = matches[0].id;
    }
    credentials ??= (await import('./credentials.mjs')).createCredentials();
    const environmentOrigin = serverOrigin(env.MOYU_SERVER || defaultServer);
    if (env.MOYU_TOKEN && origin !== environmentOrigin) throw failure('invalid_input');
    const token = env.MOYU_TOKEN || await credentials.load(origin);
    if (token && !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw failure('not_authenticated');
    if (parts[0] === 'login') {
      if (token) throw failure('already_authenticated');
      const scopes = values['read-only'] ? ['watchlist:read'] : ['watchlist:read', 'watchlist:write'];
      const flow = await request('/api/cli/device', { scopes });
      let verification;
      try { verification = new URL(flow.verification_uri); } catch { throw failure('unavailable'); }
      const pairedStatic = origin === defaultServer && verification.origin === 'https://moyu-calendar.onrender.com';
      if ((!pairedStatic && verification.origin !== origin) || verification.pathname !== '/cli.html' || verification.username || verification.password || verification.hash || verification.search !== `?code=${flow.user_code}` || !/^[A-F0-9]{5}-[A-F0-9]{5}$/.test(flow.user_code) || !/^[A-Za-z0-9_-]{43}$/.test(flow.device_code) || flow.interval !== 5 || flow.expires_in !== 600) throw failure('unavailable');
      stderr(machine ? `${JSON.stringify({ event: 'authorization_required', url: verification.href, code: flow.user_code })}\n` : `Open ${verification.href}\nConfirm code ${flow.user_code} in your signed-in browser. Never approve a code you did not request.\n`);
      if (!values['no-open']) open(verification.href);
      const deadline = Date.now() + 600000;
      while (Date.now() < deadline && !signal.aborted) {
        await wait(5000, undefined, { signal });
        let grant;
        try { grant = await request('/api/cli/token', { device_code: flow.device_code }); }
        catch (error) { if (error.code === 'pending' || error.code === 'busy') continue; throw error; }
        if (!/^[A-Za-z0-9_-]{43}$/.test(grant.access_token) || grant.token_type !== 'Bearer') throw failure('unavailable');
        try { await credentials.save(origin, grant.access_token); }
        catch {
          try { await request('/api/cli/logout', {}, grant.access_token); } catch {}
          throw failure('credential_store_unavailable');
        }
        emit({ authenticated: true, scopes: grant.scopes, expiresAt: grant.expires_at });
        return 0;
      }
      throw failure('expired');
    }
    if (!token) throw failure('not_authenticated');
    if (parts[0] === 'logout') {
      let result;
      try { result = await request('/api/cli/logout', {}, token); }
      catch (error) { if (error.code !== 'not_authenticated') throw error; result = { revoked: true }; }
      if (result.revoked !== true) throw failure('unavailable');
      if (!env.MOYU_TOKEN) await credentials.remove(origin);
      emit(result);
    } else emit(await request(parts[0] === 'whoami' ? '/api/cli/account' : command === 'watchlist list' ? '/api/cli/watchlist' : '/api/cli/watchlist/item', id ? { id, selected: command === 'watchlist add' } : undefined, token));
    return 0;
  } catch (error) {
    const code = Object.hasOwn(messages, error.code) ? error.code : signal.aborted ? 'expired' : 'unavailable';
    stderr(machine ? `${JSON.stringify({ error: { code, message: messages[code] } })}\n` : `${messages[code]}\n`);
    return 1;
  }
}
