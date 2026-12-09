import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { createAccountApp } from './account/app.mjs';
import { createMcpHandler } from './mcp/server.mjs';

export async function createApp({ accountApp, staticDir = fileURLToPath(new URL('./dist/', import.meta.url)), production = false } = {}) {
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
  if (accountApp) app.use(accountApp);
  else {
    app.get('/account-config.json', (_req, res) => res.set('Cache-Control', 'no-store').json({ origin: null }));
    app.use('/api', (_req, res) => res.set('Cache-Control', 'private, no-store').status(503).json({ error: 'unavailable' }));
    app.use(express.static(staticDir, { dotfiles: 'deny', index: 'index.html', setHeaders: res => res.set('Cache-Control', 'no-cache') }));
    app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  }
  return app;
}

export async function createServer(options) {
  return createHttpServer({ headersTimeout: 5000, requestTimeout: 15000, connectionsCheckingInterval: 1000 }, await createApp(options));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const production = process.env.NODE_ENV === 'production';
  let pool, server, stopping = false;
  const stop = async (exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    process.exitCode = exitCode;
    const deadline = setTimeout(() => process.exit(1), 10000).unref();
    await new Promise(resolve => server ? server.close(resolve) : resolve());
    await pool?.end();
    clearTimeout(deadline);
  };
  try {
    const origin = process.env.CAL_ACCOUNT_ORIGIN;
    const secret = process.env.CAL_AUTH_SECRET;
    const databaseUrl = process.env.CAL_DATABASE_URL;
    const github = { clientId: process.env.CAL_GITHUB_CLIENT_ID, clientSecret: process.env.CAL_GITHUB_CLIENT_SECRET };
    const configured = [origin, secret, databaseUrl, github.clientId, github.clientSecret];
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
      ({ app: accountApp } = await createAccountApp({ pool, origin, secret, production, github }));
    }
    server = await createServer({ accountApp, production });
    server.on('error', () => { console.error('Calendar service could not bind its port.'); void stop(1); });
    server.listen(Number(process.env.PORT || 8130), production ? '0.0.0.0' : '127.0.0.1', () => console.log(`Calendar service listening; account ${accountApp ? 'enabled' : 'not configured'}.`));
  } catch {
    console.error('Calendar service startup failed; check platform configuration and database availability.');
    await pool?.end();
    process.exitCode = 1;
  }
  process.once('SIGTERM', () => { void stop(); });
  process.once('SIGINT', () => { void stop(); });
}
