import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildStatic} from './build-static.mjs';
test('only three public documents load the tracker and explicitly allow the first-party collector',async()=>{
 for(const path of ['index.html','market.html','guide.html']){
  const html=await readFile(new URL(`../${path}`,import.meta.url),'utf8');assert.equal((html.match(/src="analytics\.js"/g)||[]).length,1,path);
  const policy=html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];assert.match(policy,/connect-src[^;]*https:\/\/moyu-calendar\.onrender\.com/);
 }
 for(const path of ['admin.html','cli.html'])assert.doesNotMatch(await readFile(new URL(`../${path}`,import.meta.url),'utf8'),/src="analytics\.js"/);
});
test('the offline shell and static whitelist include tracker and private report assets but never API responses',async()=>{
 const source=await readFile(new URL('../scripts/build-static.mjs',import.meta.url),'utf8');assert.ok(source.includes("'analytics.js'"));assert.ok(source.includes("'analytics.html'"));assert.ok(source.includes("'analytics-report.js'"));
 const dest=await mkdtemp(join(tmpdir(),'cal-analytics-static-'));try{await buildStatic(dest);const shell=await readFile(join(dest,'service-worker.js'),'utf8');assert.match(shell,/cal-shell-v63/);
 for(const file of ['analytics.js','analytics.html','analytics-report.js']){assert.ok((await stat(join(dest,file))).isFile());assert.ok(shell.includes(`'./${file}'`));}
 assert.match(shell,/\/api/);const privatePage=await readFile(join(dest,'analytics.html'),'utf8');assert.match(privatePage,/noindex/);assert.doesNotMatch(privatePage,/src="analytics\.js"/);
 }finally{await rm(dest,{recursive:true,force:true});}
});
