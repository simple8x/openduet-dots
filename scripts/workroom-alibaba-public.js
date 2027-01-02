'use strict';
// Explicitly run one reviewed public-text stage on the Workroom host.
// No daemon, automatic retries, or provider credential in argv or output.
const fs=require('node:fs');
const {runAlibabaPublicStep}=require('../core/workroom-alibaba-public');
function privateText(file,limit){
 if(typeof file!=='string'||!file)return null;
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const s=fs.fstatSync(fd);
  if(!s.isFile()||s.uid!==process.getuid?.()||s.nlink!==1||(s.mode&0o777)!==0o600||s.size<1||s.size>limit)return null;
  const b=Buffer.alloc(limit+1),n=fs.readSync(fd,b,0,b.length,0);
  return n===s.size?b.subarray(0,n).toString('utf8'):null;
 }finally{fs.closeSync(fd);}
}
async function main(){
 let config,token;
 try{
  if(process.argv.length!==4||process.argv[2]!=='--config')throw Error('config');
  const raw=privateText(process.argv[3],8192);if(!raw)throw Error('config');
  config=JSON.parse(raw);
  if(!config||!['cause,keyFile,model,port,quota,role,room,tokenFile','cause,model,port,quota,role,room,tokenFile'].includes(Object.keys(config).sort().join(',')))throw Error('config');
  token=privateText(config.tokenFile,512)?.trim();
  if(!token||!/^wrt_wr-[0-9a-f]{20}_[a-f0-9]{64}$/.test(token))throw Error('token');
 }catch{console.log(JSON.stringify({authority:'NONE',status:'HOLD',reason:'PRIVATE_CONFIG_OR_TOKEN_UNAVAILABLE'}));process.exitCode=2;return;}
 const result=await runAlibabaPublicStep({port:config.port,room:config.room,role:config.role,cause:config.cause,model:config.model,keyFile:config.keyFile,quota:config.quota,token});
 console.log(JSON.stringify(result));
 if(result.status!=='PROPOSED')process.exitCode=2;
}
main().catch(()=>{console.log(JSON.stringify({authority:'NONE',status:'HOLD',reason:'OUTCOME_UNKNOWN'}));process.exitCode=2;});
