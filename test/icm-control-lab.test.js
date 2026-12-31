'use strict';
// Existing OpenDuet HTTP controller in explicit no-effect development lab. Never a provider, broker or live task.
process.env.OPENDUET_BROKER_INSECURE_DEV='0';
process.env.OPENDUET_SANDBOX='off';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {boot,until,OPT}=require('../testlib/e2e');
const {createFixture,seedBasic}=require('../testlib/icm-fixture');
let DB;try{if(process.platform==='linux')DB=require('node:sqlite').DatabaseSync}catch{}
if(process.env.OD_REQUIRE_ICM_SQLITE==='1'&&!DB)throw new Error('Required ICM HTTP control lab unavailable');
const skip=DB?false:'platform_hold: node:sqlite unavailable';
test('Actual OpenDuet control lab: STOP persists while ICM DB locked; late import UNKNOWN; non-ICM effects denied',{...OPT,skip},async t=>{
 const fx=createFixture();t.after(()=>fx.clean());seedBasic(fx);const p=fx.commit();
 const first=await boot({env:{OPENDUET_BROKER_INSECURE_DEV:'0'}});await first.kill();
 const env={...fx.env(p),OPENDUET_ENV:'development',OPENDUET_ICM_STORAGE:'sqlite-lab',OPENDUET_ICM_CONTROL_LAB:'1',OPENDUET_ICM_MAX_DB_BYTES:'67108864',OPENDUET_ICM_BUSY_MS:'2000',OPENDUET_ICM_MAX_RPC_BYTES:'65536',OPENDUET_ICM_RPC_DEADLINE_MS:'5000',OPENDUET_BROKER_INSECURE_DEV:'0'};
 require('../scripts/icm-provision').main([path.join(first.dir,'data')],env);
 const s=await boot({dir:first.dir,env});t.after(()=>s.kill());
 assert.equal((await s.req('GET','/api/icm/status')).json.storage.mode,'sqlite-lab');
 for(const [method,url,body] of [['POST','/api/chat',{text:'/work x'}],['POST','/api/repos',{name:'x'}],['POST','/api/aios-control/start',{}],['POST','/api/resume_all',{}],['GET','/api/connections/nope/models']]){
   const r=await s.req(method,url,body);assert.equal(r.status,409,r.text);assert.equal(r.json.code,'icm_control_lab_isolated');
 }
 const lock=new DB(path.join(s.dir,'data','icm','icm.db'));lock.exec('BEGIN IMMEDIATE');let held=true;t.after(()=>{if(held)lock.exec('ROLLBACK');lock.close()});
 let importDone=false;const req=s.req('POST','/api/icm/import',{}).then(r=>{importDone=true;return r});
 await until(async()=>Boolean((await s.state()).icm.storageBusy),'actual controller saw pending ICM call',3000);
 assert.equal(importDone,false);
 const stop=await s.req('POST','/api/stop_all',{});
 assert.equal(stop.status,200,stop.text);assert.equal(held,true);
 const state=JSON.parse(fs.readFileSync(path.join(s.dir,'data','state.json'),'utf8'));assert.equal(state.stopGen,1);assert.equal(state.paused,true);assert.deepEqual(state.tasks,[]);
 assert.equal(lock.prepare('SELECT count(*) AS n FROM entry').get().n,0);
 const late=await req;assert.equal(late.status,503,late.text);assert.equal(late.json.code,'outcome_unknown');
 lock.exec('ROLLBACK');held=false;
 await until(()=>{try{return lock.prepare("SELECT count(*) AS n FROM entry WHERE kind='import'").get().n===1}catch(e){if((Number(e.errcode)&0xff)===5)return false;throw e}},'previously admitted context transaction may commit',5000);
 const view=await s.state();assert.equal(view.icm.workerState,'HOLD');assert.equal(view.paused,true);assert.deepEqual(view.tasks,[]);
 const again=await s.req('POST','/api/icm/import',{});assert.equal(again.status,409);assert.equal(again.json.code,'paused');
});
test('Actual OpenDuet ICM lab: worker measures registered repo remote, projects sealed context, export and mismatched repo refused',{...OPT,skip},async t=>{
 const fx=createFixture();t.after(()=>fx.clean());seedBasic(fx);const p=fx.commit();
 const first=await boot({env:{OPENDUET_BROKER_INSECURE_DEV:'0'}});
 const {makeRepo,git}=require('../testlib/e2e');const cwd=makeRepo();git(cwd,'remote','add','origin','git@github.com:example/app.git');
 const repo=await first.repo({cwd});const wrong=await first.repo({cwd:makeRepo(),name:'wrong'});
 await first.kill();
 const env={...fx.env(p),OPENDUET_ENV:'development',OPENDUET_ICM_STORAGE:'sqlite-lab',OPENDUET_ICM_CONTROL_LAB:'1',OPENDUET_ICM_MAX_DB_BYTES:'67108864',OPENDUET_ICM_BUSY_MS:'2000',OPENDUET_ICM_MAX_RPC_BYTES:'65536',OPENDUET_ICM_RPC_DEADLINE_MS:'5000',OPENDUET_BROKER_INSECURE_DEV:'0',OPENDUET_ICM_REPO_MAP:repo.id+'=app'};
 require('../scripts/icm-provision').main([path.join(first.dir,'data')],env);
 const s=await boot({dir:first.dir,env});t.after(()=>s.kill());
 const imp=await s.req('POST','/api/icm/import',{});assert.equal(imp.status,200,imp.text);assert.equal(imp.json.governance,'SEALED');
 const ctx=await s.req('GET','/api/icm/context?repo='+repo.id+'&task=task-calc&role=writer');
 const protectedGit=Boolean(require('../sandbox').GIT_BIN);
 if(process.env.OD_REQUIRE_ICM_PINNED_GIT==='1')assert.ok(protectedGit,'CI must have a root-owned protected Git binary');
 if(protectedGit){assert.equal(ctx.status,200,ctx.text);assert.equal(ctx.json.authority,'NONE');assert.equal(ctx.json.role,'writer')}
 else {t.diagnostic('Protected Git absent: proving fail-closed remote identity; positive gate NOT_RUN on this host');assert.equal(ctx.status,403,ctx.text);assert.equal(ctx.json.code,'repo_identity_mismatch')}
 const deny=await s.req('GET','/api/icm/context?repo='+wrong.id+'&task=task-calc&role=writer');assert.equal(deny.status,403);assert.equal(deny.json.code,'repo_not_opted_in');
 const ex=await s.req('POST','/api/icm/export',{});assert.equal(ex.status,200,ex.text);assert.equal(ex.json.pushed,false);assert.deepEqual((await s.state()).tasks,[]);
});
test('ICM control lab refuses boot when effect broker or AIOS control is configured; no binding or provider',{...OPT,skip},async t=>{
 const fx=createFixture();t.after(()=>fx.clean());seedBasic(fx);const p=fx.commit();const first=await boot({env:{OPENDUET_BROKER_INSECURE_DEV:'0'}});await first.kill();
 const env={...fx.env(p),OPENDUET_ENV:'development',OPENDUET_ICM_STORAGE:'sqlite-lab',OPENDUET_ICM_CONTROL_LAB:'1',OPENDUET_ICM_MAX_DB_BYTES:'67108864',OPENDUET_ICM_BUSY_MS:'2000',OPENDUET_ICM_MAX_RPC_BYTES:'65536',OPENDUET_ICM_RPC_DEADLINE_MS:'5000',OPENDUET_BROKER_INSECURE_DEV:'0'};
 require('../scripts/icm-provision').main([path.join(first.dir,'data')],env);
 for(const extra of [{OPENDUET_BROKER_INSECURE_DEV:'1'},{OPENDUET_AIOS_CONTROL_PIN_FILE:'/nonexistent/fixture'},{OPENDUET_CI_WATCH_SEC:'1'}]){
  const b=await boot({dir:first.dir,env:{...env,...extra},expectExit:true});
  assert.notEqual(b.exitCode,0);assert.match(b.log,/ICM control lab isolated/);
 }
});
