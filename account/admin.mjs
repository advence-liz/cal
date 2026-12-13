import express from 'express';
import {fromNodeHeaders} from 'better-auth/node';
const fields=(body,keys)=>body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===keys.length&&keys.every(key=>Object.hasOwn(body,key));
const idValid=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id);
export async function migrateAdmin(pool){
 await pool.query(`CREATE TABLE IF NOT EXISTS cal_user_security (user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE, disabled BOOLEAN NOT NULL DEFAULT FALSE, updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())`);
 await pool.query(`CREATE TABLE IF NOT EXISTS cal_admin_audit (id BIGSERIAL PRIMARY KEY, actor_id TEXT REFERENCES "user"(id) ON DELETE SET NULL, target_id TEXT REFERENCES "user"(id) ON DELETE SET NULL, action TEXT NOT NULL CHECK(action IN ('disable','enable','revoke')), created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())`);
 await pool.query(`CREATE TABLE IF NOT EXISTS cal_admin_sessions (session_id TEXT PRIMARY KEY REFERENCES "session"(id) ON DELETE CASCADE, github_id TEXT NOT NULL, verified_email TEXT NOT NULL)`);
 await pool.query(`CREATE TABLE IF NOT EXISTS cal_admin_limits (user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE, window_at TIMESTAMPTZ NOT NULL, count INTEGER NOT NULL)`);
}
export function createAdminApi({pool,auth,githubAdminId,adminEmail,limited}){
 const isOwner=async(userId,client=pool)=>Boolean(githubAdminId&&adminEmail&&(await client.query('SELECT 1 FROM "account" a JOIN "user" u ON u.id=a."userId" WHERE a."userId"=$1 AND a."providerId"=\'github\' AND a."accountId"=$2 AND lower(u.email)=$3 AND u."emailVerified"=TRUE',[userId,githubAdminId,adminEmail])).rowCount);
 const isAdmin=async(userId,client=pool,sessionId=null)=>Boolean(sessionId&&await isOwner(userId,client)&&(await client.query('SELECT 1 FROM cal_admin_sessions a JOIN "session" s ON s.id=a.session_id WHERE a.session_id=$1 AND s."userId"=$2 AND s."expiresAt">clock_timestamp() AND a.github_id=$3 AND a.verified_email=$4',[sessionId,userId,githubAdminId,adminEmail])).rowCount);
 const isDisabled=async(userId,client=pool)=>Boolean((await client.query('SELECT 1 FROM cal_user_security WHERE user_id=$1 AND disabled',[userId])).rowCount);
 return {isAdmin,isDisabled,install(app,extend=()=>{}){
  app.use('/api/admin',(req,res,next)=>limited(async()=>{
   const session=await auth.api.getSession({headers:fromNodeHeaders(req.headers),query:{disableRefresh:true}});
   if(!session||await isDisabled(session.user.id))return res.status(401).json({error:'unauthorized'});
   if(req.headers['x-cal-account']!==session.user.id)return res.status(409).json({error:'account_changed'});
   if(!await isAdmin(session.user.id,pool,session.session.id))return res.status(403).json({error:'forbidden'});
   res.locals.admin=session;
   next();
  })(req,res,next));
  app.use('/api/admin',(req,res,next)=>{if(req.method==='POST'&&!req.is('application/json'))return res.status(415).json({error:'content_type'});next();},express.json({limit:'4kb',strict:false}));
  const read=handler=>limited(handler);
  app.get('/api/admin/stats',read(async(_req,res)=>{
   const {rows}=await pool.query(`SELECT (SELECT count(*) FROM "user") AS users,(SELECT count(*) FROM cal_user_security WHERE disabled) AS disabled,(SELECT count(*) FROM "session" WHERE "expiresAt">clock_timestamp()) AS sessions,(SELECT count(*) FROM cal_cli_credentials WHERE expires_at>clock_timestamp()) AS "cliCredentials"`);
   res.json(Object.fromEntries(Object.entries(rows[0]).map(([key,value])=>[key,Number(value)])));
  }));
  app.get('/api/admin/users',read(async(req,res)=>{
   if(Object.keys(req.query).some(key=>key!=='cursor')||(req.query.cursor!==undefined&&!idValid(req.query.cursor)))return res.status(400).json({error:'invalid_input'});
   const {rows}=await pool.query(`SELECT u.id,u.name,u.email,u."emailVerified",u."createdAt",COALESCE(s.disabled,FALSE) AS disabled,EXISTS(SELECT 1 FROM "account" a WHERE a."userId"=u.id AND a."providerId"='github' AND a."accountId"=$2 AND lower(u.email)=$3 AND u."emailVerified"=TRUE) AS "isAdmin",(SELECT count(*)::int FROM "session" x WHERE x."userId"=u.id AND x."expiresAt">clock_timestamp()) AS "sessionCount",(SELECT count(*)::int FROM cal_cli_credentials c WHERE c.user_id=u.id AND c.expires_at>clock_timestamp()) AS "cliCredentialCount" FROM "user" u LEFT JOIN cal_user_security s ON s.user_id=u.id WHERE ($1::text IS NULL OR u.id>$1) ORDER BY u.id LIMIT 26`,[req.query.cursor||null,githubAdminId||null,adminEmail||null]);
   res.json({users:rows.slice(0,25),nextCursor:rows.length>25?rows[24].id:null});
  }));
  app.get('/api/admin/audit',read(async(req,res)=>{
   if(Object.keys(req.query).some(key=>key!=='cursor')||(req.query.cursor!==undefined&&(typeof req.query.cursor!=='string'||! /^[1-9][0-9]{0,17}$/.test(req.query.cursor))))return res.status(400).json({error:'invalid_input'});
   const {rows}=await pool.query('SELECT id,actor_id AS "actorId",target_id AS "targetId",action,created_at AS "createdAt" FROM cal_admin_audit WHERE ($1::bigint IS NULL OR id<$1) ORDER BY id DESC LIMIT 51',[req.query.cursor||null]);
   res.json({events:rows.slice(0,50),nextCursor:rows.length>50?rows[49].id:null});
  }));
  async function change(req,res,action){
   if(!idValid(req.params.id)||!fields(req.body,action==='status'?['disabled']:[])||(action==='status'&&typeof req.body.disabled!=='boolean'))return res.status(400).json({error:'invalid_input'});
   const session=res.locals.admin;
   const attempts=await pool.query(`INSERT INTO cal_admin_limits(user_id,window_at,count) VALUES($1,clock_timestamp(),1) ON CONFLICT(user_id) DO UPDATE SET count=CASE WHEN cal_admin_limits.window_at<clock_timestamp()-INTERVAL '1 minute' THEN 1 ELSE cal_admin_limits.count+1 END,window_at=CASE WHEN cal_admin_limits.window_at<clock_timestamp()-INTERVAL '1 minute' THEN clock_timestamp() ELSE cal_admin_limits.window_at END RETURNING count`,[session.user.id]);
   if(attempts.rows[0].count>30)return res.status(429).json({error:'busy'});
   const client=await pool.connect();
   try{
    await client.query('BEGIN');
    // Stable user ordering, then session/device locks: never device -> user.
    const users=await client.query('SELECT id FROM "user" WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[[session.user.id,req.params.id]]);
    const current=await client.query('SELECT id FROM "session" WHERE token=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp()',[session.session.token,session.user.id]);
    if(!current.rowCount||await isDisabled(session.user.id,client)){await client.query('COMMIT');return res.status(401).json({error:'unauthorized'});}
    if(!await isAdmin(session.user.id,client,session.session.id)){await client.query('COMMIT');return res.status(403).json({error:'forbidden'});}
    if(!users.rows.some(user=>user.id===req.params.id)){await client.query('COMMIT');return res.status(404).json({error:'not_found'});}
    if(req.params.id===session.user.id||await isOwner(req.params.id,client)){await client.query('COMMIT');return res.status(409).json({error:'protected_account'});}
    if(action==='status')await client.query('INSERT INTO cal_user_security(user_id,disabled) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET disabled=$2,updated_at=clock_timestamp()',[req.params.id,req.body.disabled]);
    if(action==='revoke'||req.body.disabled){
     await client.query('DELETE FROM "session" WHERE "userId"=$1',[req.params.id]);
     await client.query('DELETE FROM cal_cli_credentials WHERE user_id=$1',[req.params.id]);
     await client.query('DELETE FROM cal_cli_devices WHERE user_id=$1',[req.params.id]);
     await client.query('DELETE FROM cal_password_github WHERE email=(SELECT lower(email) FROM "user" WHERE id=$1)',[req.params.id]);
    }
    await client.query('INSERT INTO cal_admin_audit(actor_id,target_id,action) VALUES($1,$2,$3)',[session.user.id,req.params.id,action==='revoke'?'revoke':req.body.disabled?'disable':'enable']);
    await client.query('COMMIT');res.json({ok:true});
   }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
  }
  app.post('/api/admin/users/:id/status',limited((req,res)=>change(req,res,'status')));
  app.post('/api/admin/users/:id/revoke',limited((req,res)=>change(req,res,'revoke')));
  extend(app);
  app.use('/api/admin',(_req,res)=>res.status(404).json({error:'not_found'}));
 }};
}
