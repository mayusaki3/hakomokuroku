/**
 * Isolated test-control file operations. Call only after the gate has validated
 * a private runner-owned root. The root is not a sandbox against another
 * process with write access to that same private directory.
 */
import { lstat, realpath, readFile, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const validId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);

/** Resolve a designated existing private group without links or traversal. */
async function groupDir({ controlDir, group, requestId }) {
  if (!validId(group) || !validId(requestId) || typeof controlDir !== 'string' ||
      !isAbsolute(controlDir)) throw new Error('I2 invalid control reference');
  const root = resolve(controlDir), dir = join(root, group);
  for (const path of [root, dir]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || relative(path, await realpath(path)) !== '') {
      throw new Error('I2 unsafe control directory');
    }
  }
  return dir;
}

/** Existing regular file only, with optional absence semantics. */
async function regular(path) {
  let info;
  try { info = await lstat(path); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
      relative(path, await realpath(path)) !== '') throw new Error('I2 unsafe control file');
  return info;
}

/** Clock fixture has a strict single ISO UTC timestamp field. */
function clockFixture(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 1 || typeof value.now !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.now) ||
      !Number.isFinite(Date.parse(value.now)) || new Date(value.now).toISOString() !== value.now) {
    throw new Error('I2 invalid clock fixture');
  }
  return value;
}

/** Read only an enumerated fixture type; absent optional file returns null.
 * Clock is the first supported fixture; other kinds remain disabled until
 * their route-integration contracts are tested.
 */
export async function readControlFixture(ref) {
  if (ref.kind !== 'clock') throw new Error('I2 unsupported control fixture');
  const dir = await groupDir(ref), path = join(dir, ref.requestId + '.clock.json');
  const info = await regular(path);
  if (!info) return null;
  if (info.size > 4096) throw new Error('I2 oversized control fixture');
  let value;
  try { value = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error('I2 unreadable control fixture'); }
  return clockFixture(value);
}

/** Mark ready atomically, reject early/duplicate release, bounded monotonic wait. */
export async function readyAndWaitOwned(ref) {
  const timeout = ref.timeoutMs ?? 10000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000) throw new Error('I2 invalid timeout');
  const dir = await groupDir(ref), ready = join(dir, ref.requestId + '.ready'),
    release = join(dir, ref.requestId + '.release');
  await rejectAdmissionClaim(dir, ref.requestId);
  if (await regular(release)) throw new Error('I2 early release');
  await writeFile(ready, '', { flag: 'wx', mode: 0o600 });
  const deadline = performance.now() + timeout;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('I2 barrier timeout');
    if (await regular(release)) return;
    await delay(Math.min(20, remaining));
  }
}

/** Controller releases exactly one ready request, never creates arbitrary path. */
export async function releaseOwned(ref) {
  const dir = await groupDir(ref), ready = join(dir, ref.requestId + '.ready');
  await rejectAdmissionClaim(dir, ref.requestId);
  if (!await regular(ready)) throw new Error('I2 participant not ready');
  await writeFile(join(dir, ref.requestId + '.release'), '', { flag: 'wx', mode: 0o600 });
}

const phases = new Set(['pre', 'post']);
const markerOptions = { flag: 'wx', mode: 0o600 };

/** Prevent a legacy operation from reusing an admission-owned ID. */
async function rejectAdmissionClaim(dir, id) {
  if (await regular(join(dir, id + '.admission.claim'))) throw new Error('I2 admission claim exists');
}

/** Empty regular single-link evidence only; return false for absence. */
async function emptyMarker(path) {
  const info = await regular(path);
  if (!info) return false;
  if (info.size !== 0) throw new Error('I2 nonempty admission marker');
  return true;
}

/**
 * Claim the owned group/ID exactly once. Caller supplies the gate-bound phase;
 * no business data is accepted. Markers are retained as proof, never recycled.
 * @param {{controlDir:string,group:string,requestId:string,phase:string,timeoutMs?:number}} ref
 * @returns {Promise<{beforeAdmission:Function,afterAdmission:Function,close:Function,status:Function}>}
 */
export async function claimAdmission(ref) {
  const { phase, requestId: id } = ref;
  if (!phases.has(phase) && phase !== 'both') throw new Error('I2 invalid admission phase');
  const timeout = ref.timeoutMs ?? 10000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000) throw new Error('I2 invalid timeout');
  const dir = await groupDir(ref);
  for (const suffix of ['.ready', '.release', '.pre.ready', '.pre.release', '.post.ready', '.post.release']) {
    if (await regular(join(dir, id + suffix))) throw new Error('I2 stale admission evidence');
  }
  await writeFile(join(dir, id + '.admission.claim'), '', markerOptions);

  const controller = new AbortController();
  let closed = false, next = 'pre', pending = null;

  /** Closure wins before a waiting phase can advance; never issue another ID. */
  function ensureOpen() {
    if (closed) throw new Error('I2 admission cancelled');
  }

  /** Selected phase uses its fixed filenames and a monotonic finite deadline. */
  async function waitSelected(which) {
    const base = join(dir, id + '.' + which);
    if (await emptyMarker(base + '.release')) throw new Error('I2 early admission release');
    ensureOpen();
    await writeFile(base + '.ready', '', markerOptions);
    const deadline = performance.now() + timeout;
    for (;;) {
      ensureOpen();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('I2 admission timeout');
      const released = await emptyMarker(base + '.release');
      ensureOpen();
      if (released) return;
      await delay(Math.min(20, remaining), undefined, { signal: controller.signal });
    }
  }

  /** Unselected phase advances without files; illegal order never advances. */
  async function advance(which) {
    ensureOpen();
    if (next !== which) throw new Error('I2 invalid admission transition');
    next = 'running';
    try {
      if (phase === 'both' || phase === which) {
        pending = waitSelected(which);
        await pending;
      }
      next = which === 'pre' ? 'post' : 'done';
    } catch (error) {
      next = 'failed';
      throw error;
    } finally {
      pending = null;
    }
  }

  return Object.freeze({
    beforeAdmission: () => advance('pre'),
    afterAdmission: () => advance('post'),
    /** Idempotent cancellation; wait for pending I/O and polling to settle. */
    async close() {
      closed = true;
      controller.abort();
      if (pending) await pending.catch(() => {});
    },
    /** Numeric/boolean lifecycle metadata only. */
    status: () => ({ closed, activeWaiters: pending ? 1 : 0 }),
  });
}

/**
 * Controller releases exactly one matching ready phase; no arbitrary paths.
 * @param {{controlDir:string,group:string,requestId:string,phase:string}} ref
 */
export async function releaseAdmissionPhase(ref) {
  if (!phases.has(ref.phase)) throw new Error('I2 invalid release phase');
  const dir = await groupDir(ref);
  const base = join(dir, ref.requestId);
  if (!await emptyMarker(base + '.admission.claim')) throw new Error('I2 admission not claimed');
  const phaseBase = base + '.' + ref.phase;
  if (!await emptyMarker(phaseBase + '.ready')) throw new Error('I2 admission participant not ready');
  await writeFile(phaseBase + '.release', '', markerOptions);
}
