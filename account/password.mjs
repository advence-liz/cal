import express from 'express';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';

export const passwordValid = value => typeof value === 'string' && value.length >= 12 && value.length <= 128;
export const emailValid = value => typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const fields = (body, keys) => body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key));
const normalize = value => value.trim().toLowerCase();
const random = () => randomBytes(32).toString('base64url');
const codeValid = code => typeof code === 'string' && /^[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$/.test(code);
const stateValid = state => typeof state === 'string' && /^recover_[A-Za-z0-9_-]{43}$/.test(state);

export async function migratePasswords(pool) {
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS cal_account_provider_identity ON "account"("providerId","accountId")');
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_password_recovery (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    code_hash TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS cal_password_recovery_user ON cal_password_recovery(user_id)');
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_password_limits (
    key TEXT PRIMARY KEY, window_at TIMESTAMPTZ NOT NULL, count INTEGER NOT NULL
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_password_github (
    state_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
    proof_hash TEXT UNIQUE, github_id TEXT, credential_version TEXT
  )`);
}

export function createPasswordApi({ pool, auth, origin, webOrigin, secret, production, limited, isDisabled = async () => false }) {
  const mac = value => createHmac('sha256', secret).update(value).digest('hex');
  const stateCookie = 'cal-account.github_recovery';
  const proofCookie = 'cal-account.password_recovery';
  const cookieOptions = { httpOnly: true, secure: production, sameSite: 'lax', path: '/api/auth' };
  const cookie = (req, name) => {
    const raw = (req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
    try { return decodeURIComponent(raw || ''); } catch { return ''; }
  };
  const clear = (res, name) => res.clearCookie(name, cookieOptions);
  let working = 0, cleanedAt = 0;
  const bounded = handler => limited(async (req, res) => {
    if (working >= 2) return res.status(429).json({ error: 'busy' });
    working++;
    try { await handler(req, res); } finally { working--; }
  });
  async function attempt(req, res, identity, maximum = 8) {
    if (Date.now() - cleanedAt > 60000) {
      cleanedAt = Date.now();
      await pool.query("DELETE FROM cal_password_limits WHERE window_at<clock_timestamp()-INTERVAL '1 day'");
      await pool.query('DELETE FROM cal_password_github WHERE expires_at<=clock_timestamp()');
    }
    const keys = [[mac(`password-ip:${req.ip}`), 100], [mac(`${req.path}:${normalize(identity)}`), maximum]];
    for (const [key, max] of keys) {
      const { rows } = await pool.query(`INSERT INTO cal_password_limits(key,window_at,count) VALUES($1,clock_timestamp(),1)
        ON CONFLICT(key) DO UPDATE SET count=CASE WHEN cal_password_limits.window_at<clock_timestamp()-INTERVAL '1 minute' THEN 1 ELSE cal_password_limits.count+1 END,
        window_at=CASE WHEN cal_password_limits.window_at<clock_timestamp()-INTERVAL '1 minute' THEN clock_timestamp() ELSE cal_password_limits.window_at END RETURNING count`, [key]);
      if (rows[0].count > max) { res.status(429).json({ error: 'busy' }); return false; }
    }
    return true;
  }
  async function transaction(task) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await task(client);
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async function rotate(client, userId) {
    const codes = Array.from({ length: 5 }, () => randomBytes(16).toString('hex').toUpperCase().match(/.{8}/g).join('-'));
    await client.query('DELETE FROM cal_password_recovery WHERE user_id=$1', [userId]);
    await client.query('INSERT INTO cal_password_recovery(user_id,code_hash) SELECT $1,unnest($2::text[])', [userId, codes.map(code => mac(`code:${code}`))]);
    return codes;
  }
  async function rotateForNewUser(userId, password) {
    const context = await auth.$context;
    return transaction(async client => {
      await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [userId]);
      const credential = await client.query('SELECT password FROM "account" WHERE "userId"=$1 AND "providerId"=\'credential\' AND "accountId"=$1', [userId]);
      if (credential.rowCount !== 1 || !await context.password.verify({ hash: credential.rows[0].password, password })) return null;
      return rotate(client, userId);
    });
  }
  async function reset(client, userId, passwordHash) {
    const result = await client.query('UPDATE "account" SET password=$2,"updatedAt"=clock_timestamp() WHERE "userId"=$1 AND "providerId"=\'credential\' AND "accountId"=$1 RETURNING id', [userId, passwordHash]);
    if (result.rowCount !== 1) throw Error('Invalid credential identity');
    await client.query('DELETE FROM "session" WHERE "userId"=$1', [userId]);
    await client.query('DELETE FROM cal_cli_credentials WHERE user_id=$1', [userId]);
    await client.query('DELETE FROM cal_cli_devices WHERE user_id=$1', [userId]);
    await client.query('DELETE FROM cal_password_github WHERE email=(SELECT lower(email) FROM "user" WHERE id=$1)', [userId]);
    return rotate(client, userId);
  }
  const router = express.Router();
  const routes = new Set(['/account/password/recovery-codes', '/auth/recover-password', '/auth/recover/github', '/auth/recovery-status', '/auth/recover/github/complete']);
  router.use((req, _res, next) => routes.has(req.path) ? next() : next('router'));
  router.use(express.json({ limit: '4kb', strict: false }));
  const bodyGuard = (req, res, next) => {
    if (!req.is('application/json')) return res.status(415).json({ error: 'content_type' });
    next();
  };
  // Parent API middleware checks Origin and private/no-store before this router.
  router.post('/account/password/recovery-codes', bodyGuard, bounded(async (req, res) => {
    if (!fields(req.body, ['password']) || !passwordValid(req.body.password)) return res.status(400).json({ error: 'invalid_input' });
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers), query: { disableRefresh: true } });
    if (!session) return res.status(401).json({ error: 'unauthorized' });
    if (req.headers['x-cal-account'] !== session.user.id) return res.status(409).json({ error: 'account_changed' });
    if (!await attempt(req, res, session.user.id, 5)) return;
    const context = await auth.$context;
    const codes = await transaction(async client => {
      await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [session.user.id]);
      const current = await client.query('SELECT id FROM "session" WHERE token=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp()', [session.session.token, session.user.id]);
      if (!current.rowCount || await isDisabled(session.user.id, client)) return null;
      const { rows } = await client.query('SELECT password FROM "account" WHERE "userId"=$1 AND "providerId"=\'credential\' AND "accountId"=$1', [session.user.id]);
      if (rows.length !== 1 || !rows[0].password || !await context.password.verify({ hash: rows[0].password, password: req.body.password })) return null;
      return rotate(client, session.user.id);
    });
    if (!codes) return res.status(401).json({ error: 'invalid_credentials' });
    res.json({ codes });
  }));
  router.post('/auth/recover-password', bodyGuard, bounded(async (req, res) => {
    if (!fields(req.body, ['email', 'code', 'newPassword']) || !emailValid(req.body.email) || !codeValid(req.body.code) || !passwordValid(req.body.newPassword)) return res.status(400).json({ error: 'invalid_input' });
    if (!await attempt(req, res, req.body.email)) return;
    const context = await auth.$context;
    const codes = await transaction(async client => {
      const { rows } = await client.query('SELECT id FROM "user" WHERE lower(email)=$1 FOR UPDATE', [normalize(req.body.email)]);
      const user = rows[0];
      if (!user) return null;
      const code = await client.query('SELECT code_hash FROM cal_password_recovery WHERE user_id=$1 AND code_hash=$2', [user.id, mac(`code:${req.body.code}`)]);
      if (!code.rowCount) return null;
      return reset(client, user.id, await context.password.hash(req.body.newPassword));
    });
    if (!codes) return res.status(400).json({ error: 'invalid_recovery' });
    clear(res, proofCookie);
    res.json({ ok: true, codes });
  }));
  router.post('/auth/recover/github', bodyGuard, bounded(async (req, res) => {
    if (!fields(req.body, ['email']) || !emailValid(req.body.email)) return res.status(400).json({ error: 'invalid_input' });
    if (!await attempt(req, res, req.body.email)) return;
    const state = `recover_${random()}`;
    await pool.query('DELETE FROM cal_password_github WHERE expires_at<=clock_timestamp()');
    await pool.query('DELETE FROM cal_password_limits WHERE window_at<clock_timestamp()-INTERVAL \'1 day\'');
    const credential = await pool.query('SELECT a.password FROM "account" a JOIN "user" u ON a."userId"=u.id WHERE lower(u.email)=$1 AND a."providerId"=\'credential\' AND a."accountId"=u.id', [normalize(req.body.email)]);
    const version = credential.rows.length === 1 && credential.rows[0].password ? mac(`credential:${credential.rows[0].password}`) : null;
    await pool.query("INSERT INTO cal_password_github(state_hash,email,credential_version,expires_at) VALUES($1,$2,$3,clock_timestamp()+INTERVAL '5 minutes')", [mac(state), normalize(req.body.email), version]);
    const provider = (await auth.$context).socialProviders.find(value => value.id === 'github');
    const target = await provider.createAuthorizationURL({ state, redirectURI: `${origin}/api/auth/callback/github`, codeVerifier: mac(`verifier:${state}`) });
    res.cookie(stateCookie, state, { ...cookieOptions, maxAge: 300000 });
    clear(res, proofCookie);
    res.json({ url: target.toString() });
  }));
  router.get('/auth/recovery-status', bounded(async (req, res) => {
    const proof = cookie(req, proofCookie);
    const { rows } = /^[A-Za-z0-9_-]{43}$/.test(proof) ? await pool.query('SELECT email FROM cal_password_github WHERE proof_hash=$1 AND expires_at>clock_timestamp()', [mac(`proof:${proof}`)]) : { rows: [] };
    res.json(rows.length ? { ready: true, email: rows[0].email } : { ready: false });
  }));
  router.post('/auth/recover/github/complete', bodyGuard, bounded(async (req, res) => {
    if (!fields(req.body, ['newPassword']) || !passwordValid(req.body.newPassword)) return res.status(400).json({ error: 'invalid_input' });
    const proof = cookie(req, proofCookie);
    if (!/^[A-Za-z0-9_-]{43}$/.test(proof)) return res.status(400).json({ error: 'invalid_recovery' });
    if (!await attempt(req, res, mac(proof))) return;
    const context = await auth.$context;
    const codes = await transaction(async client => {
      const challenge = await client.query('SELECT * FROM cal_password_github WHERE proof_hash=$1 AND expires_at>clock_timestamp()', [mac(`proof:${proof}`)]);
      const claim = challenge.rows[0];
      if (!claim?.github_id) return null;
      await client.query('SELECT pg_advisory_xact_lock(16501323,hashtext($1))', [`github:${claim.github_id}`]);
      const result = await client.query('SELECT id FROM "user" WHERE lower(email)=$1 FOR UPDATE', [claim.email]);
      const user = result.rows[0];
      if (!user) return null;
      const stillValid = await client.query('SELECT proof_hash FROM cal_password_github WHERE proof_hash=$1 AND expires_at>clock_timestamp() FOR UPDATE', [mac(`proof:${proof}`)]);
      if (stillValid.rowCount !== 1) return null;
      const credential = await client.query('SELECT id,password FROM "account" WHERE "userId"=$1 AND "providerId"=\'credential\' AND "accountId"=$1', [user.id]);
      if (credential.rowCount !== 1 || mac(`credential:${credential.rows[0].password}`) !== claim.credential_version) return null;
      const owned = await client.query('SELECT "userId" FROM "account" WHERE "providerId"=\'github\' AND "accountId"=$1', [claim.github_id]);
      if (owned.rows.some(row => row.userId !== user.id)) return null;
      await client.query('DELETE FROM "account" WHERE "userId"=$1 AND "providerId"=\'github\' AND "accountId"<>$2', [user.id, claim.github_id]);
      if (!owned.rowCount) await client.query('INSERT INTO "account"(id,"accountId","providerId","userId","createdAt","updatedAt") VALUES($1,$2,\'github\',$3,clock_timestamp(),clock_timestamp())', [randomUUID(), claim.github_id, user.id]);
      const values = await reset(client, user.id, await context.password.hash(req.body.newPassword));
      await client.query('UPDATE "user" SET "emailVerified"=TRUE,"updatedAt"=clock_timestamp() WHERE id=$1', [user.id]);
      await client.query('DELETE FROM cal_password_github WHERE proof_hash=$1', [mac(`proof:${proof}`)]);
      return values;
    });
    clear(res, proofCookie);
    if (!codes) return res.status(400).json({ error: 'invalid_recovery' });
    res.json({ ok: true, codes });
  }));
  async function callback(req, res) {
    const state = req.query.state;
    if (!stateValid(state)) return false;
    const fail = () => { clear(res, stateCookie); clear(res, proofCookie); res.redirect(302, `${webOrigin}/market.html?recovery=error`); return true; };
    if (cookie(req, stateCookie) !== state || typeof req.query.code !== 'string' || !req.query.code || req.query.code.length > 512 || req.query.error) return fail();
    const result = await pool.query('DELETE FROM cal_password_github WHERE state_hash=$1 AND expires_at>clock_timestamp() AND proof_hash IS NULL RETURNING email,credential_version', [mac(state)]);
    if (result.rowCount !== 1) return fail();
    const provider = (await auth.$context).socialProviders.find(value => value.id === 'github');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    let info;
    try {
      const tokens = await provider.validateAuthorizationCode({ code: req.query.code, redirectURI: `${origin}/api/auth/callback/github`, codeVerifier: mac(`verifier:${state}`), signal });
      info = tokens && await provider.getUserInfo(tokens, { signal });
    } finally { res.off('close', cancel); }
    if (signal.aborted) { if (!res.destroyed) return fail(); return true; }
    const email = result.rows[0].email;
    const verified = info?.user?.emailVerified === true && typeof info.user.email === 'string' && normalize(info.user.email) === email;
    const otherVerified = Array.isArray(info?.data?.verifiedEmails) && info.data.verifiedEmails.includes(email);
    const githubId = info?.data?.id;
    if (!(verified || otherVerified) || !Number.isSafeInteger(githubId) || githubId <= 0) return fail();
    const proof = random();
    const created = await transaction(async client => {
      const user = await client.query('SELECT id FROM "user" WHERE lower(email)=$1 FOR UPDATE', [email]);
      if (user.rowCount !== 1) return false;
      const credential = await client.query('SELECT password FROM "account" WHERE "userId"=$1 AND "providerId"=\'credential\' AND "accountId"=$1', [user.rows[0].id]);
      const version = result.rows[0].credential_version;
      if (!version || credential.rowCount !== 1 || mac(`credential:${credential.rows[0].password}`) !== version) return false;
      await client.query("INSERT INTO cal_password_github(state_hash,email,proof_hash,github_id,credential_version,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp()+INTERVAL '5 minutes')", [mac(`done:${proof}`), email, mac(`proof:${proof}`), String(githubId), version]);
      return true;
    });
    if (!created) return fail();
    clear(res, stateCookie);
    res.cookie(proofCookie, proof, { ...cookieOptions, maxAge: 300000 });
    res.redirect(302, `${webOrigin}/market.html?recovery=github`);
    return true;
  }
  return { router, callback, attempt, bounded, rotateForNewUser };
}
