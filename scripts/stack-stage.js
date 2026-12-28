#!/usr/bin/env node
'use strict';
const {runStage,invokePython}=require('../core/stack-stage');
const path=require('node:path');
const fs=require('node:fs');
const names=new Set(['mode','root','python','aios-source','orchestra-source','timon-repo','timon-state','workspace','existing-root','expected-operation']);
try {
  if(process.platform!=='linux' || typeof process.getuid!=='function' || process.getuid()===0) throw Error('non-root Linux staging only');
  const args=process.argv.slice(2); const o={};
  for(let i=0;i<args.length;i+=2) {
    const k=args[i]?.slice(2); if(!args[i]?.startsWith('--')||!names.has(k)||k in o||!args[i+1]) throw Error('invalid or duplicate option');
    o[k]=args[i+1];
  }
  const common=['mode','root','python','aios-source','orchestra-source'];
  const required=common.concat(o.mode==='launch'?['timon-repo','timon-state','workspace']:o.mode==='observe'?['existing-root','expected-operation']:['invalid-mode']);
  if(Object.keys(o).length!==required.length || required.some(k=>!o[k])) throw Error('exact staging options required');
  for(const k of required.filter(k=>!['mode','expected-operation'].includes(k))) {
    if(!path.isAbsolute(o[k])) throw Error('absolute operator-owned paths required');
  }
  if(o.mode==='observe'&&!/^[0-9a-f]{64}$/.test(o['expected-operation'])) throw Error('exact operation required for observe');
  process.umask(0o077);
  const python=fs.realpathSync(o.python);
  // Resolving venv interpreter would lose its site-packages; execute the
  // operator-supplied absolute path, never a PATH-selected binary.
  if(!fs.statSync(python).isFile()) throw Error('invalid interpreter');
  const plan={mode:o.mode,root:o.root,aios_source:o['aios-source'],orchestra_source:o['orchestra-source']};
  if(o.mode==='launch') Object.assign(plan,{timon_repo:o['timon-repo'],timon_state:o['timon-state'],workspace:o.workspace});
  else Object.assign(plan,{existing_root:o['existing-root'],expected_operation:o['expected-operation']});
  console.log(JSON.stringify(runStage(plan,(phase,root)=>invokePython(o.python,phase,root))));
} catch(e) { console.error(JSON.stringify({status:'HOLD',production:'HOLD',retry:false,reason:String(e.message||e).slice(0,180)})); process.exitCode=1; }
