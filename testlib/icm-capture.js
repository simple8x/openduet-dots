'use strict';
// OD-ICM/2 test helper: wrap the fake CLI agent so every EXACT engine prompt (stdin bytes + argv) is recorded before
// the fake agent runs. A planner prompt containing ICMBLOCKER waits for $HOME/release (holds the engine slot so a
// second task's first step queues). Local fake only: no model, provider or network.
const fs = require('fs');
const path = require('path');

const WRAPPER = `#!${process.execPath}
const fs = require('fs'), path = require('path'), cp = require('child_process');
const home = process.env.HOME; let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(path.join(home, 'prompts.jsonl'), JSON.stringify({ argv: process.argv.slice(2), input, at: Date.now() }) + '\\n');
  const go = () => { const c = cp.spawn(process.execPath, [path.join(__dirname, 'claude-real'), ...process.argv.slice(2)], { stdio: ['pipe', 'inherit', 'inherit'] }); c.stdin.end(input); c.on('close', (code) => process.exit(code ?? 1)); };
  if (input.includes('ICMBLOCKER') && input.includes('Planner trong')) { const t = setInterval(() => { if (fs.existsSync(path.join(home, 'release'))) { clearInterval(t); go(); } }, 40); } else go();
});
`;
function installCapture(bin) {
  fs.renameSync(path.join(bin, 'claude'), path.join(bin, 'claude-real'));
  fs.writeFileSync(path.join(bin, 'claude'), WRAPPER, { mode: 0o755 });
}
const prompts = (home) => { try { return fs.readFileSync(path.join(home, 'prompts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const roleOf = (p) => (p.input.includes('Planner trong') ? 'planner' : p.input.includes('Coder agent') ? 'coder' : p.input.includes('Code Reviewer') ? 'reviewer' : /Tự sửa|Fixer|fixer/.test(p.input) ? 'fixer' : 'other');
module.exports = { installCapture, prompts, roleOf };
