'use strict';
// Portability regression: LAN discovery is only a startup display, not a prerequisite for bound HTTP.
process.env.OPENDUET_BROKER_INSECURE_DEV='0'; // no effect broker: explicit offline control fixture only
process.env.OPENDUET_SANDBOX='off';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {boot,tmp,OPT}=require('../testlib/e2e');
test('loopback HTTP stays available if OS denies network interface enumeration',OPT,async()=>{
 const d=tmp('od-lan-denied-'), pre=path.join(d,'deny.cjs');
 fs.writeFileSync(pre,"require('node:os').networkInterfaces=()=>{throw Object.assign(new Error('fixture uv_interface_addresses denied'),{code:'ERR_SYSTEM_ERROR'})};\n");
 const s=await boot({env:{OPENDUET_BROKER_INSECURE_DEV:'0',NODE_OPTIONS:'--require='+pre}});
 const r=await s.req('GET','/api/status');assert.equal(r.status,200);assert.match(s.log,/LAN discovery unavailable/);
 assert.equal((await s.req('GET','/api/state')).status,200);
 const stop=await s.req('POST','/api/stop_all',{});assert.equal(stop.status,200,stop.text);assert.equal((await s.state()).paused,true);
 await s.kill();
});
