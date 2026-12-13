import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile);
test('analytics browser fixture releases its server and collector even if browser launch fails',async()=>{
 const missing='/calendar-fixture-intentionally-missing-browser';
 const env={...process.env,PUPPETEER_EXECUTABLE_PATH:missing};delete env.NODE_TEST_CONTEXT;
 await assert.rejects(exec(process.execPath,['--test','--test-name-pattern=^real browser retry','account/analytics.test.mjs'],{
  cwd:fileURLToPath(new URL('../',import.meta.url)),env,timeout:20000,maxBuffer:1024*1024,
 }),error=>{
  assert.equal(error.killed,false,'Browser-launch failure must not leave the fixture waiting until killed');
  assert.equal(error.code,1,'The failed fixture must exit naturally, not hang until killed');
  assert.match(error.stdout+error.stderr,new RegExp(missing),'The expected browser startup failure must be reported');
  return true;
 });
},{timeout:60000});
