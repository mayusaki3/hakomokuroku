/**
 * I2-only custom Next listener. Not imported by ordinary app/Next CLI.
 * Receives owned configuration from the private parent, verifies actual
 * IncomingMessage peer through the gate, and bridges a one-use capability
 * to the staged test adapter in this process.
 */
import { createServer } from 'node:http';
import { resolve, join, relative } from 'node:path';
import { lstat, realpath, readFile } from 'node:fs/promises';
import next from 'next';
import { createRequestGate, createAdmissionBridge } from './mfa-i2-control-gate.mjs';
import { readyAndWaitOwned, claimAdmission } from './mfa-i2-control-files.mjs';

const HOST = '127.0.0.1';
const INTERNAL = 'x-mfa-i2-capability';
const BRIDGE = Symbol.for('MFA_I2_INSTRUMENTED_ONLY');
const web = resolve(import.meta.dirname, '..');
const source = resolve(web, '../..');
const proofRoot = resolve(source, '../..');
let gate, app, server, bridge, handler, stopping = false;

/** Reject accidental direct/unowned launch, including when control mode is off. */
async function configuration() {
  if (typeof process.send !== 'function' || relative(source, join(proofRoot, 'sources', 'test-source')) !== '')
    throw new Error('Dedicated owned launch required');
  const ownerRoot = process.env.MFA_I2_OWNER_ROOT;
  if (!ownerRoot || relative(ownerRoot, join(proofRoot, 'instrumented-owner')) !== '')
    throw new Error('Dedicated owner root mismatch');
  const cfg = {
    mode: process.env.MFA_RACE_TEST_MODE, secret: process.env.MFA_RACE_TEST_SECRET,
    ownerRoot, controlDir: join(ownerRoot, 'barriers'), ownerId: process.env.MFA_I2_OWNER_ID,
    databaseUrl: process.env.DATABASE_URL,
  };
  if (!['0', '1'].includes(cfg.mode) || !/^[a-f0-9]{64}$/.test(cfg.secret ?? '') ||
      !/^[a-f0-9]{32}$/.test(cfg.ownerId ?? '') ||
      !process.env.MFA_RACE_TEST_DIR || relative(process.env.MFA_RACE_TEST_DIR, cfg.controlDir) !== '' ||
      cfg.databaseUrl !== 'file:' + join(ownerRoot, 'isolated.db').replaceAll('\\', '/')) {
    throw new Error('Dedicated owner configuration invalid');
  }
  const marker = join(ownerRoot, '.mfa-i2-owner.json');
  const database = join(ownerRoot, 'isolated.db');
  for (const path of [source, ownerRoot, cfg.controlDir, marker, database]) {
    const info = await lstat(path), wantDirectory = path !== marker && path !== database;
    if (info.isSymbolicLink() || relative(path, await realpath(path)) !== '' ||
        !(wantDirectory ? info.isDirectory() : info.isFile() && info.nlink === 1)) {
      throw new Error('Unsafe owned runtime path');
    }
  }
  const data = JSON.parse(await readFile(marker, 'utf8'));
  if (data?.ownerId !== cfg.ownerId || data.database !== 'isolated.db' || data.control !== 'barriers') {
    throw new Error('Dedicated owner marker mismatch');
  }
  return cfg;
}

/** Known error response without token/context/log detail. */
function reject(res, status, error) {
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error }));
  } else if (!res.writableEnded) res.destroy();
}

/** Accept actual socket peer before invoking the Next handler. */
async function handle(req, res) {
  let token, finalize;
  try {
    if (stopping || !handler) return reject(res, 503, 'unavailable');
    const result = await gate.authorize(req);
    if (result.kind === 'denied') return reject(res, 403, 'forbidden');
    if (result.kind === 'control') token = req.headers[INTERNAL];
    if (res.destroyed || res.writableEnded) return;
    if (token !== undefined) finalize = bridge.attachRequest(token, res);
    await handler(req, res);
  } catch {
    reject(res, 500, 'internal_error');
  } finally {
    // Close also handles a disconnected response; both paths share one finalizer.
    try {
      if (finalize) await finalize();
      else if (token !== undefined) gate.discard(token);
    } catch {
      reject(res, 500, 'internal_error');
    }
  }
}

/** Report only private non-sensitive IPC proof, not HTTP-visible diagnostics. */
function send(message) {
  return new Promise((ok, fail) => {
    if (!process.connected) return fail(new Error('Private parent disconnected'));
    process.send(message, error => error ? fail(error) : ok());
  });
}

/** Stop accepting, revoke process-local capability state, remove bridge. */
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try {
    if (bridge) await bridge.close();
    else if (gate) gate.close();
  } finally {
    if (bridge && globalThis[BRIDGE] === bridge) delete globalThis[BRIDGE];
  }
  if (server?.listening) {
    const closed = new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
    server.closeAllConnections();
    await closed;
  }
  if (typeof app?.close === 'function') await app.close();
}

/** Flush captured stdio before exiting the private child. */
async function finish(code) {
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(ok => stream.write('', ok))));
  if (process.connected) process.disconnect();
  process.exit(code);
}

/** Start an actual Next handler in the same process and own its loopback socket. */
async function main() {
  const cfg = await configuration();
  gate = await createRequestGate(cfg);
  if (Object.hasOwn(globalThis, BRIDGE)) throw new Error('Bridge already installed');
  bridge = createAdmissionBridge({ gate, controlDir: cfg.controlDir, claimAdmission, readyAndWaitOwned });
  Object.defineProperty(globalThis, BRIDGE, { value: bridge, configurable: true });
  server = createServer((req, res) => { void handle(req, res); });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, HOST, ok); });
  const port = server.address().port;
  app = next({ dev: false, dir: web, hostname: HOST, port, httpServer: server });
  await app.prepare();
  handler = app.getRequestHandler();
  process.on('message', async message => {
    if (!Number.isSafeInteger(message?.id) || stopping) return;
    try {
      if (message.kind === 'status') {
        await send({ kind: 'reply', id: message.id, ...bridge.status() });
      } else if (message.kind === 'stop') {
        await shutdown();
        await send({ kind: 'reply', id: message.id, ...bridge.status(),
          bridgePresent: Object.hasOwn(globalThis, BRIDGE) });
        await finish(0);
      }
    } catch {
      try { await shutdown(); } finally { await finish(1); }
    }
  });
  process.on('disconnect', async () => {
    if (stopping) return;
    try { await shutdown(); } finally { await finish(1); }
  });
  await send({ kind: 'ready', port });
}

try { await main(); }
catch {
  // Never emit original error messages, request content, credentials, or stack.
  console.error('I2-05 dedicated Next startup failed');
  try { await shutdown(); } finally { await finish(1); }
}
