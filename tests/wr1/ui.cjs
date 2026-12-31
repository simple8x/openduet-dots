'use strict';
// Real Chromium, real owner login, real native UI. No injected events, no API
// assignment from the browser test; the actual button is the only start action.
const assert=require('node:assert/strict');
const {chromium}=require(process.argv[2]);
const [port,room,pin]=process.argv.slice(3);
async function main(){
 console.log('WR1_UI_STEP browser launch uid='+process.getuid());
 const browser=await chromium.launch({timeout:30000});
 try{
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,deviceScaleFactor:1});
  const errors=[]; page.on('pageerror',e=>{errors.push(e.message);console.error('WR1_UI_PAGE_ERROR',e.message)});
  let clicks=0,assignmentPosts=0,eventListReads=0;
  page.on('request',r=>{if(r.url().includes(`/rooms/${room}/sample`)&&r.method()==='POST')clicks++;if(r.url().includes(`/rooms/${room}/events`)){if(r.method()==='POST')assignmentPosts++;else eventListReads++;}});
  await page.goto(`http://127.0.0.1:${port}/`,{timeout:15000});
  console.log('WR1_UI_STEP login page');await page.fill('#pin',pin);await page.click('#login-form button');await page.waitForSelector('#app:not([hidden])');await page.waitForSelector('#login',{state:'hidden'});assert.equal(await page.inputValue('#pin'),'');assert.equal(await page.evaluate(()=>document.querySelector('#app').getBoundingClientRect().top),0);
  console.log('WR1_UI_STEP authenticated');await page.click('header nav button[data-tab="workroom"]');
  await page.waitForSelector(`.wr-room[data-room="${room}"]`);await page.click(`.wr-room[data-room="${room}"]`);
  console.log('WR1_UI_STEP room selected');
  const run=page.locator('[data-wr-sample="start"]');await run.waitFor();await page.waitForFunction(()=>!document.querySelector('[data-wr-sample="start"]')?.disabled);
  assert.equal(await page.locator('.wr-task-assigned').count(),0,'no task before the owner click');
  assert.equal(await page.locator('.wr-sample-requested').count(),0);
  console.log('WR1_UI_STEP ready button enabled');await page.screenshot({path:process.env.WR1_SCREENSHOTS+'/ready.png',fullPage:true});await page.locator('.wr-sample').screenshot({path:process.env.WR1_SCREENSHOTS+'/panel-ready.png'});
  await run.click();console.log('WR1_UI_STEP clicked');
  await page.waitForSelector('.wr-sample-requested');await page.waitForSelector('[data-wr-outcome="VERIFIED"]',{timeout:120000});
  assert.equal(await page.locator('.wr-sample-requested').count(),1);assert.equal(await page.locator('.wr-task-assigned').count(),1);
  assert.equal(await page.locator('.wr-stage.done').count(),4);
  assert.match(await page.locator('[data-wr-report]').textContent(),/10\/18 → 18\/18/);
  assert.match(await page.locator('[data-wr-report]').textContent(),/OBSERVED/);
  assert.equal(await run.isDisabled(),true);
  assert.equal(await page.evaluate(()=>document.querySelector('.wr-sample').getBoundingClientRect().right<=innerWidth+1),true,'mobile sample card overflows');
  await page.screenshot({path:process.env.WR1_SCREENSHOTS+'/verified.png',fullPage:true});await page.locator('.wr-sample').screenshot({path:process.env.WR1_SCREENSHOTS+'/panel-verified.png'});
  await page.reload();await page.waitForSelector('#app:not([hidden])');await page.waitForSelector('#login',{state:'hidden'});assert.equal(await page.inputValue('#pin'),'');assert.equal(await page.evaluate(()=>document.querySelector('#app').getBoundingClientRect().top),0);await page.click('header nav button[data-tab="workroom"]');
  await page.waitForSelector('[data-wr-outcome="VERIFIED"]');assert.equal(await page.locator('[data-wr-sample="start"]').isDisabled(),true);assert.equal(await page.locator('.wr-sample-requested').count(),1);
  assert.equal(clicks,1);assert.equal(assignmentPosts,0);assert.equal(eventListReads,0);assert.deepEqual(errors,[]);
  console.log('WR1_UI '+JSON.stringify({status:'PASS_WR1_NATIVE_UI',ownerClicks:clicks,browserAssignmentPosts:assignmentPosts,eventListReads,reloadReplayed:true,viewport:'390x844',stages:4,oracle:'18/18',outcome:'VERIFIED'}));
 }finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
