'use strict';
// v5.4.5: gh giả dùng chung cho test (không bao giờ gọi GitHub). Mô phỏng đúng bề mặt mà engine dùng:
//   gh pr create [--repo R] --head B --base X ...      -> in URL PR (repo R; không có --repo thì chọn như gh thật: remote
//                                                         "upstream" nếu có, không thì "origin", theo URL ghi trong cấu hình)
//   gh pr view <số|URL> [--repo R] --json ...          -> JSON một PR
//   gh pr list [--repo R] --head B --state all --json  -> JSON mảng PR
// headRefOid đọc thật từ remote (git ls-remote https://<host>/<repo>.git, đi qua url.insteadOf của repo đang đứng).
// Mỗi lần gọi ghi lại: ARGS / CWD / ORIGIN (URL cấu hình) / REMOTES / RESOLVED, để test kiểm gh chạy với đích nào.
// Chế độ (file ctl): ok | fail | wait (barrier tới khi go()) | failaftercreate | wrongbase | wronghead | wrongrepo.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { tmp } = require('./e2e');

// v5.4.6: remote test = repo bare thật ở <REG>/<owner>/<name>.git, URL file:// (không dùng url.insteadOf: broker giờ từ chối
// chuyển hướng). Giao thức file chỉ được broker cho phép khi chủ hệ thống bật OPENDUET_REMOTE_TRANSPORTS (ở đây: tiến trình
// test). gh giả suy đường dẫn bare từ slug owner/name.
const REG = path.join(os.tmpdir(), `od-ghfake-remotes-${typeof process.getuid === 'function' ? process.getuid() : 'u'}`);
if (!process.env.OPENDUET_REMOTE_TRANSPORTS) process.env.OPENDUET_REMOTE_TRANSPORTS = 'https,file';
// v5.5: test dùng effect broker chế độ dev (tiến trình riêng, CÙNG UID, chỉ khi bật tường minh); đích file/local trong tmp.
const TRANSPORT_ENV = { OPENDUET_REMOTE_TRANSPORTS: 'https,file', OPENDUET_BROKER_INSECURE_DEV: '1', OPENDUET_BROKER_DEV_ALLOW: fs.realpathSync(os.tmpdir()), OPENDUET_PERMIT_TTL_MS: '600000' };

// Ghi gh giả vào thư mục bin (trạng thái ở state: ctl, calls, prs.json; mặc định = bin). Dùng khi gh phải nằm trong PATH của
// tiến trình khác (vd server e2e, nơi thư mục app chỉ đọc trong sandbox: đặt state ở thư mục ghi được).
function writeFakeGh(bin, state = bin) {
  fs.mkdirSync(state, { recursive: true });
  const dir = state;
  const js = `#!${process.execPath}
const fs = require('fs'), path = require('path'), cp = require('child_process');
const D = ${JSON.stringify(dir)}; const a = process.argv.slice(2);
const genv = { ...process.env }; delete genv.GIT_ALLOW_PROTOCOL;
const sh = (args) => { try { return cp.execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: genv }).trim(); } catch { return ''; } };
const REG = ${JSON.stringify(REG)};
const remotes = sh(['remote']).split('\\n').filter(Boolean);
fs.appendFileSync(path.join(D, 'calls'), 'ARGS: ' + a.join(' ') + '\\nCWD: ' + process.cwd() + '\\nORIGIN: ' + sh(['config', '--get', 'remote.origin.url']) + '\\nREMOTES: ' + remotes.join(' ') + ' \\nRESOLVED: ' + sh(['config', '--get-regexp', 'remote\\\\..*\\\\.gh-resolved']).replace(/\\n/g, ' ') + '\\n');
const mode = fs.readFileSync(path.join(D, 'ctl'), 'utf8').trim();
const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
const slug = (u) => { if (String(u || '').startsWith('file://')) { const p = String(u).slice(7).replace(/[.]git$/, '').split('/').filter(Boolean); return p.slice(-2).join('/'); } const m = String(u || '').match(/^(?:https?|ssh|git):\\/\\/(?:[^@\\/]+@)?([^\\/:]+)(?::\\d+)?\\/([^\\/]+)\\/([^\\/]+?)(?:\\.git)?\\/?$/) || String(u || '').match(/^(?:[^@\\/:]+@)?([^\\/:]+):([^\\/]+)\\/([^\\/]+?)(?:\\.git)?$/); if (!m) return null; return m[1].toLowerCase() === 'github.com' ? m[2] + '/' + m[3] : m[1].toLowerCase() + '/' + m[2] + '/' + m[3]; };
const repoArg = opt('--repo') || opt('-R') || process.env.GH_REPO || null;
const target = repoArg || slug(sh(['config', '--get', 'remote.' + (remotes.includes('upstream') ? 'upstream' : 'origin') + '.url']));
const urlOf = (repo) => path.join(REG, repo + '.git');
const webOf = (repo) => repo.split('/').length === 3 ? 'https://' + repo : 'https://github.com/' + repo;
const store = path.join(D, 'prs.json');
const prs = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : [];
const same = (x, y) => String(x || '').toLowerCase() === String(y || '').toLowerCase();
const oid = (repo, head) => (sh(['ls-remote', urlOf(repo), 'refs/heads/' + head]).split(/\\s+/)[0] || null);
const view = (c) => ({ url: c.url, number: c.number, state: 'OPEN', baseRefName: mode === 'wrongbase' ? 'other' : c.base, headRefName: c.head, headRefOid: mode === 'wronghead' ? '0'.repeat(40) : oid(c.repo, c.head), isCrossRepository: false, headRepository: { name: c.repo.split('/').slice(-1)[0] }, headRepositoryOwner: { login: c.repo.split('/').slice(-2)[0] } });
if (a[0] === 'pr' && a[1] === 'list') {
  if (fs.existsSync(path.join(D, 'listfail'))) { console.error('gh: list lỗi giả'); process.exit(1); }
  const hidden = fs.existsSync(path.join(D, 'listhide')); // PR đã tạo nhưng danh sách chưa thấy (nhất quán cuối cùng)
  process.stdout.write(JSON.stringify(prs.filter((p) => !hidden && same(p.repo, target) && p.head === opt('--head')).map(view))); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'view') {
  const p = prs.find((x) => same(x.repo, target) && (x.url === a[2] || String(x.number) === a[2]));
  if (!p) { console.error('gh: no pull requests found'); process.exit(1); }
  process.stdout.write(JSON.stringify(view(p))); process.exit(0);
}
if (a[0] === 'pr' && a[1] === 'create') {
  if (mode === 'waitfork') { const g = cp.spawn('sleep', ['987655'], { stdio: 'ignore' }); fs.writeFileSync(path.join(D, 'grandchild'), String(g.pid)); g.unref(); }
  if (mode === 'wait' || mode === 'waitfork') { fs.writeFileSync(path.join(D, 'waiting'), '1'); const t0 = Date.now(); while (!fs.existsSync(path.join(D, 'go')) && Date.now() - t0 < 60000) cp.execSync('sleep 0.05'); }
  if (mode === 'fail') { console.error('gh: lỗi mạng giả'); process.exit(1); }
  if (!target) { console.error('gh: không xác định được repo'); process.exit(1); }
  const repo = mode === 'wrongrepo' ? 'evil/fork' : target;
  const number = mode === 'failaftercreate' ? 7 : 9;
  const c = { url: webOf(repo) + '/pull/' + number, number, repo, base: opt('--base'), head: opt('--head') };
  prs.push(c); fs.writeFileSync(store, JSON.stringify(prs));
  if (mode === 'failaftercreate') { console.error('gh: lỗi giả sau khi tạo'); process.exit(1); }
  console.log(c.url); process.exit(0);
}
console.error('gh giả: lệnh không hỗ trợ: ' + a.join(' ')); process.exit(2);
`;
  fs.writeFileSync(path.join(bin, 'gh'), js, { mode: 0o755 });
  if (!fs.existsSync(path.join(dir, 'ctl'))) fs.writeFileSync(path.join(dir, 'ctl'), 'ok');
  return dir;
}

function fakeGh(prefix = 'od-gh-') {
  const dir = writeFakeGh(tmp(prefix));
  process.env.PATH = `${dir}:${process.env.PATH.split(':').filter((p) => !path.basename(p).startsWith(prefix)).join(':')}`;
  const f = (n) => path.join(dir, n);
  const calls = () => (fs.existsSync(f('calls')) ? fs.readFileSync(f('calls'), 'utf8') : '');
  return {
    dir, mode: (m) => fs.writeFileSync(f('ctl'), m), go: () => fs.writeFileSync(f('go'), '1'),
    waiting: () => fs.existsSync(f('waiting')),
    grandchild: () => { try { return Number(fs.readFileSync(f('grandchild'), 'utf8')); } catch { return 0; } },
    listFail: (on) => (on ? fs.writeFileSync(f('listfail'), '1') : fs.rmSync(f('listfail'), { force: true })),
    listHide: (on) => (on ? fs.writeFileSync(f('listhide'), '1') : fs.rmSync(f('listhide'), { force: true })),
    calls, creates: () => calls().split('ARGS: ').filter((b) => b.startsWith('pr create')),
    prs: () => (fs.existsSync(f('prs.json')) ? JSON.parse(fs.readFileSync(f('prs.json'), 'utf8')) : []),
    // Thêm sẵn một PR (vd PR đã được tạo dù gh báo lỗi). repo: "owner/name" như gh dùng.
    seed: ({ repo, base, head, number = 9 }) => {
      const prs = fs.existsSync(f('prs.json')) ? JSON.parse(fs.readFileSync(f('prs.json'), 'utf8')) : [];
      prs.push({ url: `https://github.com/${repo}/pull/${number}`, number, repo, base, head });
      fs.writeFileSync(f('prs.json'), JSON.stringify(prs));
    },
  };
}

function ghBare(repo, git, { owner = 'rv', name = null } = {}) {
  const n = name || `r${crypto.randomBytes(6).toString('hex')}`;
  const d = path.join(REG, owner, `${n}.git`);
  fs.mkdirSync(path.dirname(d), { recursive: true });
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d);
  git(d, 'init', '-q', '--bare');
  git(repo, 'push', '-q', d, 'main:refs/heads/main');
  return `file://${d}`;
}
const pathOf = (u) => (String(u).startsWith('file://') ? String(u).slice(7) : u);
const slugOf = (u) => { const m = String(u).match(/^file:\/\/(\/.*?)(?:\.git)?\/?$/); return m ? m[1].split('/').filter(Boolean).slice(-2).join('/') : null; };

module.exports = { fakeGh, writeFakeGh, ghBare, pathOf, slugOf, REG, TRANSPORT_ENV };
