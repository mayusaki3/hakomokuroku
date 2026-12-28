/**
 * I2-05 real Next build/HTTP acceptance tests (test-first).
 * Run from the repository with MFA_I2_PROOF_ROOT and MFA_I2_PROOF_COMMIT.
 * The future test-only harness owns external commands/child processes;
 * this runner independently checks real Git staging, files, SQLite and HTTP.
 * Never load the service environment, DB, or the development Next server.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { stageSources, verifyStagedSources, verifyBuildSeparation } from './mfa-i2-build-isolation.mjs';
import { releaseOwned } from './mfa-i2-control-files.mjs';
import { createLogGuard } from './mfa-i2-log-guard.mjs';

const prefix = 'MFA-RACE-027-I2-';
const repository = resolve(import.meta.dirname, '../../..');
const targetPath = 'apps/web/tests/mfa-i2-next-harness.mjs';
const target = new URL('./mfa-i2-next-harness.mjs', import.meta.url);
const ROUTE = '/api/auth/login/totp';
const GROUP = 'boundary';
const timeout = 30 * 60 * 1000;
const commit = process.env.MFA_I2_PROOF_COMMIT;
const backupRoot = process.env.MFA_I2_PROOF_ROOT;
const sourcePaths = ['pnpm-lock.yaml', 'apps/web/src/server/mfa-i2-control.ts',
  'apps/web/src/app/api/auth/login/totp/route.ts'];
let fixturePromise, repoBefore;

/** Git output is consumed privately; errors never include command output. */
function git(args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const result = spawnSync('git', ['--no-replace-objects', ...args], {
    cwd: repository, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  assert.ok(result.status === 0 && !result.error, 'Git prerequisite failed');
  return result.stdout.trim();
}

function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

/** Read only named stationary source files and tracked status, never service DB/env. */
async function sourceWitness() {
  const hash = createHash('sha256');
  hash.update(git(['status', '--porcelain', '--untracked-files=no']));
  for (const p of sourcePaths) {
    const path = join(repository, p), info = await lstat(path);
    assert.ok(info.isFile() && !info.isSymbolicLink() &&
      relative(path, await realpath(path)) === '', 'Original source witness not regular');
    hash.update(await readFile(path));
  }
  return hash.digest('hex');
}

before(async () => {
  assert.match(commit ?? '', /^[a-f0-9]{40}$/, 'Exact commit required');
  assert.ok(git(['rev-parse', '--verify', commit + '^{commit}']) === commit &&
    git(['rev-parse', 'HEAD']) === commit, 'Checkout identity mismatch');
  assert.ok(typeof backupRoot === 'string' && isAbsolute(backupRoot), 'Explicit absolute backup root required');
  const info = await lstat(backupRoot), canonical = await realpath(backupRoot);
  assert.ok(info.isDirectory() && !info.isSymbolicLink() &&
    relative(resolve(backupRoot), canonical) === '', 'Backup root must be canonical and not linked');
  assert.ok(!inside(repository, canonical) && !inside(canonical, repository), 'Backup root overlaps repository');
  repoBefore = await sourceWitness();
});

/** Return only safe state fingerprint, not database rows or secrets. */
async function databaseWitness(config) {
  const path = join(config.ownerRoot, 'isolated.db');
  const info = await lstat(path);
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 &&
    relative(path, await realpath(path)) === '', 'Owned DB not canonical');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const names = tables.map(t => t.name);
    for (const name of ['User', 'LoginChallenge', 'AuthSession', 'MfaLoginAttempt'])
      assert.ok(names.includes(name), 'Required Prisma table absent');
    assert.equal(db.prepare('SELECT count(*) AS n FROM "LoginChallenge"').get().n, 0, 'Proof DB must have no challenge');
    const hash = createHash('sha256');
    for (const table of tables) {
      hash.update(JSON.stringify(table));
      const quoted = '"' + table.name.replaceAll('"', '""') + '"';
      const statement = db.prepare('SELECT * FROM ' + quoted);
      statement.setReadBigInts(true);
      const rows = statement.all().map(row => JSON.stringify(row, (_, v) =>
        typeof v === 'bigint' ? { bigint: v.toString() } : v)).sort();
      hash.update(JSON.stringify(rows));
    }
    return hash.digest('hex');
  } finally { db.close(); }
}

/** Only absence from both selected commit and checkout is expected RED. */
async function requireHarness() {
  const tracked = git(['ls-tree', commit, '--', targetPath]) !== '';
  try { await access(target); }
  catch (error) {
    if (error?.code === 'ENOENT' && !tracked) assert.fail('TARGET_NOT_IMPLEMENTED: mfa-i2-next-harness.mjs');
    throw error;
  }
  assert.ok(tracked, 'Untracked harness is not a valid proof target');
}

/** Import the exact staged harness, never an edited working-tree implementation. */
async function loadHarness(sourceDir) {
  const module = await import(pathToFileURL(join(sourceDir, targetPath)).href);
  for (const key of ['prepareBuild', 'startServer'])
    assert.equal(typeof module[key], 'function', 'Harness contract export missing');
  return module;
}

/** Provision runner-owned directory/marker; the harness must create the DB itself. */
async function config(root, variant, sourceDir) {
  const ownerRoot = join(root, variant + '-owner');
  const controlDir = join(ownerRoot, 'barriers');
  await mkdir(controlDir, { recursive: true });
  await mkdir(join(controlDir, GROUP));
  const ownerId = randomBytes(16).toString('hex'), secret = randomBytes(32).toString('hex');
  const totpKey = randomBytes(32).toString('base64');
  await writeFile(join(ownerRoot, '.mfa-i2-owner.json'),
    JSON.stringify({ ownerId, database: 'isolated.db', control: 'barriers' }), { flag: 'wx' });
  return { variant, sourceDir, ownerRoot, controlDir, ownerId, secret, totpKey,
    databaseUrl: 'file:' + join(ownerRoot, 'isolated.db').replaceAll('\\', '/') };
}

/** Stage actual commit once. Target commands must keep captured streams private. */
async function prepare() {
  const root = await mkdtemp(join(backupRoot, 'i2-next-proof-'));
  const workRoot = join(root, 'sources'); await mkdir(workRoot);
  const criteria = { repository, commit, workRoot };
  const src = await stageSources(criteria);
  await verifyStagedSources(criteria, src);
  const harness = await loadHarness(src.normalDir);
  const normal = await config(root, 'normal', src.normalDir);
  const instrumented = await config(root, 'instrumented', src.testDir);
  const challengeId = randomBytes(16).toString('hex'), forged = randomBytes(32).toString('hex');
  const wrong = randomBytes(32).toString('hex');
  const guard = createLogGuard([
    { id: 'normalSecret', value: normal.secret }, { id: 'instrumentedSecret', value: instrumented.secret },
    { id: 'normalKey', value: normal.totpKey }, { id: 'instrumentedKey', value: instrumented.totpKey },
    { id: 'challenge', value: challengeId }, { id: 'forged', value: forged }, { id: 'wrong', value: wrong },
  ]);
  const observe = (channel, chunk) => guard.observe(channel, chunk);
  for (const cfg of [normal, instrumented]) {
    // Only this owned database may be created; no existing application DB.
    await assert.rejects(() => lstat(join(cfg.ownerRoot, 'isolated.db')), { code: 'ENOENT' });
    let versions;
    try { versions = await harness.prepareBuild({ ...cfg, observe }); }
    catch { assert.fail('Owned dependency/Prisma/Next build prerequisite failed'); }
    assert.ok(versions?.pnpm === '9.15.9' && versions?.next === '14.2.5', 'Pinned build versions mismatch');
    const nextPackage = JSON.parse(await readFile(join(cfg.sourceDir, 'apps/web/node_modules/next/package.json'), 'utf8'));
    assert.equal(nextPackage.version, '14.2.5', 'Installed Next version mismatch');
    assert.ok((await lstat(join(cfg.sourceDir, 'apps/web/.next/BUILD_ID'))).isFile(), 'Real BUILD_ID missing');
    await databaseWitness(cfg);
    assert.ok((await groupFiles(cfg)).length === 0, 'Build created unexpected control files');
  }
  assert.ok(relative(normal.ownerRoot, instrumented.ownerRoot) !== '', 'DB roots overlap');
  assert.ok(await sourceWitness() === repoBefore, 'Original source witness changed');
  assert.ok(guard.result().pass, 'Known synthetic value in build output');
  return { harness, normal, instrumented, guard, observe, challengeId, forged, wrong };
}

async function fixture() {
  // Check absence independently for all six cases, even though GREEN shares a build.
  await requireHarness();
  fixturePromise ??= prepare();
  return fixturePromise;
}

after(async () => {
  if (repoBefore) assert.ok(await sourceWitness() === repoBefore, 'Original source witness changed');
});

/** The harness owns the actual child process; the runner constructs HTTP URL itself. */
async function withServer(f, cfg, mode, fn) {
  let server;
  try {
    try { server = await f.harness.startServer({ ...cfg, mode, observe: f.observe }); }
    catch { assert.fail('Owned Next server startup failed'); }
    assert.ok(Number.isInteger(server.port) && server.port > 0 && server.port <= 65535 &&
      typeof server.stop === 'function', 'Server handle invalid');
    await fn(server);
  } finally {
    if (server) {
      let stopped;
      try { stopped = await server.stop(); }
      catch { assert.fail('Owned server cleanup failed'); }
      assert.ok(stopped?.exited === true, 'Server did not exit');
      if (cfg.variant === 'instrumented')
        assert.ok(stopped.activeCapabilities === 0 && stopped.bridgePresent === false, 'Bridge cleanup incomplete');
      await assert.rejects(() => fetch('http://127.0.0.1:' + server.port + '/', { redirect: 'manual', signal: AbortSignal.timeout(2000) }),
        'Owned server still reachable');
    }
    assert.ok(f.guard.result().pass, 'Known synthetic value in captured output');
  }
}

/** Send real HTTP to the owned loopback socket. Request data is synthetic. */
function request(f, server, headers = {}) {
  return fetch('http://127.0.0.1:' + server.port + ROUTE, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ challengeId: f.challengeId, code: '000000' }),
  });
}

function controlHeaders(cfg, id) {
  return { 'x-mfa-race-test-secret': cfg.secret, 'x-mfa-race-test-control': '1',
    'x-mfa-race-test-group': GROUP, 'x-mfa-race-test-request-id': id };
}

/** Never emit a raw HTTP body on failure. */
async function response404(response) {
  assert.equal(response.status, 404, 'Absent challenge must remain 404');
  assert.ok(!response.headers.has('set-cookie'), 'Unexpected cookie');
  let body;
  try { body = await response.json(); } catch { assert.fail('Invalid response JSON'); }
  assert.ok(body?.ok === false && body?.error === 'not_found' &&
    Object.keys(body).length === 2, 'Unexpected absent-challenge response');
}

async function deniedOr404(response) {
  if (response.status === 404) return response404(response);
  assert.equal(response.status, 403, 'Unexpected denied-response status');
  assert.ok(!response.headers.has('set-cookie'), 'Unexpected denial cookie');
  let body;
  try { body = await response.json(); } catch { assert.fail('Invalid denial JSON'); }
  assert.ok(body?.ok === false && body?.error === 'forbidden' &&
    Object.keys(body).length === 2, 'Unexpected denial response');
}

const groupFiles = cfg => readdir(join(cfg.controlDir, GROUP)).then(files => files.sort());

/** Compare only boolean result; unexpected names could themselves leak a secret. */
function assertFiles(actual, expected, message) {
  assert.ok(JSON.stringify(actual) === JSON.stringify(expected), message);
}

/** Require an actual ready file and a pending HTTP request; bound the wait. */
async function controlled(f, cfg, server, id, release = true) {
  const before = await databaseWitness(cfg), files = await groupFiles(cfg);
  const ref = { controlDir: cfg.controlDir, group: GROUP, requestId: id };
  let settled = false;
  const pending = request(f, server, controlHeaders(cfg, id)).then(
    response => { settled = true; return { response }; },
    () => { settled = true; return {}; });
  try {
    const deadline = performance.now() + 15000;
    while (!(await groupFiles(cfg)).includes(id + '.ready')) {
      assert.ok(!settled && performance.now() < deadline, 'Real route did not reach owned ready barrier');
      await delay(20);
    }
    const path = join(cfg.controlDir, GROUP, id + '.ready'), info = await lstat(path);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 &&
      relative(path, await realpath(path)) === '', 'Invalid ready evidence');
    await delay(100);
    assert.ok(!settled, 'HTTP completed before release');
    if (release) {
      await releaseOwned(ref);
      const { response } = await pending;
      assert.ok(response, 'Controlled HTTP failed');
      await response404(response);
    } else {
      // No release: finite timeout must fail closed rather than authentication success.
      const { response } = await pending;
      assert.ok(response, 'Barrier timeout did not produce bounded HTTP response');
      assert.equal(response.status, 500, 'Expected controlled barrier timeout');
      assert.ok(!response.headers.has('set-cookie'), 'Timeout issued cookie');
      let body;
      try { body = await response.json(); } catch { assert.fail('Invalid timeout JSON'); }
      assert.ok(body?.ok === false && body?.error === 'internal_error' &&
        Object.keys(body).length === 2, 'Unexpected timeout response');
    }
    const expected = [...files, id + '.ready', ...(release ? [id + '.release'] : [])].sort();
    assertFiles(await groupFiles(cfg), expected, 'Unexpected control files');
    assert.ok(await databaseWitness(cfg) === before, 'Controlled request changed DB');
    assert.equal(typeof server.status, 'function', 'Private bridge status unavailable');
    const status = await server.status();
    assert.ok(status?.activeCapabilities === 0, 'Capability retained after request');
  } finally { await pending; }
}

test(prefix + 'S01-R1: exact real source pair and owned Next builds', { timeout }, async () => {
  const f = await fixture();
  assert.ok(await databaseWitness(f.normal) && await databaseWitness(f.instrumented), 'Owned DB proof failed');
  assert.ok(await sourceWitness() === repoBefore, 'Original source witness changed');
});

test(prefix + 'S02-R1: actual artifact and runtime trace separation', { timeout }, async () => {
  const f = await fixture();
  await verifyBuildSeparation({
    normalDir: join(f.normal.sourceDir, 'apps/web/.next'),
    testDir: join(f.instrumented.sourceDir, 'apps/web/.next'),
  });
});

test(prefix + 'S07-R1: normal build ignores control even with correct-looking environment and headers', { timeout }, async () => {
  const f = await fixture(), cfg = f.normal;
  const before = await databaseWitness(cfg), files = await groupFiles(cfg);
  await withServer(f, cfg, '1', async server => {
    await response404(await request(f, server,
      { ...controlHeaders(cfg, 'normal'), 'x-mfa-i2-capability': f.forged }));
  });
  assertFiles(await groupFiles(cfg), files, 'Normal build created control files');
  assert.ok(await databaseWitness(cfg) === before, 'Normal request changed DB');
});

test(prefix + 'S08-R1: real instrumented route blocks until owned release and preserves 404', { timeout }, async () => {
  const f = await fixture();
  await withServer(f, f.instrumented, '1', server => controlled(f, f.instrumented, server, 'positive'));
});

test(prefix + 'S08-R2: disabled and unauthenticated control cannot affect real HTTP', { timeout }, async () => {
  const f = await fixture(), cfg = f.instrumented;
  const before = await databaseWitness(cfg), files = await groupFiles(cfg);
  await withServer(f, cfg, '0', async server => {
    await response404(await request(f, server, { ...controlHeaders(cfg, 'off'), 'x-mfa-i2-capability': f.forged }));
  });
  await withServer(f, cfg, '1', async server => {
    const missing = controlHeaders(cfg, 'missing'); delete missing['x-mfa-race-test-control'];
    for (const headers of [
      { ...controlHeaders(cfg, 'wrong'), 'x-mfa-race-test-secret': f.wrong },
      missing,
      { 'x-mfa-i2-capability': f.forged },
    ]) await response404(await request(f, server, headers));
  });
  assertFiles(await groupFiles(cfg), files, 'Non-authorized request created control files');
  assert.ok(await databaseWitness(cfg) === before, 'Non-authorized request changed DB');
});

test(prefix + 'S08-R3: independent IDs, bad context, timeout and cleanup', { timeout }, async () => {
  const f = await fixture(), cfg = f.instrumented;
  await withServer(f, cfg, '1', async server => {
    await controlled(f, cfg, server, 'independent-a');
    await controlled(f, cfg, server, 'independent-b');
    const before = await databaseWitness(cfg), files = await groupFiles(cfg);
    await deniedOr404(await request(f, server, { ...controlHeaders(cfg, 'bad-context'),
      'x-mfa-race-test-group': '../escape', 'x-mfa-i2-capability': f.forged }));
    assertFiles(await groupFiles(cfg), files, 'Bad context created control files');
    assert.ok(await databaseWitness(cfg) === before, 'Bad context changed DB');
    await controlled(f, cfg, server, 'intentional-timeout', false);
  });
});
