import express from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const fields = (body, keys) => body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key));
const codeValid = code => typeof code === 'string' && /^[A-F0-9]{5}-[A-F0-9]{5}$/.test(code);
const tokenValid = token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
const scopesValid = scopes => Array.isArray(scopes) && scopes.length >= 1 && scopes.length <= 2 && scopes[0] === 'watchlist:read' && (scopes.length === 1 || scopes[1] === 'watchlist:write');

export async function migrateCli(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_cli_devices (
    device_hash TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL,
    scopes TEXT[] NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL, last_poll TIMESTAMPTZ,
    user_id TEXT REFERENCES "user"(id) ON DELETE CASCADE, denied BOOLEAN NOT NULL DEFAULT FALSE,
    consumed BOOLEAN NOT NULL DEFAULT FALSE
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_cli_credentials (
    id UUID PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, scopes TEXT[] NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), expires_at TIMESTAMPTZ NOT NULL
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS cal_cli_credentials_user ON cal_cli_credentials(user_id)');
}

export function createCliApi({ pool, origin, limited, store, setItem, isDisabled = async () => false }) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.headers.origin || req.headers.cookie || req.headers['sec-fetch-site']) return res.status(403).json({ error: 'native_client_required' });
    if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'content_type' });
    next();
  }, express.json({ limit: '4kb', strict: false }));
  router.post('/device', limited(async (req, res) => {
    if (!fields(req.body, ['scopes']) || !scopesValid(req.body.scopes)) return res.status(400).json({ error: 'invalid_input' });
    const deviceCode = randomBytes(32).toString('base64url');
    const raw = randomBytes(5).toString('hex').toUpperCase(), userCode = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(16501323, 2)');
      await client.query('DELETE FROM cal_cli_devices WHERE expires_at <= clock_timestamp()');
      await client.query('DELETE FROM cal_cli_credentials WHERE expires_at <= clock_timestamp()');
      const { rows } = await client.query("SELECT count(*) FILTER (WHERE NOT consumed) AS active, count(*) FILTER (WHERE created_at > clock_timestamp() - INTERVAL '1 minute') AS recent FROM cal_cli_devices");
      if (+rows[0].active >= 100 || +rows[0].recent >= 30) {
        await client.query('COMMIT');
        return res.status(429).json({ error: 'busy' });
      }
      await client.query("INSERT INTO cal_cli_devices(device_hash,code_hash,scopes,expires_at) VALUES($1,$2,$3,clock_timestamp() + INTERVAL '10 minutes')", [hash(deviceCode), hash(userCode), req.body.scopes]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    res.json({ device_code: deviceCode, user_code: userCode, verification_uri: `${origin}/cli.html?code=${userCode}`, expires_in: 600, interval: 5, scopes: req.body.scopes });
  }));
  router.post('/token', limited(async (req, res) => {
    if (!fields(req.body, ['device_code']) || !tokenValid(req.body.device_code)) return res.status(400).json({ error: 'invalid_input' });
    const deviceHash = hash(req.body.device_code), client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Read the owner before taking any device lock. All issuance/approval
      // paths lock user -> device, matching password recovery's revocation.
      const claim = await client.query('SELECT user_id FROM cal_cli_devices WHERE device_hash=$1', [deviceHash]);
      const owner = claim.rows[0]?.user_id;
      if (owner) {
        await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner]);
        if (await isDisabled(owner, client)) { await client.query('COMMIT'); return res.status(401).json({ error: 'unauthorized' }); }
      }
      const result = await client.query('SELECT *, last_poll > clock_timestamp() - INTERVAL \'5 seconds\' AS too_soon FROM cal_cli_devices WHERE device_hash = $1 AND NOT consumed AND expires_at > clock_timestamp() FOR UPDATE', [deviceHash]);
      const device = result.rows[0];
      if (!device) { await client.query('COMMIT'); return res.status(400).json({ error: 'expired' }); }
      if (device.denied) {
        // Retain consumed requests until expiry so exchanges cannot reset the shared rate limit.
        await client.query('UPDATE cal_cli_devices SET consumed=TRUE WHERE device_hash=$1', [deviceHash]);
        await client.query('COMMIT'); return res.status(403).json({ error: 'denied' });
      }
      if (device.too_soon) { await client.query('COMMIT'); return res.status(429).json({ error: 'slow_down' }); }
      await client.query('UPDATE cal_cli_devices SET last_poll = clock_timestamp() WHERE device_hash=$1', [deviceHash]);
      if (!device.user_id || device.user_id !== owner) { await client.query('COMMIT'); return res.status(428).json({ error: 'authorization_pending' }); }
      const count = await client.query('SELECT count(*) FROM cal_cli_credentials WHERE user_id=$1 AND expires_at>clock_timestamp()', [device.user_id]);
      if (+count.rows[0].count >= 20) { await client.query('COMMIT'); return res.status(429).json({ error: 'credential_limit' }); }
      const consumed = await client.query('UPDATE cal_cli_devices SET consumed=TRUE WHERE device_hash=$1 AND NOT consumed AND expires_at>clock_timestamp() RETURNING device_hash', [deviceHash]);
      if (!consumed.rowCount) { await client.query('COMMIT'); return res.status(400).json({ error: 'expired' }); }
      const token = randomBytes(32).toString('base64url');
      const credential = await client.query("INSERT INTO cal_cli_credentials(id,token_hash,user_id,scopes,expires_at) VALUES($1,$2,$3,$4,clock_timestamp() + INTERVAL '30 days') RETURNING expires_at", [randomUUID(), hash(token), device.user_id, device.scopes]);
      await client.query('COMMIT');
      res.json({ access_token: token, token_type: 'Bearer', scopes: device.scopes, expires_at: credential.rows[0].expires_at.toISOString() });
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }));
  const authorized = (scope, handler) => limited(async (req, res) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1];
    if (!token) return res.status(401).json({ error: 'unauthorized' });
    const { rows } = await pool.query('SELECT c.id,c.user_id,c.scopes,u.name FROM cal_cli_credentials c JOIN "user" u ON u.id=c.user_id WHERE c.token_hash=$1 AND c.expires_at>clock_timestamp()', [hash(token)]);
    const credential = rows[0];
    if (!credential || await isDisabled(credential.user_id)) return res.status(401).json({ error: 'unauthorized' });
    if (!credential.scopes.includes(scope)) return res.status(403).json({ error: 'forbidden' });
    await handler(req, res, credential, hash(token));
  });
  router.get('/account', authorized('watchlist:read', async (_req, res, credential) => res.json({ user: { id: credential.user_id, name: credential.name }, scopes: credential.scopes })));
  router.get('/watchlist', authorized('watchlist:read', async (_req, res, credential) => res.json({ ids: await store.read(credential.user_id) })));
  router.post('/watchlist/item', authorized('watchlist:write', (req, res, credential, tokenHash) => setItem(req, res, credential.user_id, { type: 'cli', id: credential.id, tokenHash })));
  router.post('/logout', authorized('watchlist:read', async (req, res, credential) => {
    if (!fields(req.body, [])) return res.status(400).json({ error: 'invalid_input' });
    await pool.query('DELETE FROM cal_cli_credentials WHERE id=$1', [credential.id]);
    res.json({ revoked: true });
  }));
  router.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  return {
    router,
    async preview(req, res) {
      if (Object.keys(req.query).length !== 1 || !codeValid(req.query.code)) return res.status(400).json({ error: 'invalid_input' });
      const { rows } = await pool.query('SELECT scopes FROM cal_cli_devices WHERE code_hash=$1 AND expires_at>clock_timestamp() AND user_id IS NULL AND NOT denied', [hash(req.query.code)]);
      if (!rows.length) return res.status(404).json({ error: 'expired' });
      res.json({ scopes: rows[0].scopes });
    },
    async decide(req, res, userId, sessionToken) {
      if (!fields(req.body, ['code', 'approved']) || !codeValid(req.body.code) || typeof req.body.approved !== 'boolean') return res.status(400).json({ error: 'invalid_input' });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [userId]);
        // A session checked before waiting for reset is no longer authority.
        const session = await client.query('SELECT id FROM "session" WHERE token=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp()', [sessionToken, userId]);
        if (!session.rowCount || await isDisabled(userId, client)) { await client.query('COMMIT'); return res.status(401).json({ error: 'unauthorized' }); }
        const result = await client.query('UPDATE cal_cli_devices SET user_id=$1,denied=$2 WHERE code_hash=$3 AND expires_at>clock_timestamp() AND user_id IS NULL AND NOT denied AND NOT consumed RETURNING code_hash', [userId, !req.body.approved, hash(req.body.code)]);
        if (!result.rowCount) {
          const exists = await client.query('SELECT code_hash FROM cal_cli_devices WHERE code_hash=$1 AND expires_at>clock_timestamp()', [hash(req.body.code)]);
          await client.query('COMMIT');
          return res.status(exists.rowCount ? 409 : 404).json({ error: 'expired' });
        }
        await client.query('COMMIT');
        res.json({ approved: req.body.approved });
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    },
    async credentials(_req, res, userId) {
      const { rows } = await pool.query('SELECT id,scopes,created_at AS "createdAt",expires_at AS "expiresAt" FROM cal_cli_credentials WHERE user_id=$1 AND expires_at>clock_timestamp() ORDER BY created_at DESC', [userId]);
      res.json({ credentials: rows });
    },
    async revoke(req, res, userId) {
      if (!fields(req.body, ['id']) || typeof req.body.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(req.body.id)) return res.status(400).json({ error: 'invalid_input' });
      const result = await pool.query('DELETE FROM cal_cli_credentials WHERE id=$1 AND user_id=$2 RETURNING id', [req.body.id, userId]);
      if (!result.rowCount) return res.status(404).json({ error: 'not_found' });
      res.json({ revoked: true });
    },
  };
}
