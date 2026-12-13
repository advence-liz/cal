import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';import {createStoragePolicy} from './storage.mjs';
test('fresh shared cleanup metadata prevents repeated database sampling and idle polling',async()=>{
 let connections=0;const queries=[];const client=new EventEmitter();client.release=()=>{};client.end=async()=>{};
 client.query=async sql=>{queries.push(sql);return {rows:sql.includes('pg_try_advisory')?[{locked:true}]:sql.includes('SELECT * FROM cal_storage_policy')?[{database_bytes:1,analytics_bytes:1,database_budget:512*1024*1024,analytics_budget:100*1024*1024,sampled_at:new Date(),cleaned_at:new Date()}]:[]};};
 const policy=createStoragePolicy({pool:{connect:async()=>{connections++;return client;}}});await policy.ready;for(let i=0;i<100;i++)policy.touch();await new Promise(resolve=>setImmediate(resolve));assert.equal(connections,1);assert.equal(queries.some(sql=>sql.startsWith('DELETE')||sql.includes('pg_database_size')),false);await policy.stop();
});
test('failed maintenance discards its checked-out connection without affecting the shared pool',async()=>{
 const client=new EventEmitter(),released=[];client.end=async()=>{};client.release=discard=>released.push(discard);client.query=async()=>{throw Object.assign(Error('fixture storage fault'),{code:'ECONNRESET'});};
 const policy=createStoragePolicy({pool:{connect:async()=>client}});await policy.ready;await policy.stop();assert.deepEqual(released,[true]);
});
test('storage budgets and batch bounds reject invalid configuration',()=>{
 for(const options of [{databaseBudgetBytes:0},{analyticsBudgetBytes:-1},{batchSize:1001},{batchSize:1.1}])assert.throws(()=>createStoragePolicy({pool:{},...options}),/Invalid/);
});
