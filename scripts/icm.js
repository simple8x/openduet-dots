#!/usr/bin/env node
'use strict';
// OD-ICM/1 staging command (read-only). Same operator pins as the server (OPENDUET_ICM_* env, OPENDUET_ENV=development).
//   node scripts/icm.js status
//   node scripts/icm.js tasks
//   node scripts/icm.js context <icmRepoKey> <taskId> <role>
//   node scripts/icm.js roundtable        weekly staging round: agenda + synthesis of signed reports (recommendation only)
// Prints JSON. Writes nothing (the server keeps the owner ledger and stored rounds). No model, network or retry.
const path = require('path');
const icm = require(path.join(__dirname, '..', 'core', 'icm'));
const { configFromEnv, loadPinned } = require(path.join(__dirname, '..', 'core', 'icm-service'));

function main(argv, env) {
  const cfg = configFromEnv(env, { runMode: env.OPENDUET_ENV || 'production' });
  if (!cfg) throw new icm.IcmError('disabled', 'OPENDUET_ICM_GIT_DIR not set');
  const { snap, roster } = loadPinned(cfg);
  const lcs = () => snap.entries.filter((e) => e.kind === 'task' && e.status === 'approved').map((e) => icm.lifecycle(snap, e.id, []));
  const [cmd, ...args] = argv;
  if (cmd === 'status') return { authority: 'NONE', snapshot: { commit: cfg.commit, tree: cfg.tree }, generation: snap.generation, governance: snap.seal.state, governanceReason: snap.seal.reason, entries: snap.entries.length, handoffs: snap.handoffs.length, rejected: snap.rejected };
  if (cmd === 'tasks') return { authority: 'NONE', ownerRecords: 'NOT_READ_BY_CLI', tasks: lcs() };
  if (cmd === 'context') { const [repo, task, role] = args; return icm.project(snap, { repo, task, role, limits: cfg.limits }); }
  if (cmd === 'roundtable') return icm.roundtable(snap, roster, { limits: cfg.limits, lifecycles: lcs() });
  throw new icm.IcmError('usage', 'usage: status | tasks | context <repo> <task> <role> | roundtable', 400);
}

if (require.main === module) {
  try { process.stdout.write(`${JSON.stringify(main(process.argv.slice(2), process.env), null, 2)}\n`); } catch (err) {
    process.stdout.write(`${JSON.stringify({ authority: 'NONE', hold: true, code: err.code || 'error', error: String(err.message || 'failed').slice(0, 300) })}\n`);
    process.exitCode = err.code === 'usage' ? 64 : 3;
  }
}
module.exports = { main };
