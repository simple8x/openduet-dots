'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),https=require('node:https');
const {runAlibabaPublicStep}=require('../core/workroom-alibaba-public');
test('Alibaba key format: workspace punctuation recognized before network; unsafe formats still held',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wr-key-format-')),keyFile=path.join(dir,'key');
 const room='wr-'+'1'.repeat(20),role='writer',cause='public-plan-test-01',model='qwen4-max';
 const quota={region:'Singapore',room,role,cause,model,freeQuotaOnly:true,noPaidOverageConfirmed:true,maxRequests:1,remainingTokens:100000,checkedAt:Date.now(),expiresAt:Date.now()+600000};
 let requests=0;t.mock.method(https,'request',()=>{requests++;throw Error('unexpected network');});
 const probe=async(key,expected)=>{
  fs.writeFileSync(keyFile,key,{mode:0o600});
  const r=await runAlibabaPublicStep({room,role,cause,model,quota,keyFile,port:0});
  assert.equal(r.reason,expected);assert.equal(r.providerReceipt.outboundAttempts,0);assert.equal(r.authority,'NONE');assert.equal(JSON.stringify(r).includes(key),false);
 };
 try{
  await probe('sk-fake_test_credential_12345','INVALID_CONFIGURATION');
  await probe('sk-ws-fictional.example_'+ 'a'.repeat(92),'INVALID_CONFIGURATION');
  for(const key of ['sk-sp-fake_plan_only_12345','sk-other.fake_test_credential_12345','sk-ws-fake..test_credential_12345','sk-ws-fake.test\r\nAuthorization: injected','sk-ws-fake.test/escape12345','sk-ws-fake.test*redacted'])await probe(key,'KEY_UNAVAILABLE');
  assert.equal(requests,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
