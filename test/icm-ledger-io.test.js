'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {spawnSync}=require('node:child_process');
const {Ledger}=require('../core/icm-ledger');
const PIN={tenant:'t',project:'p'};
function setup(t){const d=fs.mkdtempSync(path.join(os.tmpdir(),'icm-io-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d;}
test('ICM corrupt records container must not be reported as empty export',t=>{
 const dir=setup(t), ledger=new Ledger(dir);
 assert.deepEqual(ledger.allRecordTasks(),[]);
 fs.writeFileSync(path.join(dir,'records'),'not a directory');
 assert.throws(()=>ledger.exportBundle({pin:PIN,snapshot:{}}),e=>e.code==='owner_ledger_broken');
});
test('ICM export refuses a symlinked records container even when target is empty',t=>{
 const dir=setup(t), ledger=new Ledger(dir), outside=path.join(dir,'outside');
 fs.mkdirSync(outside); fs.symlinkSync(outside,path.join(dir,'records'));
 assert.throws(()=>ledger.exportBundle({pin:PIN,snapshot:{}}),e=>e.code==='owner_ledger_broken');
});
test('ICM corrupt FIFO ledger entry refuses without indefinitely blocking control loop',t=>{
 const dir=setup(t), ledger=new Ledger(dir);
 const p=path.join(dir,'generations');fs.mkdirSync(p); const fifo=path.join(p,'000001.json');
 assert.equal(spawnSync('mkfifo',[fifo]).status,0);
 const script=`const {Ledger}=require(${JSON.stringify(require.resolve('../core/icm-ledger'))});try{new Ledger(process.argv[1]).head({tenant:'t',project:'p'});process.exit(4)}catch(e){console.log(e.code);process.exit(e.code==='ledger_broken'?0:5)}`;
 const r=spawnSync(process.execPath,['-e',script,dir],{encoding:'utf8',timeout:1000});
 assert.equal(r.status,0,JSON.stringify({error:r.error?.code,status:r.status,out:r.stdout}));
});
test('ICM bound on ledger file: oversized sparse file is refused before allocation',t=>{
 const dir=setup(t), ledger=new Ledger(dir), p=path.join(dir,'generations');
 fs.mkdirSync(p);const f=path.join(p,'000001.json');fs.writeFileSync(f,'x');fs.truncateSync(f,32*1024*1024);
 assert.throws(()=>ledger.head(PIN),e=>e.code==='ledger_broken');
});
