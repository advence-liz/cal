import { randomUUID } from 'node:crypto';

const DAY = 86400000;
const BACKOFF = 3600000;
const MAX_BODY = 262144;
const MAX_BRANCHES = 100;
const PROJECT_ID = /^[a-z][a-z0-9-]{1,79}$/;
const payloadError = () => Error('Invalid provider payload');
const unavailable = () => Error('Provider request unavailable');
const integer = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;

// A deliberate allowlist: no owner identity, branch identifiers, legacy counters,
// restore-history storage or inferred current-plan compute/transfer consumption.
export function normalizeOperations(projectPayload, branchesPayload, sampledAt = new Date().toISOString()) {
  const project = projectPayload?.project ?? projectPayload;
  const plan = project?.owner?.subscription_type;
  if (typeof plan !== 'string' || !plan || plan.length > 80 || !Number.isFinite(Date.parse(sampledAt))) throw payloadError();
  const base = {
    status: plan === 'free_v3' ? 'ready' : 'unsupported_plan',
    plan: plan === 'free_v3' ? 'free_v3' : 'unsupported',
    sampledAt: new Date(sampledAt).toISOString(),
    source: 'neon_control_plane_projects_and_branches',
    storageMetric: 'branch_logical_bytes_not_billable_storage',
    branchLogicalBytes: null, branchMaxLogicalBytes: null, branchCount: null, branchLogicalSizeLimitBytes: null, historyRetentionSeconds: null,
    compute: { status: plan === 'free_v3' ? 'unavailable_free_plan' : 'unsupported_plan', value: null, unit: 'CU-hours' },
    transfer: { status: plan === 'free_v3' ? 'unavailable_free_plan' : 'unsupported_plan', value: null, unit: 'bytes' },
  };
  if (plan !== 'free_v3') return base;
  const branches = branchesPayload?.branches;
  if (!Array.isArray(branches) || !branches.length || branches.length > MAX_BRANCHES ||
      branchesPayload?.pagination?.next_cursor || branchesPayload?.pagination?.next || branchesPayload?.has_more ||
      !integer(project.branch_logical_size_limit_bytes, 1) || !integer(project.history_retention_seconds)) throw payloadError();
  let total = 0;
  for (const branch of branches) {
    if (!integer(branch?.logical_size)) throw payloadError();
    total += branch.logical_size;
    if (!integer(total)) throw payloadError();
  }
  return { ...base, branchLogicalBytes: total, branchMaxLogicalBytes: Math.max(...branches.map(branch => branch.logical_size)), branchCount: branches.length,
    branchLogicalSizeLimitBytes: project.branch_logical_size_limit_bytes,
    historyRetentionSeconds: project.history_retention_seconds };
}

function abortRace(promise, signal) {
  if (signal.aborted) return Promise.reject(unavailable());
  let abort;
  const cancelled = new Promise((_, reject) => { abort = () => reject(unavailable()); signal.addEventListener('abort', abort, { once: true }); });
  return Promise.race([promise, cancelled]).finally(() => signal.removeEventListener('abort', abort));
}

// Shared strict transport for the scheduled checker; never return provider bodies
// or exception messages to logs. The caller supplies only fixed, validated URLs.
export async function requestOperationsJson(url, { fetchImpl = fetch, signal, headers = {}, method = 'GET', body, rejectPagination = false } = {}) {
  const boundedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);
  let reader;
  try {
    const response = await abortRace(Promise.resolve().then(() => fetchImpl(url, { method, headers, body, signal: boundedSignal, redirect: 'error' })), boundedSignal);
    reader = response.body?.getReader();
    if (!response.ok || response.redirected || !reader || Number(response.headers.get('content-length')) > MAX_BODY ||
        (rejectPagination && /rel="?next"?/i.test(response.headers.get('link') ?? ''))) throw unavailable();
    let bytes = 0;
    const chunks = [];
    for (;;) {
      const { done, value } = await abortRace(reader.read(), boundedSignal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY) throw unavailable();
      chunks.push(value);
    }
    const joined = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined));
  } catch { throw unavailable(); }
  finally { if (reader) void reader.cancel().catch(() => {}); }
}

export async function collectOperations({ apiKey, projectId, fetchImpl = fetch, signal, sampledAt } = {}) {
  if (typeof apiKey !== 'string' || !apiKey.trim() || /[\r\n]/.test(apiKey) || !PROJECT_ID.test(projectId ?? '')) throw Error('Invalid monitoring configuration');
  const deadline = AbortSignal.timeout(15000);
  const boundedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const url = `https://console.neon.tech/api/v2/projects/${projectId}`;
  const options = { fetchImpl, signal: boundedSignal, headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } };
  const project = await requestOperationsJson(url, options);
  // An unfamiliar plan is not a reason to probe paid consumption endpoints.
  if ((project?.project ?? project)?.owner?.subscription_type !== 'free_v3') return normalizeOperations(project, null, sampledAt);
  return normalizeOperations(project, await requestOperationsJson(`${url}/branches`, options), sampledAt);
}

export async function migrateOperations(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_operations (
    id INTEGER PRIMARY KEY CHECK (id=1), snapshot JSONB,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','ready','unsupported_plan','error')),
    next_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity', lease_until TIMESTAMPTZ,
    lease_token UUID, sampled_at TIMESTAMPTZ)`);
  await pool.query('INSERT INTO cal_operations(id) VALUES(1) ON CONFLICT(id) DO NOTHING');
}

export function createOperationsMonitor({ pool, apiKey, projectId, fetchImpl = fetch, deadlineMs = 8000, log = () => {} } = {}) {
  if (!integer(deadlineMs, 1) || deadlineMs > 15000) throw Error('Invalid monitoring deadline');
  const configured = typeof apiKey === 'string' && Boolean(apiKey.trim()) && !/[\r\n]/.test(apiKey) && PROJECT_ID.test(projectId ?? '');
  let stopped = false, pending = null, response = null, active = null, cached = null, localNext = 0;
  let statePending = null, stateResponse = null, activeState = null;
  const view = row => ({ status: row?.status ?? 'pending', snapshot: row?.snapshot ?? null,
    stale: row?.status === 'error' || Boolean(row?.sampled_at && Date.now() - new Date(row.sampled_at).getTime() >= DAY),
    error: row?.status === 'error' ? 'collection_unavailable' : null });
  const fault = () => ({ ...cached, status: 'error', snapshot: cached?.snapshot ?? null, stale: true, error: 'collection_unavailable' });
  function report() { try { log('Operations monitoring unavailable.'); } catch {} }

  // Keep actual late checkout reserved locally until it settles. The response and
  // stop have a wall-clock bound, and any late client is destroyed, never reused.
  function run(work, controller) {
    let client, destroyed = false;
    const destroy = () => { destroyed = true; if (client) void client.end().catch(() => {}); };
    controller.signal.addEventListener('abort', destroy, { once: true });
    const job = (async () => {
      try {
        client = await pool.connect();
        if (controller.signal.aborted) { destroy(); throw unavailable(); }
        client.on('error', destroy);
        await client.query("SET statement_timeout='2000ms'");
        const query = async (sql, values) => {
          if (controller.signal.aborted || destroyed) throw unavailable();
          const result = await client.query(sql, values);
          if (controller.signal.aborted || destroyed) throw unavailable();
          return result;
        };
        return await work(query);
      } finally {
        controller.signal.removeEventListener('abort', destroy);
        if (client) {
          if (!destroyed) { try { await client.query('RESET statement_timeout'); } catch { destroy(); } }
          client.removeListener('error', destroy);
          client.release(destroyed);
        }
      }
    })();
    const timer = setTimeout(() => controller.abort(), deadlineMs);
    const result = abortRace(job, controller.signal).finally(() => clearTimeout(timer));
    return { job, result };
  }

  function refresh() {
    if (!configured) return Promise.resolve({ status: 'not_configured', snapshot: null, stale: false, error: null });
    if (stopped) return Promise.resolve(cached);
    if (pending) return response;
    if (Date.now() < localNext) return Promise.resolve(cached);
    active = new AbortController();
    const controller = active;
    const { job, result } = run(async query => {
      const token = randomUUID();
      // Claim with a pessimistic durable failure/backoff first: timeout, stop or
      // process death must not leave a previous snapshot falsely healthy, nor
      // cause another instance to retry immediately once the lease expires.
      const { rows } = await query(`UPDATE cal_operations SET lease_token=$1, lease_until=clock_timestamp()+INTERVAL '30 seconds',
        status='error',next_at=clock_timestamp()+INTERVAL '1 hour'
        WHERE id=1 AND next_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<=clock_timestamp()) RETURNING *`, [token]);
      if (!rows.length) {
        const shared = await query('SELECT * FROM cal_operations WHERE id=1');
        cached = view(shared.rows[0]);
        localNext = Date.now() + 60000;
        return cached;
      }
      cached = view(rows[0]);
      try {
        const snapshot = await collectOperations({ apiKey, projectId, fetchImpl, signal: controller.signal });
        const saved = await query(`UPDATE cal_operations SET snapshot=$2::jsonb,status=$3,sampled_at=$4,
          next_at=clock_timestamp()+INTERVAL '24 hours',lease_until=NULL,lease_token=NULL
          WHERE id=1 AND lease_token=$1 AND lease_until>clock_timestamp() RETURNING *`, [token, JSON.stringify(snapshot), snapshot.status, snapshot.sampledAt]);
        if (saved.rows[0]) cached = view(saved.rows[0]);
        localNext = Date.now() + DAY;
      } catch {
        localNext = Date.now() + BACKOFF;
        // CAS prevents an expired collector overwriting a newer worker. An
        // aborted DB client leaves a short lease, rather than blocking accounts.
        const saved = await query(`UPDATE cal_operations SET status='error',next_at=clock_timestamp()+INTERVAL '1 hour',lease_until=NULL,lease_token=NULL
          WHERE id=1 AND lease_token=$1 AND lease_until>clock_timestamp() RETURNING *`, [token]);
        if (saved.rows[0]) cached = view(saved.rows[0]);
        report();
      }
      return cached;
    }, controller);
    response = result.catch(() => { localNext = Date.now() + BACKOFF; cached = fault(); report(); return cached; });
    pending = job.catch(() => {}).finally(() => { pending = null; if (active === controller) active = null; });
    return response;
  }
  const ready = configured ? refresh() : Promise.resolve();
  return {
    ready,
    touch: refresh,
    async state() {
      if (!configured) return { status: 'not_configured', snapshot: null, stale: false, error: null };
      if (stopped) return cached ?? fault();
      if (statePending) return stateResponse;
      const controller = new AbortController();
      activeState = controller;
      const { result, job } = run(async query => { const { rows } = await query('SELECT * FROM cal_operations WHERE id=1'); cached = view(rows[0]); return cached; }, controller);
      stateResponse = result.catch(() => fault());
      statePending = job.catch(() => {}).finally(() => { statePending = null; if (activeState === controller) activeState = null; });
      return stateResponse;
    },
    async stop() { stopped = true; active?.abort(); activeState?.abort(); await Promise.all([response, stateResponse]); },
  };
}
