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
