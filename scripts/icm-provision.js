#!/usr/bin/env node
'use strict';
// Explicit offline lab provisioning. No migration, no delete, no remote writes.
const fs=require('node:fs'),path=require('node:path');
const {configFromEnv}=require('../core/icm-service');
const {provision}=require('../core/icm-sqlite-ledger');
function main(args,env){
 const cfg=configFromEnv(env,{runMode:env.OPENDUET_ENV||'production',allowOfflineSqlite:true});
 if(!cfg||cfg.storage!=='sqlite-lab')throw new Error('ICM sqlite-lab explicit configuration required');
 if(args.length!==1||!path.isAbsolute(args[0]))throw new Error('usage: icm-provision.js /absolute/existing/private/data-dir');
 const data=args[0]; if(fs.realpathSync(data)!==data||!fs.lstatSync(data).isDirectory()||(fs.lstatSync(data).mode&0o077)!==0)throw new Error('private canonical data directory required');
 const dir=path.join(data,'icm');if(!fs.existsSync(dir)){fs.mkdirSync(dir,{mode:0o700});const fd=fs.openSync(data,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}
 return{storage:'sqlite-lab',file:provision(dir,cfg.sqliteLimits),production:'HOLD',authority:'NONE'};
}
if(require.main===module){try{console.log(JSON.stringify(main(process.argv.slice(2),process.env)))}catch(e){console.error(e.code||'HOLD',e.message);process.exitCode=3}}
module.exports={main};
