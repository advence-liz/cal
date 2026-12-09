import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { createServer } from './server.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStatic } from './scripts/build-static.mjs';

const accountKeys = ['CAL_ACCOUNT_ORIGIN', 'CAL_AUTH_SECRET', 'CAL_DATABASE_URL', 'CAL_GITHUB_CLIENT_ID', 'CAL_GITHUB_CLIENT_SECRET'];

test('unconfigured account service still serves public MCP and static guest pages on one listener', async t => {
  const staticDir = await mkdtemp(join(tmpdir(), 'cal-unified-static-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  await buildStatic(staticDir);
  const server = await createServer({ staticDir, production: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${base}/market.html`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /watchlist/u);
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('strict-transport-security'), 'max-age=31536000');
  const config = await fetch(`${base}/account-config.json`);
  assert.equal(config.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await config.json(), { origin: null });
  const account = await fetch(`${base}/api/account`);
  assert.equal(account.status, 503);
  assert.equal(account.headers.get('cache-control'), 'private, no-store');
  for (const path of ['/server.mjs', '/account/server.mjs', '/account/app.mjs', '/.env']) assert.equal((await fetch(`${base}${path}`)).status, 404, path);
  assert.equal((await fetch(`${base}/mcp`)).status, 405);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { Origin: base } })).status, 403);
  const mcp = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  assert.equal(mcp.status, 200);
  assert.equal((await mcp.json()).result.tools.length, 8);
});

test('partially configured accounts fail startup instead of silently disabling authentication', async () => {
  const env = { ...process.env };
  for (const key of accountKeys) delete env[key];
  env.CAL_DATABASE_URL = 'local-test-private-value-must-not-appear-in-logs';
  const child = spawn(process.execPath, ['server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.match(output, /startup failed/u);
  assert.doesNotMatch(output, /local-test-private-value/u);
});
