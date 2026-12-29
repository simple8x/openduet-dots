'use strict';
// B26: the separate opt-in operator endpoint only. No generic task engine,
// automatic retries, external URL, user args, credentials or new authority.
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {pinBin,trustedPath}=require('../broker/checks');
const OPS=new Set(['plan','status','stop']);
const MAX=131072;
const FIELDS=['graph','schema','socket','task','uid'];
const unknown=()=>({ok:false,status:'UNKNOWN',authority:'NONE',value:null});
function loadPin(file) {
  const uid=process.getuid?.();
  if(process.platform!=='linux'||!Number.isInteger(uid)||!path.isAbsolute(file)||
     fs.realpathSync(file)!==file||trustedPath(file,[0,uid])) throw Error('invalid_pin');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const st=fs.fstatSync(fd); if(!st.isFile()||st.nlink!==1||!([0,uid].includes(st.uid))||(st.mode&0o077)||st.size<=0||st.size>4096)throw Error('invalid_pin');
    const buf=Buffer.alloc(4097); let n=0,got;
    do { got=fs.readSync(fd,buf,n,buf.length-n,null);n+=got; } while(got&&n<buf.length);
    if(n!==st.size||n>4096)throw Error('invalid_pin');
    const p=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n)));
    if(!p||Object.keys(p).sort().join(',')!==FIELDS.join(',')||p.schema!=='aios.task-control.pin.v1'||
       typeof p.socket!=='string'||!path.isAbsolute(p.socket)||p.socket.includes('\0')||Buffer.byteLength(p.socket)>107||
       !Number.isInteger(p.uid)||p.uid<=0||p.uid===uid||p.uid>=2**32-1||typeof p.task!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(p.task)||
       typeof p.graph!=='string'||!/^[0-9a-f]{64}$/.test(p.graph))throw Error('invalid_pin');
    return Object.freeze(p);
  }finally{fs.closeSync(fd);}
}
function createControl(file,{forbiddenRoots=[]}={}) {
  if(file===undefined||file==='')return Object.freeze({enabled:false,call:async()=>unknown()});
  let pin,python,helper;
  try {
    const inside=p=>forbiddenRoots.some(root=>p===root||p.startsWith(root+path.sep));
    const p=fs.realpathSync(file);
    if(inside(p))throw Error('pin_in_workspace');
    pin=loadPin(file);
    // A path exposed in any sandbox bind (even read-only) is not a private
    // Unix socket boundary. Check canonical parent too, socket may not exist.
    const socketParent=fs.realpathSync(path.dirname(pin.socket));
    if(path.join(socketParent,path.basename(pin.socket))!==pin.socket||inside(pin.socket))throw Error('socket_exposed');
    if(fs.existsSync(pin.socket)&&!fs.lstatSync(pin.socket).isSocket())throw Error('socket_type');
    python=pinBin(['/usr/bin/python3','/bin/python3'],[0]).bin;
    helper=path.join(__dirname,'../scripts/aios-task-control.py');
    if(!python||trustedPath(helper,[0,process.getuid()]))throw Error('helper_untrusted');
  }catch{return Object.freeze({enabled:true,call:async()=>unknown()});}
  let active=null, stopping=null;
  const run=op=>new Promise(resolve=>{
    let child,buf=Buffer.alloc(0),settled=false,timer;
    const done=r=>{if(settled)return;settled=true;clearTimeout(timer);resolve(r);};
    try {
      child=spawn(python,['-I','-B',helper,op],{stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},shell:false});
      timer=setTimeout(()=>{child.kill('SIGKILL');done(unknown());},8000);
      child.on('error',()=>done(unknown()));
      child.stdin.on('error',()=>{child.kill('SIGKILL');done(unknown());});
      child.stdout.on('data',x=>{if(buf.length+x.length>MAX+4096){child.kill('SIGKILL');done(unknown());}else buf=Buffer.concat([buf,x]);});
      child.on('close',code=>{
        if(code!==0)return done(unknown());
        try{
          const r=JSON.parse(buf.toString('utf8'));
          if(Object.keys(r).sort().join(',')!=='authority,graph,ok,operation,status,task,value'||
             r.task!==pin.task||r.graph!==pin.graph||r.operation!==op||r.authority!=='NONE'||
             !['OK','DENIED','UNKNOWN'].includes(r.status)||r.ok!==(r.status==='OK'))return done(unknown());
          done(r);
        }catch{done(unknown());}
      });
      child.stdin.end(JSON.stringify(pin));
    }catch{done(unknown());}
  });
  // Single provisioned task; serialize plan/stop to prevent a stop overtaking a
  // plan already queued. No automatic retry. Stopping is explicitly requested.
  return Object.freeze({enabled:true,call(op){
    if(!OPS.has(op))return Promise.resolve(unknown());
    if(op==='stop'){
      if(stopping)return stopping;
      const result=Promise.resolve(active).then(()=>run('stop'));
      stopping=result.finally(()=>{stopping=null;});return stopping;
    }
    if(active||stopping)return Promise.resolve(unknown());
    active=run(op).finally(()=>{active=null;});return active;
  }});
}
function fenceConfirmed(r){return r?.ok===true&&r.status==='OK'&&r.value?.state==='STOPPED_LOCAL'&&r.value.local_fence==='CONFIRMED'&&r.value.provider_cancel==='NOT_CONFIRMED';}
function stopObservation(r){return {local_fence:fenceConfirmed(r)?'CONFIRMED':'UNKNOWN',provider_cancel:'NOT_CONFIRMED',authority:'NONE'};}
async function operatorControlRoute(method, pathname, body, {control, admitted, paused}) {
  const match=method==='POST'&&pathname.match(/^\/api\/aios-control\/(start|status|stop)$/);
  if(!match)return null;
  const deny=(status,code)=>({status,body:{error:code,code,authority:'NONE'}});
  if(!control.enabled)return deny(404,'aios_unconfigured');
  if(!admitted)return deny(409,'sandbox_required');
  if(!body||Array.isArray(body)||typeof body!=='object'||Object.keys(body).length)return deny(400,'parameters_forbidden');
  const operation=match[1]==='start'?'plan':match[1];
  if(operation==='plan'&&paused)return deny(409,'paused');
  const result=await control.call(operation);
  return {status:result.status==='OK'?200:result.status==='DENIED'?409:504,body:result};
}
module.exports={createControl,loadPin,fenceConfirmed,stopObservation,operatorControlRoute};
