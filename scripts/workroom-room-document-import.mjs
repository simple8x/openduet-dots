import {retainRoomDocumentFiles} from '../core/workroom-room-document.mjs';
try{
 if(process.argv.length!==5)throw Error('usage: node scripts/workroom-room-document-import.mjs <bundle.json> <binding-review.json> <data-dir>');
 const r=retainRoomDocumentFiles(...process.argv.slice(2));
 console.log(JSON.stringify({status:r.status,authority:r.authority,binding:r.binding,bodySha256:r.proposal.authoredDraft.sha256}));
}catch(e){console.error(e.message);process.exitCode=2;}
