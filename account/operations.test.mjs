import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { startTestDatabase } from './test-database.mjs';
import { normalizeOperations, collectOperations, migrateOperations, createOperationsMonitor } from './operations.mjs';

const project = { owner: { subscription_type: 'free_v3', email: 'private@example.test' }, branch_logical_size_limit_bytes: 1073741824, history_retention_seconds: 21600, compute_time_seconds: 12345 };
const branches = { branches: [{ id: 'private-id', name: 'private-name', logical_size: 32415744 }] };
const fixture = () => normalizeOperations({ project }, branches, '2026-12-13T00:00:00.000Z');

test('free measurements are explicitly logical, unavailable units stay null and private fields never survive', () => {
  const value = fixture();
  assert.equal(value.status, 'ready');
  assert.equal(value.plan, 'free_v3');
  assert.equal(value.branchLogicalBytes, 32415744);
  assert.equal(value.branchCount, 1);
  assert.equal(value.branchMaxLogicalBytes, 32415744);
  assert.equal(value.branchLogicalSizeLimitBytes, 1073741824);
  assert.equal(value.historyRetentionSeconds, 21600);
  assert.deepEqual(value.compute, { status: 'unavailable_free_plan', value: null, unit: 'CU-hours' });
  assert.deepEqual(value.transfer, { status: 'unavailable_free_plan', value: null, unit: 'bytes' });
  assert.equal(value.storageMetric, 'branch_logical_bytes_not_billable_storage');
  assert.doesNotMatch(JSON.stringify(value), /private|compute_time|email/);
});

test('normalization rejects missing or invalid data; unfamiliar plans have no guessed limits', () => {
  for (const bad of [{}, { branches: [] }, { branches: [{ logical_size: -1 }] }, { branches: [{ logical_size: '12' }] }]) {
    assert.throws(() => normalizeOperations({ project }, bad), /Invalid provider payload/);
  }
  assert.throws(() => normalizeOperations({ project: { ...project, branch_logical_size_limit_bytes: 0 } }, branches), /Invalid provider payload/);
  assert.throws(() => normalizeOperations({ project }, { branches: Array.from({ length: 101 }, () => ({ logical_size: 1 })) }), /Invalid provider payload/);
  const unknown = normalizeOperations({ project: { owner: { subscription_type: 'future_plan' } } }, branches);
  assert.equal(unknown.status, 'unsupported_plan');
  assert.equal(unknown.branchLogicalSizeLimitBytes, null);
  assert.equal(unknown.branchLogicalBytes, null);
});

test('collector uses fixed paths and rejects redirects, oversize bodies and bad project IDs', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => { calls.push([url, options]); return Response.json(url.endsWith('/branches') ? branches : { project }); };
  assert.equal((await collectOperations({ apiKey: 'in-memory', projectId: 'quiet-sea-31333872', fetchImpl })).status, 'ready');
  assert.deepEqual(calls.map(([url]) => url), ['https://console.neon.tech/api/v2/projects/quiet-sea-31333872', 'https://console.neon.tech/api/v2/projects/quiet-sea-31333872/branches']);
  assert.ok(calls.every(([, options]) => options.redirect === 'error' && options.headers.Authorization === 'Bearer in-memory'));
  await assert.rejects(collectOperations({ apiKey: 'x', projectId: '../elsewhere', fetchImpl }), /Invalid monitoring configuration/);
  await assert.rejects(collectOperations({ apiKey: 'x', projectId: 'quiet-sea-31333872', fetchImpl: async () => new Response('', { status: 302 }) }), /Provider request unavailable/);
  await assert.rejects(collectOperations({ apiKey: 'x', projectId: 'quiet-sea-31333872', fetchImpl: async () => new Response('x'.repeat(262145)) }), /Provider request unavailable/);
});

test('absent configuration never touches database or network', async () => {
  const monitor = createOperationsMonitor({ pool: { query() { throw Error('must not run'); } } });
  await monitor.ready;
  assert.equal((await monitor.state()).status, 'not_configured');
  await monitor.touch();
  await monitor.stop();
});

test('late checkout is locally reserved, response and stop stay bounded, and late client is discarded', async () => {
  let resolveCheckout, connects = 0, ends = 0, releases = 0, queries = 0;
  const pool = { connect() { connects++; return new Promise(resolve => { resolveCheckout = resolve; }); } };
  const monitor = createOperationsMonitor({ pool, apiKey: 'memory', projectId: 'quiet-sea-31333872', deadlineMs: 30 });
  await monitor.ready;
  await Promise.all(Array.from({ length: 10 }, () => monitor.touch()));
  assert.equal(connects, 1);
  await monitor.stop();
  resolveCheckout({ end: async () => { ends++; }, release: discarded => { assert.equal(discarded, true); releases++; }, removeListener() {}, query() { queries++; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queries, 0); assert.equal(ends, 1); assert.equal(releases, 1);
});

test('state read backpressure and stop cancel hanging state without extra checkouts', async () => {
  let connects = 0;
  const monitor = createOperationsMonitor({ pool: { connect() { connects++; return new Promise(() => {}); } }, apiKey: 'memory', projectId: 'quiet-sea-31333872', deadlineMs: 40 });
  await monitor.ready;
  const reads = Array.from({ length: 10 }, () => monitor.state());
  await monitor.stop();
  const results = await Promise.all(reads);
  assert.ok(results.every(result => result.status === 'error'));
  assert.equal(connects, 2, 'one collection and one state checkout');
});

test('real PostgreSQL shared lease, durable snapshot, retry backoff and stop', { timeout: 60000 }, async t => {
  const db = await startTestDatabase();
  const pool = new pg.Pool({ host: '127.0.0.1', port: db.port, user: 'postgres', database: 'cal_account_test', max: 5 });
  const monitors = [];
  t.after(async () => { await Promise.all(monitors.map(m => m.stop())); await pool.end(); await db.stop(); });
  await migrateOperations(pool);
  let calls = 0, failing = false;
  const fetchImpl = async url => { calls++; if (failing) throw Error('secret-provider-response'); return Response.json(url.endsWith('/branches') ? branches : { project }); };
  const make = options => { const m = createOperationsMonitor({ pool, apiKey: 'memory-secret', projectId: 'quiet-sea-31333872', fetchImpl, ...options }); monitors.push(m); return m; };
  const a = make(), b = make();
  await Promise.all([a.ready, b.ready]);
  await Promise.all(Array.from({ length: 20 }, () => a.touch()));
  await b.touch();
  assert.equal(calls, 2, 'one provider collection per shared day, including local backpressure');
  assert.equal((await b.state()).snapshot.branchLogicalBytes, 32415744);
  const { rows } = await pool.query('SELECT * FROM cal_operations WHERE id=1');
  assert.doesNotMatch(JSON.stringify(rows), /memory-secret|private-name|private-id|private@example/);
  await pool.query("UPDATE cal_operations SET next_at=clock_timestamp()-INTERVAL '1 second'");
  failing = true;
  const c = make(); await c.ready;
  const fault = await c.state();
  assert.equal(fault.status, 'error');
  assert.equal(fault.stale, true);
  assert.equal(fault.snapshot.branchLogicalBytes, 32415744);
  assert.doesNotMatch(JSON.stringify(fault), /secret-provider-response/);
  const before = calls;
  await c.touch();
  assert.equal(calls, before, 'failure has durable backoff');
  await c.stop(); await c.touch(); assert.equal(calls, before);
  await pool.query("UPDATE cal_operations SET next_at=clock_timestamp()-INTERVAL '1 second',status='ready'");
  const d = make({ deadlineMs: 80, fetchImpl: (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })) });
  await d.ready;
  assert.equal((await d.state()).status, 'error');
  const e = make(); await e.ready;
  assert.equal((await e.state()).status, 'error', 'deadline failure stays durable across instances');
  assert.equal(calls, before, 'deadline failure keeps shared retry backoff');
  await d.stop();
});
