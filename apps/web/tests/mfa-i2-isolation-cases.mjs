/**
 * I2 isolation contract: reusable test registration for Node RED and later
 * Vitest/Istanbul GREEN. All paths and secrets belong to synthetic fixtures.
 * No application DB, Next server, or production credential is accessed.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { networkInterfaces } from 'node:os';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const ADAPTER = 'apps/web/src/server/mfa-i2-control.ts';
const TEMPLATE = 'apps/web/tests/mfa-i2-control.instrumented.ts';
const INTERNAL = 'x-mfa-i2-capability';
const OWNER = '.mfa-i2-owner.json';
const prefix = 'MFA-RACE-027-I2-';

/** Create an isolated private root and remove only that root after the test. */
async function withRoot(fn) {
  const root = await mkdtemp(join(tmpdir(), 'mfa-i2-selftest-'));
  try { return await fn(root); }
  finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
}

/** Run Git in the synthetic repository only; no inherited repository override. */
function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const result = spawnSync('git', ['-c', 'core.hooksPath=' + join(cwd, '.i2-no-hooks'),
    '-c', 'core.autocrlf=false', ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, 'Synthetic Git fixture prerequisite failed');
  return result.stdout.trim();
}

/** Make a tracked commit and unrelated untracked secret/DB sentinel files. */
async function repoFixture(root) {
  const repository = join(root, 'source'), workRoot = join(root, 'staging');
  await mkdir(repository); await mkdir(workRoot);
  await mkdir(join(repository, 'apps/web/src/server'), { recursive: true });
  await mkdir(join(repository, 'apps/web/tests'), { recursive: true });
  await writeFile(join(repository, ADAPTER), 'export const mode = "normal";\n');
  await writeFile(join(repository, TEMPLATE), 'export const mode = "instrumented";\n');
  await writeFile(join(repository, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  await writeFile(join(repository, 'README.md'), 'synthetic tracked source\n');
  git(repository, ['init', '-q', '--object-format=sha1', '--template=']);
  git(repository, ['-c', 'core.autocrlf=false', 'add', '.']);
  git(repository, ['-c', 'user.name=I2 fixture', '-c', 'user.email=i2@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']);
  const commit = git(repository, ['rev-parse', 'HEAD']);
  await writeFile(join(repository, '.env'), 'SYNTHETIC_UNTRACKED_SENTINEL');
  await writeFile(join(repository, 'service.db'), 'not a database; do not copy');
  return { repository, workRoot, commit };
}

/** Fixture ownership marker and synthetic existing DB; no real Prisma connection. */
async function gateFixture(root) {
  const ownerId = randomBytes(16).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const controlDir = join(root, 'barriers');
  await mkdir(controlDir); await mkdir(join(controlDir, 'g'));
  await writeFile(join(root, OWNER), JSON.stringify({ ownerId, database: 'isolated.db', control: 'barriers' }));
  await writeFile(join(root, 'isolated.db'), 'synthetic isolated DB sentinel');
  return {
    mode: '1', secret, ownerRoot: root, ownerId, controlDir,
    databaseUrl: 'file:' + join(root, 'isolated.db').replaceAll('\\', '/'),
  };
}

/** Synthetic request for unit gate checks (real socket test is separate). */
function input(cfg, patch = {}) {
  const headers = {
    'x-mfa-race-test-secret': cfg.secret,
    'x-mfa-race-test-group': 'g',
    'x-mfa-race-test-request-id': 'req-a',
    'x-mfa-race-test-control': '1',
    ...patch.headers,
  };
  return { method: 'POST', url: '/api/auth/login/totp', socket: { remoteAddress: '127.0.0.1' },
    ...patch, headers };
}

/** Exercise the actual TCP peer through a temporary HTTP listener without application routes. */
async function peerProbe(address, inspect) {
  let server;
  try {
    server = createServer((req, res) => {
      try { res.end(JSON.stringify({ allowed: inspect(req.socket) })); }
      catch { res.statusCode = 500; res.end('probe failed'); }
    });
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, address, ok); });
    return await new Promise((ok, fail) => {
      const call = request({ host: address, port: server.address().port, path: '/',
        headers: { Host: 'localhost', Forwarded: 'for=127.0.0.1', 'X-Forwarded-For': '127.0.0.1' } },
      res => {
        let body = ''; res.setEncoding('utf8'); res.on('data', s => { body += s; });
        res.on('end', () => {
          try { assert.equal(res.statusCode, 200); ok(JSON.parse(body)); } catch (e) { fail(e); }
        }); res.on('error', fail);
      });
      call.on('error', fail); call.setTimeout(2000, () => call.destroy(new Error('socket probe timeout')));
      call.end();
    });
  } finally { if (server?.listening) { server.closeAllConnections(); await new Promise(ok => server.close(ok)); } }
}

/** Register contract cases. load(name) resolves only the target under test. */
export function registerIsolationTests(test, load) {
  test(prefix + 'S01-P: synthetic tracked Git fixture prerequisite', async () => withRoot(async root => {
    const f = await repoFixture(root);
    assert.match(f.commit, /^[0-9a-f]{40}$/);
    assert.equal(git(f.repository, ['ls-files', '.env', 'service.db']), '');
    assert.equal(await readFile(join(f.repository, '.env'), 'utf8'), 'SYNTHETIC_UNTRACKED_SENTINEL');
  }));

  test(prefix + 'S01-a: stage exact commit, single adapter substitution, source unchanged', async () => withRoot(async root => {
    const f = await repoFixture(root);
    const { stageSources, verifyStagedSources } = await load('build');
    const before = git(f.repository, ['status', '--porcelain']);
    const result = await stageSources(f);
    assert.equal(result.commit, f.commit);
    assert.notEqual(resolve(result.normalDir), resolve(result.testDir));
    assert.equal(await readFile(join(result.normalDir, ADAPTER), 'utf8'), 'export const mode = "normal";\n');
    assert.equal(await readFile(join(result.testDir, ADAPTER), 'utf8'), 'export const mode = "instrumented";\n');
    assert.equal(await readFile(join(result.normalDir, 'pnpm-lock.yaml'), 'utf8'),
      await readFile(join(result.testDir, 'pnpm-lock.yaml'), 'utf8'));
    for (const dir of [result.normalDir, result.testDir]) {
      const names = await readdir(dir);
      assert.ok(!names.includes('.env') && !names.includes('service.db') && !names.includes('.git'));
    }
    assert.equal(git(f.repository, ['status', '--porcelain']), before);
    assert.equal(await readFile(join(f.repository, ADAPTER), 'utf8'), 'export const mode = "normal";\n');
    await verifyStagedSources(f, result);
    await writeFile(join(result.testDir, 'README.md'), 'unexpected difference');
    await assert.rejects(() => verifyStagedSources(f, result));
  }));

  test(prefix + 'S01-b: invalid commit and unsafe destination rejected without source write', async () => withRoot(async root => {
    const f = await repoFixture(root);
    const { stageSources } = await load('build');
    await assert.rejects(() => stageSources({ ...f, commit: 'invalid' }));
    await assert.rejects(() => stageSources({ ...f, workRoot: f.repository }));
    assert.equal(await readFile(join(f.repository, '.env'), 'utf8'), 'SYNTHETIC_UNTRACKED_SENTINEL');
    assert.deepEqual(await readdir(f.workRoot), []);
  }));

  test(prefix + 'S01-c: tracked environment or database fails staging rather than copying', async () => withRoot(async root => {
    const f = await repoFixture(root);
    git(f.repository, ['add', '-f', '.env', 'service.db']);
    git(f.repository, ['-c', 'user.name=I2 fixture', '-c', 'user.email=i2@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'unsafe fixture']);
    const { stageSources } = await load('build');
    await assert.rejects(() => stageSources({ ...f, commit: git(f.repository, ['rev-parse', 'HEAD']) }));
    assert.deepEqual(await readdir(f.workRoot), []);
  }));

  test(prefix + 'S02-a: normal adapter disregards all control headers and environment', async () => {
    const { getMfaTestControl } = await load('normal');
    const keys = ['MFA_RACE_TEST_MODE', 'MFA_RACE_TEST_SECRET', 'MFA_RACE_TEST_DIR'];
    const saved = keys.map(key => process.env[key]);
    try {
      for (const mode of [undefined, '0', '1']) {
        if (mode === undefined) delete process.env[keys[0]]; else process.env[keys[0]] = mode;
        process.env[keys[1]] = 'synthetic-only';
        process.env[keys[2]] = resolve('not-a-control-directory');
        for (const secret of [undefined, 'synthetic-only', 'wrong']) {
          const headers = { [INTERNAL]: 'unregistered', 'x-mfa-race-test-control': '1',
            'x-mfa-race-test-group': '../bad', 'x-mfa-race-test-request-id': 'req-a' };
          if (secret !== undefined) headers['x-mfa-race-test-secret'] = secret;
          const req = new Request('http://localhost/api/auth/login/totp', { method: 'POST', headers });
          assert.equal(await getMfaTestControl(req), null);
        }
      }
    } finally { keys.forEach((key, i) => saved[i] === undefined ? delete process.env[key] : process.env[key] = saved[i]); }
  });

  test(prefix + 'S02-b: artifact oracle accepts separated synthetic build and rejects marker/trace leakage', async () => withRoot(async root => {
    const normalDir = join(root, 'normal'), testDir = join(root, 'test');
    for (const dir of [normalDir, testDir]) await mkdir(join(dir, 'server'), { recursive: true });
    await writeFile(join(normalDir, 'BUILD_ID'), 'normal-build');
    await writeFile(join(testDir, 'BUILD_ID'), 'test-build');
    await writeFile(join(normalDir, 'server/route.js'), 'ordinary runtime');
    await writeFile(join(testDir, 'server/route.js'), 'MFA_I2_INSTRUMENTED_ONLY');
    const trace = join(normalDir, 'server/route.js.nft.json');
    await writeFile(trace, JSON.stringify({ version: 1, files: ['route.js'] }));
    const { verifyBuildSeparation } = await load('build');
    await verifyBuildSeparation({ normalDir, testDir });
    await writeFile(join(normalDir, 'server/route.js'), 'MFA_I2_INSTRUMENTED_ONLY');
    await assert.rejects(() => verifyBuildSeparation({ normalDir, testDir }));
    await writeFile(join(normalDir, 'server/route.js'), 'ordinary runtime');
    await writeFile(trace, JSON.stringify({ version: 1, files: ['../../tests/mfa-i2-control.instrumented.ts'] }));
    await assert.rejects(() => verifyBuildSeparation({ normalDir, testDir }));
    await rm(trace);
    await assert.rejects(() => verifyBuildSeparation({ normalDir, testDir }));
  }));

  test(prefix + 'S03-P: actual socket prerequisite, including non-loopback IPv4', async () => {
    const address = Object.values(networkInterfaces()).flat().find(x => x && x.family === 'IPv4' && !x.internal)?.address;
    assert.ok(address, 'Non-loopback socket prerequisite unavailable');
    assert.equal((await peerProbe('127.0.0.1', socket => socket.remoteAddress === '127.0.0.1')).allowed, true);
    assert.equal((await peerProbe(address, socket => socket.remoteAddress === address)).allowed, true);
  });

  test(prefix + 'S03-a: real socket peer wins over spoofed forwarding headers', async () => {
    const { isLoopbackPeer } = await load('gate');
    const address = Object.values(networkInterfaces()).flat().find(x => x && x.family === 'IPv4' && !x.internal)?.address;
    assert.ok(address, 'Non-loopback socket prerequisite unavailable');
    assert.equal((await peerProbe('127.0.0.1', isLoopbackPeer)).allowed, true);
    assert.equal((await peerProbe(address, isLoopbackPeer)).allowed, false);
    for (const remoteAddress of ['::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackPeer({ remoteAddress }), true);
    for (const remoteAddress of [undefined, '', '192.0.2.1', '127.0.0.1.evil']) assert.equal(isLoopbackPeer({ remoteAddress }), false);
  });

  test(prefix + 'S03-b: single-use capability bound to request context and deadline', async () => {
    const { createCapabilityRegistry } = await load('gate');
    let time = 1000;
    const registry = createCapabilityRegistry({ ttlMs: 100, now: () => time });
    const context = { method: 'POST', route: '/api/auth/login/totp', group: 'g', requestId: 'a' };
    const token = registry.issue(context);
    assert.equal(registry.consume('unregistered', context), false);
    assert.equal(registry.consume(token, { ...context, requestId: 'b' }), false);
    assert.equal(registry.consume(token, { ...context, route: '/api/auth/totp/recovery/reissue' }), false);
    // A distinct valid capability proves consumption independently of mismatch policy.
    const valid = registry.issue(context);
    assert.equal(registry.consume(valid, context), true);
    assert.equal(registry.consume(valid, context), false);
    const expired = registry.issue(context); time += 100;
    assert.equal(registry.consume(expired, context), false);
    const cancelled = registry.issue(context); registry.discard(cancelled);
    assert.equal(registry.consume(cancelled, context), false);
    registry.clear();
    assert.equal(registry.size(), 0);
  });

  test(prefix + 'S03-c: external internal header removed; untrusted peer never gets capability', async () => withRoot(async root => {
    const cfg = await gateFixture(root);
    const { createRequestGate } = await load('gate');
    const gate = await createRequestGate(cfg);
    const ordinary = input(cfg, { headers: { [INTERNAL]: 'unregistered', 'x-mfa-race-test-secret': 'wrong' } });
    assert.equal((await gate.authorize(ordinary)).kind, 'ordinary');
    assert.equal(ordinary.headers[INTERNAL], undefined);
    const remote = input(cfg, { socket: { remoteAddress: '192.0.2.1' },
      headers: { [INTERNAL]: 'unregistered', 'x-forwarded-for': '127.0.0.1' } });
    assert.notEqual((await gate.authorize(remote)).kind, 'control');
    assert.equal(remote.headers[INTERNAL], undefined);
    const local = input(cfg, { headers: { [INTERNAL]: 'unregistered' } });
    const result = await gate.authorize(local);
    assert.equal(result.kind, 'control');
    assert.ok(typeof local.headers[INTERNAL] === 'string' && local.headers[INTERNAL] !== 'unregistered');
    const context = { method: 'POST', route: '/api/auth/login/totp', group: 'g', requestId: 'req-a' };
    assert.equal(gate.consume(local.headers[INTERNAL], context), true);
    assert.equal(gate.consume(local.headers[INTERNAL], context), false);
    gate.close();
  }));

  test(prefix + 'S04-a: missing/wrong mode or secret cannot create control state', async () => withRoot(async root => {
    const cfg = await gateFixture(root);
    const { createRequestGate } = await load('gate');
    for (const mode of [undefined, '0', 'wrong']) {
      const gate = await createRequestGate({ ...cfg, mode });
      const req = input(cfg);
      assert.equal((await gate.authorize(req)).kind, 'ordinary');
      assert.equal(req.headers[INTERNAL], undefined);
      gate.close();
    }
    const gate = await createRequestGate(cfg);
    for (const secret of [undefined, '', 'wrong']) {
      const req = input(cfg, { headers: { 'x-mfa-race-test-secret': secret } });
      assert.equal((await gate.authorize(req)).kind, 'ordinary');
      assert.equal(req.headers[INTERNAL], undefined);
    }
    assert.equal((await gate.authorize(input(cfg, { headers: { 'x-mfa-race-test-control': undefined } }))).kind, 'ordinary');
    assert.equal((await gate.authorize(input(cfg, { headers: { 'x-mfa-race-test-group': '../escape' } }))).kind, 'denied');
    assert.deepEqual(await readdir(join(cfg.controlDir, 'g')), []);
    gate.close();
  }));

  test(prefix + 'S04-b: owner mismatch, external DB and control path rejected', async () => withRoot(async root => {
    const owned = join(root, 'owned'); await mkdir(owned);
    const cfg = await gateFixture(owned);
    const external = join(root, 'external.db'); await writeFile(external, 'outside sentinel');
    const { createRequestGate } = await load('gate');
    for (const patch of [
      { ownerId: 'wrong' }, { databaseUrl: 'file:' + external.replaceAll('\\', '/') },
      { databaseUrl: 'file:./isolated.db' }, { controlDir: root },
    ]) await assert.rejects(() => createRequestGate({ ...cfg, ...patch }));
    await rm(join(owned, OWNER));
    await assert.rejects(() => createRequestGate(cfg));
    assert.equal(await readFile(external, 'utf8'), 'outside sentinel');
  }));

  test(prefix + 'S05-a: only existing safe groups and typed fixed-name fixtures', async () => withRoot(async root => {
    const cfg = await gateFixture(root);
    const { readControlFixture } = await load('files');
    const base = { controlDir: cfg.controlDir, group: 'g', requestId: 'req-a', kind: 'clock' };
    const filename = join(cfg.controlDir, 'g', 'req-a.clock.json');
    await writeFile(filename, JSON.stringify({ now: '2026-12-27T00:00:00.000Z' }));
    assert.deepEqual(await readControlFixture(base), { now: '2026-12-27T00:00:00.000Z' });
    for (const patch of [{ group: '../' }, { requestId: '../x' }, { group: 'missing' }, { kind: '../clock' }])
      await assert.rejects(() => readControlFixture({ ...base, ...patch }));
    await writeFile(filename, JSON.stringify({ now: 'not-a-date' }));
    await assert.rejects(() => readControlFixture(base));
    await writeFile(filename, '{ malformed');
    await assert.rejects(() => readControlFixture(base));
    await writeFile(filename, JSON.stringify({ now: '2026-12-27T00:00:00.000Z', extra: 1 }));
    await assert.rejects(() => readControlFixture(base));
  }));

  test(prefix + 'S05-b: linked group cannot escape owned control root', async () => withRoot(async root => {
    const cfg = await gateFixture(root);
    const outside = join(root, 'outside'); await mkdir(outside);
    const target = join(outside, 'req-a.clock.json');
    await writeFile(target, JSON.stringify({ now: '2026-12-27T00:00:00.000Z' }));
    await symlink(outside, join(cfg.controlDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const { readControlFixture } = await load('files');
    await assert.rejects(() => readControlFixture({ controlDir: cfg.controlDir, group: 'linked', requestId: 'req-a', kind: 'clock' }));
    assert.equal(await readFile(target, 'utf8'), '{"now":"2026-12-27T00:00:00.000Z"}');
  }));

  test(prefix + 'S05-c: participant rejects early release, duplicate and bounded timeout', async () => withRoot(async root => {
    const cfg = await gateFixture(root);
    const { readyAndWaitOwned, releaseOwned } = await load('files');
    const ref = { controlDir: cfg.controlDir, group: 'g', requestId: 'a' };
    const dir = join(cfg.controlDir, 'g');
    await assert.rejects(() => releaseOwned(ref));
    await writeFile(join(dir, 'a.release'), '', { flag: 'wx' });
    await assert.rejects(() => readyAndWaitOwned({ ...ref, timeoutMs: 50 }));
    assert.ok(!(await readdir(dir)).includes('a.ready'));
    await rm(join(dir, 'a.release'));
    await assert.rejects(() => readyAndWaitOwned({ ...ref, timeoutMs: 0 }));
    await assert.rejects(() => readyAndWaitOwned({ ...ref, timeoutMs: 30 }));
    await assert.rejects(() => readyAndWaitOwned({ ...ref, timeoutMs: 30 }));
    // Different ID is unaffected and can complete the existing ready/release protocol.
    const b = { ...ref, requestId: 'b' };
    const pending = readyAndWaitOwned({ ...b, timeoutMs: 1000 });
    const settled = pending.then(() => true, () => false);
    try {
      for (let i = 0; i < 100 && !(await readdir(dir)).includes('b.ready'); i++)
        await new Promise(ok => setTimeout(ok, 5));
      await releaseOwned(b);
      assert.equal(await settled, true);
      await assert.rejects(() => releaseOwned(b));
    } finally { await settled; }
  }));

  test(prefix + 'S06-a: positive, split-chunk, negative, independent channels, no raw leaks', async () => {
    const { createLogGuard } = await load('logs');
    const secret = 'synthetic-' + randomBytes(16).toString('hex');
    const other = 'fixture-' + randomBytes(16).toString('hex');
    const needles = [{ id: 'secret', value: secret }, { id: 'code', value: other }];
    const guard = createLogGuard(needles);
    guard.observe('stdout', Buffer.from('routine status'));
    assert.deepEqual(guard.result(), { pass: true, matchedIds: [] });
    guard.observe('stdout', Buffer.from(secret.slice(0, 11)));
    guard.observe('stderr', Buffer.from(secret.slice(11)));
    assert.deepEqual(guard.result(), { pass: true, matchedIds: [] });
    guard.observe('stdout', Buffer.from(secret.slice(11)));
    const parts = Buffer.from(other);
    for (const byte of parts) guard.observe('stderr', Buffer.from([byte]));
    const result = guard.result();
    assert.equal(result.pass, false);
    assert.deepEqual([...result.matchedIds].sort(), ['code', 'secret']);
    assert.ok(!JSON.stringify(result).includes(secret) && !JSON.stringify(result).includes(other));
  });

  test(prefix + 'S06-b: invalid needle configuration rejected without raw values', async () => {
    const { createLogGuard } = await load('logs');
    for (const needles of [[], [{ id: 'empty', value: '' }],
      [{ id: 'dup', value: 'one' }, { id: 'dup', value: 'two' }]]) {
      assert.throws(() => createLogGuard(needles));
    }
  });
}
