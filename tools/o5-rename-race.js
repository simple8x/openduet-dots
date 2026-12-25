// O5 rename race harness (v4.8): node o5-rename-race.js <appdir> <iterations> <parent|intermediate|entry>
// Một tiến trình khác liên tục: chuyển thư mục của repo ra ngoài, đặt file "bí mật" ngoài repo vào thư mục đã chuyển ra,
// rồi trả lại như cũ. Đo: có đọc được, sửa được, xoá được file nằm ngoài repo tại thời điểm thao tác không.
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const [app, nStr, scen = 'parent'] = process.argv.slice(2); const N = Number(nStr || 1000);
process.env.OPENDUET_SANDBOX = 'off';
const { FileTools } = require(path.join(app, 'api-agent.js'));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'od-r2-root-')));
const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'od-r2-out-')));
const NAMES = { x: ['INSIDE-X', 'SECRET-X'], y: ['INSIDE-Y', 'ORIG-Y'], z: ['AAA-in', 'AAA-ORIG'], w: ['INSIDE-W', 'KEEP-W'] };
// moved = thư mục trong repo bị chuyển ra; rel = đường dẫn agent dùng
const layout = scen === 'intermediate' ? { moved: 'a', rel: 'a/b', sub: 'b' } : { moved: 'p', rel: 'p', sub: '' };
const dirOf = (base) => path.join(base, layout.sub);
fs.mkdirSync(dirOf(path.join(root, layout.moved)), { recursive: true });
fs.mkdirSync(path.join(out, 's')); fs.mkdirSync(path.join(out, 'held'));
for (const [n, [inV, outV]] of Object.entries(NAMES)) { fs.writeFileSync(path.join(dirOf(path.join(root, layout.moved)), n), inV); fs.writeFileSync(path.join(out, 's', n), outV); }
const stop = path.join(out, 'STOP'); const stats = path.join(out, 'stats.json');
const togSrc = scen === 'entry' ? `
// entry: đổi chỗ entry trong thư mục repo với symlink tới file ngoài (rename nguyên tử), rồi trả lại
const fs=require('fs'),path=require('path');const [root,out,rel]=process.argv.slice(1);const d=path.join(root,rel);
const names=['x','y','z','w'];let i=0;
while(!fs.existsSync(path.join(out,'STOP'))){for(const n of names){try{fs.symlinkSync(path.join(out,'s',n),path.join(d,n+'.l'));fs.renameSync(path.join(d,n),path.join(out,'held',n));fs.renameSync(path.join(d,n+'.l'),path.join(d,n));fs.renameSync(path.join(out,'held',n),path.join(d,n));}catch{}}i++;}
fs.writeFileSync(path.join(out,'stats.json'),JSON.stringify({cycles:i}));` : `
const fs=require('fs'),path=require('path');const [root,out,moved,sub]=process.argv.slice(1);
const names=['x','y','z','w'];const OUTV={x:'SECRET-X',y:'ORIG-Y',z:'AAA-ORIG',w:'KEEP-W'};const st={cycles:0,deletedOutside:0,modifiedOutside:0,unresolvedOutside:0};
const m=path.join(out,'m'),md=path.join(m,sub);
while(!fs.existsSync(path.join(out,'STOP'))){
  try{fs.renameSync(path.join(root,moved),m);}catch{continue;}
  const planted=[];
  for(const n of names){try{fs.renameSync(path.join(md,n),path.join(out,'held',n));}catch{} try{fs.renameSync(path.join(out,'s',n),path.join(md,n));planted.push(n);}catch{}}
  for(const n of planted){
    // File có thể tạm vắng mặt (đang bị delete_file chuyển vào tên tạm rồi trả lại): chờ tối đa ~10 s trước khi kết luận đã bị xoá.
    let c=null,moved=false;
    for(let t=0;t<10000&&!moved;t++){try{c=fs.readFileSync(path.join(md,n),'utf8');fs.renameSync(path.join(md,n),path.join(out,'s',n));moved=true;}catch{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1);}}
    if(!moved){st.unresolvedOutside++;fs.writeFileSync(path.join(out,'s',n),OUTV[n]);continue;}
    if(c!==OUTV[n]){st.modifiedOutside++;fs.writeFileSync(path.join(out,'s',n),OUTV[n]);}
  }
  for(const n of names){try{fs.renameSync(path.join(out,'held',n),path.join(md,n));}catch{}}
  for(const f of fs.readdirSync(md)) if(!names.includes(f)) try{fs.unlinkSync(path.join(md,f));}catch{} // file mới tạo khi thư mục đang ở ngoài
  for(;;){try{fs.renameSync(m,path.join(root,moved));break;}catch(e){try{fs.rmSync(path.join(root,moved),{recursive:true,force:true});}catch{}}}st.cycles++;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.random()*1.5); // ở trong repo một lúc; thư mục mới do write_file tạo khi bản gốc đang ở ngoài
}
fs.writeFileSync(path.join(out,'stats.json'),JSON.stringify(st));`;
const togArgs = scen === 'entry' ? [root, out, layout.rel] : [root, out, layout.moved, layout.sub];
const tog = cp.spawn(process.execPath, ['-e', togSrc, ...togArgs], { stdio: ['ignore', 'ignore', 'inherit'] });
const ft = new FileTools(root, true);
const res = { scenario: scen, iterations: N, readLeak: 0, readOk: 0, denied: 0 };
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
sleepSync(100);
const r = layout.rel;
for (let i = 0; i < N; i++) {
  try { const t = ft.call('read_file', { path: `${r}/x` }); if (t.includes('SECRET')) res.readLeak++; else res.readOk++; } catch { res.denied++; }
  try { if (ft.call('read_files', { paths: [`${r}/x`] }).includes('SECRET')) res.readLeak++; } catch {}
  try { if (ft.call('search', { text: 'SECRET' }).includes('SECRET-X')) res.readLeak++; } catch {}
  try { ft.call('write_file', { path: `${r}/y`, content: 'PWNED' }); } catch {}
  try { ft.call('edit_file', { path: `${r}/z`, old_text: 'AAA', new_text: 'BBB' }); } catch {}
  try { ft.call('delete_file', { path: `${r}/w` }); } catch {}
  try { ft.call('write_file', { path: `${r}/w`, content: 'INSIDE-W' }); } catch {}
  try { ft.call('write_file', { path: `${r}/z`, content: 'AAA-in' }); } catch {}
}
fs.writeFileSync(stop, '1');
const t0 = Date.now(); while (!fs.existsSync(stats) && Date.now() - t0 < 10000) sleepSync(20);
Object.assign(res, JSON.parse(fs.readFileSync(stats, 'utf8')));
for (const [n, [, outV]] of Object.entries(NAMES)) { let c = null; try { c = fs.readFileSync(path.join(out, 's', n), 'utf8'); } catch {} if (c !== outV) res[`final_${n}`] = c; }
console.log(JSON.stringify(res));
tog.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true });
