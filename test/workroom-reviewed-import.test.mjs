import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,statSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readReviewedPairDirectory,reviewedPair} from '../core/workroom-reviewed-pair.mjs';
const H=b=>createHash('sha256').update(b).digest('hex');
const sorted=x=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;
const canonical=x=>Buffer.from(JSON.stringify(sorted(x))+'\n');
const facts={sha:'a'.repeat(40),ci_run:123,ci_success:5,ci_jobs:5,browser_pass:8,browser_fail:0,node22_pass:607,node22_skip:17,node22_fail:0,scope:'staging only; native writer NOT_VERIFIED; production HOLD'};
const op={repo:'simple8x/openduet-dots',facts};
const make=note=>{const w=canonical({note,evidence:facts});return [w,canonical({artifact_sha256:H(w),reason:'reviewed',verdict:'ACCEPT'}),canonical(op)];};
const cli=fileURLToPath(new URL('../scripts/workroom-reviewed-import.mjs',import.meta.url));
const bundle='workroom-reviewed-bundle.json';
function fixture(run){const dir=mkdtempSync(join(tmpdir(),'wr-reviewed-import-'));try{const data=join(dir,'data');mkdirSync(data);const files=['writer.json','verdict.json','operator.json'].map(x=>join(dir,x));const write=parts=>parts.forEach((b,i)=>writeFileSync(files[i],b,{mode:0o600}));const invoke=()=>spawnSync(process.execPath,[cli,...files,data],{encoding:'utf8',timeout:5000});run({data,files,write,invoke});}finally{rmSync(dir,{recursive:true,force:true});}}
test('one explicit import retains exact public pair as a single canonical bundle',()=>fixture(({data,write,invoke})=>{
 const parts=make('first');write(parts);const expected=reviewedPair(parts[0],parts[1],op);
 assert.equal(readReviewedPairDirectory(data).status,'MISSING');
 const r=invoke();assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{status:'REVIEWED_PROPOSAL',authority:'NONE',artifactSha256:expected.artifact.sha256});
 assert.deepEqual(readdirSync(data),[bundle]);assert.equal(statSync(join(data,bundle)).mode&0o777,0o600);
 assert.deepEqual(readReviewedPairDirectory(data),expected);assert.deepEqual(readReviewedPairDirectory(data),expected);
 const payload=JSON.parse(readFileSync(join(data,bundle)));assert.equal(payload.schema,'workroom.reviewed-public-pair-bundle.v1');
 assert.deepEqual([payload.writerBase64,payload.verdictBase64,payload.factsBase64].map(s=>Buffer.from(s,'base64')),parts);
}));
test('invalid input leaves previous bundle untouched; later valid input replaces it',()=>fixture(({data,write,invoke})=>{
 const first=make('first');write(first);assert.equal(invoke().status,0);const old=readFileSync(join(data,bundle));const oldResult=readReviewedPairDirectory(data);
 const second=make('second');write([second[0],first[1],second[2]]);assert.equal(invoke().status,2);assert.deepEqual(readFileSync(join(data,bundle)),old);assert.deepEqual(readReviewedPairDirectory(data),oldResult);
 write(second);assert.equal(invoke().status,0);assert.notDeepEqual(readFileSync(join(data,bundle)),old);assert.deepEqual(readReviewedPairDirectory(data),reviewedPair(second[0],second[1],op));assert.deepEqual(readdirSync(data),[bundle]);
}));
test('legacy triple is read only when the single bundle is absent',()=>fixture(({data,write,invoke})=>{
 const legacy=make('legacy');['workroom-reviewed-writer.json','workroom-reviewed-verdict.json','workroom-reviewed-facts.json'].forEach((p,i)=>writeFileSync(join(data,p),legacy[i],{mode:0o600}));
 assert.deepEqual(readReviewedPairDirectory(data),reviewedPair(legacy[0],legacy[1],op));
 const latest=make('latest');write(latest);assert.equal(invoke().status,0);const expected=reviewedPair(latest[0],latest[1],op);assert.deepEqual(readReviewedPairDirectory(data),expected);
 const original=readFileSync(join(data,bundle));for(const bad of [Buffer.from('{}\n'),canonical({...JSON.parse(original),writerBase64:'@@@'}),canonical({...JSON.parse(original),factsBase64:undefined}),Buffer.concat([original,Buffer.from('\n')])]){
  writeFileSync(join(data,bundle),bad);const r=readReviewedPairDirectory(data);assert.equal(r.status,'HOLD_INVALID');assert.equal(r.authority,'NONE');assert.equal(r.artifact,undefined);
 }
 rmSync(join(data,bundle));assert.deepEqual(readReviewedPairDirectory(data),reviewedPair(legacy[0],legacy[1],op));
}));

test('explicit authored-text import preserves distinct reviewed body bytes with identical public facts',()=>fixture(({data,files,write,invoke})=>{
 const opt=()=>spawnSync(process.execPath,[cli,...files,data,'--retain-authored-text'],{encoding:'utf8',timeout:5000});
 const first=make('First model draft.'),second=make('Second model draft.');
 write(first);assert.equal(invoke().status,0);assert.equal(readReviewedPairDirectory(data).authoredDraft,undefined);
 for(const [parts,text] of [[first,'First model draft.'],[second,'Second model draft.']]){
  write(parts);const r=opt();assert.equal(r.status,0,r.stderr);
  const result=readReviewedPairDirectory(data);assert.equal(result.authoredDraft.text,text);assert.equal(result.authoredDraft.sha256,H(text));assert.equal(result.source.noteSha256,H(text));assert.equal(result.authoredDraft.authentication,'CALLER_ASSERTION_ONLY');
  assert.equal(result.authoredDraft.format,'text/plain');assert.equal(result.authority,'NONE');assert.equal(JSON.parse(r.stdout).authoredDraftSha256,H(text));
  assert.equal(result.artifact.text.includes(text),false);
 }
 assert.notEqual(H('First model draft.'),H('Second model draft.'));
 const retained=readFileSync(join(data,bundle));write([first[0],second[1],first[2]]);
 assert.equal(opt().status,2);assert.deepEqual(readFileSync(join(data,bundle)),retained);
 const malformed={...JSON.parse(retained),verdictBase64:second[0].toString('base64')};
 writeFileSync(join(data,bundle),canonical(malformed));const bad=readReviewedPairDirectory(data);assert.equal(bad.status,'HOLD_INVALID');assert.equal(bad.authoredDraft,undefined);
}));
