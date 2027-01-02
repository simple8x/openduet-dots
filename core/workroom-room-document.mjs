import {createHash,randomBytes} from 'node:crypto';
import {openSync,readSync,writeFileSync,closeSync,fstatSync,fsyncSync,linkSync,unlinkSync,constants} from 'node:fs';
import {join} from 'node:path';
import {readReviewedBundle} from './workroom-reviewed-pair.mjs';

// Independent operator-retained public document previews. No Workroom task,
// agent invocation, authority, publication or approval is created.
const SCHEMA='workroom.room-public-document.v1';
const MAX_BUNDLE=33792,MAX_RECORD=49152;
const H=x=>createHash('sha256').update(x).digest('hex');
const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const sorted=x=>Array.isArray(x)?x.map(sorted):x!==null&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;
const canonical=x=>Buffer.from(JSON.stringify(sorted(x)).replace(/[\u007f-\uffff]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))+'\n');
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const roomId=x=>typeof x==='string'&&/^wr-[0-9a-f]{20}$/.test(x);
const docId=x=>typeof x==='string'&&/^doc-[0-9a-f]{16}$/.test(x);
const rev=x=>Number.isSafeInteger(x)&&x>0&&x<=1000000;
const pin=x=>exact(x,['repo','base','tree'])&&typeof x.repo==='string'&&/^repo_[A-Za-z0-9]{1,64}$/.test(x.repo)&&sha(x.base)&&sha(x.tree);
const validBinding=x=>exact(x,['room','roomFence','pin','document','revision'])&&roomId(x.room)&&Number.isSafeInteger(x.roomFence)&&x.roomFence>=0&&pin(x.pin)&&docId(x.document)&&rev(x.revision);
const result=(status,reason)=>({schema:SCHEMA,status,authority:'NONE',reason});
function parse(bytes,max){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>max)throw Error('invalid bytes');
 const x=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 if(!canonical(x).equals(bytes))throw Error('noncanonical');
 return x;
}
function read(file,max){
 const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{const st=fstatSync(fd);if(!st.isFile()||st.size<1||st.size>max)throw Error('invalid file');const b=Buffer.alloc(max+1);let n=0;while(n<b.length){const k=readSync(fd,b,n,b.length-n,null);if(!k)break;n+=k;}if(n!==st.size||n>max)throw Error('invalid bytes');return b.subarray(0,n);}
 finally{closeSync(fd);}
}
function decoded(s){
 if(typeof s!=='string'||!s.length||s.length>4*Math.ceil(MAX_BUNDLE/3))throw Error('invalid bundle');
 const b=Buffer.from(s,'base64');if(!b.length||b.length>MAX_BUNDLE||b.toString('base64')!==s)throw Error('invalid bundle');return b;
}
function target(dir,binding){return join(dir,'workroom-reviewed-room-'+binding.room+'-'+binding.document+'-'+binding.revision+'.json');}
function inspect(bytes,expected){
 try{
  const x=parse(bytes,MAX_RECORD);
  if(!exact(x,['schema','bindingReview','bundleBase64'])||x.schema!==SCHEMA)throw Error('schema');
  const r=x.bindingReview;
  if(!exact(r,['binding','bundleSha256','verdict'])||!validBinding(r.binding)||r.verdict!=='ACCEPT'||(expected&&!canonical(r.binding).equals(canonical(expected))))throw Error('binding');
  const bundle=decoded(x.bundleBase64);
  if(r.bundleSha256!==H(bundle))throw Error('review');
  const proposal=readReviewedBundle(bundle);
  if(proposal.status!=='REVIEWED_PROPOSAL'||proposal.authority!=='NONE'||!proposal.authoredDraft)throw Error('proposal');
  return {schema:SCHEMA,status:'REVIEWED_DOCUMENT',authority:'NONE',binding:r.binding,roomReview:{authentication:'CALLER_ASSERTION_ONLY',sha256:H(canonical(r)),bundleSha256:r.bundleSha256},proposal,proofLimit:'Operator-attached public draft, not room task completion, source checkout proof, execution or production approval.'};
 }catch{return result('HOLD_INVALID','INVALID_ROOM_DOCUMENT');}
}
export function retainRoomDocument(dir,bundleBytes,bindingReviewBytes){
 const r=parse(bindingReviewBytes,4096);
 if(!validBinding(r?.binding)||!Buffer.isBuffer(bundleBytes)||bundleBytes.length>MAX_BUNDLE)throw Error('invalid room document');
 const bytes=canonical({schema:SCHEMA,bindingReview:r,bundleBase64:bundleBytes.toString('base64')});
 const checked=inspect(bytes,r.binding);
 if(checked.status!=='REVIEWED_DOCUMENT')throw Error('invalid room document');
 // Publish a complete private file once; identical re-import is idempotent.
 // Do not rename over an earlier room revision.
 const dest=target(dir,r.binding),tmp=join(dir,'.room-document-'+randomBytes(16).toString('hex'));
 let fd;
 try{
  fd=openSync(tmp,'wx',0o600);writeFileSync(fd,bytes);fsyncSync(fd);closeSync(fd);fd=undefined;
  try{linkSync(tmp,dest);}catch(e){if(e.code!=='EEXIST'||!read(dest,MAX_RECORD).equals(bytes))throw Error('room document revision already retained');}
  const parent=openSync(dir,constants.O_DIRECTORY|constants.O_RDONLY);try{fsyncSync(parent);}finally{closeSync(parent);}
 }finally{if(fd!==undefined)closeSync(fd);try{unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
 const retained=read(dest,MAX_RECORD);if(!retained.equals(bytes))throw Error('room document readback mismatch');
 return checked;
}
// Explicit offline operator entrypoint; no provider or room mutations.
export function retainRoomDocumentFiles(bundleFile,reviewFile,dir){
 return retainRoomDocument(dir,read(bundleFile,MAX_BUNDLE),read(reviewFile,4096));
}
export function readRoomDocument(dir,request,summary){
 if(!exact(request,['room','document','revision'])||!roomId(request.room)||!docId(request.document)||!rev(request.revision))return result('HOLD_INVALID','INVALID_REQUEST');
 if(!summary||summary.room!==request.room||summary.stopped!==false||summary.latched||summary.hold||!Array.isArray(summary.quarantined)||summary.quarantined.length)return result('HOLD_INVALID','ROOM_UNAVAILABLE');
 const binding={room:request.room,roomFence:summary.fence,pin:summary.pin,document:request.document,revision:request.revision};
 if(!validBinding(binding))return result('HOLD_INVALID','INVALID_ROOM_BINDING');
 try{return inspect(read(target(dir,binding),MAX_RECORD),binding);}catch(e){return e?.code==='ENOENT'?result('MISSING','ROOM_DOCUMENT_MISSING'):result('HOLD_INVALID','INVALID_ROOM_DOCUMENT');}
}
