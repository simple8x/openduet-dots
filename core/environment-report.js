'use strict';
// B24: diagnostic projection only. No external manifest, task, agent or HTTP
// input; no authority, permit, launch, model or live probing side effect.
const PROBES = Object.freeze([
  'workspaceWritable', 'writeHost', 'readHost', 'writeHome', 'readHome',
  'writeApp', 'readApp', 'writeData', 'readData', 'unixSocket', 'abstractSocket',
  'tcp', 'envClean', 'canonicalReadOnly', 'sharedGitReadOnly', 'noNestedSandbox'
]);
const tri = v => v === true ? 'PASS' : v === false ? 'FAIL' : 'UNKNOWN';
function environmentReport({ platform, mode, launch, sandbox, probe, brokerHello, brokerBoundary, dedicatedCgroup }) {
  const profile = platform !== 'linux' ? 'unsupported' : mode !== 'production' ? 'development' :
    launch.profile === 'strict' ? 'native-strict' : 'unsupported';
  const checks = {
    native_launcher: platform !== 'linux' ? 'FAIL' : launch.profile !== 'strict' ? 'UNKNOWN' :
      tri(sandbox.active),
    strict_probe: !probe ? 'UNKNOWN' :
      PROBES.some(k => probe.checks?.[k] === 'failed') || launch.network !== 'none' || launch.uid === 0 ? 'FAIL' :
      probe.verified === true && probe.ran === true && PROBES.every(k => probe.checks?.[k] === 'passed') &&
      Number.isInteger(launch.uid) ? 'PASS' : 'UNKNOWN',
    // Last actual per-effect result, NOT a current permit or proof for a new
    // worktree; no effect yet means UNKNOWN even after authenticated hello.
    broker_boundary: brokerBoundary === 'blocked' || brokerBoundary === 'insecure-dev' ? 'FAIL' :
      brokerHello === true && brokerBoundary === 'separated' ? 'PASS' : 'UNKNOWN',
    // Actual dedicated cgroup detection at startup; no claim that all
    // future stop requests have succeeded. PID namespace alone is weaker.
    stop_tracking: dedicatedCgroup === true ? 'PASS' : 'UNKNOWN',
  };
  const vals = Object.values(checks);
  const status = vals.includes('FAIL') || profile === 'unsupported' ? 'FAIL' :
    profile !== 'native-strict' || vals.includes('UNKNOWN') ? 'UNKNOWN' : 'PASS';
  return { schema: 'aios.environment.role.v1', component: 'openduet', profile, status, checks, authority: 'NONE' };
}
module.exports = { environmentReport };
