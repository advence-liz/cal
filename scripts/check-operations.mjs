import { pathToFileURL } from 'node:url';
import { collectOperations, requestOperationsJson } from '../account/operations.mjs';

export const ALERT_MARKER = '<!-- cal-operations-alert:v1 -->';
const TITLE = 'Calendar operations need attention';
const ADMIN_LINK = 'https://moyu-calendar.onrender.com/admin.html';
const WARNING_BODY = `${ALERT_MARKER}\nCalendar operations need a check.\n\nReview the private [administrator dashboard](${ADMIN_LINK}) before taking action.\n\nThis guardrail observes allocated database and logical branch size, not billable storage or paid-plan consumption. Keep hosting free; do not upgrade automatically.`;
const RECOVERY_BODY = `${ALERT_MARKER}\nThe operations check verified recovery.\n\nReview the private [administrator dashboard](${ADMIN_LINK}) for details.\n\nThis check observes allocated database and logical branch size, not billable storage.`;
const configurationError = () => Error('Monitoring configuration unavailable');
const syncError = () => Error('Alert synchronization unavailable');
const tokenValid = value => typeof value === 'string' && Boolean(value.trim()) && !/[\r\n]/.test(value);
const databaseError = () => Error('Database probe unavailable');

function parseDatabaseUrl(databaseUrl) {
  try {
    const url = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
        !url.hostname.startsWith('ep-dark-waterfall-bijm6b70.') || !url.hostname.endsWith('.neon.tech') ||
        url.pathname !== '/calendar' || !url.username || !url.password || url.hash || (url.port && url.port !== '5432')) throw configurationError();
    for (const [key, value] of url.searchParams) {
      if (!(key === 'sslmode' && ['require', 'verify-full'].includes(value)) && !(key === 'channel_binding' && value === 'require')) throw configurationError();
    }
    return { host: url.hostname, port: 5432, database: 'calendar', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
      ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 2000, query_timeout: 2500 };
  } catch { throw configurationError(); }
}

function boundedDatabase(job, controller, deadlineMs) {
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(databaseError());
    if (controller.signal.aborted) abort();
    else controller.signal.addEventListener('abort', abort, { once: true });
  });
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  return Promise.race([job, cancelled]).finally(() => {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', abort);
  });
}

// This endpoint prefix and /calendar pin the read to the verified calendar
// project. Never pass URL sslmode through pg: it can override TLS verification.
export async function readOperationsDatabase({ databaseUrl, signal } = {}) {
  const options = parseDatabaseUrl(databaseUrl);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  let client;
  const end = () => { if (client) void client.end().catch(() => {}); };
  controller.signal.addEventListener('abort', end, { once: true });
  const job = (async () => {
    try {
      const { default: pg } = await import('pg');
      if (controller.signal.aborted) throw databaseError();
      client = new pg.Client(options);
      client.on('error', cancel);
      await client.connect();
      const query = async sql => {
        if (controller.signal.aborted) throw databaseError();
        const result = await client.query(sql);
        if (controller.signal.aborted) throw databaseError();
        return result;
      };
      await query('BEGIN READ ONLY');
      await query("SET LOCAL statement_timeout='2000ms'");
      await query("SET LOCAL idle_in_transaction_session_timeout='3000ms'");
      const { rows } = await query(`SELECT pg_database_size(current_database()) AS database_bytes,
        COALESCE(pg_total_relation_size(to_regclass('cal_analytics_events')),0)+
        COALESCE(pg_total_relation_size(to_regclass('cal_analytics_limits')),0)+
        COALESCE(pg_total_relation_size(to_regclass('cal_analytics_coverage')),0) AS analytics_bytes`);
      await query('ROLLBACK');
      return { databaseBytes: Number(rows[0]?.database_bytes), analyticsBytes: Number(rows[0]?.analytics_bytes) };
    } catch { throw databaseError(); }
    finally { if (client) { await client.end().catch(() => {}); client.removeListener('error', cancel); } }
  })();
  try { return await boundedDatabase(job, controller, 8000); }
  finally { signal?.removeEventListener('abort', cancel); controller.signal.removeEventListener('abort', end); }
}


// No database mutations, private measurements in output, or write retries. The workflow
// serializes runs; an incomplete single-page scan fails closed rather than
// claiming no alert exists and creating a duplicate.
export async function checkOperations({ apiKey, projectId, githubToken, repository, fetchImpl = fetch, deadlineMs = 120000, sumThresholdBytes,
  databaseUrl, readDatabase = readOperationsDatabase, databaseDeadlineMs = 8000 } = {}) {
  if (!tokenValid(apiKey) || !tokenValid(githubToken) || !/^[a-z][a-z0-9-]{1,79}$/.test(projectId ?? '') ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repository ?? '') ||
      !Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 120000 ||
      !Number.isInteger(databaseDeadlineMs) || databaseDeadlineMs < 1 || databaseDeadlineMs > 8000 || typeof readDatabase !== 'function' ||
      (sumThresholdBytes !== undefined && (!Number.isSafeInteger(sumThresholdBytes) || sumThresholdBytes < 1))) throw configurationError();
  if (databaseUrl !== undefined) parseDatabaseUrl(databaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    let snapshot;
    try { snapshot = await collectOperations({ apiKey, projectId, fetchImpl, signal: controller.signal }); }
    catch { return { status: 'unavailable' }; }
    if (snapshot.status !== 'ready') return { status: 'unavailable' };
    let databaseWarning = false;
    if (databaseUrl !== undefined) {
      const databaseController = new AbortController();
      const cancel = () => databaseController.abort();
      if (controller.signal.aborted) cancel();
      else controller.signal.addEventListener('abort', cancel, { once: true });
      try {
        const allocation = await boundedDatabase(Promise.resolve().then(() => readDatabase({ databaseUrl, signal: databaseController.signal })), databaseController, databaseDeadlineMs);
        if (!Number.isSafeInteger(allocation?.databaseBytes) || allocation.databaseBytes < 0 ||
            !Number.isSafeInteger(allocation?.analyticsBytes) || allocation.analyticsBytes < 0) throw databaseError();
        databaseWarning = allocation.databaseBytes >= 512 * 1024 ** 2 * .6 || allocation.analyticsBytes >= 100 * 1024 ** 2;
      } catch { return { status: 'unavailable' }; }
      finally { controller.signal.removeEventListener('abort', cancel); }
    }
    // The sum is an aggregate operational guardrail referenced to the observed
    // branch limit, NOT Neon project/billable/restore-history storage usage.
    const threshold = sumThresholdBytes ?? snapshot.branchLogicalSizeLimitBytes * 0.6;
    const warning = databaseWarning || snapshot.branchMaxLogicalBytes >= snapshot.branchLogicalSizeLimitBytes * 0.6 || snapshot.branchLogicalBytes >= threshold;
    const base = `https://api.github.com/repos/${repository}/issues`;
    const options = { fetchImpl, signal: controller.signal, headers: {
      Authorization: `Bearer ${githubToken}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json',
    } };
    try {
      const issues = await requestOperationsJson(`${base}?state=all&creator=github-actions%5Bbot%5D&per_page=100&sort=updated&direction=desc`, { ...options, rejectPagination: true });
      if (!Array.isArray(issues) || issues.length > 100) throw syncError();
      const owned = issues.filter(issue => !issue.pull_request && issue.user?.login === 'github-actions[bot]' && issue.user?.type === 'Bot' &&
        typeof issue.body === 'string' && issue.body.split(/\r?\n/).includes(ALERT_MARKER));
      if (owned.length > 1 || owned.some(issue => !Number.isSafeInteger(issue.number) || issue.number < 1 || !['open', 'closed'].includes(issue.state))) throw syncError();
      const existing = owned[0];
      if (warning) {
        await requestOperationsJson(existing ? `${base}/${existing.number}` : base, {
          ...options, method: existing ? 'PATCH' : 'POST',
          body: JSON.stringify({ title: TITLE, body: WARNING_BODY, ...(existing ? { state: 'open' } : {}) }),
        });
        return { status: existing ? 'updated' : 'opened' };
      }
      if (existing?.state === 'open') {
        await requestOperationsJson(`${base}/${existing.number}`, { ...options, method: 'PATCH', body: JSON.stringify({ state: 'closed', body: RECOVERY_BODY }) });
        return { status: 'closed' };
      }
      return { status: 'healthy' };
    } catch { throw syncError(); }
  } finally { clearTimeout(timer); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await checkOperations({ apiKey: process.env.NEON_API_KEY, projectId: process.env.CAL_NEON_PROJECT_ID,
      githubToken: process.env.GITHUB_TOKEN, repository: process.env.GITHUB_REPOSITORY,
      // A scheduled deployment explicitly requests the DB probe. Missing or
      // empty secret must fail safely, never close based on a partial check.
      databaseUrl: process.env.CAL_DATABASE_URL ?? '' });
    console.log(`Operations check: ${result.status}.`);
    if (result.status === 'unavailable') process.exitCode = 1;
  } catch {
    console.error('Operations check failed safely; review configuration and private administrator dashboard.');
    process.exitCode = 1;
  }
}
