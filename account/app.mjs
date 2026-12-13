import express from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { fromNodeHeaders } from 'better-auth/node';
import { instrumentFor, validInstrumentIds, MAX_FAVORITES, fetchQuotes } from '../market-data.js';
import { githubRequests } from './github.mjs';
import { createCliApi, migrateCli } from './cli.mjs';
import { createAdminApi, migrateAdmin } from './admin.mjs';
import { createStoragePolicy, migrateStorage } from './storage.mjs';
import { createOperationsMonitor, migrateOperations } from './operations.mjs';
import { migrateCapacity, readCapacity } from './capacity.mjs';
import { createAnalyticsApi, migrateAnalytics } from './analytics.mjs';
import { createPasswordApi, migratePasswords, passwordValid, emailValid } from './password.mjs';

const validIds = validInstrumentIds;
let quoteChecks = 0;
async function verifySecurities(ids) {
  const instruments = ids.map(id => instrumentFor(id)).filter(instrument => instrument.kind === 'security');
  if (!instruments.length) return;
  if (quoteChecks >= 2) throw Object.assign(Error('Quote checks busy'), {status:429});
  quoteChecks++;
  try {
    const result = await fetchQuotes({instruments});
    if (instruments.some(instrument => !result.quotes.has(instrument.id))) throw Error('Security unavailable');
  } finally { quoteChecks--; }
}
const fields = (body, keys) => body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key));

export async function createAccountApp({ pool, origin, webOrigin = origin, secret, github, production = true, verifyInstruments = verifySecurities, githubAdminId = null, adminEmail = null, githubFetch = fetch, analyticsEnabled = false, storageOptions = {}, operationsOptions = {} }) {
  if (typeof analyticsEnabled !== 'boolean') throw Error('Invalid analytics configuration');
  if (githubAdminId !== null && (typeof githubAdminId !== 'string' || !/^[1-9][0-9]{0,15}$/.test(githubAdminId) || !Number.isSafeInteger(Number(githubAdminId)))) throw Error('Invalid administrator identity');
  if (Boolean(githubAdminId) !== Boolean(adminEmail) || (adminEmail !== null && !emailValid(adminEmail))) throw Error('Administrator requires a valid identity and email');
  if (adminEmail) adminEmail = adminEmail.toLowerCase();
  let admin;
  const url = new URL(origin);
  if (url.origin !== origin || !(url.protocol === 'https:' || (!production && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) || secret.length < 32 || !github?.clientId || !github?.clientSecret) throw Error('Invalid account service configuration');
  const web = new URL(webOrigin);
  if (web.origin !== webOrigin || !(web.protocol === 'https:' || (!production && web.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(web.hostname)))) throw Error('Invalid web origin');
  const issuance = new AsyncLocalStorage();
  const auth = betterAuth({
    baseURL: origin, basePath: '/api/auth', secret, database: pool, trustedOrigins: [webOrigin],
    appName: 'Moyu Calendar', telemetry: { enabled: false }, logger: { disabled: true },
    session: { expiresIn: 7 * 86400, updateAge: 86400, cookieCache: { enabled: false } },
    rateLimit: { enabled: true, window: 60, max: 60, storage: 'database', customRules: { '/sign-in/social': { window: 60, max: 12 }, '/sign-up/email': { window: 60, max: 30 }, '/sign-in/email': { window: 60, max: 60 } } },
    advanced: { cookiePrefix: 'cal-account', useSecureCookies: production },
    socialProviders: { github },
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128, requireEmailVerification: false },
    plugins: [githubRequests({ fetchImpl: githubFetch, onVerifiedEmails: emails => {
      const scope = issuance.getStore();
      if (scope) scope.adminEmailVerified = Boolean(adminEmail && emails.includes(adminEmail));
    } })],
    account: { encryptOAuthTokens: true, accountLinking: { enabled: false } },
    onAPIError: { errorURL: `${webOrigin}/market.html?login=error` },
  });
  // Request-local identity is recorded only when Better Auth resolves the
  // provider key after validating OAuth, never from a browser-supplied field.
  const adapter = (await auth.$context).internalAdapter;
  const findOwner = adapter.findAccountOwnerByKey, createSession = adapter.createSession;
  adapter.findAccountOwnerByKey = async key => {
    const scope = issuance.getStore();
    if (scope) scope.key = { providerId: key.providerId, accountId: key.accountId };
    return findOwner(key);
  };
  adapter.createSession = async (userId, ...args) => {
    const scope = issuance.getStore(), key = scope?.key;
    if (!key) return await admin.isDisabled(userId) ? null : createSession(userId, ...args);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [userId]);
      const binding = await client.query('SELECT id FROM "account" WHERE "userId"=$1 AND "providerId"=$2 AND "accountId"=$3', [userId, key.providerId, key.accountId]);
      const result = binding.rowCount === 1 && !await admin.isDisabled(userId, client) ? await createSession(userId, ...args) : null;
      // This proof is written only for a fresh, server-verified GitHub login,
      // never for password sign-in, a recovery proof or a client role flag.
      if (result && key.providerId === 'github' && String(key.accountId) === githubAdminId && scope.adminEmailVerified) {
        await client.query('INSERT INTO cal_admin_sessions(session_id,github_id,verified_email) VALUES($1,$2,$3)', [result.id, githubAdminId, adminEmail]);
      }
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  };
  const issue = request => issuance.run({}, () => auth.handler(request));
  const lock = await pool.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(16501323, 1)');
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    await pool.query('CREATE TABLE IF NOT EXISTS cal_favorites (user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, instrument_id TEXT NOT NULL, PRIMARY KEY (user_id, instrument_id))');
    await migrateCli(pool);
    await migratePasswords(pool);
    await migrateAdmin(pool);
    await migrateStorage(pool);
    await migrateOperations(pool);
    await migrateCapacity(pool);
    if (analyticsEnabled && production) await migrateAnalytics(pool);
  } finally {
    await lock.query('SELECT pg_advisory_unlock(16501323, 1)').finally(() => lock.release());
  }
  const store = {
    async read(userId, client = pool) {
      const result = await client.query('SELECT instrument_id FROM cal_favorites WHERE user_id = $1 ORDER BY instrument_id', [userId]);
      return result.rows.map(row => row.instrument_id).filter(id => instrumentFor(id));
    },
    async set(userId, id, selected, authority) {
      return store.change(userId, selected ? [id] : [], selected ? null : id, authority);
    },
    async import(userId, ids, authority) { return store.change(userId, ids, null, authority); },
    async change(userId, ids, remove = null, authority) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [userId]);
        if (await admin.isDisabled(userId, client)) throw Object.assign(Error('Account disabled'), { status: 401 });
        const unauthorized = () => Object.assign(Error('Credential unavailable'), { status: 401 });
        // User -> credential locks match reset/admin revocation. The row lock
        // also fences single-token logout/revocation until this write commits.
        if (authority?.type === 'session' && typeof authority.token === 'string') {
          const session = await client.query('SELECT id FROM "session" WHERE token=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE', [authority.token, userId]);
          if (!session.rowCount) throw unauthorized();
        } else if (authority?.type === 'cli' && typeof authority.id === 'string' && typeof authority.tokenHash === 'string') {
          const credential = await client.query('SELECT scopes FROM cal_cli_credentials WHERE id=$1 AND user_id=$2 AND token_hash=$3 AND expires_at>clock_timestamp() FOR SHARE', [authority.id, userId, authority.tokenHash]);
          if (!credential.rowCount) throw unauthorized();
          if (!credential.rows[0].scopes.includes('watchlist:write')) throw Object.assign(Error('Write permission unavailable'), { status: 403 });
        } else throw unauthorized();
        const current = await store.read(userId, client);
        if (new Set([...current, ...ids]).size > MAX_FAVORITES && !remove) throw Object.assign(Error('Watchlist limit'), {status:422});
        if (remove) await client.query('DELETE FROM cal_favorites WHERE user_id = $1 AND instrument_id = $2', [userId, remove]);
        if (ids.length) await client.query('INSERT INTO cal_favorites (user_id, instrument_id) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING', [userId, ids]);
        const result = await store.read(userId, client);
        await client.query('COMMIT');
        return result;
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    },
  };
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    if (production) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/account-config.json', (_req, res) => res.set('Cache-Control', 'no-store').json({ origin: webOrigin }));
  // Keep the registered GitHub callback URL, then return to the static origin
  // before consuming state or setting a session cookie. Both cookies are host-only.
  if (webOrigin !== origin) app.get('/api/auth/callback/github', (req, res) => {
    const target = new URL('/api/auth/complete/github', webOrigin);
    target.search = new URL(req.originalUrl, origin).search;
    res.set('Cache-Control', 'private, no-store').redirect(302, target.href);
  });
  let inFlight = 0;
  const limited = handler => async (req, res, next) => {
    if (inFlight >= 8) return res.status(429).json({ error: 'busy' });
    inFlight++;
    try { await handler(req, res); }
    catch (error) { next(error); }
    finally { inFlight--; }
  };
  const setItem = async (req, res, userId, authority) => {
    if (!fields(req.body, ['id', 'selected']) || !instrumentFor(req.body.id) || typeof req.body.selected !== 'boolean') return res.status(400).json({ error: 'invalid_input' });
    if (req.body.selected && !(await store.read(userId)).includes(req.body.id)) await verifyInstruments([req.body.id]);
    res.json({ ids: await store.set(userId, req.body.id, req.body.selected, authority) });
  };
  admin = createAdminApi({ pool, auth, githubAdminId, adminEmail, limited });
  const storage = createStoragePolicy({ pool, enabled: production, ...storageOptions, log: message => console.warn(message) });
  await storage.ready;
  const operations = createOperationsMonitor({ pool, ...operationsOptions });
  void operations.ready;
  app.use('/api', (_req, _res, next) => { storage.touch(); void operations.touch(); next(); });
  const analytics = createAnalyticsApi({ pool, storage: production ? storage : undefined, enabled: analyticsEnabled, production, origins: [webOrigin, ...(webOrigin === 'https://moyu-calendar.onrender.com' ? ['https://advence-liz.github.io'] : [])] });
  await analytics.ready;
  // Anonymous collection has its own exact-origin and no-credential boundary.
  app.use('/api/analytics', analytics.router);
  const cli = createCliApi({ pool, origin: webOrigin, limited, store, setItem, isDisabled: admin.isDisabled });
  app.use('/api/cli', cli.router);
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.method !== 'GET' && req.headers.origin !== webOrigin) return res.status(403).json({ error: 'origin' });
    next();
  });
  const passwords = createPasswordApi({ pool, auth, origin, webOrigin, secret, production, limited, isDisabled: admin.isDisabled });
  app.use('/api', passwords.router);
  admin.install(app, () => {
    analytics.installReports(app);
    app.get('/api/admin/storage', limited(async (_req, res) => res.json(await storage.state())));
    app.get('/api/admin/operations', limited(async (_req, res) => res.json(await operations.state())));
    app.get('/api/admin/capacity', limited(async (_req, res) => res.json(await readCapacity(pool, await storage.state()))));
  });
  const authPosts = new Set(['/sign-in/social', '/sign-out', '/sign-up/email', '/sign-in/email']);
  app.use('/api/auth', (req, res, next) => {
    if (!(req.method === 'GET' && (req.path === '/callback/github' || (webOrigin !== origin && req.path === '/complete/github'))) && !(req.method === 'POST' && authPosts.has(req.path))) return res.status(404).json({ error: 'not_found' });
    if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'content_type' });
    next();
  }, express.raw({ type: 'application/json', limit: '4kb' }), passwords.bounded(async (req, res) => {
    if (req.method === 'GET' && await passwords.callback(req, res)) return;
    const headers = fromNodeHeaders(req.headers);
    let body;
    if (req.method === 'POST') {
      try { body = JSON.parse(req.body.toString()); }
      catch { return res.status(400).json({ error: 'invalid_body' }); }
      if (req.path === '/sign-up/email' || req.path === '/sign-in/email') {
        const signup = req.path === '/sign-up/email';
        if (!fields(body, signup ? ['name', 'email', 'password'] : ['email', 'password']) || !emailValid(body.email) || !passwordValid(body.password) || (signup && (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 60))) return res.status(400).json({ error: 'invalid_input' });
        if (await sessionFor(req)) return res.status(409).json({ error: 'already_signed_in' });
        if (!await passwords.attempt(req, res, body.email, signup ? 5 : 8)) return;
        body = { ...body, email: body.email.trim().toLowerCase(), ...(signup ? { name: body.name.trim() } : {}) };
      } else if (req.path === '/sign-in/social') {
        if (!fields(body, ['provider', 'callbackURL']) || body.provider !== 'github' || typeof body.callbackURL !== 'string') return res.status(400).json({ error: 'invalid_input' });
        let callback;
        try { callback = new URL(body.callbackURL); }
        catch { return res.status(400).json({ error: 'invalid_input' }); }
        if (callback.origin !== webOrigin || callback.username || callback.password) return res.status(403).json({ error: 'origin' });
        const ids = callback.searchParams.get('import');
        const marketCallback = callback.pathname === '/market.html' && [...callback.searchParams.keys()].every(key => key === 'import') && callback.searchParams.getAll('import').length <= 1 && (ids === null || validIds(ids ? ids.split(',') : []));
        const code = callback.searchParams.get('code');
        const cliCallback = callback.pathname === '/cli.html' && [...callback.searchParams.keys()].every(key => key === 'code') && callback.searchParams.getAll('code').length <= 1 && (code === null || /^[A-F0-9]{5}-[A-F0-9]{5}$/.test(code));
        if (callback.hash || !(marketCallback || cliCallback)) return res.status(400).json({ error: 'invalid_input' });
        const errorCallback = new URL(callback);
        errorCallback.searchParams.set('login', 'error');
        body = { provider: 'github', callbackURL: callback.href, errorCallbackURL: errorCallback.href };
      } else {
        if (!fields(body, [])) return res.status(400).json({ error: 'invalid_input' });
        const session = await sessionFor(req);
        if (!session) return res.status(401).json({ error: 'unauthorized' });
        if (req.headers['x-cal-account'] !== session.user.id) return res.status(409).json({ error: 'account_changed' });
        const context = await auth.$context;
        await context.internalAdapter.deleteSession(session.session.token);
      }
    }
    const authPath = req.originalUrl.replace(/^\/api\/auth\/complete\/github(?=\?|$)/, '/api/auth/callback/github');
    const request = new Request(`${origin}${authPath}`, { method: req.method, headers, ...(req.method === 'POST' ? { body: JSON.stringify(body) } : {}) });
    let response;
    if (req.path === '/sign-in/email') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Serialize credential reads through session insertion with reset. A
        // NO KEY UPDATE lock permits the session foreign key's KEY SHARE lock.
        await client.query('SELECT id FROM "user" WHERE lower(email)=$1 FOR NO KEY UPDATE', [body.email]);
        response = await issue(request);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    } else response = await issue(request);
    const passwordRequest = req.path === '/sign-up/email' || req.path === '/sign-in/email';
    let passwordResult;
    if (passwordRequest) {
      if (!response.ok) return res.status(response.status === 429 ? 429 : response.status >= 500 ? 503 : req.path === '/sign-in/email' ? 401 : 400).json({ error: response.status === 429 ? 'busy' : response.status >= 500 ? 'unavailable' : req.path === '/sign-in/email' ? 'invalid_credentials' : 'registration_failed' });
      const result = await response.json();
      if (!result.user?.id) return res.status(400).json({ error: 'registration_failed' });
      const codes = req.path === '/sign-up/email' ? await passwords.rotateForNewUser(result.user.id, body.password) : undefined;
      if (codes === null) return res.status(400).json({ error: 'registration_failed' });
      passwordResult = { ok: true, ...(codes ? { codes } : {}) };
    }
    for (const [key, value] of response.headers) if (key !== 'set-cookie' && key !== 'cache-control' && key !== 'content-length') res.set(key, value);
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.set('Set-Cookie', cookies);
    if (passwordRequest) return res.status(response.status).json(passwordResult);
    res.status(response.status).send(Buffer.from(await response.arrayBuffer()));
  }));
  const sessionFor = async req => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers), query: { disableRefresh: true } });
    return session && !await admin.isDisabled(session.user.id) ? session : null;
  };
  const signedIn = handler => limited(async (req, res) => {
    const session = await sessionFor(req);
    if (!session) return res.status(401).json({ error: 'unauthorized' });
    if (req.headers['x-cal-account'] !== session.user.id) return res.status(409).json({ error: 'account_changed' });
    await handler(req, res, session.user.id, session.session.token);
  });
  app.get('/api/account', limited(async (req, res) => {
    const session = await sessionFor(req);
    res.json({ user: session ? { id: session.user.id, name: session.user.name, image: session.user.image ?? null, ...(await admin.isAdmin(session.user.id, pool, session.session.id) ? { isAdmin: true } : {}) } : null });
  }));
  app.get('/api/watchlist', signedIn(async (_req, res, userId) => res.json({ ids: await store.read(userId) })));
  app.use('/api/watchlist', (req, res, next) => {
    if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'content_type' });
    next();
  }, express.json({ limit: '4kb', strict: false }));
  app.post('/api/watchlist/item', signedIn((req, res, userId, token) => setItem(req, res, userId, { type: 'session', token })));
  app.use('/api/account/cli', (req, res, next) => {
    if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'content_type' });
    next();
  }, express.json({ limit: '4kb', strict: false }));
  app.get('/api/account/cli/approval', signedIn(cli.preview));
  app.post('/api/account/cli/approval', signedIn(cli.decide));
  app.get('/api/account/cli/credentials', signedIn(cli.credentials));
  app.post('/api/account/cli/revoke', signedIn(cli.revoke));
  app.post('/api/watchlist/import', signedIn(async (req, res, userId, token) => {
    if (!fields(req.body, ['ids']) || !validIds(req.body.ids)) return res.status(400).json({ error: 'invalid_input' });
    const existing = new Set(await store.read(userId));
    await verifyInstruments([...new Set(req.body.ids)].filter(id=>!existing.has(id)));
    res.json({ ids: await store.import(userId, req.body.ids, { type: 'session', token }) });
  }));
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return res.end();
    const status = [401, 403, 422, 429].includes(error.status) ? error.status : error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : 503;
    res.status(status).json({ error: status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : status === 422 ? 'watchlist_limit' : status === 429 ? 'busy' : status === 503 ? 'unavailable' : 'invalid_body' });
  });
  return { app, auth, store, stopAnalytics: () => Promise.all([analytics.stop(), storage.stop(), operations.stop()]) };
}
