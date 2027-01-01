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
