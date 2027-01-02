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

test('public role board observes real room reservation changes without pretending model execution',{skip:required?false:unavailable||'dedicated browser gate only',timeout:90000},async()=>{
 if(unavailable)throw Error(String(unavailable));
 const D=require('../testlib/wr0-db'),path=require('node:path'),crypto=require('node:crypto'),S=D.S;
 const tag='public-hive-board',room=S.roomIdFor('room-'+tag+'-000001');
 const tokens=Object.fromEntries(['plan','wri','rev'].map(p=>[p,'wrt_'+room+'_'+crypto.randomBytes(32).toString('hex')]));
 function seed(dir){
  const dst=path.join(dir,'data','workroom');fs.mkdirSync(path.join(dir,'data'),{recursive:true,mode:0o700});S.provision(dst);
  const st=new S.WorkroomStore(dst,{limits:D.LIMITS});try{const e=D.roomEv(tag);for(const m of e.payload.members)m.tokenSha256=S.sha256(tokens[m.principal]);st.room(room).propose(e,D.OWNER);}finally{st.close();}
 }
 let s,browser;
 try{
  s=await W.labServer({beforeSpawn:seed});const url='/api/workroom/rooms/'+room,kind='public-release-summary';
  browser=await pw.chromium.launch({executablePath:exe,args:['--no-sandbox','--disable-gpu']});
  const page=await browser.newPage({viewport:{width:390,height:844}});page.setDefaultTimeout(15000);
  await page.goto('http://127.0.0.1:'+s.port+'/');await page.fill('#pin',PIN);await page.click('#login-form button');
  await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
  await page.locator(`.wr-room[data-room="${room}"]`).click();
  const role=(name,status)=>page.locator(`[data-wr-role="${name}"][data-state="${status}"]`).waitFor();
  await role('planner','CHƯA YÊU CẦU');
  const reserve=(principal,cause)=>W.api(s,tokens[principal],'POST',url+'/public-starts',{cause,fence:0,nonce:crypto.randomBytes(16).toString('hex')});
  const ev=(principal,type,eventId,causalId,payload)=>W.api(s,tokens[principal],'POST',url+'/events',{type,eventId,taskId:null,sessionId:null,causalId,fence:0,pin:D.PIN,artifact:null,payload});
  const rq=await s.req('POST',url+'/public-plan',{eventId:'hive-public-request',facts:{jobsPassed:5,jobsTotal:5,testPassed:638,testSkipped:19,testFailed:0}});assert.equal(rq.status,201,rq.text);
  await role('planner','CHỜ LƯỢT');
  assert.equal((await reserve('plan','hive-public-request')).status,201);
  await role('planner','RESERVED · OUTCOME UNKNOWN');
  assert.equal((await W.roomEvents(s,room)).length,2,'reservation is not a committed timeline event');
  await role('writer','CHƯA ĐẾN LƯỢT');
  assert.equal((await ev('plan','public-plan.proposed','hive-public-plan','hive-public-request',{kind,sections:['scope','ci-jobs','test-counts'],style:'concise'})).status,201);
  await role('planner','ĐÃ GHI DÀN Ý');await role('writer','CHỜ LƯỢT');
  assert.equal((await reserve('wri','hive-public-plan')).status,201);
  await role('writer','RESERVED · OUTCOME UNKNOWN');
  const text='Public staging CI 5/5; 638 pass, 19 skip, 0 fail.',sha256=S.sha256(Buffer.from(text));
  assert.equal((await ev('wri','public-draft.submitted','hive-public-draft','hive-public-plan',{kind,text,sha256})).status,201);
  await role('reviewer','CHỜ LƯỢT');
  assert.equal((await reserve('rev','hive-public-draft')).status,201);
  await role('reviewer','RESERVED · OUTCOME UNKNOWN');
  await page.reload();await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
  await role('reviewer','RESERVED · OUTCOME UNKNOWN');
  assert.equal((await ev('rev','public-draft.reviewed','hive-public-review','hive-public-draft',{kind,sha256,verdict:'ACCEPT'})).status,201);
  await role('reviewer','ĐÃ GHI ACCEPT');
  assert.equal(await page.getByText('Model: chưa xác minh',{exact:true}).count(),3);
  await page.route('**/api/workroom/rooms',route=>route.abort());
  assert.equal((await s.req('POST',url+'/stop',{eventId:'hive-public-stop',reason:'test stop'})).status,201);
  await role('reviewer','UNKNOWN');
  await page.unrouteAll({behavior:'wait'});
  await page.reload();await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
  await role('planner','STOP');await role('reviewer','STOP');
  console.log('WR_HIVE_ROLE_BOARD_PASS native_reservations=3 reload=true owner_loss_unknown=true stop=true');
 }finally{if(browser)await browser.close();if(s)await s.kill();}
});
