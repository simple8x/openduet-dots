// Actual pinned Timon lane; in-process signed fixture receiver, zero provider calls.
import fs from 'node:fs';import path from 'node:path';import {generateKeyPairSync,sign,createHash} from 'node:crypto';import {registerHooks} from 'node:module';import {pathToFileURL} from 'node:url';
const pub=k=>Buffer.from(k.export({format:'jwk'}).x,'base64url').toString('hex');
const sha=b=>createHash('sha256').update(b).digest('hex');
export async function makeFixture(dir,src){
 const url=pathToFileURL(path.join(src,'cloudflare-bridge.ts')).href;
 const hooks=registerHooks({resolve(spec,ctx,next){if(ctx.parentURL===url&&['./private-file.js','./strict-json.js'].includes(spec))return {url:new URL(spec.replace(/\.js$/,'.ts'),url).href,shortCircuit:true};return next(spec,ctx)}});
 const b=await import(url);hooks.deregister();
 const authority=generateKeyPairSync('ed25519'),observer=generateKeyPairSync('ed25519');
 const uid=process.getuid(),gid=process.getgid(),operation='a'.repeat(64),mission='11111111-2222-4333-8444-555555555555',agent='fixture',admission='c'.repeat(64),session='e'.repeat(64);
 const journal_dir=path.join(dir,'journal');fs.mkdirSync(journal_dir,{mode:0o700});
 const fence_path=path.join(dir,'fence'),profile_path=path.join(dir,'profile'),key_path=path.join(dir,'observer.key');
 fs.writeFileSync(fence_path,'fixture fence bytes',{mode:0o600});
 const fence_profile_sha256=sha(fs.readFileSync(fence_path));
 const profile={version:b.BRIDGE_PROFILE_VERSION,operation,mission,agent,admission,fence_profile_sha256,authority_signer:'fixture-authority',authority_key:pub(authority.publicKey),authority_socket:path.join(dir,'not-opened.sock'),authority_uid:uid,authority_gid:gid};
 fs.writeFileSync(profile_path,JSON.stringify(profile),{mode:0o600}); const signal=new AbortController().signal;
 const lane=await b.openProtectedLane({profilePath:profile_path,journalDir:journal_dir,uid, trustedOwners:[uid],vouchedAuthorities:[profile.authority_key],signal,now:Date.now,launch:{agent,mission,fenceProfileSha256:fence_profile_sha256},route:{model:'fixture',bindingSha256:'d'.repeat(64)},sameUidAuthority:'TEST-ONLY-fixture',transport:()=>async req=>{
  const kind=req.kind,{version,broker_instance,...body}=req.body;
  if(kind==='cf-bridge-hello')Object.assign(body,{session,max_sends:2,not_after_ms:Date.now()+60000});
  if(kind==='cf-bridge-admit')Object.assign(body,{expires_at_ms:Date.now()+10000});
  if(kind==='cf-bridge-outcome')Object.assign(body,{state:'VALIDATED'});
  if(kind==='cf-bridge-delivery')Object.assign(body,{state:'COMPLETED'});
  const ack=kind+'-ack';return {signer:profile.authority_signer,kind:ack,body,signature:sign(null,b.signingBytes(profile.authority_signer,ack,body),authority.privateKey).toString('hex')};
 }});
 for(const [req,res] of [['f'.repeat(64),'1'.repeat(64)],['2'.repeat(64),'3'.repeat(64)]]){
  const a=await lane.admit({requestSha256:req,requestBytes:73},signal);lane.dispatch(a,req);await lane.record(a,{outcome:'validated',upstream:true,status:200,code:null,responseSha256:res,phase:'validated'},signal);await lane.delivery(a,true,res,signal);
 }lane.close();
 fs.writeFileSync(key_path,Buffer.from(observer.privateKey.export({format:'jwk'}).d,'base64url').toString('hex'),{mode:0o600});
 const expected={store:'4'.repeat(64),effect:'5'.repeat(64),operation,admission,session,mission,agent,bridge_profile_sha256:sha(fs.readFileSync(profile_path)),fence_profile_sha256,authority_signer:profile.authority_signer,authority_key:profile.authority_key};
 const cfg={version:'orchestra.timon-journal-observer.staging.v1',observer:'fixture-observer',observer_uid:uid,observer_gid:gid,observer_public_key:pub(observer.publicKey),timon_uid:uid,profile_uid:uid,source_uid:uid,expected,journal_dir,profile_path,fence_path,timon_source_dir:src,key_path,max_journal_bytes:1048576};
 return {cfg,bridge:b,journalPath:lane.journalPath,observerPublic:observer.publicKey};
}
