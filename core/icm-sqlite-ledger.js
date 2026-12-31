'use strict';
// ICM offline transactional candidate. Not wired into the server yet: requires independent
// qualification and explicit provisioning/migration decision. Context only, no effects.
// All authoritative entries use SQLite transactions; exported bytes are projections only.
const fs=require('node:fs'), path=require('node:path');
const {canonical,parseCanonical,sha256Hex,IcmError,SCHEMA}=require('./icm');
const SCHEMA_ID='od-icm.sqlite.v1';
const fail=(code,msg)=>{throw new IcmError(code,msg)};
const bytes=v=>Buffer.from(canonical(v)+'\n');
const TASK=/^[a-z][a-z0-9-]{0,63}$/;
const idOf=n=>String(n).padStart(16,'0'); // safe-integer order without decimal width rollover
function engine(){
 if(process.platform!=='linux')fail('platform_hold','Linux only');
 try{return require('node:sqlite').DatabaseSync}catch{fail('platform_hold','node:sqlite unavailable, no filesystem fallback')}
}
function mountType(dir){
 let best=null;
 for(const line of fs.readFileSync('/proc/self/mountinfo','utf8').split('\n')){
  const x=line.split(' '), sep=x.indexOf('-'); if(sep<0)continue;
  const m=x[4].replace(/\\([0-7]{3})/g,(_,v)=>String.fromCharCode(parseInt(v,8)));
  if((dir===m || dir.startsWith(m.endsWith('/')?m:m+'/'))&&(!best||m.length>best.mount.length))best={mount:m,type:x[sep+1]};
 }
 return best;
}
function localDir(dir){
 if(!path.isAbsolute(dir)||fs.realpathSync(dir)!==dir)fail('platform_hold','absolute, real local directory required');
 const st=fs.lstatSync(dir);if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)!==0)fail('platform_hold','private owner-only directory required');
 const m=mountType(dir); if(!m||!['ext4','xfs','btrfs','overlay','tmpfs'].includes(m.type))fail('platform_hold','filesystem not in lab allowlist');
 return m;
}
function setPragmas(db,limits){
 for(const k of ['maxDbBytes','busyMs'])if(!Number.isSafeInteger(limits?.[k])||limits[k]<1)fail('config','explicit fixture limits required');
 db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA foreign_keys=ON;');
 const page=db.prepare('PRAGMA page_size').get().page_size;
 const cap=Math.floor(limits.maxDbBytes/page);if(cap<1)fail('config','DB cap too small');
 db.prepare('PRAGMA max_page_count='+cap).get();
 const info={node:process.versions.node, ...db.prepare('SELECT sqlite_version() AS sqlite, sqlite_source_id() AS sourceId').get(),journal:db.prepare('PRAGMA journal_mode').get().journal_mode,sync:db.prepare('PRAGMA synchronous').get().synchronous,fk:db.prepare('PRAGMA foreign_keys').get().foreign_keys,busy:db.prepare('PRAGMA busy_timeout').get().timeout,page,cap:db.prepare('PRAGMA max_page_count').get().max_page_count};
 if(info.journal!=='delete'||info.sync!==3||info.fk!==1||info.busy!==limits.busyMs||info.cap!==cap)fail('platform_hold','PRAGMA readback mismatch');
 return info;
}
// Explicit DB provisioning in an already provisioned private local directory. Refuse any existing files
// or legacy state. Existing database loss never auto-creates an empty ledger.
function provision(dir,limits){
 const DB=engine(); localDir(dir);
 if(fs.readdirSync(dir).length)fail('incompatible_state','directory nonempty: never migrate, delete or overwrite');
 const file=path.join(dir,'icm.db'); const fd=fs.openSync(file,'wx',0o600);fs.closeSync(fd);
 const db=new DB(file,{timeout:limits.busyMs});
 try{
  setPragmas(db,limits);
  db.exec('BEGIN IMMEDIATE; CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL) STRICT; CREATE TABLE entry(kind TEXT NOT NULL,k TEXT NOT NULL,body BLOB NOT NULL,sha TEXT NOT NULL,PRIMARY KEY(kind,k)) STRICT;');
  db.prepare('INSERT INTO meta VALUES(?,?)').run('schema',SCHEMA_ID);db.exec('COMMIT');
 }finally{db.close()}
 const dfd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);try{fs.fsyncSync(dfd)}finally{fs.closeSync(dfd)}
 return file;
}
class SqliteLedger{
 constructor(dir,limits,{fault}={}){
  this.dir=dir;this.limits=limits;this.fault=fault;this.latched=false;this.inTx=false;this.inRead=false;
  const DB=engine();if(!fs.existsSync(dir))fail('not_provisioned','database directory absent: HOLD');this.mount=localDir(dir);
  const file=path.join(dir,'icm.db');if(!fs.existsSync(file))fail('not_provisioned','database absent: HOLD');
  for(const n of ['generations','handoffs','imports','records','bindings','roundtable'])if(fs.existsSync(path.join(dir,n)))fail('incompatible_state','legacy ledger present: HOLD');
  const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077)!==0)fail('incompatible_state','private regular database required');
  this.db=new DB(file,{timeout:limits.busyMs});
  try{
   this.info=setPragmas(this.db,limits);
   const meta=this.db.prepare("SELECT v FROM meta WHERE k='schema'").get();
   if(meta?.v!==SCHEMA_ID)fail('incompatible_state','schema mismatch');
   const tables=this.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(x=>x.name);
   if(tables.join()!=='entry,meta')fail('incompatible_state','schema table mismatch');
   const ddl=this.db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' ORDER BY name").all();
   if(ddl[0].sql!=="CREATE TABLE entry(kind TEXT NOT NULL,k TEXT NOT NULL,body BLOB NOT NULL,sha TEXT NOT NULL,PRIMARY KEY(kind,k)) STRICT"||ddl[1].sql!=="CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL) STRICT")fail('incompatible_state','schema definition mismatch');
   if(this.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type IN ('trigger','view')").get().n!==0)fail('incompatible_state','unexpected trigger or view');
  }catch(e){this.db.close();this.db=null;throw e}
 }
 guard(){if(!this.db||this.latched)fail('outcome_unknown','ledger closed or latched; reconcile committed DB offline')}
 close(){if(this.db){this.db.close();this.db=null}}
 tx(fn){
  this.guard();if(this.inTx)return fn();if(this.inRead)fail('internal','write inside read transaction');
  this.db.exec('BEGIN IMMEDIATE');this.inTx=true;
  let v;
  try{v=fn()}catch(e){try{this.db.exec('ROLLBACK')}catch{this.latched=true}this.inTx=false;throw e}
  try{this.fault?.('before_commit');this.db.exec('COMMIT');this.fault?.('after_commit')}
  catch(e){try{if(this.db.isTransaction)this.db.exec('ROLLBACK')}catch{}this.latched=true;fail('outcome_unknown','commit outcome uncertain, no success or retry')}
  finally{this.inTx=false}
  return v;
 }
 read(fn){
  this.guard();if(this.inTx||this.inRead)return fn();this.db.exec('BEGIN');this.inRead=true;
  try{const v=fn();this.db.exec('COMMIT');return v}catch(e){try{if(this.db.isTransaction)this.db.exec('ROLLBACK')}catch{this.latched=true}throw e}finally{this.inRead=false}
 }
 decode(row){if(!row)return null;const b=Buffer.from(row.body);if(sha256Hex(b)!==row.sha)fail('ledger_broken','entry digest mismatch');return parseCanonical(b,'sqlite ledger entry')}
 get(kind,k){this.guard();return this.decode(this.db.prepare('SELECT body,sha FROM entry WHERE kind=? AND k=?').get(kind,k))}
 all(kind,prefix=''){this.guard();return this.db.prepare('SELECT k,body,sha FROM entry WHERE kind=? AND substr(k,1,?)=? ORDER BY k').all(kind,prefix.length,prefix).map(r=>({k:r.k,v:this.decode(r),digest:r.sha}))}
 put(kind,k,v){
  if(!this.inTx)fail('internal','write requires transaction');
  const b=bytes(v);const old=this.db.prepare('SELECT body,sha FROM entry WHERE kind=? AND k=?').get(kind,k);
  if(old){this.decode(old);return Buffer.from(old.body).equals(b)?'same':'different'}
  this.db.prepare('INSERT INTO entry VALUES(?,?,?,?)').run(kind,k,b,sha256Hex(b));return 'created'
 }
 head(pin){
  return this.read(()=>{const rs=this.all('generation');if(!rs.length)return null;
   const {k,v}=rs.at(-1);if(k!==idOf(v.generation)||v.schema!=='od-icm-generation-v1'||v.tenant!==pin.tenant||v.project!==pin.project)fail('generation_ledger_broken','head mismatch');return{generation:v.generation,context:v.context}});
 }
 assertHead(pin,generation,context){const h=this.head(pin);if(!h||h.generation!==generation||h.context!==context)fail('generation_superseded','not current generation')}
 recordGeneration({pin,generation,context,snapshot}){
  return this.tx(()=>{if(!Number.isSafeInteger(generation)||generation<1)fail('generation_ledger_broken','generation invalid');const h=this.head(pin);if(h&&h.generation>generation)fail('generation_rollback','older generation');const v={schema:'od-icm-generation-v1',...pin,generation,context};const recorded=this.put('generation',idOf(generation),v);if(recorded==='different')fail('generation_rebound','same generation, different context');return{...v,snapshot,recorded}})
 }
 recordHandoffs(handoffs){return this.tx(()=>{const out={created:0,same:0,collisions:[]};for(const h of handoffs){const r=this.put('handoff',h.digest,h.body);if(r==='different')out.collisions.push(h.digest);else out[r]++}return out})}
 recordImport(receipt){return this.tx(()=>{const r=this.put('import',receipt.snapshot.commit,receipt);if(r==='different')fail('import_replay_mismatch','same commit changed receipt');return r})}
 importAtomic({pin,generation,context,snapshot,handoffs,receipt}){
  return this.tx(()=>{if(context)this.recordGeneration({pin,generation,context,snapshot});const rec=this.recordHandoffs(handoffs);if(rec.collisions.length)fail('digest_collision','handoff collision');const replay=this.recordImport(receipt)==='same';if(context)this.assertHead(pin,generation,context);return{replay,newHandoffs:rec.created}})
 }
 records(task,pin){
  if(!TASK.test(task))fail('wrong_task','invalid task');
  return this.read(()=>{let prev=null;return this.all('record',task+'/').map(({k,v,digest},i)=>{if(k!==task+'/'+idOf(i+1)||v.schema!==SCHEMA.record||v.task!==task||v.seq!==i+1||v.prev!==prev||v.tenant!==pin.tenant||v.project!==pin.project)fail('owner_ledger_broken','record chain mismatch');prev=digest;return{...v,digest}})})
 }
 append({task,expectSeq,handoff,decision,owner,snapshot,context,taskSha256,ownerSig=null,pin,at,generation}){
  return this.tx(()=>{this.assertHead(pin,generation,context);if(!Number.isSafeInteger(expectSeq)||expectSeq<0)fail('cas_invalid','invalid seq');const rows=this.records(task,pin);if(expectSeq!==rows.length){const r=rows[expectSeq];if(r&&r.handoff===handoff&&r.decision===decision&&r.owner===owner&&r.context===context&&r.taskSha256===taskSha256&&(r.ownerSig||null)===ownerSig)return{record:r,idempotent:true};fail('cas_conflict','owner record moved')}
   const rec={schema:SCHEMA.record,...pin,task,seq:expectSeq+1,prev:rows.at(-1)?.digest??null,handoff,decision,owner,context,taskSha256,ownerSig,authn:ownerSig?'OWNER_ED25519':'OPENDUET_PIN_SESSION_UNSIGNED',snapshot,evidence:'UNVERIFIED_AGENT_CLAIMS',authority:'NONE',at};
   if(this.put('record',task+'/'+idOf(rec.seq),rec)!=='created')fail('cas_conflict','record occupied');return{record:{...rec,digest:sha256Hex(bytes(rec))},idempotent:false}})
 }
 bind({pin,odTask,repoId,icmRepo,icmTask,context,taskSha256,snapshot,generation}){
  return this.tx(()=>{this.assertHead(pin,generation,context);if(!/^task_[A-Za-z0-9]+$/.test(odTask))fail('od_task_invalid','invalid task');const v={schema:'od-icm-binding-v1',...pin,odTask,repoId,icmRepo,icmTask,context,taskSha256,snapshot,authority:'NONE'};const r=this.put('binding',odTask,v);if(r==='different')fail('binding_conflict','binding differs');return{...v,idempotent:r==='same'}})
 }
 binding(odTask,pin){return this.read(()=>{const v=this.get('binding',odTask);if(v&&(v.schema!=='od-icm-binding-v1'||v.odTask!==odTask||v.tenant!==pin.tenant||v.project!==pin.project))fail('binding_broken','binding mismatch');return v})}
 roundtable({pin,generation,context,key,result}){return this.tx(()=>{this.assertHead(pin,generation,context);const r=this.put('roundtable',key,result);if(r==='different')fail('roundtable_mismatch','stored round differs');return{stored:r==='created'?'NEW':'EXISTING',digest:sha256Hex(bytes(result))}})}
 allRecordTasks(){return this.read(()=>[...new Set(this.all('record').map(({k,v})=>{if(!TASK.test(v.task)||!k.startsWith(v.task+'/'))fail('owner_ledger_broken','invalid record key');return v.task}))].sort())}
 exportRecords(pin){return this.read(()=>this.allRecordTasks().flatMap(task=>this.records(task,pin)))}
 exportBundle({pin,snapshot}){const records=this.exportRecords(pin);return require('./icm-ledger').materializeExport({dir:this.dir,pin,snapshot,records})}
}
module.exports={SqliteLedger,provision};
