'use strict';
// Synthetic broker probe: same production request handler, ledger, process launcher and real local Git.
// Only the Unix socket listener is replaced by an in-memory event stream, so this can run on restricted
// CI/dev hosts. Real socket/UID/bwrap gates remain in v55.test and v55-multiuid.test.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const cp = require('child_process');
const Module = require('module');
const { EventEmitter } = require('events');
const assert = require('assert/strict');
const P = require('../broker/permit');

function loadHandler(config) {
  process.argv.push('--config', config);
  const service = path.resolve(__dirname, '../broker/service.js');
  const source = fs.readFileSync(service, 'utf8');
  const marker = '\n// ---------- socket ----------';
  assert(source.includes(marker));
  const mod = new Module(service, module);
  mod.filename = service;
  mod.paths = module.paths;
  mod._compile(source.split(marker)[0] + '\nmodule.exports={handle};', service);
  return mod.exports.handle;
}
const scenario = process.argv[2];
// Two contenders synchronously observe the old PID file as absent. The barrier is injected only at
// that read, once per process. A kernel lock need not consult a stale PID file, so no barrier runs.
if (scenario === 'contender') {
  const config = process.argv[3];
  const root = path.dirname(config);
  const read = fs.readFileSync;
  let once = false;
  fs.readFileSync = function(p, ...args) {
    if (!once && p === path.join(root, 'state', 'broker.pid')) {
      once = true;
      let result, error;
      try { result = read.call(this, p, ...args); } catch (e) { error = e; }
      fs.writeFileSync(path.join(root, 'ready-' + process.pid), '1');
      const deadline = Date.now() + 3000;
      while (fs.readdirSync(root).filter(n => n.startsWith('ready-')).length < 2 && Date.now() < deadline)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      if (error) throw error;
      return result;
    }
    return read.call(this, p, ...args);
  };
  loadHandler(config);
  console.log('LOCK_ACQUIRED');
  const deadline = Date.now() + 10000;
  const hold = setInterval(() => { if (fs.existsSync(path.join(root,'release')) || Date.now() > deadline) clearInterval(hold); }, 10);
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'od552-probe-'));
  const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
  const git = (dir, ...a) => cp.execFileSync('/usr/bin/git', ['-C', dir, ...a], { encoding: 'utf8', stdio:['ignore','pipe','pipe'], env:{PATH:'/usr/bin:/bin', HOME:root, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null'} }).trim();
  git(repo, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(repo, 'f'), 'base');
  git(repo, 'add', 'f'); git(repo, '-c','user.name=t','-c','user.email=t@t','commit','-qm','base'); const base = git(repo,'rev-parse','HEAD');
  git(repo,'checkout','-qb','candidate'); fs.writeFileSync(path.join(repo,'f'),'change'); git(repo,'add','f'); git(repo,'-c','user.name=t','-c','user.email=t@t','commit','-qm','head');
  const head=git(repo,'rev-parse','HEAD'), tree=git(repo,'rev-parse','HEAD^{tree}'); git(repo,'checkout','-q','main');
  const pack = cp.execFileSync('/usr/bin/git',['-C',repo,'pack-objects','--revs','--stdout','-q'],{input:head+'\n'});
  const remote=path.join(root,'acme','tool.git'); fs.mkdirSync(path.dirname(remote));
  cp.execFileSync('/usr/bin/git',['clone','-q','--bare',repo,remote],{stdio:'ignore'});
  // The clone includes candidate; remove it so a real push has a visible effect.
  git(remote,'update-ref','-d','refs/heads/candidate');
  for(const d of ['state','home','run'])fs.mkdirSync(path.join(root,d),{mode:0o700});
  const key=crypto.randomBytes(32), keyFile=path.join(root,'key'); fs.writeFileSync(keyFile,key,{mode:0o600});
  const config=path.join(root,'config.json'), faultFile=path.join(root,'fault.json');
  const cfg={mode:'test',allowSameUid:true,stateDir:path.join(root,'state'),home:path.join(root,'home'),socketPath:path.join(root,'run','sock'),keyFile,faultFile,testPrefixes:[root],targets:[]};
  if (scenario === 'lost-merge-ack' || scenario==='status-unreadable') {
    const wrapper=path.join(root,'fakegit');
    fs.writeFileSync(wrapper,scenario==='status-unreadable'?'#!/bin/sh\ncase " $* " in *" status --porcelain "*) exit 77;; esac\nexec /usr/bin/git "$@"\n':'#!/bin/sh\ncase " $* " in *" update-ref -m openduet-broker "*) /usr/bin/git "$@" || exit $?; exit 77;; esac\nexec /usr/bin/git "$@"\n',{mode:0o755});
    cfg.bin={git:wrapper};
  }
  if (scenario === 'cas-moved-base') {
    const wrapper=path.join(root,'fakegit'), marker=path.join(root,'race-fired');
    fs.writeFileSync(wrapper, `#!/bin/sh
case " $* " in *" commit-tree "*)
  if [ ! -e "${marker}" ]; then
    /usr/bin/git -C "${repo}" -c user.name=t -c user.email=t@t commit -q --allow-empty -m concurrent || exit $?
    touch "${marker}"
  fi;;
esac
exec /usr/bin/git "$@"
`,{mode:0o755});
    cfg.bin={git:wrapper};
  }
  if (scenario === 'child-record-write-fail') fs.writeFileSync(faultFile,JSON.stringify({saveFailAt:4}));
  if (scenario === 'erased-reflog') fs.writeFileSync(faultFile,JSON.stringify({failSavesAfter:'after_update_ref'}));
  fs.writeFileSync(config,JSON.stringify(cfg));
  const gh=path.join(root,'gh'), creates=path.join(root,'creates');
  fs.writeFileSync(gh,'#!/bin/sh\nif [ "$2" = create ]; then echo created >> "'+creates+'"; echo https://github.com/acme/tool/pull/9; exit 0; fi\nif [ "$2" = view ]; then echo \''+JSON.stringify({url:'https://github.com/acme/tool/pull/9',number:9,state:'OPEN',baseRefName:'main',headRefName:'candidate',headRefOid:head,isCrossRepository:false,headRepository:{name:'tool'},headRepositoryOwner:{login:'acme'}})+'\';exit 0;fi\necho "[]"\n',{mode:0o755});
  const listing = path.join(root,'list-hits'), releaseList = path.join(root,'release-list');
  if (scenario === 'reconcile-singleflight') {
    fs.writeFileSync(gh,'#!/bin/sh\nif [ "$2" = create ]; then echo lost >&2; exit 1; fi\nif [ "$2" = list ]; then echo hit >> "'+listing+'"; n=0; while [ ! -f "'+releaseList+'" ] && [ $n -lt 50 ]; do sleep 0.05; n=$((n+1)); done; echo "[]"; exit 0; fi\nexit 2\n',{mode:0o755});
  }
  const permit = (action,extra={}) => ({v:1,id:crypto.randomBytes(12).toString('hex'),effectId:'eff_'+crypto.randomBytes(6).toString('hex'),action,target:action==='merge'?{kind:'local',path:repo}:{kind:'file',url:'file://'+remote},repo:'acme/tool',baseBranch:'main',baseSha:base,branch:'candidate',head,tree,epoch:0,exp:Date.now()+60000,...extra});
  const count=()=>fs.existsSync(creates)?fs.readFileSync(creates,'utf8').trim().split('\n').length:0;
  const refExists=()=>{try{return git(remote,'rev-parse','--verify','refs/heads/candidate')===head}catch{return false}};
  const launch = async () => {
    if (scenario === 'startup-lock') {
      const outcomes = new Set();
      const observed = (id) => { outcomes.add(id); if(outcomes.size===2) fs.writeFileSync(path.join(root,'release'),'1'); };
      const one=(id)=>new Promise((resolve,reject)=>{const c=cp.spawn(process.execPath,[__filename,'contender',config],{stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:root}}); let s='',e='';c.stdout.on('data',d=>{s+=d;if(s.includes('LOCK_ACQUIRED'))observed(id);});c.stderr.on('data',d=>e+=d);c.once('error',reject);c.once('close',(code)=>{observed(id);resolve({code,s,e});});});
      const rows=await Promise.all([one(1),one(2)]);
      console.log('startups',JSON.stringify(rows));
      assert.equal(rows.filter(r=>r.s.includes('LOCK_ACQUIRED')).length,1,'one and only one ledger owner');
      assert.equal(rows.filter(r=>r.code===2).length,1,'contender must fail closed');
      const again=await one(3); assert.equal(again.code,0,'lock released on exit'); assert.match(again.s,/LOCK_ACQUIRED/);
      return;
    }
    const handle=loadHandler(config);
    class Socket extends EventEmitter {
      constructor(){super();this.messages=[];handle(this);}
      write(s){const v=JSON.parse(s);this.messages.push(v);this.emit('reply',v);}
      destroy(){this.emit('close');}
      feed(v){this.emit('data',JSON.stringify(v)+'\n');}
      req(op,body){const ts=Date.now();this.feed({op,body,ts,mac:P.mac(key,{op,body,ts})});}
      wait(pred){const old=this.messages.find(pred);if(old)return Promise.resolve(old);return new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(Error('timeout')),5000);const fn=(m)=>{if(pred(m)){clearTimeout(t);this.off('reply',fn);resolve(m);}};this.on('reply',fn);});}
    }
    async function execute(p) {const s=new Socket();s.req('execute',{permit:p,devGh:gh});if(s.messages[0]?.event==='accepted'&&p.action!=='pr_only'){s.feed({op:'chunk',data:pack.toString('base64')});s.feed({op:'end'});}return s.wait(m=>m.event==='result'||m.ok===false);}
    async function reconcile(id) {const s=new Socket();s.req('reconcile',{effectId:id});return s.wait(m=>m.entry);}
    if (scenario === 'lost-merge-ack' || scenario === 'erased-reflog') {
      const p=permit('merge'), r=await execute(p), landed=git(repo,'rev-parse','main');
      console.log('merge',r.entry?.state,r.entry?.code,'landed',landed!==base);
      assert.notEqual(landed,base,'real update-ref changed ref before failing');
      assert.equal(r.entry.state,'UNKNOWN','nonzero command result is not proof of no effect');
      if(scenario==='erased-reflog'){
        fs.writeFileSync(faultFile,'{}');
        git(repo,'update-ref','refs/heads/main',base);
        git(repo,'reflog','expire','--expire=all','--expire-unreachable=all','--all');
        const rec=await reconcile(p.effectId);
        assert.equal(rec.entry.state,'UNKNOWN','missing history cannot prove negative');
      } else {const rec=await reconcile(p.effectId); assert.equal(rec.entry.state,'CONFIRMED'); assert.equal(rec.entry.result.commit,landed);}
    } else if (scenario === 'cas-moved-base') {
      const p=permit('merge'), r=await execute(p);
      const current=git(repo,'rev-parse','main');
      assert.ok(fs.existsSync(path.join(root,'race-fired')),'competing base update occurred');
      assert.notEqual(current,base);
      assert.equal(git(repo,'log','-1','--format=%s','main'),'concurrent');
      assert.equal(r.entry.state,'UNKNOWN');
      assert.equal(r.entry.code,'merge_unknown');
      const rec=await reconcile(p.effectId);
      assert.equal(rec.entry.state,'UNKNOWN');
      assert.equal(rec.entry.code,'merge_unproven');
      assert.equal(git(repo,'rev-parse','main'),current,'reconcile never replays');
      const next=await execute(permit('merge',{baseSha:current}));
      assert.equal(next.code,'effect_in_flight','uncertain merge locks same ref even on a fresh permit');
      assert.equal(git(repo,'rev-parse','main'),current);
    } else if (scenario === 'status-unreadable') {
      const r=await execute(permit('merge'));
      console.log('unreadable status',r.entry?.state,r.entry?.code,'head',git(repo,'rev-parse','main'));
      assert.equal(r.entry.state,'NOT_APPLIED'); assert.equal(r.entry.code,'repo_dirty');
      assert.equal(git(repo,'rev-parse','main'),base);
    } else if (scenario === 'reconcile-singleflight') {
      const p=permit('push_pr'), r=await execute(p); assert.equal(r.entry.state,'UNKNOWN');
      const first=new Socket();first.req('reconcile',{effectId:p.effectId});
      let second;
      try {
        const until=Date.now()+3000;
        while(!fs.existsSync(listing)&&Date.now()<until)await new Promise(res=>setTimeout(res,15));
        assert.ok(fs.existsSync(listing),'first reconcile reached gh list'); 
        second=new Socket();second.req('reconcile',{effectId:p.effectId});
        const early=second.messages[0];
        assert.equal(early?.inFlight,true,'second reconcile must not replace first recovery store or dispatch another child');
        assert.equal(fs.readFileSync(listing,'utf8').trim().split('\n').length,1);
      } finally {fs.writeFileSync(releaseList,'1');await first.wait(m=>m.entry);if(second)await second.wait(m=>m.entry);}
    } else if (scenario === 'cross-ref-lock') {
      const first=new Socket(), p=permit('push_pr'); first.req('execute',{permit:p,devGh:gh}); assert.equal(first.messages[0].event,'accepted');
      const second=new Socket(); second.req('execute',{permit:permit('push_pr',{baseBranch:'candidate',branch:'other'}),devGh:gh});
      console.log('overlap',JSON.stringify(second.messages[0]));
      assert.equal(second.messages[0].code,'effect_in_flight','base of new effect overlaps head of first effect');
      const third=new Socket();third.req('execute',{permit:permit('push_pr',{baseBranch:'other',branch:'main'}),devGh:gh});
      assert.equal(third.messages[0].code,'effect_in_flight','head of new effect overlaps base of first effect');
      first.destroy();second.destroy();third.destroy();
    } else if (scenario === 'same-ref-pr') {
      const r=await execute(permit('push_pr',{branch:'main'}));
      console.log('same-ref-pr',r.code,r.entry?.state,'base',git(remote,'rev-parse','main'));
      assert.equal(r.code,'permit_invalid');
      assert.equal(git(remote,'rev-parse','main'),base,'PR must never push its own base');
    } else if (scenario === 'stale-base-before-pr') {
      fs.writeFileSync(path.join(remote,'hooks','post-receive'),'#!/bin/sh\n/usr/bin/git update-ref refs/heads/main '+head+' '+base+'\n',{mode:0o755});
      const r=await execute(permit('push_pr'));
      console.log('base moved',git(remote,'rev-parse','main')===head,'push',refExists(),'creates',count(),'state',r.entry?.state);
      assert.equal(git(remote,'rev-parse','main'),head,'post-receive changed approved base');
      assert.equal(refExists(),true,'push happened');
      assert.equal(count(),0,'stale base must not dispatch PR');
      assert.equal(r.entry.state,'PARTIAL');
      assert.equal(r.entry.prCreate,'not_dispatched');
      assert.equal(r.entry.receipts.push.sha,head);
    } else if (scenario === 'child-record-write-fail') {
      const r=await execute(permit('push_pr'));
      console.log('record failure fired',fs.existsSync(faultFile+'.fired'),'remote',refExists(),'creates',count(),'state',r.entry?.state);
      assert.equal(fs.readFileSync(faultFile+'.fired','utf8'),'4','fault occurred at child tracking save');
      assert.equal(refExists(),false,'must not release child before tracking record is durable');
      assert.equal(count(),0);
    } else throw new Error('unknown scenario '+scenario);
  };
  launch().then(()=>fs.rmSync(root,{recursive:true,force:true}),err=>{console.error(err);try{fs.rmSync(root,{recursive:true,force:true})}catch{}process.exitCode=1;});
}
