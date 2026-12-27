'use strict';
// Child process for real-crash tests: builds a world on disk, starts an effect, SIGKILLs itself at a chosen point.
// argv: mode stateFile. Prints the setup JSON line before starting.
const fs = require('fs');
const L = require('./lib');
const [mode, stateFile] = process.argv.slice(2);
const die = () => process.kill(process.pid, 'SIGKILL');
let w;
const wrap = (e) => ({
  ...e,
  mergeRun: (r, b) => {
    if (mode === 'merge-before-git') die();
    const out = e.mergeRun(r, b);
    if (mode === 'merge-after-git' || mode === 'auto-merge-after-git') die();
    return out;
  },
});
const hook = ({ task }) => { if (mode === 'pr-after-push' && task.effect && task.effect.phase === 'pushed') die(); };
w = L.world({ auto: mode.startsWith('auto'), engineWrap: wrap, persistHook: hook, stateFile });
const gh = L.fakeGh(); gh.mode('ok');
const A = L.bare(w.repo); L.git(w.repo, 'remote', 'add', 'origin', A);
w.persist();
process.stdout.write(JSON.stringify({ taskId: w.task.id, repo: w.repo, remote: A, gh: gh.dir, reviewed: w.run.reviewedCommit, branch: w.run.branchName }) + '\n');
(async () => {
  if (mode.startsWith('auto')) { w.worker.onReviewed(w.task); await L.sleep(3000); process.exit(3); }
  w.worker.askMerge(w.task); w.persist();
  await w.worker.answer(w.task, { questionId: w.task.question.id, choice: mode.startsWith('pr') ? 'pr' : 'merge' });
  process.exit(3); // should not get here
})();
