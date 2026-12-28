'use strict';
const {test}=require('node:test');
const assert=require('assert/strict');
const fs=require('fs');
const path=require('path');
const T=require('../core/tasks');
const E=require('../orchestrator');
const {makeRepo,git}=require('../testlib/e2e');

test('OD-5.5.2 old/mismatched reviewer evidence cannot authorize effects; exact config can',()=>{
  const evidence={tested:true,reviewOk:true,mock:false,verdict:'ACCEPT',test:{command:'true',exit:0,tree:'TREE',base:'B',commit:'C',readOnly:true,sandbox:{active:true,profile:'engine'},config:'CFG'},reviewTree:'TREE',commit:'C'};
  const run={reviewedTree:'TREE',reviewedCommit:'C',baseSha:'B'};
  const blocked=(extra)=>T.evidenceBlock({...run,evidence:T.sealEvidence({...evidence,...extra})});
  assert.equal(blocked({})?.code,'no_evidence','legacy review not bound to test config');
  assert.equal(blocked({reviewReadOnly:true,reviewConfig:'DIFFERENT'})?.code,'stale_evidence');
  assert.equal(blocked({reviewReadOnly:false,reviewConfig:'CFG'})?.code,'no_evidence');
  assert.equal(blocked({reviewReadOnly:true,reviewConfig:'CFG'}),null);
});

test('OD-5.5.2 execute cannot seal ACCEPT from a different immutable review dependency snapshot, even if live deps return to tested bytes',async()=>{
  const repo=makeRepo();
  fs.writeFileSync(path.join(repo,'.gitignore'),'deps/\n');git(repo,'add','.gitignore');git(repo,'commit','-qm','ignore');
  const wt=E.createWorktree(repo,T.newId('run'));
  const live=path.join(wt.worktreePath,'deps','flag');fs.mkdirSync(path.dirname(live),{recursive:true});fs.writeFileSync(live,'tested');
  fs.writeFileSync(path.join(wt.worktreePath,'a.txt'),'changed\n');
  const run={id:T.newId('run'),repoCwd:repo,...wt,title:'e',goal:'fixture',agents:{coder:'codex',reviewer:'codex'},agentLabels:{},models:{},testCmd:'true',maxRetries:0,steps:[],notes:[],status:'running',useWorktree:true};
  const o=new E.Orchestrator({agents:[],readMemory:()=>'',appendMemory(){},onRunUpdate(){},onNotify(){},onStepOutput(){},getConnection:()=>null});
  // Test-only controlled producer and reviewer: no actual LLM or claim of a
  // real sandbox test. Both actual snapshots, digests and execute/seal path run.
  let cfg;
  o.testAndFix=async(r)=>{
    const snap=E.makeTestSnapshot(r);
    try{
      assert.equal(fs.readFileSync(path.join(snap.src,'deps','flag'),'utf8'),'tested');
      cfg=E.testConfigDigest(r,snap.deps);
      r.testEvidence={command:r.testCmd,exit:0,mock:false,tree:snap.tree,treeAfter:snap.tree,treeBefore:snap.tree,commit:snap.commit,base:r.baseSha,readOnly:true,sandbox:{active:true,profile:'engine'},config:cfg};
    }finally{E.dropTestSnapshot(snap);}
    fs.writeFileSync(live,'review-only');return true;
  };
  let reviewed=false;
  o.runStep=async(r,step)=>{
    assert.equal(step.role,'reviewer');
    reviewed=true;
    assert.equal(fs.readFileSync(path.join(step.cwd,'deps','flag'),'utf8'),'review-only');
    fs.writeFileSync(live,'tested');
    return {code:0,stdout:'VERDICT: ACCEPT'};
  };
  await o.execute(run);
  assert.ok(reviewed,'actual review dispatch path exercised');
  assert.equal(E.testConfigDigest(run),cfg,'live deps changed back to the tested configuration (ABA)');
  assert.equal(run.evidence.verdict,'UNKNOWN','reviewer saw different deps; cannot ACCEPT');
  assert.equal(run.reviewedCommit,null,'no effect-bound reviewed commit');
  assert.notEqual(run.evidence.reviewConfig,cfg,'snapshot digest recorded rather than current live digest');
});
