/** Exact-source preflight for A test-first entry points; no service access. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep, join } from 'node:path';

export const repository = resolve(import.meta.dirname, '../../..');
export const targetPath = 'apps/web/tests/mfa-i2-http-foundation.mjs';
export const commit = process.env.MFA_I2_PROOF_COMMIT;
export const backupRoot = process.env.MFA_I2_PROOF_ROOT;
export const git = args => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const p = spawnSync('git', ['--no-replace-objects', ...args], {
    cwd: repository, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  assert.ok(p.status === 0 && !p.error, 'Git prerequisite failed');
  return p.stdout.trim();
};
const inside = (root, path) => {
  const r = relative(root, path);
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
};

/** Require selected HEAD and a disjoint canonical backup directory. */
export async function preflight() {
  assert.match(commit ?? '', /^[a-f0-9]{40}$/, 'Exact commit required');
  assert.ok(git(['rev-parse', 'HEAD']) === commit &&
    git(['rev-parse', '--verify', commit + '^{commit}']) === commit, 'Checkout identity mismatch');
  assert.ok(typeof backupRoot === 'string' && isAbsolute(backupRoot), 'Absolute backup root required');
  const info = await lstat(backupRoot), canonical = await realpath(backupRoot);
  assert.ok(info.isDirectory() && !info.isSymbolicLink() && relative(resolve(backupRoot), canonical) === '',
    'Unsafe backup root');
  assert.ok(!inside(repository, canonical) && !inside(canonical, repository), 'Backup root overlaps repo');
}

/** An absent tracked target AND absent checkout target are the only expected RED. */
export async function requireTarget() {
  const tracked = git(['ls-tree', commit, '--', targetPath]) !== '';
  let info;
  try { info = await lstat(join(repository, targetPath)); }
  catch (e) {
    if (e?.code === 'ENOENT' && !tracked) assert.fail('TARGET_NOT_IMPLEMENTED: mfa-i2-http-foundation.mjs');
    throw e;
  }
  assert.ok(tracked && info.isFile() && !info.isSymbolicLink(), 'Target identity mismatch');
  assert.ok(git(['diff', 'HEAD', '--', targetPath]) === '', 'Target differs from selected commit');
}

/** Import the concrete target only after identity checks; no catch of nested errors. */
export async function loadUnitTarget() {
  await preflight();
  await requireTarget();
  // The fixed sibling is the already-checked target; Vite can analyze this import.
  return import('./mfa-i2-http-foundation.mjs');
}
