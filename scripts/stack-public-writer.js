#!/usr/bin/env node
'use strict';
const {runPublicStage,invokePython}=require('../core/stack-public-writer');
const fs=require('node:fs');const path=require('node:path');
const names=['root','python','aios-source','orchestra-source','existing-root','source-git-dir','candidate-git-dir','deps','expected-operation'];
try{
  if(process.platform!=='linux'||typeof process.getuid!=='function'||process.getuid()===0)throw Error('non-root Linux staging only');
  const o={},a=process.argv.slice(2);
  for(let i=0;i<a.length;i+=2){const k=a[i]?.slice(2);if(!a[i]?.startsWith('--')||!names.includes(k)||k in o||!a[i+1])throw Error('invalid or duplicate option');o[k]=a[i+1];}
  if(Object.keys(o).length!==names.length||names.some(k=>!o[k]))throw Error('exact observe-only options required');
  for(const k of names.filter(k=>k!=='expected-operation'))if(!path.isAbsolute(o[k]))throw Error('absolute operator-owned paths required');
  if(!/^[0-9a-f]{64}$/.test(o['expected-operation'])||!fs.statSync(fs.realpathSync(o.python)).isFile())throw Error('invalid operation or interpreter');
  process.umask(0o077);
  const plan={root:o.root,aios_source:o['aios-source'],orchestra_source:o['orchestra-source'],existing_root:o['existing-root'],source_git_dir:o['source-git-dir'],candidate_git_dir:o['candidate-git-dir'],deps:o.deps,expected_operation:o['expected-operation']};
  console.log(JSON.stringify(runPublicStage(plan,(phase,root)=>invokePython(o.python,phase,root))));
}catch(e){console.error(JSON.stringify({status:'HOLD',production:'HOLD',retry:false,reason:String(e.message||e).slice(0,180)}));process.exitCode=1;}
