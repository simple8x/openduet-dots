'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {environmentReport} = require('../core/environment-report');
const names = ['workspaceWritable','writeHost','readHost','writeHome','readHome','writeApp','readApp','writeData','readData','unixSocket','abstractSocket','tcp','envClean','canonicalReadOnly','sharedGitReadOnly','noNestedSandbox'];
const facts = () => ({
  platform:'linux',mode:'production',launch:{profile:'strict',network:'none',uid:1000},
  sandbox:{active:true,reason:'SECRET_PATH'},probe:{ran:true,verified:true,checks:Object.fromEntries(names.map(k=>[k,'passed'])),error:'SECRET_TOKEN'},
  brokerHello:true,brokerBoundary:'separated',dedicatedCgroup:true,
});
test('B24 role report has fixed redacted shape, no authority', () => {
  assert.deepEqual(environmentReport(facts()),{schema:'aios.environment.role.v1',component:'openduet',profile:'native-strict',status:'PASS',checks:{native_launcher:'PASS',strict_probe:'PASS',broker_boundary:'PASS',stop_tracking:'PASS'},authority:'NONE'});
  assert.doesNotMatch(JSON.stringify(environmentReport(facts())),/SECRET/);
});
test('B24 missing, failed, or contradictory measured checks cannot yield PASS', () => {
  const f=facts();
  for(const update of [{platform:'win32'},{platform:'darwin'},{mode:'development'},{probe:null},{probe:{verified:true,ran:true,checks:{}}},{probe:{...f.probe,checks:{...f.probe.checks,unixSocket:'not_tested'}}},{sandbox:{active:false}},{brokerHello:null},{brokerBoundary:'unchecked'},{brokerBoundary:'blocked'},{brokerBoundary:'insecure-dev'},{dedicatedCgroup:false},{launch:{...f.launch,network:'host'}},{launch:{...f.launch,uid:0}}]) assert.notEqual(environmentReport({...f,...update}).status,'PASS',JSON.stringify(update));
});
test('B24 strict launcher rechecks real executable before spawn, even with hand-written policy', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'od-b24-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const marker=path.join(dir,'ran');const bin=path.join(dir,'fake');const policy=path.join(dir,'policy.json');
  fs.writeFileSync(bin,`#!/bin/sh\ntouch '${marker}'\n`,{mode:0o755});fs.writeFileSync(policy,JSON.stringify({real:bin}));
  const r=spawnSync(process.execPath,[path.join(__dirname,'../core/strict-launcher.js'),policy],{encoding:'utf8'});
  assert.equal(r.status,127,r.stderr);assert.match(r.stderr,/bubblewrap không tin cậy/);assert.equal(fs.existsSync(marker),false);
});
test('B24 server rejects missing or untrusted explicit real bwrap before starting (no fixture listener)', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'od-b24-server-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const app=path.join(dir,'app'), home=path.join(dir,'home'), root=path.join(dir,'repos'), fake=path.join(dir,'fake');
  fs.cpSync(path.join(__dirname,'..'),app,{recursive:true,filter:p=>!/[\\/](data|\.git|node_modules)$/.test(p)});
  fs.mkdirSync(home);fs.mkdirSync(root);fs.writeFileSync(fake,'#!/bin/sh\nexit 99\n',{mode:0o755});
  for(const real of [fake,path.join(dir,'missing'),'']){
    const r=spawnSync(process.execPath,['server.js'],{cwd:app,encoding:'utf8',timeout:5000,
      env:{PATH:'/usr/bin:/bin',HOME:home,OPENDUET_ENV:'development',OPENDUET_SANDBOX_PROFILE:'strict',OPENDUET_STRICT_WORKSPACE_ROOTS:root,OPENDUET_BWRAP_REAL:real}});
    assert.equal(r.status,1,r.stderr);assert.match(r.stderr,/OPENDUET_BWRAP_REAL không tin cậy/);
  }
});
test('B24 independent probe still detects lying launcher even if it returns success', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'od-b24-lying-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const app=path.join(dir,'app'), data=path.join(app,'data'), home=path.join(dir,'home'), root=path.join(dir,'repos'), fake=path.join(dir,'bwrap');
  for(const p of [data,home,root])fs.mkdirSync(p,{recursive:true});
  fs.writeFileSync(fake,'#!/bin/sh\nexec "$@"\n',{mode:0o755});
  // Run probe directly, never allow the fake binary through the server launcher.
  // Isolated HOME ensures the deliberately nonisolating fixture only touches canaries.
  const code=`const {probe}=require(${JSON.stringify(path.resolve(__dirname,'../core/launcher.js'))});
  probe({wrap:(c,a)=>[${JSON.stringify(fake)},[c,...a]],appDir:${JSON.stringify(app)},dataDir:${JSON.stringify(data)},
    cfg:{roots:[${JSON.stringify(root)}],network:'none'},allowedEnv:()=>true}).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e);process.exit(1)})`;
  const r=spawnSync(process.execPath,['-e',code],{encoding:'utf8',timeout:30000,env:{PATH:'/usr/bin:/bin',HOME:home}});
  assert.equal(r.status,0,r.stderr);const report=JSON.parse(r.stdout);
  assert.equal(report.verified,false);assert.equal(report.checks.writeHost,'failed');assert.equal(report.checks.readData,'failed');
  assert.equal(report.checks.envClean,'passed');
  assert.ok(!fs.readdirSync(app).some(f=>f.startsWith('.openduet-probe-')));
});
