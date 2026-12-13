import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ALERT_MARKER, checkOperations } from './check-operations.mjs';

const project = { project: { owner: { subscription_type: 'free_v3', email: 'private@example.test' }, branch_logical_size_limit_bytes: 1000, history_retention_seconds: 21600 } };
const issue = (state = 'open', author = 'github-actions[bot]') => ({ number: 7, state, body: `${ALERT_MARKER}\nold`, user: { login: author, type: author === 'github-actions[bot]' ? 'Bot' : 'User' } });
const config = { apiKey: 'memory-neon-key', projectId: 'quiet-sea-31333872', githubToken: 'memory-github-key', repository: 'owner/calendar' };
function scenario({ bytes = 700, issues = [], failProvider = false, failWrite = false, link = null, plan = 'free_v3' } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, ...options });
    if (url.startsWith('https://console.neon.tech/')) {
      if (failProvider) throw Error('private-provider-secret');
      return Response.json(url.endsWith('/branches') ? { branches: [{ logical_size: bytes, id: 'private-id', name: 'private-name' }] } : { project: { ...project.project, owner: { ...project.project.owner, subscription_type: plan } } });
    }
    if (options.method === 'GET') return Response.json(issues, { headers: link ? { Link: link } : {} });
    if (failWrite) throw Error('private-github-secret');
    return Response.json({ number: 7 });
  };
  return { calls, fetchImpl, run: () => checkOperations({ ...config, fetchImpl }) };
}

test('warning opens one generic bot issue without any private measurement or identifiers', async () => {
  const s = scenario();
  assert.equal((await s.run()).status, 'opened');
  const writes = s.calls.filter(c => c.method !== 'GET');
  assert.equal(writes.length, 1); assert.equal(writes[0].method, 'POST');
  const body = JSON.parse(writes[0].body);
  assert.ok(body.body.includes(ALERT_MARKER));
  assert.match(body.body, /https:\/\/moyu-calendar.onrender.com/);
  assert.doesNotMatch(JSON.stringify(body), /700|1000|21600|quiet-sea|private-name|private-id|private@|neon|memory-/i);
  assert.ok(s.calls.every(c => c.redirect === 'error'));
});

test('deduplicates bot marker alert, reopens on renewed warning, and closes on verified recovery', async () => {
  for (const state of ['open', 'closed']) {
    const s = scenario({ issues: [issue(state)] });
    assert.equal((await s.run()).status, 'updated');
    const write = s.calls.find(c => c.method === 'PATCH');
    assert.match(write.url, /\/issues\/7$/);
    assert.equal(JSON.parse(write.body).state, 'open');
    assert.equal(s.calls.filter(c => c.method === 'POST').length, 0);
  }
  const recovered = scenario({ bytes: 599, issues: [issue()] });
  assert.equal((await recovered.run()).status, 'closed');
  assert.equal(JSON.parse(recovered.calls.find(c => c.method === 'PATCH').body).state, 'closed');
  assert.equal((await scenario({ bytes: 599 }).run()).status, 'healthy');
  assert.equal((await scenario({ bytes: 600 }).run()).status, 'opened');
});

test('provider failure, unsupported plan and bad payload never close or otherwise change alerts', async () => {
  for (const options of [{ failProvider: true }, { plan: 'unknown' }, { bytes: -1 }]) {
    const s = scenario({ ...options, issues: [issue()] });
    assert.equal((await s.run()).status, 'unavailable');
    assert.equal(s.calls.filter(c => c.method !== 'GET').length, 0);
  }
});

test('user marker and pull request never get changed; ambiguous or incomplete scans fail safely', async () => {
  const s = scenario({ issues: [issue('open', 'human'), { ...issue(), pull_request: {} }] });
  assert.equal((await s.run()).status, 'opened');
  assert.equal(s.calls.filter(c => c.method === 'PATCH').length, 0);
  for (const options of [{ issues: [issue(), { ...issue(), number: 8 }] }, { link: '<https://api.github.com/next>; rel="next"' }]) {
    const ambiguous = scenario(options);
    await assert.rejects(ambiguous.run(), /Alert synchronization unavailable/);
    assert.equal(ambiguous.calls.filter(c => c.method !== 'GET').length, 0);
  }
});

test('missing configuration and unsafe input fail before any request; no retry writes', async () => {
  let calls = 0;
  for (const change of [{ apiKey: '' }, { projectId: '../evil' }, { githubToken: '' }, { repository: 'owner/calendar/../../evil' }]) {
    await assert.rejects(checkOperations({ ...config, ...change, fetchImpl: async () => { calls++; } }), /Monitoring configuration unavailable/);
  }
  assert.equal(calls, 0);
  const s = scenario({ failWrite: true });
  await assert.rejects(s.run(), /Alert synchronization unavailable/);
  assert.equal(s.calls.filter(c => c.method === 'POST').length, 1);
});

test('scheduled checker has bounded timeout even if fetch ignores cancellation', async () => {
  const start = Date.now();
  const result = await checkOperations({ ...config, deadlineMs: 30, fetchImpl: () => new Promise(() => {}) });
  assert.equal(result.status, 'unavailable');
  assert.ok(Date.now() - start < 1000);
});

test('optional database governance warnings combine with logical guardrails and only verified recovery closes', async () => {
  const databaseUrl = 'postgresql://test-user:test-value@ep-dark-waterfall-bijm6b70.us-east-2.aws.neon.tech/calendar?sslmode=require';
  for (const allocation of [{ databaseBytes: Math.ceil(512 * 1024 ** 2 * .6), analyticsBytes: 0 }, { databaseBytes: 1, analyticsBytes: 100 * 1024 ** 2 }]) {
    const s = scenario({ bytes: 1 });
    const result = await checkOperations({ ...config, databaseUrl, readDatabase: async () => allocation, fetchImpl: s.fetchImpl });
    assert.equal(result.status, 'opened');
    assert.doesNotMatch(s.calls.find(c => c.method === 'POST').body, /322122|104857|databaseBytes|analyticsBytes|test-value|ep-calendar/);
  }
  const recovered = scenario({ bytes: 1, issues: [issue()] });
  assert.equal((await checkOperations({ ...config, databaseUrl, readDatabase: async () => ({ databaseBytes: 1, analyticsBytes: 0 }), fetchImpl: recovered.fetchImpl })).status, 'closed');
  for (const readDatabase of [async () => { throw Error('private-db-error'); }, async () => ({ databaseBytes: -1, analyticsBytes: 0 }), () => new Promise(() => {})]) {
    const failed = scenario({ bytes: 1, issues: [issue()] });
    assert.equal((await checkOperations({ ...config, databaseUrl, databaseDeadlineMs: 30, readDatabase, fetchImpl: failed.fetchImpl })).status, 'unavailable');
    assert.equal(failed.calls.filter(c => c.method !== 'GET').length, 0);
  }
});

test('database URL must be pinned to the calendar Neon host and fail before probe/network', async () => {
  let calls = 0;
  for (const databaseUrl of ['postgresql://u:p@127.0.0.1/calendar', 'postgresql://u:p@ep-other.us-east-2.aws.neon.tech/calendar', 'postgresql://u:p@ep-dark-waterfall-bijm6b70-pooler.us-east-2.aws.neon.tech/calendar', 'postgresql://u:p@ep-dark-waterfall-bijm6b70.us-east-2.aws.neon.tech/neondb', 'https://ep-dark-waterfall-bijm6b70.us-east-2.aws.neon.tech/calendar', 'postgresql://u:p@ep-dark-waterfall-bijm6b70.us-east-2.aws.neon.tech/calendar?sslmode=disable']) {
    await assert.rejects(checkOperations({ ...config, databaseUrl, readDatabase: async () => { calls++; }, fetchImpl: async () => { calls++; } }), /Monitoring configuration unavailable/);
  }
  assert.equal(calls, 0);
});

test('workflow uses only trusted daily/manual default-branch events, scoped secrets and a bounded job', async () => {
  const workflow = await readFile(new URL('../.github/workflows/operations.yml', import.meta.url), 'utf8');
  assert.match(workflow, /schedule:/); assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /pull_request|issue_comment|workflow_run|repository_dispatch/);
  assert.match(workflow, /github\.event\.repository\.default_branch/);
  assert.match(workflow, /timeout-minutes: 3/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /NEON_API_KEY: \$\{\{ secrets\.NEON_API_KEY \}\}/);
  assert.match(workflow, /CAL_NEON_PROJECT_ID: quiet-sea-31333872/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /npm ci --omit=dev/);
  assert.match(workflow, /CAL_DATABASE_URL: \$\{\{ secrets\.CAL_DATABASE_URL \}\}/);
});
