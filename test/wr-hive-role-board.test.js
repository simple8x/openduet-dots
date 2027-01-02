'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
test('public role board projection never treats reservation, stale data, or manual events as model activity',()=>{
 // Exercise the actual UI projection with a minimal DOM, no browser/runtime claim.
 class N{constructor(tag,text){this.tag=tag;this.text=text;this.attrs={};this.children=[];}setAttribute(k,v){this.attrs[k]=String(v);}append(n){this.children.push(n);}addEventListener(){}}
 const document={querySelector:()=>new N('stub'),querySelectorAll:()=>[],createElement:t=>new N(t),createTextNode:t=>new N('#text',t)};
 const c=vm.createContext({document,Node:N});
 const src=fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8').replace(/\nstart\(\);\s*$/,'');
 vm.runInContext(src,c);
 const room={members:[{principal:'p',role:'planner'},{principal:'w',role:'writer'},{principal:'r',role:'reviewer'}],head:{seq:2},stopped:false,publicPlan:{authority:'NONE',status:'REQUESTED',requestId:'request'},publicReservation:null};
 const render=({available=true,events=[{seq:2}],connection='live',paused=false,held=false}={})=>{
  c.input=room;c.options={available,events,connection,paused,held};
  const board=vm.runInContext('S={paused:options.paused};Object.assign(WRK,{events:options.events,connection:options.connection,replayHead:2,held:options.held});wrPublicRoleBoard(input,options.available)',c);
  const nodes=[];const visit=n=>{nodes.push(n);n.children.forEach(visit);};visit(board);
  return {states:nodes.filter(n=>n.attrs['data-wr-role']).map(n=>n.attrs['data-state']),text:nodes.map(n=>n.text||'').join(' '),status:board.attrs['data-wr-role-board']};
 };
 assert.deepEqual(render().states,['CHỜ LƯỢT','CHƯA ĐẾN LƯỢT','CHƯA ĐẾN LƯỢT']);
 room.publicReservation={authority:'NONE',kind:'public-plan',cause:'request',status:'RESERVED_OUTCOME_UNKNOWN'};
 assert.equal(render().states[0],'RESERVED · OUTCOME UNKNOWN');assert.match(render().text,/Model: chưa xác minh/);
 for(const opts of [{available:false},{connection:'reconnecting'},{events:[{seq:1}]},{held:true}])assert.deepEqual(render(opts).states,['UNKNOWN','UNKNOWN','UNKNOWN']);
 room.publicReservation.cause='wrong';assert.equal(render().status,'unknown');
 room.publicReservation=null;room.publicPlan.status='REVIEW_CLAIMED';assert.equal(render().states[2],'ĐÃ GHI ACCEPT');assert.match(render().text,/không phải trạng thái tiến trình/);
 room.stopped=true;assert.deepEqual(render().states,['STOP','STOP','STOP']);
});
