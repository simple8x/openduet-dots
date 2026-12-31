'use strict';
// WR0 (lab): independent deterministic verifier for the FIXTURE lane. The controller never records VERIFIED on a
// reviewer's word alone: it re-derives the result from the immutable artifact bytes, the exact pinned base of the
// registered repo and the typed fixture contract.
//
//  - temp clone (--shared, --no-checkout) of the registered repo; only plumbing: read-tree into a temp index,
//    `git apply --cached` (index only, no working tree, no checkout, no filters, no hooks), write-tree, commit-tree;
//  - expected content = base blob of contract.file with the first `find` replaced by `replace` (exact bytes);
//  - the patch must change exactly that one path, to exactly that content, containing `expect`;
//  - the candidate commit/tree are recomputed with the fixture's fixed identity/dates and must equal the claimed pin.
// Nothing from the artifact is executed. No network, no credential, no model. Linux-only lab code (production HOLD).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const FIXED = { GIT_AUTHOR_NAME: 'wr0-fixture', GIT_AUTHOR_EMAIL: 'wr0@fixture.invalid', GIT_COMMITTER_NAME: 'wr0-fixture', GIT_COMMITTER_EMAIL: 'wr0@fixture.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always'];

// Same replacement semantics as the fixture writer (literal, first occurrence; no `$&` patterns).
const applyContract = (text, c) => { const i = text.indexOf(c.find); return i < 0 ? null : text.slice(0, i) + c.replace + text.slice(i + c.find.length); };

function verifyFixturePatch({ repoCwd, pin, contract, title, bytes }) {
  const reasons = [];
  if (!repoCwd) return { ok: false, reasons: ['repo_unavailable'] };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wr0-verify-'));
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...FIXED };
  const repo = path.join(tmp, 'r');
  const git = (args, { input, index } = {}) => execFileSync('git', [...SAFE, ...args], { cwd: repo, input, env: index ? { ...env, GIT_INDEX_FILE: index } : env, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 });
  try {
    try { execFileSync('git', [...SAFE, 'clone', '-q', '--shared', '--no-checkout', repoCwd, repo], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return { ok: false, reasons: ['repo_unavailable'] }; }
    let baseTree;
    try { if (git(['rev-parse', '--verify', '-q', `${pin.base}^{commit}`]).toString().trim() !== pin.base) throw new Error(); baseTree = git(['rev-parse', `${pin.base}^{tree}`]).toString().trim(); } catch { return { ok: false, reasons: ['pin_base_unknown'] }; }
    if (baseTree !== pin.tree) return { ok: false, reasons: ['pin_tree_mismatch'] };
    let mode = ''; try { mode = git(['ls-tree', pin.base, '--', contract.file]).toString().split(' ')[0]; } catch { /* */ }
    if (!['100644', '100755'].includes(mode)) return { ok: false, reasons: ['contract_file_missing'] };
    const baseText = git(['cat-file', 'blob', `${pin.base}:${contract.file}`]).toString('utf8');
    const expected = applyContract(baseText, contract);
    if (expected === null) return { ok: false, reasons: ['contract_unsatisfiable'] };
    const index = path.join(tmp, 'index');
    git(['read-tree', pin.base], { index });
    try { git(['apply', '--cached', '--whitespace=nowarn', '-'], { input: bytes, index }); } catch { return { ok: false, reasons: ['patch_not_applicable'] }; }
    const tree = git(['write-tree'], { index }).toString().trim();
    const changed = git(['diff-tree', '-r', '--no-renames', '--name-only', pin.tree, tree]).toString().split('\n').filter(Boolean);
    if (changed.length !== 1 || changed[0] !== contract.file) reasons.push('unexpected_paths');
    let got = null; try { got = git(['cat-file', 'blob', `${tree}:${contract.file}`]).toString('utf8'); } catch { /* deleted */ }
    if (got !== expected) reasons.push('unexpected_content');
    if (got === null || !got.includes(contract.expect)) reasons.push('expect_missing');
    const candidate = git(['commit-tree', tree, '-p', pin.base, '-m', `wr0: ${title}`]).toString().trim();
    if (tree !== pin.candidateTree) reasons.push('candidate_tree_mismatch_independent');
    if (candidate !== pin.candidate) reasons.push('candidate_mismatch_independent');
    return { ok: reasons.length === 0, reasons, candidate, candidateTree: tree };
  } catch (err) {
    return { ok: false, reasons: ['verifier_error'], detail: String(err.code || err.message).slice(0, 80) };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

module.exports = { verifyFixturePatch, applyContract, FIXED };
