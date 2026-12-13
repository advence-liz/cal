import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateCapacity,readCapacity} from './capacity.mjs';
const storage={databaseBytes:8691712,analyticsBytes:81920,databaseBudgetBytes:536870912,analyticsBudgetBytes:104857600};
test('small real populations use labeled fixture estimates, not fixed-overhead extrapolation',()=>{
 const value=estimateCapacity({registeredUsers:4,coreAllocatedBytes:400000,storage});assert.equal(value.sampleQuality,'insufficient_sample');assert.equal(value.observedBytesPerUser,null);assert.ok(value.additionalUsers.ordinary>30000&&value.additionalUsers.ordinary<45000);assert.ok(value.additionalUsers.heavy>14000&&value.additionalUsers.heavy<18000);assert.equal(value.performanceGuarantee,false);
});
test('real population measurements conservatively raise the planning cost',()=>{
 const value=estimateCapacity({registeredUsers:1000,coreAllocatedBytes:20000000,storage});assert.equal(value.sampleQuality,'population_average');assert.equal(value.observedBytesPerUser,20000);assert.equal(value.additionalUsers.ordinary,value.additionalUsers.heavy);assert.ok(value.additionalUsers.ordinary<11000);
});
test('no remaining capacity yields zero and rejects unsafe input',()=>{
 assert.equal(estimateCapacity({registeredUsers:100,coreAllocatedBytes:1000000,storage:{...storage,databaseBytes:storage.databaseBudgetBytes}}).additionalUsers.ordinary,0);for(const registeredUsers of [-1,NaN,1.1])assert.throws(()=>estimateCapacity({registeredUsers,coreAllocatedBytes:1,storage}));
});
test('real PostgreSQL samples are daily, bounded and preserve users and favorites', {timeout:180000},async()=>{
 const {Pool}=await import('pg'),{randomBytes}=await import('node:crypto'),{startTestDatabase}=await import('./test-database.mjs'),{createAccountApp}=await import('./app.mjs');let database,pool,runtime;
 try{database=await startTestDatabase();pool=new Pool({connectionString:`postgres://postgres@127.0.0.1:${database.port}/cal_account_test`,max:2});runtime=await createAccountApp({pool,origin:'http://localhost',production:false,secret:randomBytes(32).toString('hex'),github:{clientId:'fixture',clientSecret:'fixture'}});const adapter=(await runtime.auth.$context).internalAdapter;const user=await adapter.createUser({name:'Capacity fixture',email:'capacity@example.test',emailVerified:true});await adapter.createUser({name:'Second fixture',email:'capacity-two@example.test',emailVerified:true});await pool.query('INSERT INTO cal_favorites VALUES($1,\'gold\')',[user.id]);await pool.query("INSERT INTO cal_capacity_samples VALUES(current_date-100,1,1,clock_timestamp()-INTERVAL '100 days')");const first=await readCapacity(pool,storage),second=await readCapacity(pool,storage);assert.equal(first.registeredUsers,2);assert.ok(first.coreAllocatedBytes>0);assert.equal(first.sampleQuality,'insufficient_sample');assert.equal(second.history.length,1);assert.equal((await pool.query('SELECT count(*) FROM "user"')).rows[0].count,'2');assert.equal((await pool.query('SELECT count(*) FROM cal_favorites')).rows[0].count,'1');}finally{await runtime?.stopAnalytics();await pool?.end();await database?.stop();}
});
