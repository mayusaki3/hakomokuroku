/**
 * Test-only request gate primitives. The separate isolated listener must supply
 * the actual IncomingMessage. Not imported by the normal application.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, realpath, readFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';

const INTERNAL = 'x-mfa-i2-capability';
const LOGIN_ROUTE = '/api/auth/login/totp';
const ADMISSION_PHASES = new Set(['pre','post','both']);
const ROUTES = new Set([LOGIN_ROUTE, '/api/auth/totp/recovery/reissue']);
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const same = (a,b) => relative(a,b) === '';

/** Use only the actual accepted socket; no forwarding header inference. */
export function isLoopbackPeer(socket) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(socket?.remoteAddress);
}

/** Bound a single-use capability to exact HTTP context. */
function contextKey(context) {
  if (!context || context.method !== 'POST' || !ROUTES.has(context.route) ||
      !id(context.group) || !id(context.requestId)) throw new Error('I2 invalid request context');
  return JSON.stringify([context.method, context.route, context.group, context.requestId]);
}

/** Process-local opaque capabilities. Never serialize tokens into logs. */
export function createCapabilityRegistry({ ttlMs = 5000, now = () => performance.now() } = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 60000 || typeof now !== 'function') {
    throw new Error('I2 invalid capability lifetime');
  }
  const entries = new Map();
  function prune(time) {
    for (const [token, entry] of entries) if (entry.expires <= time) entries.delete(token);
  }
  /** Consume only a matching capability of the requested kind, exactly once.
   * Invalid context or wrong kind does not destroy the legitimate authority.
   */
  function take(token, context, admission) {
    const time = now(); prune(time);
    const entry = entries.get(token);
    if (!entry) return null;
    let key;
    try { key = contextKey(context); } catch { return null; }
    if (entry.key !== key || (entry.phase !== null) !== admission) return null;
    entries.delete(token);
    return entry;
  }
  return {
    /** Issue opaque authority for legacy (null) or one fixed admission phase. */
    issue(context, phase = null) {
      const key = contextKey(context), time = now();
      if (phase !== null && (!ADMISSION_PHASES.has(phase) || context.route !== LOGIN_ROUTE)) {
        throw new Error('I2 invalid admission authority');
      }
      prune(time);
      if (entries.size >= 1024) throw new Error('I2 capability limit');
      const token = randomBytes(32).toString('hex');
      entries.set(token, { key, phase, expires: time + ttlMs });
      return token;
    },
    /** Legacy consumption must not downgrade a new admission token. */
    consume(token, context) { return take(token, context, false) !== null; },
    /** Return the authorized phase alone; never expose the registry entry. */
    consumeAdmission(token, context) {
      const entry = take(token, context, true);
      return entry ? { phase: entry.phase } : null;
    },
    discard(token) { entries.delete(token); },
    clear() { entries.clear(); },
    size() { prune(now()); return entries.size; },
  };
}

/** Existing canonical path only: reject symlinks/junctions and wrong type. */
async function canonical(path, wantDirectory) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('I2 absolute owned path required');
  const p = resolve(path), info = await lstat(p);
  if (info.isSymbolicLink() || !(wantDirectory ? info.isDirectory() : info.isFile()) ||
      !same(p, await realpath(p))) throw new Error('I2 unsafe owned path');
  return p;
}

/** Validate runner marker and exact canonical database/control directory. */
async function validateOwner(cfg) {
  const root = await canonical(cfg.ownerRoot, true);
  const markerPath = await canonical(join(root, '.mfa-i2-owner.json'), false);
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  if (!/^[a-f0-9]{32}$/.test(cfg.ownerId ?? '') || marker?.ownerId !== cfg.ownerId ||
      marker.database !== 'isolated.db' || marker.control !== 'barriers') throw new Error('I2 owner mismatch');
  const database = await canonical(join(root, 'isolated.db'), false);
  const control = await canonical(cfg.controlDir, true);
  if (!same(control, join(root, 'barriers')) ||
      cfg.databaseUrl !== 'file:' + database.replaceAll('\\', '/')) throw new Error('I2 datasource mismatch');
  return control;
}

/** Read the fixed optional admission fixture only after request authorization.
 * Parse precisely one JSON string member (including legal JSON escapes).
 * A normal JSON.parse object would silently accept duplicate phase keys.
 * @param {string} groupDir Canonical owned group directory.
 * @param {object} context Already validated method, route and request IDs.
 * @returns {Promise<string|null>} Authorized phase or legacy null.
 */
async function admissionPhase(groupDir, context) {
  const path = join(groupDir, context.requestId + '.admission.json');
  let info;
  try { info = await lstat(path); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  if (context.route !== LOGIN_ROUTE || !info.isFile() || info.isSymbolicLink() ||
      info.nlink !== 1 || info.size > 4096 || !same(path, await realpath(path))) {
    throw new Error('I2 unsafe admission fixture');
  }
  const text = await readFile(path, 'utf8');
  // Only JSON whitespace and one key/value string pair are allowed.
  const match = /^[ \t\r\n]*\{[ \t\r\n]*("(?:[^"\\]|\\.)*")[ \t\r\n]*:[ \t\r\n]*("(?:[^"\\]|\\.)*")[ \t\r\n]*\}[ \t\r\n]*$/.exec(text);
  if (!match || JSON.parse(match[1]) !== 'phase') throw new Error('I2 invalid admission fixture');
  const phase = JSON.parse(match[2]);
  if (!ADMISSION_PHASES.has(phase)) throw new Error('I2 invalid admission phase');
  return phase;
}

/** Exact constant-time credential comparison for a generated ASCII hex secret. */
function secretMatches(supplied, expected) {
  return typeof supplied === 'string' && /^[a-f0-9]{64}$/.test(supplied) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

/** Create the isolated request gate; mode disabled never creates control state.
 * @param {object} cfg Owned runner paths, mode, secret, owner ID and optional clock.
 * @returns {Promise<object>} authorize/consume/consumeAdmission/discard/size/close for the test listener.
 */
export async function createRequestGate(cfg) {
  const enabled = cfg.mode === '1' && typeof cfg.secret === 'string' && /^[a-f0-9]{64}$/.test(cfg.secret);
  const control = enabled ? await validateOwner(cfg) : null;
  const registry = createCapabilityRegistry(cfg.capabilities);
  let closed = false;
  return {
    async authorize(req) {
      // IncomingMessage header keys are lowercased by Node; remove all variants
      // as a defensive measure for synthetic adapters as well.
      for (const key of Object.keys(req.headers)) if (key.toLowerCase() === INTERNAL) delete req.headers[key];
      // rawHeaders is also an inbound representation; never forward the
      // external internal-capability header through it.
      if (Array.isArray(req.rawHeaders)) {
        for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
          if (req.rawHeaders[i].toLowerCase() === INTERNAL) req.rawHeaders.splice(i, 2);
        }
      }
      if (closed || !enabled || !isLoopbackPeer(req.socket) ||
          !secretMatches(req.headers['x-mfa-race-test-secret'], cfg.secret)) return { kind: 'ordinary' };
      // A plain request ID alone is not an explicit control command.
      if (req.headers['x-mfa-race-test-control'] !== '1' &&
          req.headers['x-mfa-race-test-reissue-fixture'] !== '1') return { kind: 'ordinary' };
      const context = { method: req.method, route: req.url, group: req.headers['x-mfa-race-test-group'],
        requestId: req.headers['x-mfa-race-test-request-id'] };
      try {
        contextKey(context);
        if (req.headers['x-mfa-race-test-reissue-fixture'] === '1' && context.route !== '/api/auth/totp/recovery/reissue') {
          throw new Error('I2 fixture route mismatch');
        }
        await validateOwner(cfg);
        const group = await canonical(join(control, context.group), true);
        const phase = await admissionPhase(group, context);
        // close() may run while asynchronous path/fixture validation is pending.
        if (closed) return { kind: 'denied' };
        const token = registry.issue(context, phase);
        req.headers[INTERNAL] = token;
        return { kind: 'control' };
      } catch { return { kind: 'denied' }; }
    },
    consume(token, context) { return !closed && registry.consume(token, context); },
    consumeAdmission(token, context) { return closed ? null : registry.consumeAdmission(token, context); },
    discard(token) { registry.discard(token); },
    // Private listener status: count only, never expose capabilities.
    size() { return registry.size(); },
    close() { closed = true; registry.clear(); },
  };
}

/**
 * Own the lifetime of each authorized request in the private listener.
 * The attached response, not public headers, determines cancellation.
 * @param {object} deps Real request gate, owned path, and file-layer operations.
 * @returns {object} Attach/open/wait/finalize/status/shutdown controls.
 */
export function createAdmissionBridge({ gate, controlDir, claimAdmission, readyAndWaitOwned }) {
  const requests = new Map();
  let closed = false, shutdown;

  /** Bind one token before dispatch. Return an idempotent async finalizer. */
  function attachRequest(token, response) {
    if (closed || requests.has(token)) throw new Error('I2 unavailable request binding');
    if (response.destroyed || response.writableEnded) {
      gate.discard(token);
      throw new Error('I2 response already ended');
    }
    const entry = { ended: false, pending: null, handle: null, legacy: false, finishing: null, finalized: null };
    function cleanup() {
      if (entry.finishing) return entry.finishing;
      entry.ended = true;
      gate.discard(token);
      response.removeListener('close', onClose);
      entry.finishing = (async () => {
        // Consume a pending failure only here; the original opener sees it.
        if (entry.pending) await entry.pending.catch(() => {});
        if (entry.handle) await entry.handle.close();
        entry.handle = null;
      })();
      return entry.finishing;
    }
    function finish() {
      if (!entry.finalized) {
        entry.finalized = cleanup().then(() => { requests.delete(token); });
      }
      return entry.finalized;
    }
    function onClose() {
      // Cancel immediately but retain the ended binding until handler finally.
      // A late adapter acquisition must not downgrade to ordinary operation.
      void cleanup().catch(() => {});
    }
    entry.finish = finish;
    requests.set(token, entry);
    response.once('close', onClose);
    return finish;
  }

  /** Obtain a still-active attached request, never create one from headers. */
  function bound(token) {
    const entry = requests.get(token);
    return closed || !entry || entry.ended ? null : entry;
  }

  /** Legacy authority remains a separate, one-use barrier contract. */
  async function waitBeforeAdmission(token, context) {
    const entry = bound(token);
    if (!entry || !gate.consume(token, context)) return;
    entry.legacy = true;
    entry.pending = Promise.resolve().then(() => readyAndWaitOwned({
      controlDir, group: context.group, requestId: context.requestId, timeoutMs: 10000,
    }));
    try { await entry.pending; }
    finally { entry.legacy = false; }
  }

  /** Consume phase authority once; late claims never escape a closed request. */
  async function openAdmission(token, context) {
    if (requests.get(token)?.ended) throw new Error('I2 admission request ended');
    const entry = bound(token);
    if (!entry) return null;
    const authority = gate.consumeAdmission(token, context);
    if (!authority) {
      await waitBeforeAdmission(token, context);
      return null;
    }
    entry.pending = (async () => {
      entry.handle = await claimAdmission({
        controlDir, group: context.group, requestId: context.requestId,
        phase: authority.phase, timeoutMs: 10000,
      });
    })();
    await entry.pending;
    if (entry.ended) {
      await entry.finishing;
      // Null denotes ordinary/legacy operation, never a cancelled phase.
      throw new Error('I2 admission cancelled during claim');
    }
    return entry.handle;
  }

  /** Count only private lifecycle metadata, not tokens or candidate data. */
  function status() {
    let activeContexts = 0, activeWaiters = 0;
    for (const entry of requests.values()) {
      if (entry.handle) {
        activeContexts++;
        activeWaiters += entry.handle.status().activeWaiters;
      }
      if (entry.legacy) activeWaiters++;
    }
    return { activeCapabilities: gate.size(), activeContexts, activeWaiters };
  }

  /** Revoke authority and await every attached request's cleanup. */
  function close() {
    if (!shutdown) {
      closed = true;
      gate.close();
      shutdown = Promise.all([...requests.values()].map(entry => entry.finish())).then(() => {});
    }
    return shutdown;
  }
  return Object.freeze({ attachRequest, openAdmission, waitBeforeAdmission, status, close });
}
