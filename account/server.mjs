import { Pool } from 'pg';
import { createAccountApp } from './app.mjs';

const production = process.env.NODE_ENV === 'production';
let pool, server;
try {
  const origin = process.env.CAL_ACCOUNT_ORIGIN;
  const secret = process.env.CAL_AUTH_SECRET;
  const databaseUrl = process.env.CAL_DATABASE_URL;
  const github = { clientId: process.env.CAL_GITHUB_CLIENT_ID, clientSecret: process.env.CAL_GITHUB_CLIENT_SECRET };
  if (!origin || !secret || !databaseUrl || !github.clientId || !github.clientSecret) throw Error('Missing configuration');
  const connection = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(connection.protocol)) throw Error('Invalid database');
  if (production) {
    if (!connection.hostname.endsWith('.neon.tech')) throw Error('Production requires a dedicated Neon database');
    connection.searchParams.set('sslmode', 'verify-full');
  } else if (!['127.0.0.1', 'localhost'].includes(connection.hostname)) throw Error('Development requires a local test database');
  pool = new Pool({ connectionString: connection.href, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 6000, idleTimeoutMillis: 10000 });
  pool.on('error', () => console.error('Account database connection unavailable.'));
  const { app } = await createAccountApp({ pool, origin, secret, production, github });
  server = app.listen(Number(process.env.PORT || 8130), production ? '0.0.0.0' : '127.0.0.1', () => console.log('Account service listening.'));
  server.on('error', () => { console.error('Account service could not bind its port.'); void stop(1); });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
} catch {
  console.error('Account service startup failed; check platform configuration and database availability.');
  await pool?.end();
  process.exitCode = 1;
}
let stopping = false;
async function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  const deadline = setTimeout(() => process.exit(1), 10000).unref();
  await new Promise(resolve => server ? server.close(resolve) : resolve());
  await pool?.end();
  clearTimeout(deadline);
}
process.once('SIGTERM', () => { void stop(); });
process.once('SIGINT', () => { void stop(); });
