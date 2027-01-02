#!/usr/bin/env node
'use strict';
// Outbound-only status connector. No arbitrary URLs/commands from the relay.
// A successful remote call is one fresh, room-bound, local GET. No caching.
const fs=require('node:fs');
const path=require('node:path');
const {validate}=require('./workroom-mcp-read');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const exact=(o,k)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).sort().join(',')===k;
function privateFile(file,pattern){
  if(typeof file!=='string'||!path.isAbsolute(file))throw Error('config');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const s=fs.fstatSync(fd);
    if(!s.isFile()||s.nlink!==1||(s.mode&0o777)!==0o600||s.uid!==process.getuid()||s.size>512)throw Error('config');
    const b=Buffer.alloc(513),n=fs.readSync(fd,b,0,b.length,0);
    const v=b.subarray(0,n).toString('utf8').trim();
    if(n!==s.size||!pattern.test(v))throw Error('config');return v;
  } finally{fs.closeSync(fd);}
}
function config(env){
  const room=env.WORKROOM_MCP_ROOM,origin=env.WR_CF_ORIGIN;
  if(!/^wr-[0-9a-f]{20}$/.test(room||'')||!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(origin||'')||
      !/^[1-9][0-9]{0,4}$/.test(env.WORKROOM_MCP_PORT||'')||Number(env.WORKROOM_MCP_PORT)>65535)throw Error('config');
  const grant=privateFile(env.WORKROOM_MCP_GRANT_FILE,new RegExp('^wrr_'+room+'_[0-9a-f]{64}$'));
  const token=privateFile(env.WR_CF_CONNECTOR_TOKEN_FILE,/^[0-9a-f]{64}$/);
  return {room,origin,port:Number(env.WORKROOM_MCP_PORT),grant,token};
}
async function readJson(r) {
  if(!String(r.headers.get('content-type')||'').startsWith('application/json')||!r.body)throw Error('response');
  const reader=r.body.getReader(),parts=[];let n=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.length;
      if(n>8192){await reader.cancel();throw Error('response');}parts.push(Buffer.from(value));}
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));
  }finally{reader.releaseLock();}
}
async function once(c,fetcher=fetch){
  const post=(p,b)=>fetcher(c.origin+p,{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),
    headers:{authorization:'Bearer '+c.token,'content-type':'application/json'},body:JSON.stringify(b)});
  const r=await post('/connector/poll',{});
  if(r.status===204)return 'idle';
  if(r.status!==200)throw Error('poll refused');
  const job=await readJson(r);
  if(!exact(job,'challenge,room')||job.room!==c.room||typeof job.challenge!=='string'||!/^[0-9a-f]{32}$/.test(job.challenge))throw Error('job refused');
  let status=null;
  try{
    const v=await fetcher('http://127.0.0.1:'+c.port+'/api/workroom/rooms/'+c.room+'/public-document/status',
      {method:'GET',redirect:'error',signal:AbortSignal.timeout(4000),headers:{authorization:'Workroom '+c.grant}});
    if(v.status===200){const j=validate(await readJson(v),c.room);
      if(j&&j.state==='OK'&&Date.parse(j.grantExpiresAt)>Date.now())status={room:c.room,authority:'NONE',scope:j.scope,state:'OK',
        revision:j.revision,stopped:j.stopped,paused:j.paused,documentStatus:j.publicDocument.status,grantExpiresAt:j.grantExpiresAt};}
  }catch{/* Fail closed. Never echo server body, credentials or error strings. */}
  const result=await post('/connector/reply',{challenge:job.challenge,status});
  if(result.status!==204)throw Error('reply refused');
  return status?'read':'unknown';
}
async function main(){
  try {
    const c=config(process.env);
    // Deliberate finite run; one poll per 5s maximum and no automatic restart.
    // Max 8640 polls per invocation (network latency may extend runtime). Owner controls scheduling.
    const count=Number(process.env.WR_CF_MAX_POLLS||'1');
    if(!Number.isSafeInteger(count)||count<1||count>8640)throw Error('config');
    for(let i=0;i<count;i++){if(i)await delay(5000);await once(c);}
  }catch{process.stderr.write('Workroom Cloudflare connector stopped: UNKNOWN\n');process.exitCode=1;}
}
if(require.main===module)main();
module.exports={config,once};
