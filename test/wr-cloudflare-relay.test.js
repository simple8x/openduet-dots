'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
globalThis.crypto??=require('node:crypto').webcrypto;
const {config,once}=require('../scripts/workroom-cloudflare-connector');
const ROOM='wr-0123456789abcdef0123', HOST='test.example.workers.dev', ORIGIN='https://'+HOST;
const READER='a'.repeat(64), CONNECTOR='b'.repeat(64), GRANT='wrr_'+ROOM+'_'+'c'.repeat(64);
const pause=()=>new Promise(r=>setTimeout(r,5));
async function setup(room=ROOM){
  const {default:worker,WorkroomRelay}=await import('../cloudflare/workroom-relay.mjs');
  const env={WR_ROOM:room,WR_HOST:HOST,WR_READER_TOKEN:READER,WR_CONNECTOR_TOKEN:CONNECTOR};
  let object=new WorkroomRelay({},env);
  env.WR_RELAY={idFromName:(name)=>{assert.equal(name,room);return name;},get:()=>({fetch:r=>object.fetch(r)})};
  const request=(p,b,token=READER,extra={})=>worker.fetch(new Request(ORIGIN+p,{method:'POST',
    headers:{authorization:'Bearer '+token,'content-type':'application/json',...extra},body:JSON.stringify(b)}),env);
  const call=()=>request('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'workroom_public_document_status',arguments:{}}});
  const poll=()=>request('/connector/poll',{},CONNECTOR);
  async function claim(){for(let i=0;i<30;i++){const r=await poll();if(r.status===200)return r.json();await pause();}throw Error('claim timeout');}
  const reply=(c,status)=>request('/connector/reply',{challenge:c,status},CONNECTOR);
  const fetcher=(url,init)=>url.startsWith(ORIGIN)?worker.fetch(new Request(url,init),env):fetch(url,init);
  return {worker,env,request,call,poll,claim,reply,fetcher,reset:()=>{object=new WorkroomRelay({},env);}};
}
function status(){return {room:ROOM,authority:'NONE',scope:'public-document-status',state:'OK',revision:1,stopped:false,paused:false,documentStatus:'DRAFTED',grantExpiresAt:new Date(Date.now()+60000).toISOString()};}
function native(){return {room:ROOM,authority:'NONE',scope:'public-document-status',state:'OK',revision:2,stopped:true,paused:true,
  publicDocument:{status:'DRAFTED'},roles:['planner','reviewer','writer'],rolesDistinct:true,grantExpiresAt:new Date(Date.now()+60000).toISOString(),
  version:{store:'openduet.workroom.sqlite.v4',event:'openduet.workroom.event.v1',readGrants:'openduet.workroom.read-grants.v1',build:{attested:false,declaredCommit:null}}};}

test('auth is separated; deny no auth, origin, path/method, query and equal secrets',async()=>{
  const s=await setup();
  assert.equal((await s.request('/mcp',{},'')).status,401);
  assert.equal((await s.request('/mcp',{},CONNECTOR)).status,401);
  assert.equal((await s.request('/connector/poll',{},READER)).status,401);
  assert.equal((await s.request('/mcp',{},READER,{origin:'https://evil.test'})).status,404);
  assert.equal((await s.request('/mcp?token=x',{})).status,404);
  assert.equal((await s.request('/connector/exec',{},CONNECTOR)).status,404);
  assert.equal((await s.worker.fetch(new Request(ORIGIN+'/mcp',{headers:{authorization:'Bearer '+READER}}),s.env)).status,405);
  s.env.WR_CONNECTOR_TOKEN=READER;assert.equal((await s.request('/mcp',{})).status,404);
});
test('MCP initialize, discovery, notification and arbitrary actions refused',async()=>{
  const s=await setup();
  const req=(method,params)=>s.request('/mcp',{jsonrpc:'2.0',id:1,method,params});
  assert.equal((await (await req('initialize',{protocolVersion:'2025-06-18'})).json()).result.protocolVersion,'2025-06-18');
  const list=(await (await req('tools/list')).json()).result.tools;
  assert.equal(list.length,1);assert.equal(list[0].annotations.readOnlyHint,true);
  assert.equal((await s.request('/mcp',{jsonrpc:'2.0',method:'notifications/initialized'})).status,202);
  assert.equal((await (await req('tools/call',{name:'shell',arguments:{}})).json()).error.code,-32602);
  assert.equal((await (await req('tools/call',{name:list[0].name,arguments:{room:'elsewhere'}})).json()).error.code,-32602);
  assert.equal((await (await req('resources/read',{uri:'file:///etc/passwd'})).json()).error.code,-32601);
  assert.equal((await s.poll()).status,204);
  assert.equal((await s.request('/mcp',{large:'x'.repeat(9000)})).status,400);
});
test('live challenge one consumer, no stale cache, wrong challenge, injected data and expired grants refused',async()=>{
  const s=await setup(),p=s.call(),j=await s.claim();
  assert.equal((await s.poll()).status,204);
  assert.equal((await (await s.call()).json()).result.isError,true);
  assert.equal((await s.reply('0'.repeat(32),status())).status,409);
  assert.equal((await s.reply(j.challenge,{...status(),room:'wr-ffffffffffffffffffff'})).status,400);
  assert.equal((await s.reply(j.challenge,{...status(),secret:'leak'})).status,400);
  assert.equal((await s.reply(j.challenge,{...status(),authority:'OWNER'})).status,400);
  assert.equal((await s.reply(j.challenge,{...status(),grantExpiresAt:'2000-01-01T00:00:00.000Z'})).status,400);
  const expected={...status(),stopped:true};
  assert.equal((await s.reply(j.challenge,expected)).status,204);
  assert.deepEqual((await (await p).json()).result.structuredContent,expected);
  assert.equal((await s.reply(j.challenge,expected)).status,409);
  const p2=s.call(),j2=await s.claim();assert.notEqual(j2.challenge,j.challenge);
  assert.equal((await s.reply(j.challenge,expected)).status,409);
  await s.reply(j2.challenge,null);
  const unknown=(await (await p2).json()).result;assert.equal(unknown.isError,true);assert.equal(unknown.structuredContent,undefined);
});
test('actual loopback HTTP: connector sees STOP, then revoked read grant yields UNKNOWN',async()=>{
  const s=await setup();let revoked=false;const seen=[];
  const origin=http.createServer((req,res)=>{
    seen.push([req.method,req.url,req.headers.authorization]);
    res.writeHead(revoked?401:200,{'content-type':'application/json'});res.end(JSON.stringify(revoked?{secret:'do not leak'}:native()));
  });
  await new Promise(r=>origin.listen(0,'127.0.0.1',r));
  try{
    const c={origin:ORIGIN,room:ROOM,port:origin.address().port,grant:GRANT,token:CONNECTOR};
    const finish=async()=>{const p=s.call();let answer;for(let i=0;i<30;i++){answer=await once(c,s.fetcher);if(answer!=='idle')break;await pause();}
      assert.notEqual(answer,'idle');return (await (await p).json()).result;};
    const first=await finish();assert.equal(first.isError,false);assert.equal(first.structuredContent.stopped,true);
    assert.equal(first.structuredContent.documentStatus,'DRAFTED');assert.equal(first.structuredContent.publicDocument,undefined);
    revoked=true;const second=await finish();assert.equal(second.isError,true);assert.ok(!JSON.stringify(second).includes('secret'));
    assert.deepEqual(seen,Array(2).fill(['GET','/api/workroom/rooms/'+ROOM+'/public-document/status', 'Workroom '+GRANT]));
  }finally{origin.closeAllConnections?.();await new Promise(r=>origin.close(r));}
});
test('connector refuses wrong-room job without local fetch and refuses redirect',async()=>{
  const c={origin:ORIGIN,room:ROOM,port:1234,grant:GRANT,token:CONNECTOR};
  let n=0;
  await assert.rejects(once(c,async(url,init)=>{n++;assert.equal(url,ORIGIN+'/connector/poll');assert.equal(init.redirect,'error');
    return new Response(JSON.stringify({room:'wr-ffffffffffffffffffff',challenge:'0'.repeat(32)}),{headers:{'content-type':'application/json'}});}),/job refused/);
  assert.equal(n,1);
});
test('private configuration requires fixed HTTPS workers.dev, 0600 same-owner non-symlink files',()=>{
  const d=fs.mkdtempSync(path.join(os.tmpdir(),'wr-cf-test-'));
  try{
    const g=path.join(d,'grant'),t=path.join(d,'token');fs.writeFileSync(g,GRANT,{mode:0o600});fs.writeFileSync(t,CONNECTOR,{mode:0o600});
    const env={WR_CF_ORIGIN:ORIGIN,WORKROOM_MCP_ROOM:ROOM,WORKROOM_MCP_PORT:'1234',WORKROOM_MCP_GRANT_FILE:g,WR_CF_CONNECTOR_TOKEN_FILE:t};
    assert.equal(config(env).room,ROOM);
    assert.throws(()=>config({...env,WR_CF_ORIGIN:'http://evil.test'}));assert.throws(()=>config({...env,WR_CF_ORIGIN:ORIGIN+'/other'}));
    fs.chmodSync(t,0o644);assert.throws(()=>config(env));fs.chmodSync(t,0o600);
    const sym=path.join(d,'link');fs.symlinkSync(t,sym);assert.throws(()=>config({...env,WR_CF_CONNECTOR_TOKEN_FILE:sym}));
    const hard=path.join(d,'hard');fs.linkSync(t,hard);assert.throws(()=>config(env));
  }finally{fs.rmSync(d,{recursive:true,force:true});}
});
const W=require('../testlib/workroom');
const RG=require('../core/workroom-read-grants');
test('native Workroom lab server through outbound relay: room status, STOP, revoked grant, unchanged event history', {skip:W.LAB_SKIP,timeout:120000}, async()=>{
  const server=await W.labServer({beforeSpawn:dir=>{W.provisionData(dir);RG.provision(path.join(dir,'data'));},
    env:{OPENDUET_WORKROOM_READ_GRANT_MAX_TTL_S:'60',OPENDUET_WORKROOM_READ_RATE_PER_MIN:'20',OPENDUET_SANDBOX:'off'}});
  try{
    const r=await W.setupRoom(server,{title:'Cloudflare relay test'}),base='/api/workroom/rooms/'+r.room;
    const grant=(await server.req('POST',base+'/read-grants',{grantId:'cf-read',expiresInSec:60})).json.token;
    const s=await setup(r.room),c={origin:ORIGIN,room:r.room,port:server.port,grant,token:CONNECTOR};
    const doRead=async()=>{const p=s.call();let answer;for(let i=0;i<30;i++){answer=await once(c,s.fetcher);if(answer!=='idle')break;await pause();}
      assert.notEqual(answer,'idle');return (await(await p).json()).result;};
    const before=await W.roomEvents(server,r.room);
    const initial=await doRead();assert.equal(initial.isError,false);assert.equal(initial.structuredContent.room,r.room);
    assert.equal(initial.structuredContent.stopped,false);assert.equal(initial.structuredContent.documentStatus,'NONE');
    assert.deepEqual(await W.roomEvents(server,r.room),before);
    assert.equal((await server.req('POST',base+'/stop',{eventId:'cf-owner-stop-01',reason:'test STOP'})).status,201);
    const stopped=await doRead();assert.equal(stopped.structuredContent.stopped,true);
    assert.equal((await server.req('POST',base+'/read-grants/cf-read/revoke',{})).json.status,'revoked');
    assert.equal((await doRead()).isError,true);
  }finally{await server.kill();}
});
test('offline timeout and relay eviction do not return a prior observation',{timeout:30000},async()=>{
  const s=await setup();const p=s.call(),j=await s.claim();s.reset();
  assert.equal((await s.reply(j.challenge,status())).status,409);
  const result=(await(await p).json()).result;
  assert.equal(result.isError,true);assert.equal(result.structuredContent,undefined);
});
