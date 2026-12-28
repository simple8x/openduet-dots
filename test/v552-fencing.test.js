'use strict';
const {test}=require('node:test');
const assert=require('assert/strict');
const path=require('path');
const {spawnSync}=require('child_process');
const probe=path.resolve(__dirname,'../testlib/broker-fence-probe.js');
for (const scenario of ['startup-lock','lost-merge-ack','erased-reflog','cross-ref-lock','same-ref-pr','stale-base-before-pr','child-record-write-fail','status-unreadable','reconcile-singleflight','cas-moved-base']) {
  test('OD-5.5.2 broker invariant: '+scenario,()=>{
    const r=spawnSync(process.execPath,[probe,scenario],{encoding:'utf8',timeout:20000,env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent'}});
    assert.equal(r.status,0,[r.stdout,r.stderr,r.error?.message].filter(Boolean).join('\n'));
  });
}
