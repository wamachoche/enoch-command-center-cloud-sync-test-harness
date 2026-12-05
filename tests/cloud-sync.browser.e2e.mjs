import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const fixtures=new Map();
let failNextCommit=false;
const mime={'.html':'text/html','.mjs':'text/javascript','.js':'text/javascript','.json':'application/json'};
const cloudSyncSource=gunzipSync(Buffer.from((await readFile(path.join(root,'candidate-sync/cloud-sync.source.gz.b64'),'utf8')).trim(),'base64')).toString('utf8');
function respond(res,status,body){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body));}
const server=http.createServer(async(req,res)=>{
 try{
  const u=new URL(req.url,'http://127.0.0.1');
  if(u.pathname==='/__test__/reset'&&req.method==='POST'){fixtures.clear();failNextCommit=false;return respond(res,200,{ok:true});}
  if(u.pathname==='/__test__/fail-next'&&req.method==='POST'){failNextCommit=true;return respond(res,200,{ok:true});}
  if(u.pathname==='/__test__/doc'&&req.method==='GET'){return respond(res,200,{row:fixtures.get(u.searchParams.get('path'))||null});}
  if((u.pathname==='/__test__/commit'||u.pathname==='/__test__/external-write')&&req.method==='POST'){
   let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);const prev=fixtures.get(body.path);const prevRev=prev?.revision||0;
   if(u.pathname==='/__test__/commit'&&failNextCommit){failNextCommit=false;return respond(res,503,{error:'Synthetic transport unavailable',code:'unavailable'});}
   if(!body.value||body.value.revision!==prevRev+1)return respond(res,409,{error:'stale synthetic revision',code:'revision-conflict'});
   fixtures.set(body.path,structuredClone(body.value));return respond(res,200,{ok:true});
  }
  if(u.pathname.startsWith('/__test__/'))return respond(res,404,{error:'unknown test endpoint'});
  const rel=decodeURIComponent(u.pathname==='/'?'index.html':u.pathname.slice(1));
  const file=path.resolve(root,rel);if(file!==root&&!file.startsWith(root+path.sep))return respond(res,403,{error:'blocked path'});
  if(rel==='candidate-sync/cloud-sync.js'){res.writeHead(200,{'content-type':'text/javascript','cache-control':'no-store'});res.end(cloudSyncSource);return;}
  const bytes=await readFile(file);res.writeHead(200,{'content-type':mime[path.extname(file)]||'application/octet-stream','cache-control':'no-store'});res.end(bytes);
 }catch(e){if(!res.headersSent)respond(res,404,{error:e.message});else res.destroy();}
});
function waitForStatus(page,re){return page.waitForFunction((source)=>new RegExp(source).test(document.querySelector('#cloud-status')?.textContent||''),re.source,{timeout:8000});}
async function signIn(page){await page.locator('#cloud-sign-in').click();await page.getByRole('dialog').waitFor({state:'visible',timeout:8000});}

test('candidate sync runs in independent browser sessions, preserves edits offline/on failure and blocks stale writes',async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin=`http://127.0.0.1:${server.address().port}`;const browser=await chromium.launch({headless:true,channel:'chrome'});const blocked=[];
 async function context(){const c=await browser.newContext();await c.route('**/*',route=>{const url=route.request().url();if(new URL(url).origin===origin)return route.continue();blocked.push(url);return route.abort();});return c;}
 try{
  await fetch(origin+'/__test__/reset',{method:'POST'});
  const a=await context();const p1=await a.newPage();await p1.goto(origin+'/e2e/harness.html');
  await signIn(p1);assert.match(await p1.locator('#cloud-dialog-title').textContent(),/No cloud copy yet/);
  await p1.getByRole('button',{name:'Enable sync'}).click();await waitForStatus(p1,/Synced · revision 1/);
  const docPath='users/synthetic-user-001/dashboard/state';let cloud=(await(await fetch(origin+`/__test__/doc?path=${encodeURIComponent(docPath)}`)).json()).row;
  assert.equal(cloud.revision,1);assert.equal(cloud.data.tasks[0].title,'Synthetic E2E task');
  await p1.reload();await p1.waitForFunction(()=>document.querySelector('#local-json')?.textContent.includes('Synthetic E2E task'),{timeout:8000});assert.match(await p1.locator('#local-json').textContent(),/Synthetic E2E task/);await p1.locator('#cloud-sign-in').click();await waitForStatus(p1,/Synced · revision 1/);
  const b=await context();const p2=await b.newPage();await p2.goto(origin+'/e2e/harness.html');await p2.locator('#cloud-sign-in').click();await waitForStatus(p2,/Synced · revision 1/);
  assert.equal(await p2.evaluate(()=>JSON.parse(localStorage.getItem('enoch-cc-data')).tasks[0].title),'Synthetic E2E task','session B must have isolated browser-local state');
  // Browser offline: local changes survive and sync resumes on reconnect.
  await a.setOffline(true);await p1.locator('#edit-local').click();await waitForStatus(p1,/Offline/);
  assert.match(await p1.locator('#local-json').textContent(),/local edit/);
  await a.setOffline(false);await waitForStatus(p1,/Synced · revision 2/);
  // Force one transaction transport failure; local snapshot remains, then retry succeeds.
  await fetch(origin+'/__test__/fail-next',{method:'POST'});await p1.locator('#edit-local').click();await waitForStatus(p1,/Cloud status unavailable/);
  const preserved=await p1.locator('#local-json').textContent();assert.match(preserved,/local edit/);
  cloud=(await(await fetch(origin+`/__test__/doc?path=${encodeURIComponent(docPath)}`)).json()).row;assert.equal(cloud.revision,2);
  await p1.locator('#cloud-retry').click();await waitForStatus(p1,/Synced · revision 3/);
  // A separate session receives a newer remote revision; stale edits remain local and cannot overwrite it.
  await p1.locator('#edit-local').click();await waitForStatus(p1,/Synced · revision 4/);
  await waitForStatus(p2,/Cloud changed on another device/);
  await p2.locator('#edit-local').click();await new Promise(r=>setTimeout(r,250));
  assert.match(await p2.locator('#local-json').textContent(),/local edit/);
  cloud=(await(await fetch(origin+`/__test__/doc?path=${encodeURIComponent(docPath)}`)).json()).row;
  assert.equal(cloud.revision,4,'conflicted stale client must not advance the cloud revision');
  assert.equal(blocked.length,0,`external requests were blocked: ${blocked.join(', ')}`);
  await b.close();await a.close();
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
});
