'use strict';
process.env.OPENDUET_SANDBOX='off';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {PIN}=require('../testlib/e2e'),W=require('../testlib/workroom');
let pw;try{pw=require('playwright');}catch{}
const exe=process.env.OD_CHROMIUM_PATH||pw?.chromium.executablePath();
const required=process.env.OD_REQUIRE_BROWSER==='1';
const unavailable=W.LAB_SKIP||(!pw||!exe||!fs.existsSync(exe)?'browser unavailable':false);

test('room overview reports committed activity across rooms, not live chat',{skip:required?false:unavailable||'dedicated browser gate only',timeout:90000},async()=>{
 if(unavailable)throw Error(String(unavailable));
 let s,browser;
 try{
  s=await W.labServer();
  const A=await W.setupRoom(s,{title:'Room A'}),B=await W.setupRoom(s,{title:'Room B'});
  browser=await pw.chromium.launch({executablePath:exe,args:['--no-sandbox','--disable-gpu']});
  const page=await browser.newPage();page.setDefaultTimeout(6000);
  await page.goto('http://127.0.0.1:'+s.port+'/');
  await page.fill('#pin',PIN);await page.click('#login-form button');
  await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
  const card=(id)=>page.locator(`.wr-room[data-room="${id}"]`);
  const state=(id)=>card(id).locator('.wr-room-meta');
  await card(A.room).click();
  await page.waitForFunction(id=>document.querySelector('.wr-timeline')?.dataset.room===id&&document.querySelectorAll('.wr-ev').length===1,A.room);
  assert.match(await state(A.room).innerText(),/1 sự kiện · 0\/0 việc chưa kết luận/);
  assert.match(await state(B.room).innerText(),/1 sự kiện · 0\/0 việc chưa kết luận/);

  const r=await W.api(s,B.tokens.plan,'POST',`/api/workroom/rooms/${B.room}/events`,W.assignProposal(B.pin,'wr8-b'));
  assert.equal(r.status,201);
  await state(B.room).getByText('2 sự kiện · 1/1 việc chưa kết luận',{exact:true}).waitFor();
  assert.match(await state(A.room).innerText(),/1 sự kiện · 0\/0 việc chưa kết luận/);
  assert.equal(await page.locator('.wr-ev').count(),1,'different room activity stays out of selected timeline');
  assert.ok(!(await card(B.room).innerText()).includes(W.CONTRACT.title),'room card shows counts, not task content');

  await card(B.room).focus();
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset.room),B.room,"focus before live note");
  assert.equal((await W.api(s,A.tokens.wri,'POST',`/api/workroom/rooms/${A.room}/notes`,{text:'ephemeral note only'})).status,202);
  await page.getByText('ephemeral note only',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset.room),B.room,"keyboard focus must survive incoming note");
  assert.equal(await page.locator(".wr-timeline").getAttribute("data-room"),A.room,"focus is not room selection");
  assert.match(await state(A.room).innerText(),/1 sự kiện · 0\/0 việc chưa kết luận/);
  assert.ok(!(await card(A.room).innerText()).includes('ephemeral note only'));

  const stop=await W.api(s,null,'POST',`/api/workroom/rooms/${B.room}/stop`,{eventId:W.eid('stop'),reason:'WR8 fixture stop'});
  assert.equal(stop.status,201);
  await card(B.room).getByText('STOP',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset.room),B.room,"keyboard focus must survive committed room update");
  assert.match(await state(B.room).innerText(),/3 sự kiện · 1\/1 việc chưa kết luận/);
  await page.reload();await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
  await card(B.room).getByText('STOP',{exact:true}).waitFor();
  assert.match(await state(B.room).innerText(),/3 sự kiện · 1\/1 việc chưa kết luận/);
  console.log('WR8_OVERVIEW_PASS rooms=2 committed_updates=2 notes_excluded=true reload=true');
 }finally{if(browser)await browser.close();if(s)await s.kill();}
});

test('owner sees possible overlapping planned files across rooms, not locks or live execution',{skip:required?false:unavailable||'dedicated browser gate only',timeout:90000},async()=>{
 if(unavailable)throw Error(String(unavailable));
 let s,browser;
 try{
  s=await W.labServer();
  const A=await W.setupRoom(s,{title:'Goal A'}),B=await W.setupRoom(s,{title:'Goal B',repo:A.repo}),C=await W.setupRoom(s,{title:'Other repo'});
  browser=await pw.chromium.launch({executablePath:exe,args:['--no-sandbox','--disable-gpu']});
  const page=await browser.newPage();page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:'+s.port+'/');await page.fill('#pin',PIN);await page.click('#login-form button');await page.waitForSelector('#app:not([hidden])');await page.click('#nav-workroom');
  const panel=page.locator('[data-wr-ownership="ready"]'),overlap=page.locator('[data-wr-overlap]');
  await panel.waitFor();assert.equal(await overlap.count(),0);
  await page.locator(`.wr-room[data-room="${A.room}"]`).click();await page.waitForFunction(id=>document.querySelector(".wr-timeline")?.dataset.room===id&&document.querySelectorAll(".wr-ev").length===1,A.room);
  const a=W.assignProposal(A.pin,'owner-a'), b=W.assignProposal(B.pin,'owner-b'), c=W.assignProposal(C.pin,'owner-c');
  assert.equal((await W.api(s,A.tokens.plan,'POST',`/api/workroom/rooms/${A.room}/events`,a)).status,201);
  assert.equal((await W.api(s,C.tokens.plan,'POST',`/api/workroom/rooms/${C.room}/events`,c)).status,201);
  await panel.locator('[data-wr-owned-task="owner-a"]').waitFor();await panel.locator('[data-wr-owned-task="owner-c"]').waitFor();assert.equal(await overlap.count(),0,'different repository does not collide');
  // A stalled, unrelated evidence GET must not delay the committed owner list.
  let releaseEvidence, heldEvidence=0;
  const gate=new Promise(resolve=>{releaseEvidence=resolve;});
  const evidenceURL='**/api/workroom/evidence';
  const holdEvidence=async route=>{heldEvidence++;await gate;await route.continue();};
  await page.route(evidenceURL,holdEvidence);
  const intercepted=page.waitForRequest(r=>r.url().endsWith('/api/workroom/evidence'),{timeout:5000});
  try {
    assert.equal((await W.api(s,B.tokens.plan,'POST',`/api/workroom/rooms/${B.room}/events`,b)).status,201);
    await intercepted;await overlap.waitFor({timeout:5000});assert.ok(heldEvidence>0,'evidence is still held while overlap renders');
    console.log('WR14_INDEPENDENT_ROOMS_PASS evidence_pending=true');
  } finally {releaseEvidence();await page.unrouteAll({behavior:'wait'});}
  let msg=await overlap.innerText();assert.match(msg,/owner-a/);assert.match(msg,/owner-b/);assert.doesNotMatch(msg,/owner-c/);assert.match(await panel.locator('[data-wr-owned-task="owner-a"]').innerText(),/Goal A.*writer wri.*assigned/);
  assert.equal((await W.api(s,B.tokens.plan,'POST',`/api/workroom/rooms/${B.room}/events`,b)).status,200);assert.equal(await overlap.count(),1);
  const list=await W.api(s,null,'GET','/api/workroom/rooms');assert.equal(list.status,200);assert.equal(list.json.rooms.find(r=>r.room===A.room).tasks[0].plannedFile,W.CONTRACT.file);
  const participant=await W.api(s,A.tokens.wri,'GET',`/api/workroom/rooms/${A.room}`);assert.equal(participant.status,200);assert.equal(participant.json.room.tasks[0].plannedFile,undefined);
  assert.equal((await W.api(s,A.tokens.wri,'POST',`/api/workroom/rooms/${A.room}/notes`,{text:'note not an assignment'})).status,202);await page.getByText('note not an assignment',{exact:true}).waitFor();assert.equal(await overlap.innerText(),msg);
  assert.equal((await W.api(s,null,'POST',`/api/workroom/rooms/${B.room}/stop`,{eventId:W.eid('stop'),reason:'WR13 fixture stop'})).status,201);
  await page.locator(`.wr-room[data-room="${B.room}"]`).getByText('STOP',{exact:true}).waitFor();await panel.getByText('Chưa thấy file giao trùng trong các việc chưa kết luận.',{exact:true}).waitFor();assert.equal(await overlap.count(),0);
  // A real owner-list fetch failure must not claim that there is no overlap.
  await page.route('**/api/workroom/rooms',route=>route.abort());
  const failedOwner=page.waitForEvent('requestfailed',r=>r.url().endsWith('/api/workroom/rooms'));
  assert.equal((await W.api(s,null,'POST',`/api/workroom/rooms/${C.room}/stop`,{eventId:W.eid('stop'),reason:'WR13 fetch failure'})).status,201);
  await Promise.all([failedOwner,page.locator('[data-wr-ownership="unknown"]').waitFor()]);
  const cCard=page.locator(`.wr-room[data-room="${C.room}"]`);
  assert.equal(await cCard.locator('.wr-room-state').getAttribute('data-state'),'UNKNOWN');
  assert.equal(await cCard.locator('.wr-room-meta').innerText(),'Số liệu UNKNOWN');
  assert.equal(await cCard.isEnabled(),true,'cached room navigation remains available');
  assert.equal(await page.locator('.wr-room-state[data-state="UNKNOWN"]').count(),await page.locator('.wr-room').count());
  await page.unrouteAll({behavior:'wait'});
  const D=await W.setupRoom(s,{title:'Recovery room'});
  await page.locator(`.wr-room[data-room="${D.room}"]`).waitFor();
  await cCard.locator('.wr-room-state[data-state="STOP"]').waitFor();
  assert.match(await cCard.locator('.wr-room-meta').innerText(),/3 sự kiện · 1\/1 việc chưa kết luận/);
  const offline=await browser.newPage();offline.setDefaultTimeout(10000);
  await offline.route('**/api/events', route=>route.abort());
  const ownerResponse=offline.waitForResponse(r=>r.url().endsWith('/api/workroom/rooms')&&r.request().method()==='GET'&&r.status()===200);const globalRequest=offline.waitForRequest(r=>r.url().endsWith('/api/events'));
  await offline.goto('http://127.0.0.1:'+s.port+'/');await offline.fill('#pin',PIN);await offline.click('#login-form button');await offline.waitForSelector('#app:not([hidden])');await offline.click('#nav-workroom');
  await Promise.all([ownerResponse,globalRequest]);
  await offline.locator('[data-wr-ownership="unknown"]').waitFor();assert.equal(await offline.locator('[data-wr-ownership="ready"]').count(),0,'owner GET cannot mark availability while global SSE is disconnected');
  await offline.close();
  // Stop only the disposable fixture server after the cards are loaded.
  // Chromium's offline emulation can leave an existing SSE socket open.
  await s.kill();s=null;
  await page.locator('[data-wr-ownership="unknown"]').waitFor();
  assert.equal(await page.locator('.wr-room').count(),4);
  assert.equal(await page.locator('.wr-room-state[data-state="UNKNOWN"]').count(),4);
  assert.ok((await page.locator('.wr-room-meta').allInnerTexts()).every(t=>t==='Số liệu UNKNOWN'));
  console.log('WR15_UNKNOWN_CARDS_PASS fetch_failure=true disconnected=true recovery=true navigation_preserved=true');
  console.log('WR13_OWNERSHIP_PASS same_repo_overlap=true distinct_repo_isolated=true duplicate_not_counted=true participant_unchanged=true stop_clears=true failed_fetch_unknown=true disconnected_unknown=true');
 }finally{if(browser)await browser.close();if(s)await s.kill();}
});
