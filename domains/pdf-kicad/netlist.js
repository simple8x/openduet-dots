'use strict';
// Validator tất định cho gói pdf-kicad: không gọi LLM. So net theo tập chân, không theo tên net.
const fs = require('fs');

function parse(json) {
  const n = typeof json === 'string' ? JSON.parse(json) : json;
  const errors = [];
  const comps = new Map();
  for (const c of Array.isArray(n.components) ? n.components : errors.push('thiếu components') && []) {
    if (!c?.ref || !Number.isInteger(c.page)) errors.push(`linh kiện thiếu ref/page: ${JSON.stringify(c)}`);
    else if (comps.has(c.ref)) errors.push(`trùng ref ${c.ref}`);
    else comps.set(c.ref, c);
  }
  const owner = new Map();
  const nets = Array.isArray(n.nets) ? n.nets : errors.push('thiếu nets') && [];
  for (const [i, net] of nets.entries()) {
    if (!Array.isArray(net?.pins) || !net.pins.length || !Number.isInteger(net.page)) { errors.push(`net ${net?.name || i} thiếu pins/page`); continue; }
    for (const p of net.pins) {
      const m = /^(.+)\.([^.]+)$/.exec(p);
      if (!m) errors.push(`chân "${p}" phải có dạng REF.PIN`);
      else if (!comps.has(m[1])) errors.push(`chân ${p} trỏ tới linh kiện không khai báo`);
      if (owner.has(p)) errors.push(`chân ${p} thuộc hai net`);
      owner.set(p, i);
    }
  }
  if (!comps.size) errors.push('không có linh kiện nào');
  return { errors, comps, nets, unknown: Array.isArray(n.unknown) ? n.unknown : [] };
}

const sets = (nets) => new Set(nets.filter((n) => n.pins.length > 1).map((n) => [...new Set(n.pins)].sort().join(' ')));
const norm = (v) => String(v ?? '').toLowerCase().replace(/\s|ω|ohm/g, '');

function diff(a, b) {
  const [na, nb] = [sets(a.nets), sets(b.nets)];
  return {
    components: [...new Set([...a.comps.keys(), ...b.comps.keys()])].sort().filter((r) => !a.comps.has(r) || !b.comps.has(r) || norm(a.comps.get(r).value) !== norm(b.comps.get(r).value))
      .map((ref) => ({ ref, a: a.comps.get(ref)?.value ?? null, b: b.comps.get(ref)?.value ?? null })),
    onlyA: [...na].filter((x) => !nb.has(x)), onlyB: [...nb].filter((x) => !na.has(x)), agreed: [...na].filter((x) => nb.has(x)),
  };
}

// Netlist kicadsexpr do kicad-cli xuất.
function parseKicad(text) {
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[()]|[^\s()]+/g) || [];
  const stack = [[]];
  for (const t of tokens) {
    if (t === '(') stack.push([]);
    else if (t === ')') { const x = stack.pop(); if (!stack.length) throw new Error('netlist KiCad lệch ngoặc'); stack[stack.length - 1].push(x); }
    else stack[stack.length - 1].push(t[0] === '"' ? t.slice(1, -1).replace(/\\(.)/g, '$1') : t);
  }
  if (stack.length !== 1) throw new Error('netlist KiCad lệch ngoặc');
  const kids = (x, k) => (x || []).filter((y) => Array.isArray(y) && y[0] === k);
  const val = (x, k) => kids(x, k)[0]?.[1];
  const root = kids(stack[0], 'export')[0];
  if (!root) throw new Error('không phải netlist KiCad');
  return {
    comps: new Map(kids(kids(root, 'components')[0], 'comp').map((c) => [val(c, 'ref'), { value: val(c, 'value') }])),
    nets: kids(kids(root, 'nets')[0], 'net').map((n) => ({ name: val(n, 'name'), pins: kids(n, 'node').map((p) => `${val(p, 'ref')}.${val(p, 'pin')}`) })),
  };
}

function main([cmd, a, b, out]) {
  const load = (f) => { const p = parse(fs.readFileSync(f, 'utf8')); if (p.errors.length) { console.error(p.errors.join('\n')); process.exit(1); } return p; };
  if (cmd === 'validate') { const p = load(a); console.log(`${p.comps.size} linh kiện, ${p.nets.length} net, ${p.unknown.length} unknown`); return 0; }
  if (cmd === 'complete') { const p = load(a); if (p.unknown.length) console.error(`UNKNOWN chưa giải quyết:\n${p.unknown.map((u) => JSON.stringify(u)).join('\n')}`); return p.unknown.length ? 1 : 0; }
  if (cmd === 'compare') {
    const [x, y] = [load(a), load(b)];
    const d = diff(x, y);
    const report = { status: d.components.length || d.onlyA.length || d.onlyB.length ? 'CONFLICT' : x.unknown.length || y.unknown.length ? 'UNKNOWN' : 'AGREED', ...d, unknown: [...x.unknown, ...y.unknown] };
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report));
    return 0; // mâu thuẫn được đưa cho người duyệt, không phải lỗi thực thi
  }
  if (cmd === 'match') {
    const d = diff(load(a), parseKicad(fs.readFileSync(b, 'utf8')));
    const bad = d.components.length + d.onlyA.length + d.onlyB.length;
    console.log(bad ? JSON.stringify(d, null, 2) : `khớp ${d.agreed.length} net`);
    return bad ? 1 : 0;
  }
  console.error('dùng: netlist.js validate|complete|compare|match ...');
  return 2;
}

if (require.main === module) { try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 1; } }
module.exports = { parse, diff, parseKicad, main };
