#!/usr/bin/env node
'use strict';
// WR-ROOM-READ explicit, one-time provisioning of the SEPARATE read-grants DB (lab/offline). It does not open, alter or
// migrate workroom.db. Never overwrites. Usage: node scripts/workroom-read-grants-provision.js <OPENDUET_DATA_DIR>
const path = require('path');
const RG = require('../core/workroom-read-grants');
const dataDir = process.argv[2];
if (!dataDir || !path.isAbsolute(dataDir)) { process.stderr.write('usage: workroom-read-grants-provision.js <absolute OPENDUET_DATA_DIR>\n'); process.exit(2); }
try { process.stdout.write(`${JSON.stringify({ provisioned: RG.provision(dataDir) })}\n`); }
catch (err) { process.stderr.write(`${err.code || 'error'}: ${err.message}\n`); process.exit(err.code === 'already_provisioned' ? 3 : 1); }
