// B33 offline staging observer. No daemon, provider, network or permit authority.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {registerHooks} from 'node:module';
import {pathToFileURL,fileURLToPath} from 'node:url';

const PIN=Object.freeze({
 commit:'6df0fe0dcb6abc1497c617242b3acecca6513772',
 tree:'879ceca5c20396599e0be81a2b1765f2aab5b477',
 files:Object.freeze({
 'cloudflare-bridge.ts':'e6fa2a3544c3638330f43dba931cb0192102cf5b38dfb88ae275ca1adb5623d7',
 'private-file.ts':'c99358ec83400c8a04a37a0e1b3f12a5b33107ec714e21f8d1f8873b611a181a',
 'strict-json.ts':'3a05dc17fe37c47e8307f1f1f09271474a5c2aa87bd5db7162250b64f8b38927'
 })
});
const HEX=/^[0-9a-f]{64}$/;
const ID=/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha=b=>createHash('sha256').update(b).digest('hex');
function need(ok,msg){if(!ok)throw new Error(msg)}
function exact(o,keys){need(o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).sort().join(',')===keys.split(' ').sort().join(','),'unexpected fields')}
function abs(p){need(typeof p==='string'&&path.isAbsolute(p)&&path.resolve(p)===p&&!p.includes('\0'),'noncanonical path');return p}
function checkedPath(p,owners){
 abs(p);need(fs.realpathSync(p)===p,'symlink path');
 for(let d=path.dirname(p);;d=path.dirname(d)){
   const s=fs.lstatSync(d);need(s.isDirectory()&&owners.includes(s.uid),'untrusted directory owner');
   need(!(s.mode&0o022)||(s.uid===0&&Boolean(s.mode&0o1000)),'writable ancestor');
   if(d==='/')break;
 }
}
const identity=s=>[s.dev,s.ino,s.uid,s.gid,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join(':');
function stableRead(p,{owners,ancestors=owners,max,mode}){
 checkedPath(p,ancestors);
 const before=fs.lstatSync(p,{bigint:true});
 const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
   const a=fs.fstatSync(fd,{bigint:true});
   need(a.isFile()&&a.nlink===1n&&owners.includes(Number(a.uid))&&identity(a)===identity(before),'wrong file identity/owner');
   need(mode(Number(a.mode)&0o777,Number(a.gid)),'unsafe file mode');
   need(a.size>0n&&a.size<=BigInt(max),'file exceeds size bound');
   const b=Buffer.alloc(Number(a.size));let offset=0;
   while(offset<b.length){const n=fs.readSync(fd,b,offset,b.length-offset,offset);need(n>0,'truncated input');offset+=n}
   const extra=Buffer.alloc(1);need(fs.readSync(fd,extra,0,1,b.length)===0,'file grew');
   const again=fs.fstatSync(fd,{bigint:true});
   checkedPath(p,ancestors);need(identity(a)===identity(again)&&identity(a)===identity(fs.lstatSync(p,{bigint:true})),'file changed during read');
   return {bytes:b,id:identity(a)};
 }finally{fs.closeSync(fd)}
}
function same(a,b){need(a.id===b.id&&a.bytes.equals(b.bytes),'source changed during observation')}
function writePrivate(p,b){fs.writeFileSync(p,b,{mode:0o600,flag:'wx'})}
const pubHex=k=>Buffer.from(createPublicKey(k).export({format:'jwk'}).x,'base64url').toString('hex');
function privateSeed(b){const seed=b.toString('ascii').trim();need(HEX.test(seed),'invalid private key');return createPrivateKey({format:'der',type:'pkcs8',key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.from(seed,'hex')])})}
function validate(cfg){
 exact(cfg,'version observer observer_uid observer_gid observer_public_key timon_uid profile_uid source_uid expected journal_dir profile_path fence_path timon_source_dir key_path max_journal_bytes');
 need(cfg.version==='orchestra.timon-journal-observer.staging.v1'&&ID.test(cfg.observer),'configuration version/name');
 for(const k of ['observer_uid','observer_gid','timon_uid','profile_uid','source_uid'])need(Number.isSafeInteger(cfg[k])&&cfg[k]>=0,'bad uid/gid');
 need(HEX.test(cfg.observer_public_key),'bad observer key');
 need(Number.isSafeInteger(cfg.max_journal_bytes)&&cfg.max_journal_bytes>0&&cfg.max_journal_bytes<=16*1024*1024,'explicit journal cap required (max 16 MiB lab cap)');
 exact(cfg.expected,'store effect operation admission session mission agent bridge_profile_sha256 fence_profile_sha256 authority_signer authority_key');
 for(const k of ['store','effect','operation','admission','session','bridge_profile_sha256','fence_profile_sha256','authority_key'])need(HEX.test(cfg.expected[k]),'bad expected digest '+k);
 need(UUID.test(cfg.expected.mission)&&typeof cfg.expected.agent==='string'&&cfg.expected.agent.length>0&&cfg.expected.agent.length<=200&&ID.test(cfg.expected.authority_signer),'bad expected identifiers');
 need(cfg.observer!==cfg.expected.authority_signer&&cfg.observer_public_key!==cfg.expected.authority_key,'observer/receiver collision');
 for(const k of ['journal_dir','profile_path','fence_path','timon_source_dir','key_path'])abs(cfg[k]);
}
function sourceRead(cfg,name){
 return stableRead(path.join(cfg.timon_source_dir,name),{owners:[0,cfg.source_uid],ancestors:[0,cfg.source_uid],max:200000,mode:m=>!(m&0o022)}).bytes
}
// Private snapshot from descriptor-verified original, never caller-provided journal bytes.
// The same captured bytes are used by both the upstream recovery and signed digest.
export async function observe(cfg,{fixtureOnly=false}={}){
 validate(cfg);
 const uid=process.getuid(),gid=process.getgid();
 need(process.platform==='linux'&&uid!==0&&uid===cfg.observer_uid&&gid===cfg.observer_gid,'observer must be correct non-root Linux UID/GID');
 if(!fixtureOnly){need(uid!==cfg.timon_uid&&uid!==cfg.profile_uid&&uid!==cfg.source_uid,'observer role not independent');
   need(/^CapEff:\s*0+$/m.test(fs.readFileSync('/proc/self/status','utf8')),'observer capabilities not zero');
 }
 const key=privateSeed(stableRead(cfg.key_path,{owners:[uid],ancestors:[0,uid],max:66,mode:m=>m===0o600}).bytes);
 need(pubHex(key)===cfg.observer_public_key,'observer private key does not match pinned public key');
 const journalPath=path.join(cfg.journal_dir,cfg.expected.operation+'.jsonl');
 const journalOpts={owners:[cfg.timon_uid],ancestors:[0,cfg.timon_uid],max:cfg.max_journal_bytes,mode:(m,g)=>fixtureOnly?m===0o600:m===0o640&&g===gid};
 const dir=fs.lstatSync(cfg.journal_dir);
 need(dir.isDirectory()&&dir.uid===cfg.timon_uid&&((dir.mode&0o777)===(fixtureOnly?0o700:0o750))&&(fixtureOnly||dir.gid===gid),'unexpected Timon journal directory custody');
 if(!fixtureOnly){
   for(const p of [journalPath,cfg.journal_dir,cfg.profile_path,cfg.fence_path]){
     let writable=true;try{fs.accessSync(p,fs.constants.W_OK)}catch(e){if(e.code==='EACCES'||e.code==='EPERM'||e.code==='EROFS')writable=false;else throw e}
     need(!writable,'observer can modify input');
   }
 }
 const profileOpts={owners:[cfg.profile_uid,0],ancestors:[0,cfg.profile_uid],max:4096,mode:m=>!(m&0o022)};
 const fenceOpts={...profileOpts,max:8192};
 const journal=stableRead(journalPath,journalOpts), profile=stableRead(cfg.profile_path,profileOpts),fence=stableRead(cfg.fence_path,fenceOpts);
 need(sha(profile.bytes)===cfg.expected.bridge_profile_sha256&&sha(fence.bytes)===cfg.expected.fence_profile_sha256,'profile digest mismatch');
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'b33-observer-'));fs.chmodSync(tmp,0o700);
 let hooks;
 try{
   for(const [f,digest] of Object.entries(PIN.files)){const bytes=sourceRead(cfg,f);need(sha(bytes)===digest,'Timon recovery source pin mismatch: '+f);writePrivate(path.join(tmp,f),bytes)}
   // No npm or arbitrary module lookup. Only the two exact audited relative imports map to native TypeScript.
   const from=pathToFileURL(path.join(tmp,'cloudflare-bridge.ts')).href;
   hooks=registerHooks({resolve(spec,ctx,next){
     if(ctx.parentURL===from&&(spec==='./private-file.js'||spec==='./strict-json.js'))return {url:new URL(spec.replace(/\.js$/,'.ts'),from).href,shortCircuit:true};
     return next(spec,ctx);
   }});
   const bridge=await import(from),parser=await import(pathToFileURL(path.join(tmp,'strict-json.ts')).href);
   const p=path.join(tmp,'profile.json'),f=path.join(tmp,'fence.json'),jdir=path.join(tmp,'journal');fs.mkdirSync(jdir,{mode:0o700});
   const j=path.join(jdir,cfg.expected.operation+'.jsonl');writePrivate(p,profile.bytes);writePrivate(f,fence.bytes);writePrivate(j,journal.bytes);
   const prof=bridge.parseBridgeProfile(profile.bytes),x=cfg.expected;
   for(const k of ['operation','mission','agent','admission','authority_signer','authority_key','fence_profile_sha256'])need(prof[k]===x[k],'profile context mismatch: '+k);
   const rec=bridge.recoverLaneFromProfile({profilePath:p,uid,trustedOwners:[uid],vouchedAuthorities:[x.authority_key],journalDir:jdir,fenceProfilePath:f});
   need(rec.journal==='OK'&&rec.authority==='VERIFIED'&&rec.operation===x.operation&&rec.retry===false,'pinned recovery not verified');
   need(rec.sends.length>0&&rec.sends.every((v,i)=>v.ordinal===i+1&&v.state==='COMPLETED'),'non-completed send');
   const raw=journal.bytes.toString('utf8');need(raw.endsWith('\n'),'torn journal');
   const rows=raw.slice(0,-1).split('\n').map(v=>parser.parseStrictJsonBytes(Buffer.from(v)));
   need(rows.at(-1)?.kind==='CLOSE'&&!rows.some(r=>r.kind==='LATCHED'),'journal not cleanly closed');
   const open=rows.filter(r=>r.kind==='OPEN');need(open.length===1&&open[0].data.session===x.session,'session mismatch');
   const req=new Map(rows.filter(r=>r.kind==='ADMIT_REQUESTED').map(r=>[r.data.ordinal,r.data.request_sha256]));
   const rsp=new Map(rows.filter(r=>r.kind==='DELIVERY').map(r=>[r.data.ordinal,r.data.response_sha256]));
   const sends=rec.sends.map(({ordinal,state})=>({ordinal,state,request_sha256:req.get(ordinal),response_sha256:rsp.get(ordinal)}));
   need(sends.every(v=>HEX.test(v.request_sha256)&&HEX.test(v.response_sha256)),'missing send digest');
   same(journal,stableRead(journalPath,journalOpts));same(profile,stableRead(cfg.profile_path,profileOpts));same(fence,stableRead(cfg.fence_path,fenceOpts));
   const body={version:'aios.cf-journal-attestation.v1',store:x.store,effect:x.effect,operation:x.operation,admission:x.admission,session:x.session,mission:x.mission,agent:x.agent,bridge_profile_sha256:x.bridge_profile_sha256,fence_profile_sha256:x.fence_profile_sha256,timon_commit:PIN.commit,timon_tree:PIN.tree,journal_sha256:sha(journal.bytes),closed:true,recovery:'VERIFIED',sends};
   const signer=cfg.observer,kind='cf-journal-attestation';
   return {signer,kind,body,signature:sign(null,Buffer.from(bridge.canonicalJson({version:'aios.dr-reset.v2',signer,kind,body})),key).toString('hex')};
 }finally{hooks?.deregister();fs.rmSync(tmp,{recursive:true,force:true})}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{
   need(process.argv.length===3,'usage: node timon-journal.mjs ROOT_OWNED_CONFIG');
   const c=stableRead(process.argv[2],{owners:[0],ancestors:[0],max:32768,mode:m=>!(m&0o022)});
   // Operator writes compact UTF-8 JSON. Exact round trip also rejects duplicate keys and malformed UTF-8.
   const raw=new TextDecoder('utf-8',{fatal:true}).decode(c.bytes).trimEnd();
   const cfg=JSON.parse(raw);need(JSON.stringify(cfg)===raw,'config must be compact unambiguous JSON');
   const result=await observe(cfg);
   console.log(JSON.stringify(result));
 }catch(e){console.error('HOLD: '+e.message);process.exitCode=2}
}
