import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { createServer } from './server.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStatic } from './scripts/build-static.mjs';

const accountKeys = ['CAL_ACCOUNT_ORIGIN', 'CAL_AUTH_SECRET', 'CAL_DATABASE_URL', 'CAL_GITHUB_CLIENT_ID', 'CAL_GITHUB_CLIENT_SECRET', 'CAL_ADMIN_GITHUB_ID', 'CAL_ADMIN_EMAIL'];

test('API-only backend never serves static pages, even when a static directory exists', async t => {
  const staticDir = await mkdtemp(join(tmpdir(), 'cal-unified-static-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  await buildStatic(staticDir);
  const server = await createServer({ staticDir, production: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const path of ['/', '/index.html', '/market.html', '/cli.html', '/app.js', '/service-worker.js', '/data/holidays-2026.json']) {
    const page = await fetch(`${base}${path}`);
    assert.equal(page.status, 404, path);
    assert.deepEqual(await page.json(), { error: 'not_found' }, path);
  }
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

test('public instrument search is anonymous, validated, cached and isolated from private APIs', async t => {
  const queries = [];
  const server = await createServer({search:async (query, {signal}) => {
    queries.push(query);
    assert.ok(signal instanceof AbortSignal);
    return [{id:'usAAPL',name:['苹果','苹果']}];
  }});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (let index=0;index<2;index++) {
    const response = await fetch(`${base}/api/market/search?q=AAPL`,{headers:{Origin:'https://static.example',cookie:'cal-account.session_token=must-not-authorize-search'}});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('access-control-allow-origin'),'*');
    assert.equal(response.headers.get('access-control-allow-credentials'),null);
    assert.equal(response.headers.get('set-cookie'),null);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.deepEqual(await response.json(),{items:[{id:'usAAPL',name:['苹果','苹果']}]});
  }
  assert.deepEqual(queries,['AAPL']);
  for (const suffix of ['', '?q=x', '?q=AAPL&q=QQQ', '?q=AAPL&url=https://example.test', '?q=https://example.test',`?q=${'a'.repeat(41)}`]) assert.equal((await fetch(`${base}/api/market/search${suffix}`)).status,400);
  assert.equal((await fetch(`${base}/api/market/search?q=AAPL`,{method:'POST'})).status,405);
  assert.equal((await fetch(`${base}/api/account`,{headers:{Origin:'https://static.example'}})).headers.get('access-control-allow-origin'),null);
  for(let index=0;index<59;index++) assert.equal((await fetch(`${base}/api/market/search?q=ZZ${index}`)).status,200);
  assert.equal((await fetch(`${base}/api/market/search?q=budget-exceeded`)).status,429);
  assert.equal((await fetch(`${base}/api/market/search?q=AAPL`)).status,200,'Cached searches do not consume upstream budget');
});
test('instrument search applies backpressure and cancels abandoned upstream work', async t => {
  const pending = [];
  const server = await createServer({search:(_query,options)=>new Promise(resolve=>pending.push({resolve,signal:options.signal}))});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}/api/market/search`;
  const first=fetch(`${base}?q=AAPL`), second=fetch(`${base}?q=QQQ`);
  const deadline=Date.now()+3000;
  while(pending.length<2) { if(Date.now()>deadline)throw Error('No upstream requests');await new Promise(resolve=>setImmediate(resolve)); }
  assert.equal((await fetch(`${base}?q=MSFT`)).status,429);
  pending.forEach(({resolve})=>resolve([]));
  assert.deepEqual(await Promise.all([first,second].map(async promise=>(await promise).status)),[200,200]);
  assert.equal((await fetch(`${base}?q=AAPL`)).status,200);
  const controller=new AbortController();
  const cancelled=fetch(`${base}?q=MSFT`,{signal:controller.signal}).catch(()=>null);
  while(pending.length<3) { if(Date.now()>deadline)throw Error('No cancellable request');await new Promise(resolve=>setImmediate(resolve)); }
  controller.abort(); await cancelled;
  while(!pending[2].signal.aborted) { if(Date.now()>deadline)throw Error('Upstream not cancelled');await new Promise(resolve=>setImmediate(resolve)); }
  pending[2].resolve([]);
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

test('administrator identity alone cannot silently start an unauthenticated service', async () => {
  const env = { ...process.env };
  for (const key of accountKeys) delete env[key];
  env.CAL_ADMIN_GITHUB_ID = '424242';
  const child = spawn(process.execPath, ['server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.match(output, /startup failed/u);
  assert.doesNotMatch(output, /424242/u);
});

test('storage budgets reject invalid values before starting an unconfigured service',async()=>{
 for(const key of ['CAL_DB_STORAGE_BUDGET_BYTES','CAL_ANALYTICS_STORAGE_BUDGET_BYTES'])for(const value of ['0','-1','1.5','NaN','9007199254740992']){
  const env={...process.env};for(const name of [...accountKeys,'CAL_DB_STORAGE_BUDGET_BYTES','CAL_ANALYTICS_STORAGE_BUDGET_BYTES'])delete env[name];env[key]=value;
  const child=spawn(process.execPath,['server.mjs'],{env,stdio:['ignore','pipe','pipe'],timeout:10000});let output='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>output+=chunk);const [code]=await once(child,'exit');assert.equal(code,1);assert.match(output,/startup failed/);
 }
});

test('analytics opt-in requires full account configuration and rejects ambiguous flags', async () => {
  for (const flag of ['true', 'TRUE', '1', '']) {
    const env = { ...process.env };
    for (const key of accountKeys) delete env[key];
    env.CAL_ANALYTICS_ENABLED = flag;
    const child = spawn(process.execPath, ['server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 1, flag);
    assert.match(output, /startup failed/u);
    assert.doesNotMatch(output, /postgres:\/\//u);
  }
});
