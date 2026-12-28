/**
 * Test-only request gate primitives. The separate isolated listener must supply
 * the actual IncomingMessage. Not imported by the normal application.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, realpath, readFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';

const INTERNAL = 'x-mfa-i2-capability';
const ROUTES = new Set(['/api/auth/login/totp', '/api/auth/totp/recovery/reissue']);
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
  return {
    issue(context) {
      const key = contextKey(context), time = now();
      prune(time);
      if (entries.size >= 1024) throw new Error('I2 capability limit');
      const token = randomBytes(32).toString('hex');
      entries.set(token, { key, expires: time + ttlMs });
      return token;
    },
    consume(token, context) {
      const time = now(); prune(time);
      const entry = entries.get(token);
      if (!entry) return false;
      let key;
      try { key = contextKey(context); } catch { return false; }
      if (entry.key !== key) return false;
      entries.delete(token);
      return true;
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

/** Exact constant-time credential comparison for a generated ASCII hex secret. */
function secretMatches(supplied, expected) {
  return typeof supplied === 'string' && /^[a-f0-9]{64}$/.test(supplied) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

/** Create the isolated request gate; mode disabled never creates control state.
 * @param {object} cfg Owned runner paths, mode, secret, owner ID and optional clock.
 * @returns {Promise<object>} authorize/consume/discard/size/close for the test listener.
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
        await canonical(join(control, context.group), true);
        const token = registry.issue(context);
        req.headers[INTERNAL] = token;
        return { kind: 'control' };
      } catch { return { kind: 'denied' }; }
    },
    consume(token, context) { return !closed && registry.consume(token, context); },
    discard(token) { registry.discard(token); },
    // Private listener status: count only, never expose capabilities.
    size() { return registry.size(); },
    close() { closed = true; registry.clear(); },
  };
}
