'use strict';
// Operator-only local import of a prepared evidence snapshot; never accepts
// web input or invokes a model, git, external program, provider or CI.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {validate,readSnapshot}=require('../core/workroom-evidence');
function importSnapshot(source,dir) {
  const st=fs.statSync(source);
  if(!st.isFile()||st.size>65536||st.size===0)throw Error('invalid input size');
  const bytes=Buffer.from(JSON.stringify(validate(JSON.parse(fs.readFileSync(source,'utf8'))))+'\n');
  if(bytes.length>65536)throw Error('snapshot too large');
  const target=path.join(dir,'workroom-evidence.json'),tmp=path.join(dir,'.evidence-'+crypto.randomBytes(16).toString('hex'));
  let fd;
  try {
    fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    fs.renameSync(tmp,target);const parent=fs.openSync(dir,fs.constants.O_DIRECTORY|fs.constants.O_RDONLY);
    try{fs.fsyncSync(parent);}finally{fs.closeSync(parent);}
  } finally {if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
  const result=readSnapshot(dir);if(result.status!=='AVAILABLE')throw Error('readback failed');
  return result;
}
if(require.main===module){try{if(process.argv.length!==4)throw Error('usage: node scripts/workroom-evidence-import.js <snapshot.json> <data-dir>');let r=importSnapshot(process.argv[2],process.argv[3]);console.log(JSON.stringify({status:r.status,authority:r.authority,snapshotSha256:r.snapshotSha256}));}catch(e){console.error(e.message);process.exitCode=1;}}
module.exports={importSnapshot};
