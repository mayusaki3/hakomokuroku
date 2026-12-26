/**
 * I2 source staging and artifact evidence checks. Only disposable, empty work
 * roots are accepted. No package install, server startup or DB access here.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath, readdir, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join, dirname, sep } from 'node:path';

const ADAPTER = 'apps/web/src/server/mfa-i2-control.ts';
const TEMPLATE = 'apps/web/tests/mfa-i2-control.instrumented.ts';
const LOCK = 'pnpm-lock.yaml';
const MARKER = 'MFA_I2_INSTRUMENTED_ONLY';
const forbiddenArtifact = /mfa-i2-(?:control\.instrumented|control-gate|control-files|log-guard|test-server|launcher)|MFA_I2_INSTRUMENTED_ONLY|x-mfa-i2-capability/i;

/** Return raw Git data, independent of checkout CRLF and user Git overrides. */
function git(repo, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const result = spawnSync('git', ['--no-replace-objects', ...args], {
    cwd: repo, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  if (result.status !== 0 || result.error) throw new Error('I2 Git source read failed');
  return result.stdout;
}

/** Verify an existing absolute, non-linked directory. */
async function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('I2 absolute directory required');
  const p = resolve(path), info = await lstat(p);
  if (!info.isDirectory() || info.isSymbolicLink() || relative(p, await realpath(p)) !== '') {
    throw new Error('I2 linked or invalid directory');
  }
  return p;
}

/** Test containment without matching sibling path prefixes. */
function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

/** Reject unsafe tracked paths, case collisions and operational credentials/DB. */
function checkedPath(name) {
  const parts = name.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[\\:*?"<>|\x00-\x1f]/.test(p) ||
      /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p) ||
      /^\.git$/i.test(p) || (/^\.env(?:\.|$)/i.test(p) && !/^\.env\.(?:example|sample|template)$/i.test(p)) ||
      /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/i.test(p) ||
      /^(?:node_modules|\.next)$/i.test(p))) {
    throw new Error('I2 unsafe tracked source path');
  }
  return name;
}

/** Resolve an exact commit and enumerate regular tracked blobs only. */
async function source(f) {
  const repository = await directory(f.repository), workRoot = await directory(f.workRoot);
  if (inside(repository, workRoot) || inside(workRoot, repository)) throw new Error('I2 staging overlaps repository');
  if (typeof f.commit !== 'string' || !/^[0-9a-f]{40}$/.test(f.commit) ||
      git(repository, ['rev-parse', '--verify', f.commit + '^{commit}']).toString().trim() !== f.commit) {
    throw new Error('I2 exact commit required');
  }
  const entries = new Map(), folded = new Set();
  for (const row of git(repository, ['ls-tree', '-rz', '--full-tree', f.commit]).toString('utf8').split('\0').filter(Boolean)) {
    const m = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/s.exec(row);
    if (!m) throw new Error('I2 non-regular tracked entry');
    const name = checkedPath(m[3]), key = name.toLowerCase();
    if (folded.has(key)) throw new Error('I2 case-colliding tracked entry');
    folded.add(key); entries.set(name, { mode: m[1], sha: m[2] });
  }
  for (const key of [ADAPTER, TEMPLATE, LOCK]) if (!entries.has(key)) throw new Error('I2 missing tracked build input');
  return { repository, workRoot, entries };
}

const digest = b => createHash('sha256').update(b).digest('hex');
function blob(repository, entry) { return git(repository, ['cat-file', 'blob', entry.sha]); }

/** Stage two fresh tracked-source trees; only the designated adapter differs.
 * @param {object} f repository, exact commit, empty disposable workRoot.
 * @returns {Promise<object>} commit and canonical normal/test source paths.
 */
export async function stageSources(f) {
  const { repository, workRoot, entries } = await source(f);
  if ((await readdir(workRoot)).length) throw new Error('I2 staging root must be empty');
  const normalDir = join(workRoot, 'normal-source'), testDir = join(workRoot, 'test-source');
  const made = [];
  try {
    for (const dir of [normalDir, testDir]) { await mkdir(dir); made.push(dir); }
    const replacement = blob(repository, entries.get(TEMPLATE));
    for (const [name, entry] of entries) {
      const bytes = blob(repository, entry);
      for (const dir of [normalDir, testDir]) {
        const file = join(dir, name);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, dir === testDir && name === ADAPTER ? replacement : bytes,
          { flag: 'wx', mode: entry.mode === '100755' ? 0o700 : 0o600 });
      }
    }
    const result = { commit: f.commit, normalDir, testDir };
    await verifyStagedSources(f, result);
    return result;
  } catch (error) {
    for (const dir of made) await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Recursively enumerate regular files in a verified tree; reject links. */
async function walk(dir, base = dir) {
  const files = [];
  for (const name of await readdir(dir)) {
    const path = join(dir, name), info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error('I2 tree contains link');
    if (info.isDirectory()) files.push(...await walk(path, base));
    else if (info.isFile()) files.push(relative(base, path).split(sep).join('/'));
    else throw new Error('I2 tree contains special entry');
  }
  return files;
}

/** Recheck staged files against original commit bytes, before dependency install. */
export async function verifyStagedSources(f, result) {
  const { repository, workRoot, entries } = await source(f);
  const normal = await directory(result.normalDir), test = await directory(result.testDir);
  if (result.commit !== f.commit || relative(normal, join(workRoot, 'normal-source')) !== '' ||
      relative(test, join(workRoot, 'test-source')) !== '') throw new Error('I2 staging identity mismatch');
  const replacement = digest(blob(repository, entries.get(TEMPLATE)));
  for (const dir of [normal, test]) {
    const actual = await walk(dir);
    if (actual.length !== entries.size || actual.some(name => !entries.has(name))) throw new Error('I2 staged path mismatch');
    for (const [name, entry] of entries) {
      const expected = dir === test && name === ADAPTER ? replacement : digest(blob(repository, entry));
      if (digest(await readFile(join(dir, name))) !== expected) throw new Error('I2 staged content mismatch');
    }
  }
}

/** Check separated build IDs and inspect ordinary runtime JS/trace evidence.
 * Synthetic evidence checks do not replace real Next build/packaging review.
 */
export async function verifyBuildSeparation({ normalDir, testDir }) {
  const normal = await directory(normalDir), test = await directory(testDir);
  if (inside(normal, test) || inside(test, normal)) throw new Error('I2 build roots overlap');
  const normalId = (await readFile(join(normal, 'BUILD_ID'), 'utf8')).trim();
  const testId = (await readFile(join(test, 'BUILD_ID'), 'utf8')).trim();
  if (!normalId || !testId || normalId === testId) throw new Error('I2 build identity mismatch');
  let traces = 0, ordinaryRuntime = 0, instrumented = false;
  for (const file of await walk(normal)) {
    if (forbiddenArtifact.test(file)) throw new Error('I2 ordinary artifact has test source');
    if (/\.(?:js|mjs|cjs|json|map)$/.test(file)) {
      const body = await readFile(join(normal, file), 'utf8');
      if (forbiddenArtifact.test(body)) throw new Error('I2 ordinary artifact has test control');
      if (file.endsWith('.nft.json')) {
        const manifest = JSON.parse(body);
        if (!Array.isArray(manifest.files) || manifest.files.some(p => typeof p !== 'string' || forbiddenArtifact.test(p))) {
          throw new Error('I2 invalid or contaminated trace');
        }
        traces++;
      }
      if (file.startsWith('server/') && /\.(?:js|mjs|cjs)$/.test(file)) ordinaryRuntime++;
    }
  }
  for (const file of await walk(test)) {
    if (file.startsWith('server/') && /\.(?:js|mjs|cjs)$/.test(file) &&
        (await readFile(join(test, file), 'utf8')).includes(MARKER)) instrumented = true;
  }
  if (!traces || !ordinaryRuntime || !instrumented) throw new Error('I2 missing build evidence');
}
