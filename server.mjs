import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { createAccountApp } from './account/app.mjs';
import { createMcpHandler } from './mcp/server.mjs';
import { fetchSuggestions } from './market-data.js';

export async function createApp({ accountApp, webOrigin, production = false, search = fetchSuggestions } = {}) {
  if (webOrigin) {
    const url = new URL(webOrigin);
    if (url.origin !== webOrigin || !(url.protocol === 'https:' || (!production && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) throw Error('Invalid web origin');
  }
  const app = express();
  const mcp = await createMcpHandler();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    if (production) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.all('/mcp', (req, res) => mcp(req, res));
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  const searchCache = new Map();
  let searching = 0, searchWindow = 0, searchCount = 0;
  app.all('/api/market/search', async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET') return res.status(405).json({error:'method'});
    const query = req.query.q;
    if (Object.keys(req.query).length !== 1 || typeof query !== 'string' || !/^[\p{L}\p{N} .&-]{2,40}$/u.test(query) || query.trim().length < 2) return res.status(400).json({error:'invalid_input'});
    const key = query.trim().toLowerCase(), now = Date.now(), cached = searchCache.get(key);
    if (cached && now - cached.at < 60000) return res.json({items:cached.items});
    if (now - searchWindow >= 60000) { searchWindow = now; searchCount = 0; }
    if (searching >= 2 || searchCount >= 60) return res.status(429).json({error:'busy'});
    searching++; searchCount++;
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const items = (await search(query.trim(), {signal:AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])})).map(({id,name})=>({id,name}));
      if (controller.signal.aborted) return;
      if (searchCache.size >= 64) searchCache.delete(searchCache.keys().next().value);
      searchCache.set(key,{at:Date.now(),items});
      res.json({items});
    } catch { if (!controller.signal.aborted) res.status(503).json({error:'unavailable'}); }
    finally { searching--; }
  });
  // Old bookmarks move to the static site; no app shell or asset is served here.
  if (webOrigin) app.get(['/', '/index.html', '/market.html', '/guide.html', '/cli.html', '/admin.html'], (req, res) => {
    const target = new URL(webOrigin);
    target.pathname = req.path;
    target.search = new URL(req.originalUrl, 'http://localhost').search;
    res.set('Cache-Control', 'no-store').redirect(302, target.href);
  });
  if (accountApp) app.use(accountApp);
  else {
    app.get('/account-config.json', (_req, res) => res.set('Cache-Control', 'no-store').json({ origin: null }));
    app.use('/api', (_req, res) => res.set('Cache-Control', 'private, no-store').status(503).json({ error: 'unavailable' }));
    app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  }
  return app;
}

export async function createServer(options) {
  return createHttpServer({ headersTimeout: 5000, requestTimeout: 15000, connectionsCheckingInterval: 1000 }, await createApp(options));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const production = process.env.NODE_ENV === 'production';
  let pool, server, stopAnalytics, stopping = false;
  const stop = async (exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    process.exitCode = exitCode;
    const deadline = setTimeout(() => process.exit(1), 15000).unref();
    await new Promise(resolve => server ? server.close(resolve) : resolve());
    await stopAnalytics?.();
    await pool?.end();
    clearTimeout(deadline);
  };
  try {
    const origin = process.env.CAL_ACCOUNT_ORIGIN;
    const webOrigin = process.env.CAL_WEB_ORIGIN;
    const secret = process.env.CAL_AUTH_SECRET;
    const databaseUrl = process.env.CAL_DATABASE_URL;
    const github = { clientId: process.env.CAL_GITHUB_CLIENT_ID, clientSecret: process.env.CAL_GITHUB_CLIENT_SECRET };
    const configured = [origin, secret, databaseUrl, github.clientId, github.clientSecret];
    if (process.env.CAL_ANALYTICS_ENABLED !== undefined && !['true', 'false'].includes(process.env.CAL_ANALYTICS_ENABLED)) throw Error('Invalid analytics flag');
    const storageOptions = {};
    for (const [key, name] of [['databaseBudgetBytes', 'CAL_DB_STORAGE_BUDGET_BYTES'], ['analyticsBudgetBytes', 'CAL_ANALYTICS_STORAGE_BUDGET_BYTES']]) {
      const value = process.env[name];
      if (value !== undefined) { if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('Invalid storage budget'); storageOptions[key] = Number(value); }
    }
    const analyticsEnabled = process.env.CAL_ANALYTICS_ENABLED === 'true';
    if (analyticsEnabled && !configured.every(Boolean)) throw Error('Analytics requires account database configuration');
    if ((process.env.CAL_ADMIN_GITHUB_ID || process.env.CAL_ADMIN_EMAIL) && !configured.every(Boolean)) throw Error('Administrator requires complete account configuration');
    let accountApp;
    if (configured.some(Boolean)) {
      if (!configured.every(Boolean)) throw Error('Incomplete account configuration');
      const connection = new URL(databaseUrl);
      if (!['postgres:', 'postgresql:'].includes(connection.protocol)) throw Error('Invalid database');
      if (production) {
        if (!connection.hostname.endsWith('.neon.tech')) throw Error('Production requires a dedicated Neon database');
        connection.searchParams.set('sslmode', 'verify-full');
      } else if (!['127.0.0.1', 'localhost'].includes(connection.hostname)) throw Error('Development requires a local test database');
      pool = new Pool({ connectionString: connection.href, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 6000, idleTimeoutMillis: 10000 });
      pool.on('error', () => console.error('Account database connection unavailable.'));
      ({ app: accountApp, stopAnalytics } = await createAccountApp({ pool, origin, webOrigin, secret, production, github, githubAdminId: process.env.CAL_ADMIN_GITHUB_ID || null, adminEmail: process.env.CAL_ADMIN_EMAIL || null, analyticsEnabled, storageOptions, operationsOptions: production ? {apiKey:process.env.CAL_NEON_API_KEY,projectId:process.env.CAL_NEON_PROJECT_ID} : {} }));
    }
    server = await createServer({ accountApp, webOrigin, production });
    server.on('error', () => { console.error('Calendar service could not bind its port.'); void stop(1); });
    server.listen(Number(process.env.PORT || 8130), production ? '0.0.0.0' : '127.0.0.1', () => console.log(`Calendar service listening; account ${accountApp ? 'enabled' : 'not configured'}.`));
  } catch {
    console.error('Calendar service startup failed; check platform configuration and database availability.');
    await stopAnalytics?.();
    await pool?.end();
    process.exitCode = 1;
  }
  process.once('SIGTERM', () => { void stop(); });
  process.once('SIGINT', () => { void stop(); });
}
