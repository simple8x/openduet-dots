// Operator-invoked import for fixed public release-note data only.
// No model, agent, remote service, task completion or publication.
import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync, constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareReviewedBundle,readReviewedPairDirectory,REVIEWED_BUNDLE_NAME } from '../core/workroom-reviewed-pair.mjs';

export function importReviewedPair(writer,verdict,facts,dir,options) {
  // Validate all inputs before replacing the retained generation.
  const {bytes,result}=prepareReviewedBundle(writer,verdict,facts,options);
  const target=join(dir,REVIEWED_BUNDLE_NAME),tmp=join(dir,'.reviewed-'+randomBytes(16).toString('hex'));
  let fd;
  try {
    fd=openSync(tmp,'wx',0o600);
    writeFileSync(fd,bytes);fsyncSync(fd);closeSync(fd);fd=undefined;
    renameSync(tmp,target);
    const parent=openSync(dir,constants.O_DIRECTORY|constants.O_RDONLY);
    try{fsyncSync(parent);}finally{closeSync(parent);}
  } finally {if(fd!==undefined)closeSync(fd);try{unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
  const current=readReviewedPairDirectory(dir);
  if(current.status!=='REVIEWED_PROPOSAL'||current.authority!=='NONE'||current.artifact.sha256!==result.artifact.sha256||current.authoredDraft?.sha256!==result.authoredDraft?.sha256)throw Error('reviewed bundle readback mismatch');
  return {status:current.status,authority:current.authority,artifactSha256:current.artifact.sha256,...(current.authoredDraft?{authoredDraftSha256:current.authoredDraft.sha256}:{})};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const authoredText=process.argv.length===7&&process.argv[6]==='--retain-authored-text';
    if(process.argv.length!==6&&!authoredText)throw Error('usage: node scripts/workroom-reviewed-import.mjs <writer.json> <reviewer.json> <operator.json> <data-dir> [--retain-authored-text]');
    process.stdout.write(JSON.stringify(importReviewedPair(...process.argv.slice(2,6),{authoredText}))+'\n');
  }catch(e){console.error(e.message);process.exitCode=2;}
}
