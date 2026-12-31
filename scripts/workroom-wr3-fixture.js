#!/usr/bin/env node
'use strict';
// WR3 OFFLINE fixture child. Not an LLM, network provider, or general command adapter.
// Receives only an event digest and a bounded synthetic timing hook, never repo data/token/credentials.
const crypto = require('crypto');
const [digest, delay] = process.argv.slice(2);
if (process.argv.length !== 4 || !/^[0-9a-f]{64}$/.test(digest) || !/^(0|[1-9][0-9]{0,3})$/.test(delay) || Number(delay) > 2000) process.exit(2);
const candidate = Buffer.from('print(int(input()) * 3)\n');
setTimeout(() => {
  process.stdout.write(JSON.stringify({ schema: 'wr3-public-fixture-v1', causeHash: digest, artifactBase64: candidate.toString('base64'), artifactSha256: crypto.createHash('sha256').update(candidate).digest('hex'), providerCalls: 0, costUsd: 0 }) + '\n');
}, Number(delay));
