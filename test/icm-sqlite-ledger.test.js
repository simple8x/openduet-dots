'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {spawnSync,spawn}=require('node:child_process');
const {SqliteLedger,provision}=require('../core/icm-sqlite-ledger');
let sqliteAvailable=false;try{sqliteAvailable=process.platform==='linux'&&Boolean(require('node:sqlite').DatabaseSync)}catch{}
if(process.env.OD_REQUIRE_ICM_SQLITE==='1'&&!sqliteAvailable)throw new Error('Required ICM SQLite qualification unavailable');
const lab=(name,fn)=>test(name,{skip:sqliteAvailable?false:'platform_hold: SQLite offline lab unavailable'},fn);
const limits={maxDbBytes:64*1024*1024,busyMs:1000}; // fixture only
const pin={tenant:'t',project:'p'},context='a'.repeat(64),snapshot={commit:'c'.repeat(40)};
const entry={digest:'d'.repeat(64),body:{a:1}};
const inp={pin,generation:1,context,snapshot,handoffs:[entry],receipt:{snapshot,result:'sealed'}};
function dir(t){const d=fs.mkdtempSync(path.join(os.tmpdir(),'icm-sqlite-lab-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d}
function setup(t,o){const d=dir(t);provision(d,limits); const l=new SqliteLedger(d,limits,o);t.after(()=>l.close());return{d,l}}
const code=(f,c)=>assert.throws(f,e=>e.code===c);
test('ICM legacy Node runtime refuses SQLite provision, no fallback', {skip:sqliteAvailable?'qualified runtime available':false}, t=>{const d=dir(t);code(()=>provision(d,limits),'platform_hold');assert.deepEqual(fs.readdirSync(d),[])});
const rec={pin,generation:1,context,snapshot,task:'task-x',expectSeq:0,handoff:'d'.repeat(64),decision:'accept',owner:'owner:o',taskSha256:'b'.repeat(64),at:'2026-12-31T00:00:00Z'};
lab('ICM lab explicit provision, old state refusal, loaded SQLite PRAGMAs',t=>{
 const d=dir(t);code(()=>new SqliteLedger(d,limits),'not_provisioned');fs.mkdirSync(path.join(d,'records'));code(()=>provision(d,limits),'incompatible_state');fs.rmdirSync(path.join(d,'records'));provision(d,limits);const l=new SqliteLedger(d,limits);t.after(()=>l.close());assert.equal(l.info.journal,'delete');assert.equal(l.info.sync,3);assert.equal(l.info.busy,1000);t.diagnostic(JSON.stringify(l.info));code(()=>provision(d,limits),'incompatible_state');
});
lab('ICM import atomic: generation, handoff and receipt all commit or none after conflict',t=>{
 const {l}=setup(t);assert.deepEqual(l.importAtomic(inp),{replay:false,newHandoffs:1});assert.deepEqual(l.importAtomic(inp),{replay:true,newHandoffs:0});
 code(()=>l.importAtomic({...inp,generation:2,context:'b'.repeat(64),receipt:{...inp.receipt,result:'different'}}),'import_replay_mismatch');
 assert.deepEqual(l.head(pin),{generation:1,context});assert.equal(l.all('generation').length,1);assert.equal(l.all('import').length,1);
 code(()=>l.importAtomic({...inp,generation:2,context:'b'.repeat(64),handoffs:[{...entry,body:{a:2}}]}),'digest_collision');
 assert.equal(l.head(pin).generation,1);
});
lab('ICM import EIO before COMMIT: independent connection saw no uncommitted watermark; failed instance latched and reopen clean',t=>{
 let d, observed;const a=setup(t,{fault:phase=>{if(phase==='before_commit'){
  // raw independent observer reads only the old committed state (DELETE journaling);
  const {DatabaseSync}=require('node:sqlite');const q=new DatabaseSync(path.join(d,'icm.db'),{readOnly:true});try{observed=q.prepare('SELECT count(*) AS n FROM entry').get().n}finally{q.close()}
  throw Object.assign(new Error('EIO'),{code:'EIO'})
 }}});d=a.d;code(()=>a.l.importAtomic(inp),'outcome_unknown');assert.equal(observed,0);code(()=>a.l.head(pin),'outcome_unknown');a.l.close();
 const b=new SqliteLedger(d,limits);t.after(()=>b.close());assert.equal(b.head(pin),null);assert.deepEqual(b.all('handoff'),[]);assert.deepEqual(b.all('import'),[]);
});
lab('ICM ambiguous ACK after durable COMMIT: latch; reopen exact durable import receipts only',t=>{
 const {d,l}=setup(t,{fault:phase=>{if(phase==='after_commit')throw new Error('lost response')}});code(()=>l.importAtomic(inp),'outcome_unknown');code(()=>l.importAtomic(inp),'outcome_unknown');l.close();
 const b=new SqliteLedger(d,limits);t.after(()=>b.close());assert.deepEqual(b.head(pin),{generation:1,context});assert.deepEqual(b.importAtomic(inp),{replay:true,newHandoffs:0});
});
lab('ICM decision/binding/roundtable CAS fenced by current generation; export is exact read snapshot',t=>{
 const {l}=setup(t);l.importAtomic(inp);assert.equal(l.append(rec).idempotent,false);assert.equal(l.append(rec).idempotent,true);code(()=>l.append({...rec,decision:'reject'}),'cas_conflict');
 const bind={pin,generation:1,context,snapshot,odTask:'task_X',repoId:'repo_X',icmRepo:'app',icmTask:'task-x',taskSha256:rec.taskSha256};
 assert.equal(l.bind(bind).idempotent,false);assert.equal(l.bind(bind).idempotent,true);assert.equal(l.roundtable({pin,generation:1,context,key:'k',result:{x:1}}).stored,'NEW');assert.equal(l.roundtable({pin,generation:1,context,key:'k',result:{x:1}}).stored,'EXISTING');assert.equal(l.exportRecords(pin).length,1);
 l.recordGeneration({...inp,generation:2,context:'e'.repeat(64)});code(()=>l.append({...rec,expectSeq:1}),'generation_superseded');code(()=>l.bind({...bind,odTask:'task_Y'}),'generation_superseded');code(()=>l.roundtable({pin,generation:1,context,key:'k2',result:{x:2}}),'generation_superseded');
});
lab('ICM real SIGKILL in write transaction and immediately after COMMIT: reopen sees all or none',t=>{
 for(const phase of ['before_commit','after_commit']){
  const d=dir(t);provision(d,limits);
  const script=`const {SqliteLedger}=require(${JSON.stringify(require.resolve('../core/icm-sqlite-ledger'))});const l=new SqliteLedger(process.argv[1],${JSON.stringify(limits)},{fault:p=>{if(p===process.argv[2])process.kill(process.pid,'SIGKILL')}});l.importAtomic(${JSON.stringify(inp)});`;
  const r=spawnSync(process.execPath,['-e',script,d,phase],{timeout:10000});assert.equal(r.signal,'SIGKILL');const l=new SqliteLedger(d,limits);t.after(()=>l.close());const n=phase==='after_commit'?1:0;for(const kind of ['generation','handoff','import'])assert.equal(l.all(kind).length,n);
 }
});
lab('ICM real two-process owner decision race: exactly one winner, no mixed chain',async t=>{
 const {d,l}=setup(t);l.importAtomic(inp);l.close();
 const script=`const {SqliteLedger}=require(${JSON.stringify(require.resolve('../core/icm-sqlite-ledger'))});const l=new SqliteLedger(process.argv[1],${JSON.stringify(limits)});try{console.log(l.append({...JSON.parse(process.argv[2]),decision:process.argv[3]}).idempotent?'same':'won')}catch(e){console.log(e.code)}finally{l.close()}`;
 const run=decision=>new Promise((resolve,reject)=>{const p=spawn(process.execPath,['-e',script,d,JSON.stringify(rec),decision]);let out='';p.stdout.on('data',x=>out+=x);p.on('error',reject);p.on('close',c=>resolve([c,out.trim()]))});
 const r=await Promise.all([run('accept'),run('reject')]);assert.deepEqual(r.map(x=>x[1]).sort(),['cas_conflict','won']);const b=new SqliteLedger(d,limits);t.after(()=>b.close());assert.equal(b.records(rec.task,pin).length,1);
});
lab('ICM actual service sqlite-lab: explicit provision, role projection, signed owner record, binding, roundtable and export',t=>{
 const {IcmService,configFromEnv}=require('../core/icm-service'),icm=require('../core/icm');
 const {createFixture,seedBasic,remoteOf}=require('../testlib/icm-fixture');
 const fx=createFixture();t.after(()=>fx.clean());seedBasic(fx);
 const data=path.join(fx.root,'data');fs.mkdirSync(data,{mode:0o700});
 const env={OPENDUET_ICM_STORAGE:'sqlite-lab',OPENDUET_ICM_MAX_DB_BYTES:String(limits.maxDbBytes),OPENDUET_ICM_BUSY_MS:String(limits.busyMs)};
 const d=h=>icm.digestOf(icm.unsigned(h));
 const plan=fx.handoff('agent:gpt',{step:'plan',task:'task-calc'});
 const candidate={commit:'c'.repeat(40),tree:'d'.repeat(40)};
 const cand=fx.handoff('agent:claude',{step:'candidate',task:'task-calc',candidate,parent:d(plan)});
 const review=fx.handoff('agent:gemini',{step:'review',task:'task-calc',candidate,parent:d(cand),claim:'pass'});
 const dec=fx.handoff('agent:gpt',{step:'decision',task:'task-calc',candidate,parent:d(review),claim:'accept'});
 [plan,cand,review,dec].forEach((h,i)=>fx.putJson('handoffs/h'+i+'.json',h,{id:'h-'+i,kind:'handoff',key:'handoff:'+i}));
 const p=fx.commit();assert.throws(()=>configFromEnv(fx.env(p,env),{runMode:'development'}),/STOP-control event-loop isolation/);const cfg=configFromEnv(fx.env(p,env),{runMode:'development',allowOfflineSqlite:true});cfg.repoMap.set('repo_app','app');
 code(()=>new IcmService(cfg,data),'not_provisioned');
 require('../scripts/icm-provision').main([data],{...fx.env(p,env),OPENDUET_ENV:'development'});
 const s=new IcmService(cfg,data);t.after(()=>s.ledger.close());
 assert.equal(s.importSnapshot().newHandoffs,4);assert.equal(s.status().storage.mode,'sqlite-lab');
 assert.equal(s.tasks()[0].state,'DECISION_PROPOSED');
 const base={repo:{id:'repo_app'},remote:remoteOf('app')};
 assert.equal(s.context({...base,task:'task-calc',role:'writer'}).authority,'NONE');
 const body={task:'task-calc',handoff:d(dec),decision:'accept',expectSeq:0};
 const r=s.decide({...body,ownerSig:fx.signDecision(s.decisionBodyFor(body))});assert.equal(r.lifecycle.state,'OWNER_ACCEPTED');
 assert.equal(s.bind({...base,odTask:{id:'task_X',repoId:'repo_app'},icmTask:'task-calc'}).idempotent,false);
 assert.equal(s.briefFor({...base,odTask:{id:'task_X',repoId:'repo_app'},engineRole:'coder'}).status,'BOUND');
 assert.equal(s.roundtable().stored,'NEW');assert.equal(s.roundtable().stored,'EXISTING');
 const exp=s.exportBundle();assert.equal(exp.files.length,1);assert.ok(fs.existsSync(path.join(exp.dir,'EXPORT.json')));
 s.ledger.close();const fresh=new IcmService(cfg,data);t.after(()=>fresh.ledger.close());
 assert.equal(fresh.importSnapshot().replay,true);assert.equal(fresh.tasks()[0].state,'OWNER_ACCEPTED');
});
