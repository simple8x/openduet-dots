'use strict';
process.env.OPENDUET_SANDBOX='off';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {PIN}=require('../testlib/e2e'),W=require('../testlib/workroom');
const {importSnapshot}=require('../scripts/workroom-evidence-import');
const source=process.env.WR_EVIDENCE_REAL_SNAPSHOT,required=process.env.OD_REQUIRE_BROWSER==='1';
let pw;try{pw=require('playwright');}catch{}
const exe=process.env.OD_CHROMIUM_PATH||pw?.chromium.executablePath();
const unavailable=W.LAB_SKIP||(!pw||!exe||!fs.existsSync(exe)?'browser unavailable':false);
const skip=required?false:(!source?'no external evidence snapshot supplied':unavailable);
const fixture={schema:'workroom.evidence.v1',handoff:{task:'ordinary build',repo:'example/project',base:'a'.repeat(40),candidate:'b'.repeat(40),tree:'c'.repeat(40),bundleSha256:'d'.repeat(64),bundleBytes:100,reportedPass:12,reportedSkip:1,checkedPass:8,checkedSkip:0},ci:{repo:'example/project',sha:'e'.repeat(40),run:100,jobs:[{name:'test',outcome:'success',logSha256:'f'.repeat(64)}]}};
test('imported evidence appears in actual Workroom UI without reload',{skip,timeout:60000},async()=>{
 if(unavailable)throw Error(String(unavailable));
 let s,browser;
 try{
   s=await W.labServer();
   browser=await pw.chromium.launch({executablePath:exe,args:['--no-sandbox','--disable-gpu']});
   const page=await browser.newPage();page.setDefaultTimeout(12000);
   await page.goto('http://127.0.0.1:'+s.port+'/');
   await page.fill('#pin',PIN);await page.click('#login-form button');
   await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
   await page.getByText('Chưa có snapshot hợp lệ; không suy ra PASS.').waitFor();
   // Wait for the authenticated SSE channel to be connected, as evidenced by
   // owner state loaded; wait for its first event using a ready response before import.
   const input=source||s.dir+'/evidence-fixture.json';
   if(!source)fs.writeFileSync(input,JSON.stringify(fixture));
   const snap=JSON.parse(fs.readFileSync(input,'utf8'));
   const t=Date.now();const r=importSnapshot(input,s.dir+'/data');
   assert.equal(r.status,'AVAILABLE');
   await page.locator('[data-evidence=available]').waitFor();
   const text=await page.locator('[data-evidence=available]').innerText();
   assert.ok(text.includes(snap.handoff.candidate));assert.ok(text.includes(String(snap.ci.run)));
   assert.ok(text.includes('authority NONE'));assert.ok(text.includes('không phải quyền thực thi'));
   if(snap.schema==='workroom.evidence.v2'){assert.ok(text.includes(String(snap.handoff.checkedFail)+' FAIL'));assert.ok(text.includes(snap.handoff.checkedScope));}else{assert.ok(text.includes('FAIL và PHẠM VI UNKNOWN'));}
   console.log(source?'WR4_REAL_BROWSER':'WR4_FIXTURE_BROWSER',snap.handoff.task,snap.ci.jobs.length,'event_ms',Date.now()-t);
   if(process.env.WR4_SCREENSHOT)await page.screenshot({path:process.env.WR4_SCREENSHOT,fullPage:true});
 } finally {if(browser)await browser.close();if(s)await s.kill();}
});

test('reviewed document is visible without CI snapshot and reload refuses stale invalid inputs',{skip,timeout:60000},async()=>{
 if(unavailable)throw Error(String(unavailable)); let s,browser;
 try{
  s=await W.labServer();const {createHash}=require('node:crypto'),path=require('node:path');const hash=x=>createHash('sha256').update(x).digest('hex');const sort=x=>Array.isArray(x)?x.map(sort):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;const canonical=x=>Buffer.from(JSON.stringify(sort(x))+'\n');
  const f={sha:'9b43cebc1b38a3364296d9841d1d6e2af6d9f131',ci_run:53109622335,ci_success:5,ci_jobs:5,browser_pass:7,browser_fail:0,node22_pass:601,node22_skip:16,node22_fail:0,scope:'staging only; native writer NOT_VERIFIED; production HOLD'};
  const w=canonical({note:'RAW WRITER <b>not rendered</b>',evidence:f}),v=canonical({artifact_sha256:hash(w),reason:'RAW REVIEWER',verdict:'ACCEPT'}),o=canonical({repo:'simple8x/openduet-dots',facts:f});
  const names=['workroom-reviewed-writer.json','workroom-reviewed-verdict.json','workroom-reviewed-facts.json'].map(n=>path.join(s.dir,'data',n));
  browser=await pw.chromium.launch({executablePath:exe,args:['--no-sandbox','--disable-gpu']});const page=await browser.newPage();page.setDefaultTimeout(12000);
  const openPanel=async()=>{await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');};
  await page.goto('http://127.0.0.1:'+s.port+'/');await page.fill('#pin',PIN);await page.click('#login-form button');await openPanel();
  await page.locator('[data-wr-reviewed-doc="missing"]').waitFor();assert.equal(await page.locator('[data-wr-reviewed-doc] pre').count(),0);
  [w,v,o].forEach((b,i)=>fs.writeFileSync(names[i],b,{mode:0o600}));await page.reload();await openPanel();const panel=page.locator('[data-wr-reviewed-doc="available"]');await panel.waitFor();
  const api=await s.req('GET','/api/workroom/evidence');assert.equal(api.json.status,'MISSING');const p=api.json.reviewedProposal;assert.equal(p.status,'REVIEWED_PROPOSAL');const txt=await panel.locator('pre').textContent();assert.equal(txt,p.artifact.text);assert.equal(hash(txt),p.artifact.sha256);assert.ok((await panel.innerText()).includes('authority NONE'));assert.doesNotMatch(await panel.innerText(),/RAW WRITER|RAW REVIEWER/);assert.equal(await panel.locator('b').count(),0);
  let release;const gate=new Promise(r=>{release=r;});const url='**/api/workroom/evidence';const hold=async route=>{await gate;await route.continue();};await page.route(url,hold);const requested=page.waitForRequest(r=>r.url().endsWith('/api/workroom/evidence'));
  try{await W.setupRoom(s,{title:'Reviewed doc refresh fixture'});await requested;await page.locator('[data-wr-reviewed-doc="unknown"]').waitFor();assert.equal(await page.locator('[data-wr-reviewed-doc] pre').count(),0);}finally{release();await page.unrouteAll({behavior:'wait'});}await panel.waitFor();assert.equal(await panel.locator('pre').textContent(),txt);
  await page.reload();await openPanel();await panel.waitFor();assert.equal(await panel.locator('pre').textContent(),txt);
  fs.writeFileSync(names[0],canonical({note:'changed data',evidence:f}));await page.reload();await openPanel();await page.locator('[data-wr-reviewed-doc="hold"]').waitFor();assert.equal(await page.locator('[data-wr-reviewed-doc] pre').count(),0);
  console.log('WR17_REVIEWED_DOC_BROWSER_PASS ci_missing=true reload_identical=true pending_unknown=true bad_inputs_hold=true');
  // Explicit opt-in. The exact reviewed writer wording is separate literal text.
  fs.writeFileSync(names[0],w,{mode:0o600});
  const {importReviewedPair}=await import('../scripts/workroom-reviewed-import.mjs');
  const r=importReviewedPair(...names,path.dirname(names[0]),{authoredText:true});
  await page.reload();await openPanel();const body=page.locator('[data-wr-authored-draft="available"]');await body.waitFor();
  const authoredText=await body.locator('pre').textContent();
  assert.equal(authoredText,'RAW WRITER <b>not rendered</b>');assert.equal(hash(authoredText),r.authoredDraftSha256);assert.equal(await body.locator('b').count(),0);
  assert.ok((await body.innerText()).includes(r.authoredDraftSha256));
  await page.reload();await openPanel();await body.waitFor();assert.equal(await body.locator('pre').textContent(),authoredText);
  console.log('WR19_AUTHORED_DRAFT_BODY_PASS exact_text=true literal_markup=true reload_identical=true');
 }finally{if(browser)await browser.close();if(s)await s.kill();}
});
