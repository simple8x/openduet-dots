import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {makeFixture} from './fixture.mjs';import {observe} from '../../orchestra/observer/timon-journal.mjs';
const src=process.env.B33_TIMON_SOURCE;if(!src)throw new Error('pin required');
const d=fs.mkdtempSync(path.join(os.tmpdir(),'b33-python-'));
try{
  const p=path.join(d,'src');fs.mkdirSync(p,{mode:0o700});
  for(const n of ['cloudflare-bridge.ts','private-file.ts','strict-json.ts'])fs.copyFileSync(path.join(src,n),path.join(p,n));
  const {cfg}=await makeFixture(d,p);const envelope=await observe(cfg,{fixtureOnly:true});
  console.log(JSON.stringify({envelope,observer_key:cfg.observer_public_key}));
}finally{fs.rmSync(d,{recursive:true,force:true})}
