'use strict';
process.env.OPENDUET_SANDBOX='off';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {PIN}=require('../testlib/e2e'),W=require('../testlib/workroom');
let pw;try{pw=require('playwright');}catch{}
const exe=process.env.OD_CHROMIUM_PATH||pw?.chromium.executablePath();
const required=process.env.OD_REQUIRE_BROWSER==='1';
const unavailable=W.LAB_SKIP||(!pw||!exe||!fs.existsSync(exe)?'browser unavailable':false);
test('room chat presents real role messages, owner notes, and isolates room state',{skip:required?false:unavailable||'dedicated browser gate only',timeout:90000},async()=>{
 if(unavailable)throw Error(String(unavailable));
 let s,browser;
 try {
  s=await W.labServer();
  const A=await W.setupRoom(s,{title:'AIOS staging'}),B=await W.setupRoom(s,{title:'Another room'});
  browser=await pw.chromium.launch({executablePath:exe,args:['--no-sandbox','--disable-gpu']});
  const page=await browser.newPage();page.setDefaultTimeout(15000);
  await page.goto('http://127.0.0.1:'+s.port+'/');
  await page.fill('#pin',PIN);await page.click('#login-form button');
  await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
  await page.locator(`.wr-room[data-room="${A.room}"]`).click();
  await page.waitForFunction(id=>document.querySelector('.wr-timeline')?.dataset.room===id&&document.querySelectorAll('.wr-ev').length===1,A.room);
  assert.ok((await page.locator('.wr-chat-panel').innerText()).includes('Phòng chat công việc'));
  const before=(await W.roomEvents(s,A.room)).length;
  const note=await W.api(s,A.tokens.wri,'POST',`/api/workroom/rooms/${A.room}/notes`,{text:'Writer progress receipt'});
  assert.equal(note.status,202);
  await page.getByText('Writer progress receipt',{exact:true}).waitFor();
  const writer=page.locator('.wr-note').filter({hasText:'Writer progress receipt'});
  assert.ok((await writer.innerText()).includes('wri'));assert.ok((await writer.innerText()).includes('writer'));
  await page.fill('#wr-note-input','Owner review note');
  await page.getByRole('button',{name:'Gửi ghi chú'}).click();
  await page.locator('.wr-note p').filter({hasText:'Owner review note'}).waitFor();
  await page.waitForFunction(()=>document.querySelector('#wr-note-input')?.value==='');
  assert.equal((await W.roomEvents(s,A.room)).length,before,'chat notes do not mutate the task log');
  assert.equal(await page.locator('.wr-ev').count(),1);
  // Clicking the already selected room must not discard live notes.
  await page.locator(`.wr-room[data-room="${A.room}"]`).click();
  assert.equal(await page.locator('.wr-note p').filter({hasText:'Owner review note'}).count(),1,'reselecting active room preserves live owner note');
  assert.equal(await page.locator('.wr-note p').filter({hasText:'Writer progress receipt'}).count(),1,'reselecting active room preserves live writer note');
  await W.api(s,B.tokens.wri,'POST',`/api/workroom/rooms/${B.room}/notes`,{text:'Only another room'});
  assert.ok(!(await page.locator('.wr-chat-panel').innerText()).includes('Only another room'));
  if(process.env.WR5_SCREENSHOT)await page.screenshot({path:process.env.WR5_SCREENSHOT,fullPage:true});
  await page.locator(`.wr-room[data-room="${B.room}"]`).click();
  await page.waitForFunction(id=>document.querySelector('.wr-timeline')?.dataset.room===id&&document.querySelectorAll('.wr-ev').length===1,B.room);
  const text=await page.locator('.wr-chat-panel').innerText();
  assert.ok(!text.includes('Owner review note'));assert.ok(!text.includes('Writer progress receipt'));
  console.log('WR5_CHAT_PASS rooms=2 actual_role_notes=2 task_log_unchanged=true');
 }finally{if(browser)await browser.close();if(s)await s.kill();}
});

test('public document room timeline shows separate role messages and literal reviewed text',{skip:required?false:unavailable||'dedicated browser gate only',timeout:90000},async()=>{
 if(unavailable)throw Error(String(unavailable));
 let s,browser;
 try{
  s=await W.labServer();const A=await W.setupRoom(s,{title:'Public document'});
  const url='/api/workroom/rooms/'+A.room,kind='public-release-summary';
  const event=(type,eventId,causalId,payload)=>({type,eventId,causalId,taskId:null,sessionId:null,fence:0,pin:A.pin,artifact:null,payload});
  const text='Staging only: CI 5/5. <b id="wr22-literal">not markup</b>';
  const digest=require('node:crypto').createHash('sha256').update(text,'utf8').digest('hex');
  const rq=await s.req('POST',url+'/public-plan',{eventId:'public-request-01',facts:{jobsPassed:5,jobsTotal:5,testPassed:617,testSkipped:18,testFailed:0}});assert.equal(rq.status,201,rq.text);
  const p=await W.api(s,A.tokens.plan,'POST',url+'/events',event('public-plan.proposed','public-proposal-01','public-request-01',{kind,sections:['scope','ci-jobs','test-counts'],style:'concise'}));assert.equal(p.status,201,p.text);
  const w=await W.api(s,A.tokens.wri,'POST',url+'/events',event('public-draft.submitted','public-draft-001','public-proposal-01',{kind,text,sha256:digest}));assert.equal(w.status,201,w.text);
  const v=await W.api(s,A.tokens.rev,'POST',url+'/events',event('public-draft.reviewed','public-review-01','public-draft-001',{kind,sha256:digest,verdict:'ACCEPT'}));assert.equal(v.status,201,v.text);
  browser=await pw.chromium.launch({executablePath:exe,args:['--no-sandbox','--disable-gpu']});
  const page=await browser.newPage();page.setDefaultTimeout(15000);
  await page.goto('http://127.0.0.1:'+s.port+'/');
  await page.fill('#pin',PIN);await page.click('#login-form button');await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
  const card=()=>page.locator('.wr-room[data-room="'+A.room+'"]');
  await card().click();await page.waitForFunction(id=>document.querySelector('.wr-timeline')?.dataset.room===id&&document.querySelectorAll('.wr-ev').length===5,A.room);
  const timeline=page.locator('.wr-timeline');assert.ok((await timeline.innerText()).includes(text));assert.equal(await page.locator('#wr22-literal').count(),0);
  assert.ok((await timeline.innerText()).includes('Reviewer ghi nhận ACCEPT'));
  const baseline=await timeline.innerText();await page.reload();await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');await card().click();
  await page.waitForFunction(id=>document.querySelector('.wr-timeline')?.dataset.room===id&&document.querySelectorAll('.wr-ev').length===5,A.room);
  assert.equal(await page.locator('.wr-timeline').innerText(),baseline);
  console.log('WR22_PUBLIC_DOCUMENT_BROWSER_PASS roles=3 literal=true reload=true authority=NONE');
 }finally{if(browser)await browser.close();if(s)await s.kill();}
});
