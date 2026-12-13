import express from 'express';
import {createHash} from 'node:crypto';
import {isIP} from 'node:net';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PATHS=new Set(['/','/market.html','/guide.html']);
const DOMAIN=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const DAY=86400000;
const fail=(status=503,code='ANALYTICS_UNAVAILABLE')=>Object.assign(Error('Analytics unavailable'),{status,code});
const timeoutError=()=>Object.assign(Error('Analytics deadline exceeded'),{code:'ETIMEDOUT'});
function storageCode(error){
  if(typeof error?.code==='string'&&/^[A-Z0-9_]{1,32}$/.test(error.code))return error.code;
  if(typeof error?.message==='string'&&/Query read timeout|timeout exceeded when trying to connect|Connection terminated unexpectedly|Connection terminated due to connection timeout/.test(error.message))return 'ETIMEDOUT';
  return 'UNKNOWN';
}
const transient=error=>/^(?:08[A-Z0-9]{3}|57P0[123]|57014|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)$/.test(storageCode(error));
export const ANALYTICS_CLOCK_SQL=`WITH clock AS (SELECT COALESCE($1::timestamptz,statement_timestamp()) AS stamp) SELECT stamp AS now,(stamp AT TIME ZONE 'Asia/Shanghai')::date::text AS today,date_trunc('minute',stamp,'Asia/Shanghai') AS "minuteBucket",date_trunc('day',stamp,'Asia/Shanghai') AS "dayBucket" FROM clock`;
export async function migrateAnalytics(pool){
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_analytics_events (event_id UUID PRIMARY KEY,visitor_hash VARCHAR(64) NOT NULL,path VARCHAR(32) NOT NULL,referrer VARCHAR(253) NOT NULL DEFAULT '',occurred_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp())`);
  await pool.query('CREATE INDEX IF NOT EXISTS cal_analytics_events_time ON cal_analytics_events(occurred_at)');
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_analytics_coverage(day DATE PRIMARY KEY,reason TEXT NOT NULL CHECK(reason IN ('capacity','daily_limit','rate_limit')))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS cal_analytics_limits (scope VARCHAR(64) NOT NULL,bucket TIMESTAMPTZ NOT NULL,calls INTEGER NOT NULL,PRIMARY KEY(scope,bucket))`);
}
function input(body){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['eventId','visitorId','path','referrer'].includes(key))||!['eventId','visitorId','path'].every(key=>Object.hasOwn(body,key))||typeof body.eventId!=='string'||typeof body.visitorId!=='string'||!UUID.test(body.eventId)||!UUID.test(body.visitorId)||typeof body.path!=='string')throw fail(400);
  const path=body.path==='/index.html'?'/':body.path,referrer=body.referrer??'';
  if(!PATHS.has(path)||typeof referrer!=='string'||referrer.length>253||(referrer&&(!DOMAIN.test(referrer)||isIP(referrer)||/^[0-9.]+$/.test(referrer))))throw fail(400);
  return {eventId:body.eventId.toLowerCase(),visitorHash:createHash('sha256').update(body.visitorId.toLowerCase()).digest('hex'),path,referrer:referrer.toLowerCase()};
}
export function analyticsRange(startDate,endDate,today){
  const date=value=>{if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw fail(400);const n=Date.parse(`${value}T00:00:00Z`);if(!Number.isFinite(n)||new Date(n).toISOString().slice(0,10)!==value)throw fail(400);return n;};
  const current=date(today),start=startDate??new Date(current-6*DAY).toISOString().slice(0,10),end=endDate??today;
  if(date(start)>date(end)||date(end)>current||date(start)<current-89*DAY)throw fail(400);
  return {startDate:start,endDate:end};
}
export function createAnalyticsApi({pool,storage,enabled=false,production=false,origins=[],operationTimeout=8000,readOperationTimeout=12000,log=message=>console.warn(message)}){
  const collecting=enabled===true&&production===true;
  const allowed=new Set(origins);
  for(const origin of allowed){const url=new URL(origin);if(url.origin!==origin||!(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname)))throw Error('Invalid analytics origin');}
  let working=0,stopped=false,dailyPausedUntil=0;
  const active=new Set();
  const storageLog=(phase,error,attempt)=>{try{log(`Analytics storage failure phase=${phase} code=${storageCode(error)} attempt=${attempt}`);}catch{}};
  const onIdleError=error=>storageLog('idle',error,1);
  if(collecting)pool.on?.('error',onIdleError);
  function transaction(work,readOnly=false){
    if(!collecting)return Promise.reject(fail(503,'ANALYTICS_DISABLED'));
    if(stopped)return Promise.reject(fail());
    if(working>=2)return Promise.reject(fail(429));
    working++;const deadline=Date.now()+(readOnly?readOperationTimeout:operationTimeout),jobs=[];
    const response=(async()=>{
      for(let attempt=1;attempt<=(readOnly?2:1);attempt++){
        if(Date.now()>=deadline)throw fail();
        let client,expired=false,connectionError,phase='connect',rejectFailure;
        const failure=new Promise((_,reject)=>{rejectFailure=reject;});
        const onError=error=>{connectionError=error;rejectFailure(error);};
        const cancel=()=>{if(client)void client.end().catch(()=>{});};
        // Start before checkout. A caller can time out while a connection is
        // queued; the owned job still discards it once it eventually arrives.
        const timer=setTimeout(()=>{expired=true;cancel();rejectFailure(timeoutError());},Math.max(1,deadline-Date.now()));timer.unref?.();
        const check=()=>{if(expired||Date.now()>=deadline)throw timeoutError();if(connectionError)throw connectionError;};
        const job=(async()=>{
          let healthy=false;
          try{
            client=await pool.connect();client.on('error',onError);check();
            phase='begin';await client.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');check();
            phase='setup';await client.query("SET LOCAL statement_timeout='2000ms'; SET LOCAL idle_in_transaction_session_timeout='5000ms'");check();
            phase='work';const result=await work(client);check();
            phase='commit';await client.query('COMMIT');check();healthy=true;return result;
          }catch(error){
            // Expected input/limit rejection rolls back a healthy connection.
            // Storage failures discard it, avoiding another RPC on a bad link.
            if(client&&[400,429].includes(error.status)&&!expired&&!connectionError){await client.query('ROLLBACK');healthy=true;}
            throw error;
          }finally{if(client){client.release(!healthy||Boolean(connectionError)||expired);client.removeListener('error',onError);}}
        })();jobs.push(job);
        try{return await Promise.race([job,failure]);}
        catch(error){
          if([400,429].includes(error.status))throw error;
          cancel();storageLog(phase,error,attempt);
          if(!readOnly||attempt===2||!transient(error)||expired||stopped||Date.now()>=deadline)throw fail();
        }finally{clearTimeout(timer);}
      }
      throw fail();
    })();
    // Retain the operation slot until all actual work, including late checkout,
    // has settled. Caller cancellation/deadlines cannot amplify concurrency.
    const settled=response.then(()=>Promise.allSettled(jobs),()=>Promise.allSettled(jobs)).finally(()=>{working--;active.delete(settled);});
    active.add(settled);void settled.catch(()=>{});return response;
  }
  async function record(body){
    const event=input(body);if(!collecting||stopped)return;
    const limited = await transaction(async client=>{
      const {rows}=await client.query(ANALYTICS_CLOCK_SQL,[null]),clock=rows[0];
      let policy=storage?await storage.state(client):null,measured;
      const reject=async reason=>{
        if(reason==='daily_limit')dailyPausedUntil=new Date(clock.dayBucket).getTime()+DAY;
        await client.query('ROLLBACK TO SAVEPOINT analytics_event');
        if(measured)await storage.save(client,measured);
        if(storage)await storage.limited(client,reason,clock.today);
        else await client.query(`INSERT INTO cal_analytics_coverage VALUES($1::date,$2) ON CONFLICT(day) DO NOTHING`,[clock.today,reason]);
        return true;
      };
      await client.query('SAVEPOINT analytics_event');
      if(policy?.status==='paused')return reject('capacity');
      // Rejected counters roll back, but coverage is committed separately in
      // this transaction. All instances share the same daily counter lock.
      for(const [scope,bucket,maximum]of [['global-minute',clock.minuteBucket,600],['global-day',clock.dayBucket,policy?.dailyLimit??2000],[event.visitorHash,clock.minuteBucket,30]]){
        const result=await client.query(`INSERT INTO cal_analytics_limits(scope,bucket,calls) VALUES($1,$2,1) ON CONFLICT(scope,bucket) DO UPDATE SET calls=cal_analytics_limits.calls+1 WHERE cal_analytics_limits.calls<$3 RETURNING calls`,[scope,bucket,maximum]);
        if(!result.rowCount)return reject(scope==='global-day'?'daily_limit':'rate_limit');
        if(storage&&scope==='global-day'&&Number(result.rows[0].calls)%100===1){
          measured=await storage.measure(client);policy=measured;
          if(policy.status==='paused')return reject('capacity');
          if(Number(result.rows[0].calls)>policy.dailyLimit)return reject('daily_limit');
          await storage.save(client,measured);
        }
      }
      await client.query('INSERT INTO cal_analytics_events(event_id,visitor_hash,path,referrer,occurred_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(event_id) DO NOTHING',[event.eventId,event.visitorHash,event.path,event.referrer,clock.now]);
      return false;
    });
    if(limited)throw fail(429,'ANALYTICS_BUDGET_LIMITED');
  }
  async function summary(startDate,endDate){
    return transaction(async client=>{
      const {rows}=await client.query(ANALYTICS_CLOCK_SQL,[null]);const range=analyticsRange(startDate,endDate,rows[0].today),params=[range.startDate,range.endDate];
      const where=`occurred_at>=($1::date::timestamp AT TIME ZONE 'Asia/Shanghai') AND occurred_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')`;
      const pause = storage ? `OR NOT EXISTS(SELECT 1 FROM cal_storage_policy WHERE id=1) OR EXISTS(SELECT 1 FROM cal_storage_policy WHERE id=1 AND paused_since IS NOT NULL AND (paused_since AT TIME ZONE 'Asia/Shanghai')::date<=$2::date)` : '';
      const result=await client.query(`WITH filtered AS MATERIALIZED (
        SELECT visitor_hash,path,referrer,occurred_at FROM cal_analytics_events WHERE ${where}
      ), days AS (
        SELECT generate_series($1::date::timestamp,$2::date::timestamp,INTERVAL '1 day')::date AS day
      ), daily_counts AS (
        SELECT (occurred_at AT TIME ZONE 'Asia/Shanghai')::date AS day,count(*) AS pv,count(DISTINCT visitor_hash) AS uv FROM filtered GROUP BY 1
      ), daily AS (
        SELECT to_char(days.day,'YYYY-MM-DD') AS date,COALESCE(pv,0) AS pv,COALESCE(uv,0) AS uv FROM days LEFT JOIN daily_counts USING(day)
      ), pages AS (
        SELECT path,count(*) AS pv,count(DISTINCT visitor_hash) AS uv FROM filtered GROUP BY path ORDER BY pv DESC,path LIMIT 50
      ), sources AS (
        SELECT referrer,count(*) AS pv,count(DISTINCT visitor_hash) AS uv FROM filtered GROUP BY referrer ORDER BY pv DESC,referrer LIMIT 50
      ) SELECT count(*) AS pv,count(DISTINCT visitor_hash) AS uv, (EXISTS(SELECT 1 FROM cal_analytics_coverage WHERE day BETWEEN $1::date AND $2::date) ${pause}) AS partial,
        (SELECT COALESCE(json_agg(daily ORDER BY date),'[]'::json) FROM daily) AS daily,
        (SELECT COALESCE(json_agg(pages ORDER BY pv DESC,path),'[]'::json) FROM pages) AS pages,
        (SELECT COALESCE(json_agg(sources ORDER BY pv DESC,referrer),'[]'::json) FROM sources) AS sources FROM filtered`,params);
      const counts=row=>({...row,pv:Number(row.pv),uv:Number(row.uv)}),row=result.rows[0];
      return {...range,timezone:'Asia/Shanghai',partial:Boolean(row.partial),pv:Number(row.pv),uv:Number(row.uv),daily:row.daily.map(counts),pages:row.pages.map(counts),sources:row.sources.map(counts)};
    },true);
  }
  async function cleanup(){
    if(!collecting||stopped)return;
    await transaction(async client=>{
      const lock=await client.query('SELECT pg_try_advisory_xact_lock(16501325,1) AS locked');if(!lock.rows[0].locked)return;
      await client.query(`DELETE FROM cal_analytics_events WHERE event_id IN (SELECT event_id FROM cal_analytics_events WHERE occurred_at<(((statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date-89)::timestamp AT TIME ZONE 'Asia/Shanghai') ORDER BY occurred_at LIMIT 10000 FOR UPDATE SKIP LOCKED)`);
      await client.query(`DELETE FROM cal_analytics_limits WHERE (scope,bucket) IN (SELECT scope,bucket FROM cal_analytics_limits WHERE bucket<statement_timestamp()-INTERVAL '2 days' LIMIT 10000 FOR UPDATE SKIP LOCKED)`);
    });
  }
  const ready=collecting?cleanup().catch(()=>{}):Promise.resolve();
  const interval=null; // No hourly polling that wakes a sleeping database.
  const router=express.Router();
  const boundary=(req,res,next)=>{
    res.set('Cache-Control','no-store');res.vary('Origin');
    const origin=req.headers.origin;
    if((origin&&!allowed.has(origin))||req.headers.cookie||req.headers.authorization)return res.status(403).json({error:'anonymous_origin_required'});
    if(origin)res.set('Access-Control-Allow-Origin',origin);
    if(req.method==='OPTIONS'){
      if(!origin||!allowed.has(origin)||!['POST','GET'].includes(req.headers['access-control-request-method'])||(req.headers['access-control-request-headers']||'').split(',').some(header=>header.trim()&&!['content-type'].includes(header.trim().toLowerCase())))return res.status(403).json({error:'origin'});
      res.set('Access-Control-Allow-Methods','GET, POST, OPTIONS');res.set('Access-Control-Allow-Headers','Content-Type');return res.status(204).end();
    }
    if(req.method==='POST'&&!allowed.has(origin))return res.status(403).json({error:'origin'});
    if(req.method==='POST'&&!req.is('application/json'))return res.status(415).json({error:'content_type'});
    next();
  };
  router.use(boundary,express.json({limit:'4kb',strict:false}));
  const handle=task=>async(req,res,next)=>{try{await task(req,res);}catch(error){if([400,429,503].includes(error.status))return res.status(error.status).json({error:error.status===400?'invalid_input':error.status===429?(error.code==='ANALYTICS_BUDGET_LIMITED'?'analytics_limited':'busy'):error.code==='ANALYTICS_DISABLED'?'analytics_disabled':'analytics_unavailable',...(error.code==='ANALYTICS_BUDGET_LIMITED'?{code:error.code}:{}),...(error.status===503?{code:error.code==='ANALYTICS_DISABLED'?'ANALYTICS_DISABLED':'ANALYTICS_UNAVAILABLE'}:{})});next(error);}};
  router.get('/config',(_req,res)=>res.json({enabled:collecting&&!stopped,collectionEnabled:collecting&&!stopped&&Date.now()>=dailyPausedUntil&&(!storage||storage.collectionEnabled),timezone:'Asia/Shanghai',today:collecting&&!stopped?new Date(Date.now()+8*3600000).toISOString().slice(0,10):null}));
  router.post('/pageview',handle(async(req,res)=>{input(req.body);if(!['1','yes'].includes(String(req.headers.dnt||'').toLowerCase())&&req.headers['sec-gpc']!=='1')await record(req.body);res.status(204).end();}));
  router.use((_req,res)=>res.status(404).json({error:'not_found'}));
  return {
    get enabled(){return collecting&&!stopped;},router,record,summary,cleanup,ready,
    installReports(app){app.get('/api/admin/analytics/summary',handle(async(req,res)=>{if(Object.keys(req.query).some(key=>!['startDate','endDate'].includes(key)))throw fail(400);res.json(await summary(req.query.startDate,req.query.endDate));}));},
    async stop(){stopped=true;clearInterval(interval);await Promise.allSettled([...active]);pool.removeListener?.('error',onIdleError);},
  };
}
