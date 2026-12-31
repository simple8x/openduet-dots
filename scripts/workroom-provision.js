#!/usr/bin/env node
'use strict';
// WR0-R6 explicit, one-time provisioning of the Workroom SQLite DB (lab/offline). Never migrates, never deletes,
// never overwrites. Usage: node scripts/workroom-provision.js <OPENDUET_DATA_DIR>
const path = require('path');
const S = require('../core/workroom-store');
const dataDir = process.argv[2];
if (!dataDir || !path.isAbsolute(dataDir)) { process.stderr.write('usage: workroom-provision.js <absolute OPENDUET_DATA_DIR>\n'); process.exit(2); }
try {
  const file = S.provision(path.join(dataDir, 'workroom'));
  process.stdout.write(`${JSON.stringify({ provisioned: file })}\n`);
} catch (err) { process.stderr.write(`${err.code || 'error'}: ${err.message}\n`); process.exit(err.code === 'already_provisioned' ? 3 : 1); }
