import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {verify,createHash} from 'node:crypto';
import {observe} from '../../orchestra/observer/timon-journal.mjs';import {makeFixture} from './fixture.mjs';
const source=path.resolve(process.env.B33_TIMON_SOURCE||'');assert.ok(process.env.B33_TIMON_SOURCE,'explicit B31 source required');
test('pinned real lane observer: attests exact two sends; refuses fresh UID collision, tamper, unclosed, foreign context, wrong mode, overcap',async t=>{
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'b33fixture-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));
 // Use exact pinned source bytes in a private path, for stable source permission checks.
 const src=path.join(d,'src');fs.mkdirSync(src,{mode:0o700});for(const n of ['cloudflare-bridge.ts','private-file.ts','strict-json.ts'])fs.copyFileSync(path.join(source,n),path.join(src,n));
 const w=await makeFixture(d,src),{cfg,bridge,journalPath,observerPublic}=w;const opts={fixtureOnly:true};
 const r=await observe(cfg,opts);assert.equal(r.body.sends.length,2);assert.equal(r.body.recovery,'VERIFIED');
 const {signer,kind,body,signature}=r;assert.ok(verify(null,Buffer.from(bridge.canonicalJson({version:'aios.dr-reset.v2',signer,kind,body})),observerPublic,Buffer.from(signature,'hex')));
 const original=fs.readFileSync(journalPath);assert.equal(body.journal_sha256,createHash('sha256').update(original).digest('hex'));
 await assert.rejects(observe(cfg),/not independent/);
 await assert.rejects(observe({...cfg,expected:{...cfg.expected,session:'0'.repeat(64)}},opts),/session mismatch/);
 await assert.rejects(observe({...cfg,max_journal_bytes:1},opts),/size bound/);
 await assert.rejects(observe({...cfg,expected:{...cfg.expected,bridge_profile_sha256:'0'.repeat(64)}},opts),/profile digest/);
 fs.writeFileSync(journalPath,original.toString().trimEnd().split('\n').slice(0,-1).join('\n')+'\n');
 await assert.rejects(observe(cfg,opts),/not cleanly closed/);
 fs.writeFileSync(journalPath,Buffer.concat([original,Buffer.from('junk')]));await assert.rejects(observe(cfg,opts),/not verified/);
 fs.writeFileSync(journalPath,original);fs.chmodSync(journalPath,0o666);await assert.rejects(observe(cfg,opts),/unsafe file mode/);fs.chmodSync(journalPath,0o600);
 const copy=journalPath+'.bak';fs.renameSync(journalPath,copy);fs.symlinkSync(copy,journalPath);await assert.rejects(observe(cfg,opts),/symlink/);fs.unlinkSync(journalPath);fs.renameSync(copy,journalPath);
 fs.appendFileSync(path.join(src,'strict-json.ts'),'\n// drift');await assert.rejects(observe(cfg,opts),/source pin mismatch/);
});
