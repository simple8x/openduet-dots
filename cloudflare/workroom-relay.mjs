// One-room, read-only staging relay. No route can execute commands, submit
// events, activate agents or grant authority. In-flight reads intentionally
// disappear on eviction: callers get UNKNOWN, never replayed/cached status.
const ROOM = /^wr-[0-9a-f]{20}$/;
const TOKEN = /^[0-9a-f]{64}$/;
const ID = /^[0-9a-f]{32}$/;
const TOOL = 'workroom_public_document_status';
const VERSIONS = ['2025-06-18', '2025-03-26'];
const STATUSES = ['NONE','REQUESTED','PROPOSED','DRAFTED','REVIEW_CLAIMED','REJECTED','HOLD_REVIEW','HOLD_UNKNOWN','HOLD_RATE_LIMITED','HOLD_REFUSED'];
const keys = (o, list) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join(',') === list;
const json = (x, status = 200) => new Response(JSON.stringify(x), {status, headers: {'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'}});
const fail = (status) => json({error:'refused',authority:'NONE'},status);
const empty = (status) => new Response(null,{status,headers:{'cache-control':'no-store'}});
const rpc = (id,result) => json({jsonrpc:'2.0',id,result});
const rpcError = (id,code,message) => json({jsonrpc:'2.0',id,error:{code,message}});
const unknown = () => ({content:[{type:'text',text:'{"state":"UNKNOWN","authority":"NONE"}'}],isError:true});
function same(a,b) {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let d=0; for(let i=0;i<b.length;i++) d|=a.charCodeAt(i)^b.charCodeAt(i); return d===0;
}
async function body(r) {
  if (!/^application\/json(?:\s*;|$)/i.test(r.headers.get('content-type')||'') || !r.body) throw Error('body');
  const reader=r.body.getReader(), chunks=[]; let n=0;
  try {
    for(;;){ const {done,value}=await reader.read(); if(done) break; n+=value.length;
      if(n>8192){await reader.cancel(); throw Error('too large');} chunks.push(value); }
    const all=new Uint8Array(n); let p=0; for(const c of chunks){all.set(c,p);p+=c.length;}
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(all));
  } finally {reader.releaseLock();}
}
function config(env) {
  return ROOM.test(env.WR_ROOM||'') && TOKEN.test(env.WR_READER_TOKEN||'') &&
    TOKEN.test(env.WR_CONNECTOR_TOKEN||'') && env.WR_READER_TOKEN!==env.WR_CONNECTOR_TOKEN &&
    /^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(env.WR_HOST||'');
}
function route(r,env) {
  const u=new URL(r.url);
  if (!config(env) || u.protocol!=='https:' || u.host!==env.WR_HOST || u.search ||
      (r.headers.has('origin') && r.headers.get('origin')!==u.origin)) return null;
  const p=u.pathname;
  const role=p==='/mcp'?'reader':(['/connector/poll','/connector/reply'].includes(p)?'connector':null);
  return role?{p,role,token:role==='reader'?env.WR_READER_TOKEN:env.WR_CONNECTOR_TOKEN}:null;
}
function authorized(r,s) {return same(r.headers.get('authorization'),'Bearer '+s.token);}
function projection(v,room) {
  if (!keys(v,'authority,documentStatus,grantExpiresAt,paused,revision,room,scope,state,stopped') ||
      v.room!==room || v.authority!=='NONE' || v.scope!=='public-document-status' || v.state!=='OK' ||
      !Number.isSafeInteger(v.revision)||v.revision<1 || typeof v.stopped!=='boolean'||typeof v.paused!=='boolean' ||
      !STATUSES.includes(v.documentStatus)||typeof v.grantExpiresAt!=='string'||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v.grantExpiresAt)||
      !(Date.parse(v.grantExpiresAt)>Date.now())) return null;
  return {room,authority:'NONE',scope:'public-document-status',state:'OK',revision:v.revision,
    stopped:v.stopped,paused:v.paused,documentStatus:v.documentStatus,grantExpiresAt:v.grantExpiresAt};
}
const tools = [{name:TOOL,description:'Live read of the single configured room; status only, no task or execution authority.',
  inputSchema:{type:'object',properties:{},additionalProperties:false},
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}}];

export default {async fetch(r,env) {
  const s=route(r,env); if(!s)return fail(404);
  if(!authorized(r,s))return new Response(null,{status:401,headers:{'www-authenticate':'Bearer','cache-control':'no-store'}});
  if(r.method!=='POST')return fail(405);
  try {return await env.WR_RELAY.get(env.WR_RELAY.idFromName(env.WR_ROOM)).fetch(r);}
  catch {return fail(503);}
}};

export class WorkroomRelay {
  constructor(_ctx,env) {this.env=env;this.pending=null;}
  async fetch(r) {
    const s=route(r,this.env); if(!s||!authorized(r,s)||r.method!=='POST')return fail(403);
    let v; try{v=await body(r);}catch{return fail(400);}
    if(s.p==='/connector/poll') {
      if(!keys(v,''))return fail(400);
      const p=this.pending;
      if(!p||p.claimed||Date.now()>=p.deadline)return empty(204);
      p.claimed=true;
      return json({challenge:p.challenge,room:this.env.WR_ROOM});
    }
    if(s.p==='/connector/reply') {
      if(!keys(v,'challenge,status')||typeof v.challenge!=='string'||!ID.test(v.challenge))return fail(400);
      const p=this.pending;
      if(!p||!p.claimed||p.challenge!==v.challenge||Date.now()>=p.deadline)return fail(409);
      const data=v.status===null?null:projection(v.status,this.env.WR_ROOM);
      if(v.status!==null&&!data)return fail(400);
      this.pending=null; p.finish(data); return empty(204);
    }
    if(!v||Array.isArray(v)||v.jsonrpc!=='2.0'||typeof v.method!=='string')return rpcError(null,-32600,'invalid request');
    if(v.id===undefined){
      return ['notifications/initialized','notifications/cancelled'].includes(v.method)?empty(202):fail(400);
    }
    const id=v.id;
    if(!(Number.isSafeInteger(id)||(typeof id==='string'&&id.length<=128)))return rpcError(null,-32600,'invalid id');
    const version=r.headers.get('mcp-protocol-version');
    if(version&&!VERSIONS.includes(version))return fail(400);
    if(v.method==='initialize')return rpc(id,{protocolVersion:VERSIONS.includes(v.params?.protocolVersion)?v.params.protocolVersion:VERSIONS[0],
      capabilities:{tools:{listChanged:false}},serverInfo:{name:'openduet-workroom-cloudflare',version:'0.1.0-staging'}});
    if(v.method==='ping')return rpc(id,{});
    if(v.method==='tools/list')return rpc(id,{tools});
    if(v.method!=='tools/call')return rpcError(id,-32601,'method not found');
    if(v.params?.name!==TOOL||(v.params.arguments!==undefined&&!keys(v.params.arguments,'')))
      return rpcError(id,-32602,'one no-argument tool only');
    if(this.pending)return rpc(id,unknown());
    const challenge=crypto.randomUUID().replaceAll('-','');
    const data=await new Promise(resolve=>{
      const p={challenge,deadline:Date.now()+20000,claimed:false,finish:null};
      const timer=setTimeout(()=>{if(this.pending===p)this.pending=null;resolve(null);},20000);
      p.finish=(value)=>{clearTimeout(timer);resolve(value);};
      this.pending=p;
    });
    // Check expiration at response time, too. No reuse of a prior observation.
    const out=projection(data,this.env.WR_ROOM);
    return rpc(id,out?{content:[{type:'text',text:JSON.stringify(out)}],structuredContent:out,isError:false}:unknown());
  }
}
