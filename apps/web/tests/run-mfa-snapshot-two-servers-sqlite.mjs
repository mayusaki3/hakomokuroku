/**
 * GC-R01 test-first runner: unlocked admission/commit races over real HTTP.
 * Requires generated target Prisma Client and a Next.js production build.
 * Creates its own disposable DB. Never accepts DATABASE_URL from the caller.
 * The original durable-event runner remains the old-architecture baseline.
 *
 * Run from repo root:
 * node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --repeat=20
 * node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --without-witness --repeat=20
 * node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --migration=fresh --repeat=20
 * node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --migration=upgrade --repeat=20
 */
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { waitReady, release } from './mfa-controlled-barrier.mjs';
import { checkUnlockedTrace } from './mfa-race-unlocked-oracle.mjs';
import { makeReissueFixture, sealTotpSecret, checkReissueResult } from './mfa-reissue-fixture.mjs';
import { MAX_GENERATION, checkGeneration, checkIssuedCodes, checkOverflowResponse } from './mfa-generation-oracle.mjs';
import { checkRetryWrites } from './mfa-retry-oracle.mjs';
import { checkLoginResponse } from './mfa-http-contract.mjs';
import { assertPreserved, assertTarget, readMigrationState } from './mfa-migration-oracle.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
// Guard cases deliberately use fixed past/future offsets, not equality claims.
const guardCases = [
  ['a', 404, { challenge: 'delete' }],
  ['b', 404, { challenge: 'expired' }],
  ['c', 401, { user: 'delete' }],
  ['d', 401, { user: 'inactive' }],
  ['e', 401, { user: 'disabled' }],
  ['f', 401, { user: 'no-secret' }],
  ['g', 404, { user: 'changed-secret' }],
  ['h', 401, { oldLock: true }],
  ['i', 429, { mfaLock: true }],
  ['j', 404, { challenge: 'expired', user: 'inactive', oldLock: true, mfaLock: true }],
  ['k', 401, { user: 'disabled', oldLock: true, mfaLock: true }],
  ['l', 404, { user: 'changed-secret', oldLock: true, mfaLock: true }],
  ['m', 401, { oldLock: true, mfaLock: true }],
  ['n', 429, { consumed: true, mfaLock: true }],
];
const scenarios = [
  ...['normal', 'mode-absent', 'wrong-secret', 'missing-secret', 'malformed-group', 'malformed-id'].map(mode => ({
    name: 'safety-' + mode, ids: '027/028', kind: 'safety', mode,
  })),
  ...['content-type', 'json', 'array', 'challenge', 'factor'].map(mode => ({
    name: 'invalid-request-' + mode, ids: '028', kind: 'invalid-request', mode,
  })),
  {name: 'device-bind-failure', ids: '028', kind: 'device-failure'},
  ...guardCases.flatMap(([letter, status, change]) => {
    const post = {name: 'guard-totp-' + letter + '-post', ids: '022' + letter,
      kind: 'guard', status, change, totp: true};
    return ['g', 'l', 'n'].includes(letter) ? [post] : [
      post, {...post, name: 'guard-totp-' + letter + '-pre', pre: true},
    ];
  }),
  ...[false, true].flatMap(totp => [false, true].map(pre => ({
    name: 'guard-j-absent-' + (totp ? 'totp-' : '') + (pre ? 'pre' : 'post'),
    ids: '022j', kind: 'guard', status: 404, totp, pre,
    change: {challenge: 'delete', user: 'inactive', oldLock: true, mfaLock: true},
  }))),
  ...['old', 'dedicated'].flatMap(lock => [-1, 0, 1].flatMap(offset =>
    ['R', 'TOTP', 'X'].map(candidate => ({
      name: 'lock-boundary-' + lock + '-' + (offset < 0 ? 'before' : offset === 0 ? 'equal' : 'after') + '-' + candidate,
      ids: lock === 'dedicated' ? '022o/004(partial)' : '022o', kind: 'lock-boundary', lock, offset, candidate,
      status: offset < 0 ? (lock === 'old' ? 401 : 429) : candidate === 'X' ? 400 : 200,
    })))),
  {name: 'totp-priority-valid', ids: '028', kind: 'totp-regression', mode: 'priority'},
  {name: 'totp-priority-fallback', ids: '028', kind: 'totp-regression', mode: 'fallback'},
  {name: 'totp-used-challenge', ids: '021c/028', kind: 'totp-regression', mode: 'used'},

  { name: 'valid-simultaneous', ids: '001/007/009/014', order: 'simultaneous' },
  { name: 'valid-a-first', ids: '002/007/014', order: 'a-first', initialCount: 2 },
  { name: 'valid-b-first', ids: '007/014', order: 'b-first' },
  { name: 'replay-distinct', ids: '003/015', order: 'late' },
  { name: 'replay-used', ids: '003/021c', order: 'late', sameChallenge: true },
  { name: 'mixed-simultaneous', ids: '005/010/013', order: 'simultaneous', mixed: true },
  { name: 'mixed-invalid-first', ids: '005/011', order: 'b-first', mixed: true },
  { name: 'mixed-valid-first', ids: '005/012/017', order: 'a-first', mixed: true },
  { name: 'same-challenge-valid', ids: '021a', order: 'simultaneous', sameChallenge: true },
  { name: 'same-challenge-mixed', ids: '021b', order: 'a-first', mixed: true, sameChallenge: true },
  { name: 'used-unconsumed', ids: '021c', order: 'late', sameChallenge: true, useRemainingCode: true },
  ...guardCases.flatMap(([letter, status, change]) => {
    const ids = '022' + letter + (letter === 'a' || letter === 'b' ? '/026(partial)' : '');
    const post = { name: 'guard-' + letter + '-post', ids, kind: 'guard', status, change };
    // Secret change and post-admission consumption are inherently post-read tests.
    return ['g', 'l', 'n'].includes(letter) ? [post] : [
      post, { ...post, name: 'guard-' + letter + '-pre', pre: true },
    ];
  }),
  { name: 'lock-sequential-rollover', ids: '004(partial)', kind: 'lock', order: 'XXXXX', sequential: true },
  { name: 'lock-failure-first', ids: '018a', kind: 'lock', order: 'XXXXXR' },
  { name: 'lock-reset-middle', ids: '018b', kind: 'lock', order: 'XXXRXX' },
  { name: 'lock-success-first', ids: '018c', kind: 'lock', order: 'RXXXXX' },
  { name: 'generation-aba', ids: '019a', kind: 'generation', mode: 'aba' },
  { name: 'generation-removed', ids: '019b', kind: 'generation', mode: 'removed' },
  { name: 'generation-appeared', ids: '020', kind: 'generation', mode: 'appeared' },
  { name: 'generation-unrelated', ids: '017(reissue)', kind: 'generation', mode: 'unrelated' },
  { name: 'generation-lifecycle', ids: '023a', kind: 'lifecycle' },
  { name: 'generation-disable-totp', ids: '023b', kind: 'limit', operation: 'disable', factor: 'totp', initial: 'normal' },
  { name: 'generation-disable-recovery', ids: '023c', kind: 'limit', operation: 'disable', factor: 'recovery', initial: 'normal' },
  ...['verify', 'reissue', 'disable-totp', 'disable-recovery'].flatMap(operation =>
    ['near', 'max'].map(initial => ({
      name: 'generation-limit-' + operation + '-' + initial, ids: '024',
      kind: 'limit', operation: operation.startsWith('disable') ? 'disable' : operation,
      factor: operation === 'disable-recovery' ? 'recovery' : 'totp', initial,
    }))),
  { name: 'generation-max-consume', ids: '024', kind: 'limit', operation: 'consume', initial: 'max' },
  ...['R', 'X'].flatMap(candidate => [
    { name: 'retry-' + candidate + '-unchanged', ids: '025', kind: 'retry', candidate, fault: 'retryable', expected: candidate === 'R' ? 200 : 400 },
    { name: 'retry-' + candidate + '-fatal', ids: '025', kind: 'retry', candidate, fault: 'fatal', expected: 500 },
    { name: 'retry-' + candidate + '-reissue', ids: '025', kind: 'retry', candidate, fault: 'retryable', change: 'reissue', expected: candidate === 'R' ? 404 : 400 },
    { name: 'retry-' + candidate + '-locked', ids: '025', kind: 'retry', candidate, fault: 'retryable', change: 'locked', expected: 429 },
    { name: 'retry-' + candidate + '-expiry', ids: '025/026f', kind: 'retry', candidate, fault: 'retryable', change: 'expiry', expected: 404 },
    { name: 'retry-' + candidate + '-expiry-deleted', ids: '025/026f(partial)', kind: 'retry', candidate, fault: 'retryable', change: 'expiry-deleted', expected: 404 },
    { name: 'expiry-' + candidate + '-before', ids: '026g(partial)', kind: 'retry', candidate, change: 'before-expiry', expected: candidate === 'R' ? 200 : 400 },
  ]),
  { name: 'retry-R-consumed', ids: '025', kind: 'retry', candidate: 'R', fault: 'retryable', change: 'consumed', expected: 404 },
  ...['R', 'X', 'TOTP'].flatMap(candidate => [
    { name: 'expiry-' + candidate + '-equal', ids: '026d', kind: 'retry', candidate, change: 'expiry', expected: 404 },
    { name: 'expiry-' + candidate + '-deleted', ids: '026e(partial)', kind: 'retry', candidate, change: 'expiry-deleted', expected: 404 },
  ]),
  { name: 'admission-before-read', ids: '008', kind: 'admission-before' },
  { name: 'sqlite-contention-valid', ids: '016', kind: 'contention', mixed: false },
  { name: 'sqlite-contention-mixed', ids: '016', kind: 'contention', mixed: true },
  { name: 'sqlite-crash-success', ids: '016', kind: 'crash', candidate: 'R' },
  { name: 'sqlite-crash-failure', ids: '016', kind: 'crash', candidate: 'X' },
  { name: 'sqlite-restart-committed', ids: '006/016', kind: 'restart-committed' },
];
const args = process.argv.slice(2);
// Dispatch explicit owned scopes before the legacy tmpdir, datasource, Prisma
// Client, or server startup. Selectors reject mixed scopes and bad arguments.
if (args.includes('--foundation') || args.includes('--admission')) {
  const { selectFoundationScenarios, selectAdmissionScenarios } = await import('./mfa-i2-http-foundation.mjs');
  const admission = args.includes('--admission');
  const select = admission ? selectAdmissionScenarios : selectFoundationScenarios;
  const selection = select(scenarios.map(s => ({scenario:s.name,ids:s.ids})), args);
  if (args.includes('--list')) {
    console.log(JSON.stringify(selection,null,2));
    process.exit(0);
  }
  // The direct node:test entry registers exactly the selected real cases.
  // Its preflight requires the original checkout's exact HEAD and Backups.
  const allowed = new Set(['path','pathext','systemroot','windir','comspec','home','userprofile','appdata',
    'localappdata','programdata','programfiles','programfiles(x86)','programw6432','systemdrive','corepack_home',
    'pnpm_home','lang','lc_all','http_proxy','https_proxy','no_proxy','all_proxy','ssl_cert_file','ssl_cert_dir',
    'node_extra_ca_certs','temp','tmp','tmpdir','mfa_i2_proof_root','mfa_i2_proof_commit']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>allowed.has(k.toLowerCase())));
  const entry = admission ? 'mfa-i2-admission-legacy-http.selftest.mjs' : 'mfa-i2-http-foundation.selftest.mjs';
  const run = spawnSync(process.execPath,[join(root,'tests',entry),...args],
    {cwd:resolve(root,'../..'),env,stdio:'inherit',windowsHide:true,timeout:30*60*1000});
  if (run.error || run.status === null) throw new Error('Owned verification child failed');
  process.exit(run.status);
}

const repeatArg = args.find(arg => arg.startsWith('--repeat='));
const repeat = repeatArg ? Number(repeatArg.slice('--repeat='.length)) : 1;
const withoutWitness = args.includes('--without-witness');
const migration = args.find(arg => arg.startsWith('--migration='))?.slice('--migration='.length);
assert.ok(migration === undefined || ['fresh','upgrade'].includes(migration), 'Invalid migration mode');
const scenarioArg = args.find(arg => arg.startsWith('--scenario='))?.slice('--scenario='.length);
assert.ok(args.every(arg => arg === '--list' || arg === '--without-witness' ||
  arg.startsWith('--repeat=') || arg.startsWith('--scenario=') || arg.startsWith('--migration=')), 'Unknown argument');
assert.ok(Number.isSafeInteger(repeat) && repeat >= 1 && repeat <= 100, 'Repeat must be 1..100');
assert.ok(!scenarioArg || scenarios.some(s => s.name === scenarioArg), 'Unknown scenario');
const uninstrumented = ['mixed-simultaneous', 'safety-normal', 'safety-mode-absent'];
assert.ok(!withoutWitness || !scenarioArg || uninstrumented.includes(scenarioArg),
  'Uninstrumented scope is MFA-RACE-013 and normal-startup safety');
if (args.includes('--list')) {
  console.log(JSON.stringify(scenarios.map(s => ({ scenario: s.name, ids: s.ids })), null, 2));
  process.exit(0);
}
const selected = scenarios.filter(s => (!withoutWitness || uninstrumented.includes(s.name)) &&
  (!scenarioArg || s.name === scenarioArg));

const hash = value => createHash('sha256').update(value).digest('hex');
const secret = randomBytes(32).toString('hex');
const initialLogin = new Date('2026-01-01T00:00:00.000Z');
const directory = await mkdtemp(join(tmpdir(), 'hakomokuroku-mfa-snapshot-'));
const barriers = join(directory, 'barriers');
const databaseUrl = 'file:' + join(directory, 'isolated.db').replaceAll('\\', '/');
const env = {
  ...process.env, DATABASE_URL: databaseUrl, NODE_ENV: 'production',
  MFA_RACE_TEST_MODE: '1', MFA_RACE_TEST_SECRET: secret, MFA_RACE_TEST_DIR: barriers,
  TOTP_SECRET_KEY: randomBytes(32).toString('base64'),
};
const abort = new AbortController();
const servers = [];
let db;
let stage = 'setup';

/** Obtain loopback port, and await socket closure before starting the server. */
async function freePort() {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? fail(error) : ok(port));
    });
  });
}

/** Start one independent real Next.js process. Never print server output/secrets. */
async function startServer(port, serverEnv = env) {
  const child = spawn(process.execPath, [
    resolve(root, 'node_modules/next/dist/bin/next'), 'start',
    '-p', String(port), '-H', '127.0.0.1',
  ], { cwd: root, env: serverEnv, stdio: 'ignore', windowsHide: true });
  const entry = { child, closed: false };
  entry.finished = new Promise(done => {
    child.once('error', () => { entry.closed = true; done(); });
    child.once('close', () => { entry.closed = true; done(); });
  });
  servers.push(entry);
  const endpoint = `http://127.0.0.1:${port}/api/auth/login/totp`;
  entry.endpoint = endpoint;
  const deadline = performance.now() + 45000;
  while (!entry.closed && performance.now() < deadline) {
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(1500) });
      if (response.status === 405) return endpoint;
    } catch { /* startup only */ }
    await delay(100);
  }
  assert.fail('Server startup/port failed');
}

/** Every request uses a separate ID; pending fetch errors are captured, not leaked. */
function submit(endpoint, challengeId, code, group, requestId, testControl = false) {
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(requestId ? {
        'x-mfa-race-test-secret': secret,
        'x-mfa-race-test-group': group,
        'x-mfa-race-test-request-id': requestId,
        ...(testControl ? {'x-mfa-race-test-control': '1'} : {}),
      } : {}),
    },
    body: JSON.stringify({ challengeId, ...(typeof code === 'string' ? {recoveryCode: code} : code) }),
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
  }).then(async response => ({
    status: response.status, body: await response.json(),
    cookie: response.headers.get('set-cookie'), cookies: response.headers.getSetCookie(),
  })).catch(() => ({ status: -1 }));
}

/** HTTP contract; do not print response body or cookie on failure. */
function checkResponse(result, status) {
  checkLoginResponse(result, status);
}

/** Read persisted state using the runner's separate Prisma connection. */
async function snapshot(id) {
  const [user, attempt, challenges, sessions] = await db.$transaction([
    db.user.findUnique({ where: { id } }),
    db.mfaLoginAttempt.findUnique({ where: { userId: id } }),
    db.loginChallenge.findMany({ where: { userId: id }, orderBy: { id: 'asc' } }),
    db.authSession.findMany({ where: { userId: id }, orderBy: { id: 'asc' } }),
  ]);
  return { user, attempt, challenges, sessions };
}

/** Assert exact retained code membership, identity and generation, without printing secrets. */
function checkState(state, spec) {
  assert.equal(state.user.recoveryCodeGeneration, 7n, 'Generation changed on login');
  assert.ok(Array.isArray(state.user.recoveryCodes) &&
    state.user.recoveryCodes.length === spec.codes.length &&
    spec.codes.every(value => state.user.recoveryCodes.includes(value)), 'Recovery set mismatch');
  assert.equal(state.attempt.failCount, spec.count, 'Counter mismatch');
  assert.equal(state.attempt.lockedUntil, null, 'Unexpected lock');
  assert.equal(state.user.totpFailCount, 2, 'Enrollment counter changed');
  assert.deepEqual(state.challenges.filter(c => c.used).map(c => c.id), spec.used ? [spec.used] : []);
  assert.equal(state.sessions.length, spec.used ? 1 : 0, 'Session count mismatch');
  if (spec.used) {
    assert.equal(state.sessions[0].revokedAt, null);
    assert.ok(state.sessions[0].deviceId, 'Missing device link');
    assert.ok(state.user.lastLoginAt > initialLogin, 'Login timestamp unchanged');
  } else {
    assert.equal(state.user.lastLoginAt.getTime(), initialLogin.getTime());
  }
}

/** Read committed witness rows in database order; no credentials in SELECT. */
async function witness(id) {
  const rows = await db.$queryRawUnsafe(
    'SELECT seq, operation, entityId, oldCount, newCount, oldLock, newLock FROM "_MfaRaceWitness" WHERE userId = ? ORDER BY seq', id);
  return rows.map(row => ({ ...row,
    oldCount: row.oldCount === null ? null : Number(row.oldCount),
    newCount: row.newCount === null ? null : Number(row.newCount),
  }));
}

/** Execute a single scenario on a new synthetic fixture with independent control files. */
async function runScenario(s, iteration, endpoints) {
  const group = s.name + '-' + iteration;
  const control = join(barriers, group);
  await mkdir(control);
  const id = 'fixture-' + group;
  const recovery = 'R-' + randomBytes(16).toString('hex');
  const remaining = 'R2-' + randomBytes(16).toString('hex');
  const invalid = 'X-' + randomBytes(16).toString('hex');
  const hashes = [hash(recovery), hash(remaining)];
  const challengeIds = [id + '-c1', id + (s.sameChallenge ? '-c1' : '-c2')];
  const initialCount = s.initialCount ?? 0;
  await db.user.create({ data: {
    id, userId: id, passwordHash: 'isolated', totpEnabled: true,
    totpSecretEnc: 'synthetic-unused', recoveryCodes: hashes,
    recoveryCodeGeneration: 7n, lastLoginAt: initialLogin, totpFailCount: 2,
  }});
  await db.mfaLoginAttempt.create({ data: { userId: id, failCount: initialCount } });
  for (const challengeId of new Set(challengeIds)) {
    await db.loginChallenge.create({ data: { id: challengeId, userId: id,
      expiresAt: new Date(Date.now() + 300000) } });
  }
  // Separate user fixture: no cross-user side effects, including counter reset.
  const controlUser = id + '-control';
  await db.user.create({ data: {
    id: controlUser, userId: controlUser, passwordHash: 'isolated', totpEnabled: true,
    totpSecretEnc: 'synthetic-unused', recoveryCodes: [hash('control-' + controlUser)],
    recoveryCodeGeneration: 9n, lastLoginAt: initialLogin,
  }});
  await db.mfaLoginAttempt.create({ data: { userId: controlUser, failCount: 3 } });
  await db.loginChallenge.create({ data: { id: controlUser + '-c1', userId: controlUser,
    expiresAt: new Date(Date.now() + 300000) } });
  // Fixture setup triggers are not request trace evidence.
  if (!withoutWitness) {
    for (const userId of [id, controlUser])
      await db.$executeRawUnsafe('DELETE FROM "_MfaRaceWitness" WHERE userId = ?', userId);
  }
  const controlBefore = await snapshot(controlUser);
  const before = await snapshot(id);
  checkState(before, { codes: hashes, count: initialCount });
  const requestIds = ['req-a', 'req-b'];
  const codes = [recovery, s.mixed ? invalid : s.useRemainingCode ? remaining : recovery];
  const results = [];
  let firstSuccessState;
  if (s.order === 'late') {
    // First commit is independently verified before the second request starts.
    results[0] = await submit(endpoints[0], challengeIds[0], codes[0], group);
    checkResponse(results[0], 200);
    firstSuccessState = await snapshot(id);
    checkState(firstSuccessState, { codes: [hashes[1]], count: 0, used: challengeIds[0] });
    results[1] = await submit(endpoints[1], challengeIds[1], codes[1], group);
  } else {
    const pending = endpoints.map((endpoint, i) =>
      submit(endpoint, challengeIds[i], codes[i], group, requestIds[i]));
    await waitReady(control, requestIds);
    const admitted = await snapshot(id);
    checkState(admitted, { codes: hashes, count: initialCount });
    if (!withoutWitness) assert.equal((await witness(id)).length, 0, 'Writes occurred before release');
    if (s.order === 'simultaneous') {
      await Promise.all(requestIds.map(requestId => release(control, requestId)));
      results.push(...await Promise.all(pending));
    } else {
      const first = s.order === 'a-first' ? 0 : 1;
      await release(control, requestIds[first]);
      results[first] = await pending[first];
      const firstWrong = s.mixed && first === 1;
      checkResponse(results[first], firstWrong ? 400 : 200);
      const intermediate = await snapshot(id);
      checkState(intermediate, firstWrong
        ? { codes: hashes, count: 1 }
        : { codes: [hashes[1]], count: 0, used: challengeIds[first] });
      if (!firstWrong) firstSuccessState = intermediate;
      await release(control, requestIds[1 - first]);
      results[1 - first] = await pending[1 - first];
    }
  }
  const winners = results.map((r, index) => r.status === 200 ? index : -1).filter(i => i !== -1);
  assert.equal(winners.length, 1, 'Expected exactly one success');
  const winner = winners[0];
  const expectedFailures = s.mixed || s.order === 'late' ? 1 : 0;
  if (expectedFailures) assert.equal(winner, 0, 'Wrong input succeeded');
  checkResponse(results[winner], 200);
  checkResponse(results[1 - winner], expectedFailures ? 400 : 404);
  const final = await snapshot(id);
  const fixedCount = s.order === 'late' || (s.mixed && s.order === 'a-first') ? 1 :
    s.mixed && s.order === 'simultaneous' ? null : 0;
  if (fixedCount === null) assert.ok([0, 1].includes(final.attempt.failCount), 'Unexpected final counter');
  const count = fixedCount ?? final.attempt.failCount;
  checkState(final, { codes: [hashes[1]], count, used: challengeIds[winner] });
  if (firstSuccessState) {
    // A subsequent rejection must not touch the success result. Eligible failure
    // may change only the dedicated attempt row; benign duplicate changes nothing.
    assert.deepEqual(final.user, firstSuccessState.user, 'User changed after success');
    assert.deepEqual(final.challenges, firstSuccessState.challenges, 'Challenge changed after success');
    assert.deepEqual(final.sessions, firstSuccessState.sessions, 'Session changed after success');
    if (!expectedFailures) assert.deepEqual(final.attempt, firstSuccessState.attempt, 'Benign loser changed attempt row');
  }
  assert.deepEqual(await snapshot(controlUser), controlBefore, 'Unrelated user state changed');
  let order = 'not-proved-without-witness';
  if (!withoutWitness) {
    assert.equal((await witness(controlUser)).length, 0, 'Unrelated user had committed writes');
    order = checkUnlockedTrace(await witness(id), {
      initialCount, failures: expectedFailures, finalCount: count,
      challengeId: challengeIds[winner], sessionId: final.sessions[0].id,
    });
    if (s.mixed && s.order === 'b-first') assert.equal(order, 'failure-first');
    if (s.order === 'late' || (s.mixed && s.order === 'a-first')) assert.equal(order, 'success-first');
  }
  console.log(JSON.stringify({ scenario: s.name, ids: s.ids, iteration, pass: true,
    witness: !withoutWitness, statuses: results.map(r => r.status), count, order }));
}

/** Build independent fixtures for guard/lock HTTP tests (no real accounts). */
async function boundaryFixture(s, iteration, size) {
  const group = s.name + '-' + iteration;
  const control = join(barriers, group);
  await mkdir(control);
  const id = 'fixture-' + group;
  const other = id + '-control';
  const recovery = 'R-' + randomBytes(16).toString('hex');
  const invalid = 'X-' + randomBytes(16).toString('hex');
  const hashes = [hash(recovery), hash('R2-' + randomBytes(16).toString('hex'))];
  const challenges = Array.from({ length: size }, (_, i) => id + '-c' + i);
  for (const userId of [id, other]) {
    await db.user.create({ data: {
      id: userId, userId, passwordHash: 'isolated', totpEnabled: true,
      totpSecretEnc: 'synthetic-unused', recoveryCodes: hashes, recoveryCodeGeneration: 7n,
      lastLoginAt: initialLogin, totpFailCount: 2,
    }});
    await db.mfaLoginAttempt.create({ data: { userId, failCount: userId === id ? 0 : 3 } });
    if (!withoutWitness)
      await db.$executeRawUnsafe('DELETE FROM "_MfaRaceWitness" WHERE userId = ?', userId);
  }
  for (const challengeId of challenges)
    await db.loginChallenge.create({ data: { id: challengeId, userId: id,
      expiresAt: new Date(Date.now() + 300000) } });
  return { group, control, id, other, recovery, invalid, hashes, challenges,
    before: await snapshot(id), otherBefore: await snapshot(other) };
}

/** Apply only the selected synthetic external state transition, atomically. */
async function applyGuard(f, change) {
  await db.$transaction(async tx => {
    if (change.challenge === 'delete')
      await tx.loginChallenge.deleteMany({ where: { userId: f.id } });
    if (change.challenge === 'expired')
      await tx.loginChallenge.updateMany({ where: { userId: f.id },
        data: { expiresAt: new Date(Date.now() - 60000) } });
    const userChanges = {
      inactive: { isActive: false }, disabled: { totpEnabled: false },
      'no-secret': { totpSecretEnc: null }, 'changed-secret': { totpSecretEnc: change.secretEnc ?? 'synthetic-changed' },
    };
    if (change.user === 'delete') await tx.user.delete({ where: { id: f.id } });
    else {
      const data = { ...userChanges[change.user] };
      if (change.oldLock) data.lockUntil = new Date(Date.now() + 600000);
      if (change.consumed) {
        data.recoveryCodes = [f.hashes[1]];
        await tx.loginChallenge.updateMany({ where: { userId: f.id }, data: { used: true } });
      }
      if (Object.keys(data).length) await tx.user.update({ where: { id: f.id }, data });
    }
    if (change.mfaLock) await tx.mfaLoginAttempt.update({ where: { userId: f.id },
      data: { failCount: 5, lockedUntil: new Date(Date.now() + 600000) } });
  });
}

/** Compare the external transition baseline, not the pre-transition state. */
async function runGuard(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, s.totp ? 1 : 2);
  const ids = s.totp ? ['req-a'] : ['req-a', 'req-b'];
  const change = {...s.change};
  let codes = [f.recovery, f.invalid];
  if (s.totp) {
    const { authenticator } = require('otplib');
    const plain = authenticator.generateSecret();
    await db.user.update({where: {id: f.id}, data: {
      totpSecretEnc: sealTotpSecret(plain, env.TOTP_SECRET_KEY),
    }});
    f.before = await snapshot(f.id);
    codes = [{code: authenticator.generate(plain)}];
    if (change.user === 'changed-secret')
      change.secretEnc = sealTotpSecret(authenticator.generateSecret(), env.TOTP_SECRET_KEY);
  }
  const start = i => submit(endpoints[i], f.challenges[i], codes[i], f.group,
    s.pre ? undefined : ids[i]);
  let pending;
  if (!s.pre) {
    pending = ids.map((_, i) => start(i));
    await waitReady(f.control, ids);
    assert.deepEqual(await snapshot(f.id), f.before, 'Writes before release');
    assert.equal((await witness(f.id)).length, 0);
  }
  await applyGuard(f, change);
  const baseline = await snapshot(f.id);
  // A no-FK Challenge permits the orphaned-User case. Refuse a fixture that
  // would instead test only the higher-priority absent Challenge.
  if (s.change.user === 'delete') {
    assert.equal(baseline.user, null);
    assert.equal(baseline.challenges.length, ids.length);
  }
  const trace = await witness(f.id);
  for (let i = 0; i < ids.length; i++) {
    if (!s.pre) await release(f.control, ids[i]);
    const result = await (s.pre ? start(i) : pending[i]);
    checkResponse(result, s.status);
    assert.deepEqual(await snapshot(f.id), baseline, 'Guard rejection modified state');
    assert.deepEqual(await witness(f.id), trace, 'Guard rejection produced writes');
  }
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({ scenario: s.name, ids: s.ids, iteration, pass: true,
    statuses: ids.map(() => s.status), witness: true }));
}

/** Check the six admitted requests in explicit commit order, including every
 * independent state read. Only the fifth committed failure may create a lock.
 */
async function runLock(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 7);
  const inputs = Array.from(s.order);
  const ids = inputs.map((_, i) => 'req-' + i);
  const start = i => submit(endpoints[i % 2],
    f.challenges[s.sequential ? 0 : i], inputs[i] === 'R' ? f.recovery : f.invalid,
    f.group, s.sequential ? undefined : ids[i]);
  const pending = s.sequential ? null : inputs.map((_, i) => start(i));
  if (!s.sequential) await waitReady(f.control, ids);
  assert.deepEqual(await snapshot(f.id), f.before, 'Writes before release');
  assert.equal((await witness(f.id)).length, 0);
  let count = 0;
  let locked = false;
  let success = false;
  let previous = f.before;
  let traceLength = 0;
  const statuses = [];
  for (let i = 0; i < inputs.length; i++) {
    const startedAt = Date.now();
    if (!s.sequential) await release(f.control, ids[i]);
    const result = await (s.sequential ? start(i) : pending[i]);
    const finishedAt = Date.now();
    const current = await snapshot(f.id);
    const trace = await witness(f.id);
    const delta = trace.slice(traceLength);
    traceLength = trace.length;
    if (locked) {
      checkResponse(result, 429);
      assert.deepEqual(current, previous, 'Existing lock changed state');
      assert.equal(delta.length, 0);
    } else if (inputs[i] === 'R') {
      checkResponse(result, 200);
      checkState(current, { codes: [f.hashes[1]], count: 0, used: f.challenges[i] });
      const claims = delta.filter(r => r.operation === 'challenge_claim');
      const sessions = delta.filter(r => r.operation === 'session_insert');
      const resets = delta.filter(r => r.operation === 'counter_update');
      assert.deepEqual(claims.map(r => r.entityId), [f.challenges[i]]);
      assert.deepEqual(sessions.map(r => r.entityId), [current.sessions[0].id]);
      assert.ok(resets.length <= 1 && delta.length === 2 + resets.length);
      if (count > 0) assert.equal(resets.length, 1);
      for (const row of resets) {
        assert.equal(row.oldCount, count);
        assert.equal(row.newCount, 0);
        assert.equal(row.oldLock, null);
        assert.equal(row.newLock, null);
      }
      count = 0;
      success = true;
    } else {
      const priorCount = count++;
      locked = count === 5;
      checkResponse(result, locked ? 429 : 400);
      assert.deepEqual(current.user, previous.user, 'Failure modified User');
      assert.deepEqual(current.challenges, previous.challenges, 'Failure modified Challenge');
      assert.deepEqual(current.sessions, previous.sessions, 'Failure modified Session');
      assert.equal(current.attempt.failCount, count);
      assert.equal(delta.length, 1);
      const row = delta[0];
      assert.equal(row.operation, 'counter_update');
      assert.equal(row.oldCount, priorCount);
      assert.equal(row.newCount, count);
      assert.equal(row.oldLock, null);
      if (locked) {
        const expiry = current.attempt.lockedUntil?.getTime();
        assert.ok(expiry >= startedAt + 900000 && expiry <= finishedAt + 900000,
          'Lock is not 15 minutes from the controlled commit interval');
        assert.ok(row.newLock !== null, 'Lock missing in witness');
      } else {
        assert.equal(current.attempt.lockedUntil, null);
        assert.equal(row.newLock, null);
      }
    }
    previous = current;
    statuses.push(result.status);
  }
  assert.equal(previous.sessions.length, success ? 1 : 0);
  if (locked) {
    // A newly submitted request cannot extend an existing lock.
    for (const code of [f.recovery, f.invalid]) {
      checkResponse(await submit(endpoints[0], f.challenges[6], code, f.group), 429);
      assert.deepEqual(await snapshot(f.id), previous);
      assert.equal((await witness(f.id)).length, traceLength);
    }
  }
  if (s.sequential) {
    // Simulate an already elapsed lock with a separate committed fixture write.
    // Not proof of the exact lock-expiry equality or password-login behavior.
    await db.mfaLoginAttempt.update({ where: { userId: f.id },
      data: { lockedUntil: new Date(Date.now() - 60000) } });
    const expired = await snapshot(f.id);
    const beforeRollover = (await witness(f.id)).length;
    checkResponse(await submit(endpoints[1], f.challenges[6], f.invalid, f.group), 400);
    const after = await snapshot(f.id);
    assert.deepEqual(after.user, expired.user);
    assert.deepEqual(after.challenges, expired.challenges);
    assert.deepEqual(after.sessions, expired.sessions);
    assert.equal(after.attempt.failCount, 1);
    assert.equal(after.attempt.lockedUntil, null);
    const writes = (await witness(f.id)).slice(beforeRollover);
    assert.ok(writes.length > 0);
    assert.ok(writes.every(r => r.operation === 'counter_update'));
    assert.equal(writes.at(-1).newCount, 1);
    assert.equal(writes.at(-1).newLock, null);
    statuses.push(400);
    count = 1;
    locked = false;
  }
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({ scenario: s.name, ids: s.ids, iteration, pass: true,
    statuses, count, locked, witness: true }));
}

/** Invoke the real authenticated reissue route. The test-only fixture changes
 * generated values only; normal Session and TOTP validation must still run.
 * No test credentials, response bodies or fixture values are logged.
 */
async function submitReissue(endpoint, token, code, group, requestId) {
  const url = new URL('/api/auth/totp/recovery/reissue', endpoint);
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: 'hk_session=' + token,
      'x-mfa-race-test-secret': secret,
      'x-mfa-race-test-group': group,
      'x-mfa-race-test-request-id': requestId,
      'x-mfa-race-test-reissue-fixture': '1',
    },
    body: JSON.stringify({ code }),
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
  }).then(async response => ({
    status: response.status, body: await response.json(),
    cookie: response.headers.get('set-cookie'),
  })).catch(() => ({ status: -1 }));
}

/** Hold an old login admission while a separate authenticated request reissues
 * an entire set. Compare the post-reissue snapshot before resuming the login.
 */
async function runGeneration(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 1);
  const expectation = makeReissueFixture(s.mode);
  const { authenticator } = require('otplib');
  const totpSecret = authenticator.generateSecret();
  const token = randomBytes(32).toString('base64url');
  await db.$transaction(async tx => {
    await tx.user.update({ where: { id: f.id }, data: {
      totpSecretEnc: sealTotpSecret(totpSecret, env.TOTP_SECRET_KEY),
      recoveryCodes: expectation.original.map(hash),
    }});
    await tx.authSession.create({ data: {
      userId: f.id, tokenHash: hash(token), expiresAt: new Date(Date.now() + 300000),
    }});
  });
  // Ignore setup-only witness rows, never rows from real HTTP attempts.
  await db.$executeRawUnsafe('DELETE FROM "_MfaRaceWitness" WHERE userId = ?', f.id);
  const before = await snapshot(f.id);
  assert.equal(before.user.recoveryCodeGeneration, 7n);
  assert.equal(before.attempt.failCount, 0);
  assert.equal(before.attempt.lockedUntil, null);
  assert.equal(before.sessions.length, 1);
  assert.deepEqual(before.user.recoveryCodes, expectation.original.map(hash));

  const loginId = 'req-login';
  const reissueId = 'req-reissue';
  const pending = submit(endpoints[0], f.challenges[0], expectation.input, f.group, loginId);
  await waitReady(f.control, [loginId]);
  assert.deepEqual(await snapshot(f.id), before, 'Login changed state before release');
  assert.equal((await witness(f.id)).length, 0);

  // Future route-side fixture gate: consume this runner-owned synthetic list
  // only after ordinary authentication and successful TOTP validation.
  await writeFile(join(f.control, reissueId + '.reissue.json'),
    JSON.stringify(expectation.replacement), { flag: 'wx', mode: 0o600 });
  const issued = await submitReissue(endpoints[1], token,
    authenticator.generate(totpSecret), f.group, reissueId);
  checkReissueResult(issued, expectation.replacement);
  const replaced = await snapshot(f.id);
  assert.deepEqual(replaced.user, { ...before.user,
    recoveryCodes: expectation.replacement.map(hash), recoveryCodeGeneration: 8n,
    updatedAt: replaced.user.updatedAt,
  }, 'Reissue must change only code set and generation');
  assert.deepEqual(replaced.attempt, before.attempt);
  assert.deepEqual(replaced.sessions, before.sessions);
  assert.deepEqual(replaced.challenges, before.challenges);
  assert.equal((await witness(f.id)).length, 0, 'Reissue modified login-owned state');

  await release(f.control, loginId);
  checkResponse(await pending, expectation.status);
  const final = await snapshot(f.id);
  assert.deepEqual(final.user, replaced.user, 'Old login changed reissued codes or user');
  assert.deepEqual(final.challenges, replaced.challenges);
  assert.deepEqual(final.sessions, replaced.sessions);
  const trace = await witness(f.id);
  if (expectation.status === 404) {
    assert.deepEqual(final.attempt, replaced.attempt);
    assert.equal(trace.length, 0, 'Stale successful candidate must not be counted');
  } else {
    assert.deepEqual(final.attempt, { ...replaced.attempt,
      failCount: 1, updatedAt: final.attempt.updatedAt,
    });
    assert.equal(trace.length, 1);
    assert.equal(trace[0].operation, 'counter_update');
    assert.equal(trace[0].entityId, f.id);
    assert.equal(trace[0].oldCount, 0);
    assert.equal(trace[0].newCount, 1);
    assert.equal(trace[0].oldLock, null);
    assert.equal(trace[0].newLock, null);
  }
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    statuses: [200, expectation.status], generation: '8', count: final.attempt.failCount,
    witness: true}));
}

/** Call an actual route with ordinary JSON and optional authenticated session.
 * Empty responses (204/500) remain null; credential payloads are never logged.
 */
async function callApi(endpoint, path, method = 'POST', body, token) {
  return fetch(new URL(path, endpoint), {
    method,
    headers: { ...(body === undefined ? {} : {'content-type': 'application/json'}),
      ...(token ? {cookie: 'hk_session=' + token} : {}) },
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
  }).then(async response => {
    const raw = await response.text();
    return {status: response.status, body: raw ? JSON.parse(raw) : null,
      cookie: response.headers.get('set-cookie'), cookies: response.headers.getSetCookie()};
  }).catch(() => ({status: -1}));
}

/** Seed only a synthetic authenticated session, never bypass route auth. */
async function seedManagementSession(id) {
  const token = randomBytes(32).toString('base64url');
  await db.authSession.create({data: {userId: id, tokenHash: hash(token),
    expiresAt: new Date(Date.now() + 300000)}});
  return token;
}

/** Assert that login changes only the expected code membership/generation,
 * claims the specified challenge and adds exactly one live linked session.
 */
async function checkGenerationLogin(endpoint, id, challengeId, input, expectedCodes, generation) {
  const before = await snapshot(id);
  const result = await callApi(endpoint, '/api/auth/login/totp', 'POST', {challengeId, ...input});
  checkResponse(result, 200);
  const after = await snapshot(id);
  checkGeneration(after.user, generation);
  assert.deepEqual(after.user.recoveryCodes, expectedCodes);
  assert.equal(after.user.totpSecretEnc, before.user.totpSecretEnc);
  assert.equal(after.user.totpEnabled, true);
  assert.equal(after.user.totpFailCount, before.user.totpFailCount);
  assert.ok(after.user.lastLoginAt instanceof Date);
  assert.deepEqual(after.challenges, before.challenges.map(row =>
    row.id === challengeId ? {...row, used: true} : row));
  const newSessions = after.sessions.filter(row => !before.sessions.some(old => old.id === row.id));
  assert.equal(newSessions.length, 1);
  assert.equal(newSessions[0].revokedAt, null);
  assert.ok(newSessions[0].deviceId);
  assert.deepEqual(after.sessions.filter(row => row.id !== newSessions[0].id), before.sessions);
  assert.equal(after.attempt?.failCount ?? 0, 0);
  assert.equal(after.attempt?.lockedUntil ?? null, null);
  return after;
}

/** Confirm management success against the documented state transition. */
function checkManagementCommit(operation, result, before, after, generation) {
  checkGeneration(after.user, generation);
  // No management operation below is a login or creates a new session.
  assert.deepEqual(after.sessions, before.sessions);
  assert.deepEqual(after.challenges, before.challenges);
  assert.equal(after.user.lastLoginAt?.getTime() ?? null, before.user.lastLoginAt?.getTime() ?? null);
  if (operation === 'disable') {
    assert.equal(result.status, 204);
    assert.equal(result.body, null);
    assert.equal(result.cookie, null);
    assert.equal(after.user.totpEnabled, false);
    assert.equal(after.user.totpSecretEnc, null);
    assert.equal(after.user.recoveryCodes, null);
    assert.equal(after.user.totpFailCount, 0);
    return [];
  }
  const codes = checkIssuedCodes(result);
  assert.deepEqual(after.user.recoveryCodes, codes.map(hash));
  assert.equal(after.user.totpEnabled, true);
  if (operation === 'verify') {
    assert.equal(after.user.totpSecretEnc, before.user.totpPendingSecretEnc);
    assert.equal(after.user.totpPendingSecretEnc, null);
    assert.equal(after.user.totpFailCount, 0);
  } else {
    assert.equal(after.user.totpSecretEnc, before.user.totpSecretEnc);
    assert.equal(after.user.totpPendingSecretEnc, before.user.totpPendingSecretEnc);
  }
  return codes;
}

/** Exercise individual generation-changing operations at normal and int64
 * boundary values. Initial state is synthetic; operation goes through HTTP.
 */
async function runGenerationLimit(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 1);
  const {authenticator} = require('otplib');
  const totpSecret = authenticator.generateSecret();
  const sealed = sealTotpSecret(totpSecret, env.TOTP_SECRET_KEY);
  const initial = s.initial === 'normal' ? 7n : s.initial === 'near' ? MAX_GENERATION - 1n : MAX_GENERATION;
  const verifying = s.operation === 'verify';
  const original = ['RABC-2345', 'SABC-2345'];
  await db.user.update({where: {id: f.id}, data: {
    recoveryCodeGeneration: initial, totpEnabled: !verifying,
    totpSecretEnc: verifying ? null : sealed, totpPendingSecretEnc: verifying ? sealed : null,
    recoveryCodes: verifying ? require('@prisma/client').Prisma.DbNull : original.map(hash),
  }});
  const token = await seedManagementSession(f.id);
  await db.$executeRawUnsafe('DELETE FROM "_MfaRaceWitness" WHERE userId = ?', f.id);
  const before = await snapshot(f.id);
  checkGeneration(before.user, initial);
  if (s.operation === 'consume') {
    await checkGenerationLogin(endpoints[0], f.id, f.challenges[0],
      {recoveryCode: original[0]}, [hash(original[1])], initial);
  } else {
    const path = '/api/auth/totp/' + (s.operation === 'reissue' ? 'recovery/reissue' : s.operation);
    const input = s.factor === 'recovery' ? {recoveryCode: original[0]} :
      {code: authenticator.generate(totpSecret)};
    const result = await callApi(endpoints[0], path, 'POST', input, token);
    const after = await snapshot(f.id);
    if (initial === MAX_GENERATION) {
      checkOverflowResponse(result, s.operation === 'disable');
      assert.deepEqual(after, before, 'Overflow must leave complete state unchanged');
      assert.equal((await witness(f.id)).length, 0);
    } else {
      checkManagementCommit(s.operation, result, before, after, initial + 1n);
    }
  }
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    generation: (await snapshot(f.id)).user.recoveryCodeGeneration.toString(), witness: true}));
}

/** Register through the real route, then follow the full generation lifecycle. */
async function runGenerationLifecycle(s, iteration, endpoints) {
  const group = s.name + '-' + iteration;
  const other = await boundaryFixture(s, iteration, 0);
  const username = 'registered-' + group;
  const registered = await callApi(endpoints[0], '/api/auth/register', 'POST',
    {userId: username, password: randomBytes(24).toString('hex')});
  assert.equal(registered.status, 200);
  assert.deepEqual(registered.body, {ok: true});
  const registeredUser = await db.user.findUniqueOrThrow({where: {userId: username}});
  const id = registeredUser.id;
  checkGeneration(registeredUser, 0n);
  const token = await seedManagementSession(id);
  const {authenticator} = require('otplib');
  const management = (path, body, method = 'POST') =>
    callApi(endpoints[0], '/api/' + path, method, body, token);
  const setup = await management('auth/totp/setup');
  assert.equal(setup.status, 200);
  assert.ok(setup.body?.ok && typeof setup.body.otpauthUrl === 'string');
  const totpSecret = new URL(setup.body.otpauthUrl).searchParams.get('secret');
  assert.ok(totpSecret);
  let before = await snapshot(id);
  checkGeneration(before.user, 0n);
  assert.ok(before.user.totpPendingSecretEnc);
  assert.equal(before.user.totpEnabled, false);
  assert.equal(before.user.totpSecretEnc, null);
  assert.equal(before.user.recoveryCodes, null);
  // Failure must not advance generation (invalid request is deterministic).
  const rejected = await management('auth/totp/verify', {code: 'invalid'});
  assert.equal(rejected.status, 400);
  assert.deepEqual(await snapshot(id), before);
  const verified = await management('auth/totp/verify', {code: authenticator.generate(totpSecret)});
  let after = await snapshot(id);
  checkManagementCommit('verify', verified, before, after, 1n);
  before = after;
  const reissued = await management('auth/totp/recovery/reissue', {code: authenticator.generate(totpSecret)});
  after = await snapshot(id);
  const codes = checkManagementCommit('reissue', reissued, before, after, 2n);
  const rejectedReissue = await management('auth/totp/recovery/reissue', {code: 'invalid'});
  assert.equal(rejectedReissue.status, 400);
  assert.deepEqual(await snapshot(id), after);
  const setting = await management('settings/user', {displayName: 'Synthetic fixture'}, 'PUT');
  assert.equal(setting.status, 200);
  const named = await snapshot(id);
  checkGeneration(named.user, 2n);
  assert.equal(named.user.userName, 'Synthetic fixture');
  assert.deepEqual(named.user.recoveryCodes, codes.map(hash));
  const read = await management('settings/user', undefined, 'GET');
  assert.equal(read.status, 200);
  assert.ok(read.body?.ok === true);
  assert.ok(!Object.hasOwn(read.body.user, 'recoveryCodeGeneration'));
  assert.deepEqual(await snapshot(id), named);

  // Restart both independent processes on the same isolated DB; verify no
  // implicit generation update and keep the existing management token.
  for (const entry of servers.filter(entry => !entry.closed)) {
    entry.child.kill();
    await Promise.race([entry.finished, delay(3000)]);
    if (!entry.closed) entry.child.kill('SIGKILL');
    await Promise.race([entry.finished, delay(3000)]);
    assert.ok(entry.closed, 'Server did not stop');
  }
  endpoints.splice(0, 2, await startServer(await freePort()), await startServer(await freePort()));
  assert.deepEqual(await snapshot(id), named);
  const afterRestartRead = await management('settings/user', undefined, 'GET');
  assert.equal(afterRestartRead.status, 200);
  assert.ok(afterRestartRead.body?.ok === true);
  assert.deepEqual(await snapshot(id), named);

  const freshChallenge = async label => {
    const challengeId = id + '-' + label;
    await db.loginChallenge.create({data: {id: challengeId, userId: id,
      expiresAt: new Date(Date.now() + 300000)}});
    return challengeId;
  };
  await checkGenerationLogin(endpoints[1], id, await freshChallenge('totp'),
    {code: authenticator.generate(totpSecret)}, codes.map(hash), 2n);
  for (let i = 0; i < codes.length; i++) {
    await checkGenerationLogin(endpoints[i % 2], id, await freshChallenge('recover-' + i),
      {recoveryCode: codes[i]}, codes.slice(i + 1).map(hash), 2n);
  }
  before = await snapshot(id);
  assert.deepEqual(before.user.recoveryCodes, []);
  const rejectedDisable = await management('auth/totp/disable', {recoveryCode: 'INVALID-FIXTURE'});
  assert.equal(rejectedDisable.status, 401);
  assert.deepEqual(await snapshot(id), before);
  const disabled = await management('auth/totp/disable', {code: authenticator.generate(totpSecret)});
  after = await snapshot(id);
  checkManagementCommit('disable', disabled, before, after, 3n);
  assert.deepEqual(await snapshot(other.id), other.before);
  assert.deepEqual(await snapshot(other.other), other.otherBefore);
  assert.equal((await witness(other.id)).length, 0);
  assert.equal((await witness(other.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    generation: '3', witness: true}));
}

/** Write only synthetic test-control data under the runner's private group.
 * Future route hook must be disabled in ordinary deployment, validate the
 * test gate, and never allow input to select arbitrary files or bypass auth.
 */
async function controlFile(f, id, suffix, value) {
  await writeFile(join(f.control, id + suffix), JSON.stringify(value),
    {flag: 'wx', mode: 0o600});
}

/** Controlled deletion of the target isolated row, not the actual GC job.
 * Uses the agreed expiry predicate, never touches another fixture's rows.
 */
async function deleteExpiredFixture(f, cutoff) {
  const removed = await db.loginChallenge.deleteMany({where: {
    id: f.challenges[0], userId: f.id, expiresAt: {lte: cutoff},
  }});
  assert.equal(removed.count, 1);
}

/** Verify rollback before retry and assert only the final committed request
 * delta. Fixed-clock cases exercise the final guard without sleeping.
 */
async function runRetryScenario(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, s.change === 'consumed' ? 2 : 1);
  const {authenticator} = require('otplib');
  const totpSecret = authenticator.generateSecret();
  // Match the real reissue fixture's R/X values when a generation change is required.
  const issuedFixture = makeReissueFixture(s.candidate === 'R' ? 'aba' : 'appeared');
  const original = issuedFixture.original;
  const input = s.candidate === 'TOTP' ? {code: authenticator.generate(totpSecret)} :
    {recoveryCode: issuedFixture.input};
  await db.user.update({where: {id: f.id}, data: {
    totpSecretEnc: sealTotpSecret(totpSecret, env.TOTP_SECRET_KEY),
    recoveryCodes: original.map(hash),
  }});
  await db.mfaLoginAttempt.update({where: {userId: f.id}, data: {failCount: 2}});
  const token = s.change === 'reissue' ? await seedManagementSession(f.id) : null;
  await db.$executeRawUnsafe('DELETE FROM "_MfaRaceWitness" WHERE userId = ?', f.id);
  const admitted = await snapshot(f.id);
  const expiry = admitted.challenges.find(c => c.id === f.challenges[0]).expiresAt;
  const id = 'req-login';
  if (s.fault) await controlFile(f, id, '.fault.json', {attempt: 1, kind: s.fault});
  const pending = submit(endpoints[0], f.challenges[0], input, f.group, id, true);
  await waitReady(f.control, [id]);
  assert.deepEqual(await snapshot(f.id), admitted);
  assert.equal((await witness(f.id)).length, 0);

  // For faults, the first transaction must perform writes at the normal time
  // then roll back before notifying the controller outside the transaction.
  if (s.fault) {
    await release(f.control, id);
    if (s.fault === 'retryable') {
      await waitReady(f.control, [id + '-retry']);
      assert.deepEqual(await snapshot(f.id), admitted, 'First transaction did not roll back');
      assert.equal((await witness(f.id)).length, 0, 'Rolled-back writes became observable');
    } else {
      checkResponse(await pending, 500);
      assert.deepEqual(await snapshot(f.id), admitted);
      assert.equal((await witness(f.id)).length, 0);
    }
    const marker = JSON.parse(await readFile(join(f.control, id + '.faulted.json'), 'utf8'));
    assert.deepEqual(marker, {attempt: 1, phase: 'before-commit',
      candidate: s.candidate === 'X' ? 'failure' : 'success'});
  }

  if (s.fault !== 'fatal') {
    if (s.change === 'consumed') {
      await checkGenerationLogin(endpoints[1], f.id, f.challenges[1],
        {recoveryCode: original[0]}, [hash(original[1])], 7n);
    } else if (s.change === 'reissue') {
      const reissueId = 'req-reissue';
      await controlFile(f, reissueId, '.reissue.json', issuedFixture.replacement);
      const result = await submitReissue(endpoints[1], token,
        authenticator.generate(totpSecret), f.group, reissueId);
      checkReissueResult(result, issuedFixture.replacement);
      const changed = await snapshot(f.id);
      assert.deepEqual(changed.user, {...admitted.user, updatedAt: changed.user.updatedAt,
        recoveryCodes: issuedFixture.replacement.map(hash), recoveryCodeGeneration: 8n});
      assert.deepEqual(changed.attempt, admitted.attempt);
      assert.deepEqual(changed.challenges, admitted.challenges);
      assert.deepEqual(changed.sessions, admitted.sessions);
      assert.equal((await witness(f.id)).length, 0);
    } else if (s.change === 'locked') {
      await applyGuard(f, {mfaLock: true});
    } else if (['expiry', 'expiry-deleted', 'before-expiry'].includes(s.change)) {
      const cutoff = new Date(expiry.getTime() - (s.change === 'before-expiry' ? 1 : 0));
      // Only the final auth guard receives the requested time, not TOTP, auth
      // admission or the global process clock.
      await controlFile(f, id, '.clock.json', {now: cutoff.toISOString()});
      if (s.change === 'expiry-deleted') await deleteExpiredFixture(f, expiry);
    }

    const baseline = await snapshot(f.id);
    const traceBefore = await witness(f.id);
    await release(f.control, s.fault ? id + '-retry' : id);
    checkResponse(await pending, s.expected);
    const final = await snapshot(f.id);
    const trace = await witness(f.id);
    assert.deepEqual(trace.slice(0, traceBefore.length), traceBefore);
    const delta = trace.slice(traceBefore.length);
    if (s.expected === 200) {
      checkState(final, {codes: [hash(original[1])], count: 0, used: f.challenges[0]});
      checkRetryWrites(delta, 200, {initialCount: baseline.attempt.failCount,
        challengeId: f.challenges[0], sessionId: final.sessions[0].id});
    } else {
      checkRetryWrites(delta, s.expected, {initialCount: baseline.attempt.failCount});
      assert.deepEqual(final.user, baseline.user);
      assert.deepEqual(final.challenges, baseline.challenges);
      assert.deepEqual(final.sessions, baseline.sessions);
      if (s.expected === 400) assert.deepEqual(final.attempt, {...baseline.attempt,
        failCount: baseline.attempt.failCount + 1, updatedAt: final.attempt.updatedAt});
      else assert.deepEqual(final.attempt, baseline.attempt);
    }
    if (s.change === 'before-expiry') {
      // Auth commit precedes the simulated deletion, even for used rows.
      await deleteExpiredFixture(f, expiry);
      assert.deepEqual(await snapshot(f.id), {...final,
        challenges: final.challenges.filter(c => c.id !== f.challenges[0])});
      assert.deepEqual(await witness(f.id), trace);
    }
  }
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    status: s.expected, witness: true}));
}

/** Keep HTTP submission distinct from the snapshot admission point. */
async function runPreAdmission(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 2);
  const id = 'req-b';
  await controlFile(f, id, '.pre-admission.json', {pause: true});
  const pending = submit(endpoints[1], f.challenges[1], f.recovery, f.group, id, true);
  await waitReady(f.control, [id + '-pre-admission']);
  assert.deepEqual(await snapshot(f.id), f.before);
  assert.equal((await witness(f.id)).length, 0);
  // S1 starts after S2's HTTP receipt marker, but before S2's admission read.
  await checkGenerationLogin(endpoints[0], f.id, f.challenges[0],
    {recoveryCode: f.recovery}, [f.hashes[1]], 7n);
  const committed = await snapshot(f.id);
  const trace = await witness(f.id);
  await release(f.control, id + '-pre-admission');
  await waitReady(f.control, [id]);
  assert.deepEqual(await snapshot(f.id), committed);
  assert.deepEqual(await witness(f.id), trace);
  await release(f.control, id);
  checkResponse(await pending, 400);
  const final = await snapshot(f.id);
  assert.deepEqual(final, {...committed, attempt: {...committed.attempt,
    failCount: 1, updatedAt: final.attempt.updatedAt}});
  const observed = await witness(f.id);
  assert.deepEqual(observed.slice(0, trace.length), trace);
  checkRetryWrites(observed.slice(trace.length), 400, {initialCount: 0});
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    statuses: [200, 400], witness: true}));
}

/** Real independent SQLite writer: the Python standard-library worker
 * reserves the write transaction without modifying any application row.
 */
async function runContention(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 2);
  const ids = ['req-a', 'req-b'];
  for (const id of ids) await controlFile(f, id, '.busy.json', {pauseAfterRealBusy: true});
  const pending = ids.map((id, i) => submit(endpoints[i], f.challenges[i],
    i === 1 && s.mixed ? f.invalid : f.recovery, f.group, id, true));
  await waitReady(f.control, ids);
  assert.deepEqual(await snapshot(f.id), f.before);
  assert.equal((await witness(f.id)).length, 0);
  const child = spawn(process.env.MFA_TEST_PYTHON || 'python', [
    join(root, 'tests', 'mfa_sqlite_lock_worker.py'), directory, f.control,
  ], {cwd: root, stdio: 'ignore', windowsHide: true});
  let closed = false;
  const finished = new Promise(done => {
    child.once('error', () => { closed = true; done(-1); });
    child.once('close', code => { closed = true; done(code); });
  });
  try {
    await waitReady(f.control, ['sqlite-writer']);
    assert.ok(!closed, 'SQLite writer exited before contention');
    await Promise.all(ids.map(id => release(f.control, id)));
    // A before-attempt marker is insufficient: require actual runtime
    // recoverable SQLite contention from both requests, after rollback.
    await waitReady(f.control, ids.map(id => id + '-busy'), 15000);
    assert.ok(!closed, 'Writer was not held through the contention');
    for (const id of ids) {
      const evidence = JSON.parse(await readFile(join(f.control, id + '.busy-observed.json'), 'utf8'));
      assert.deepEqual(evidence, {attempt: 1, source: 'sqlite', retryable: true});
    }
    await release(f.control, 'sqlite-writer');
    assert.equal(await finished, 0, 'SQLite writer failed to release');
    // Both HTTP requests remain paused; read after releasing the writer to
    // avoid depending on the ORM's transaction begin mode.
    assert.deepEqual(await snapshot(f.id), f.before);
    assert.equal((await witness(f.id)).length, 0);
    await Promise.all(ids.map(id => release(f.control, id + '-busy')));
    const results = await Promise.all(pending);
    const winners = results.map((r, i) => r.status === 200 ? i : -1).filter(i => i !== -1);
    assert.equal(winners.length, 1);
    const winner = winners[0];
    if (s.mixed) assert.equal(winner, 0);
    checkResponse(results[winner], 200);
    checkResponse(results[1 - winner], s.mixed ? 400 : 404);
    const final = await snapshot(f.id);
    if (s.mixed) assert.ok([0, 1].includes(final.attempt.failCount));
    else assert.equal(final.attempt.failCount, 0);
    checkState(final, {codes: [f.hashes[1]], count: final.attempt.failCount, used: f.challenges[winner]});
    checkUnlockedTrace(await witness(f.id), {initialCount: 0,
      failures: s.mixed ? 1 : 0, finalCount: final.attempt.failCount,
      challengeId: f.challenges[winner], sessionId: final.sessions[0].id});
    assert.deepEqual(await snapshot(f.other), f.otherBefore);
    assert.equal((await witness(f.other)).length, 0);
    console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
      statuses: results.map(r => r.status), witness: true}));
  } finally {
    if (!closed) child.kill('SIGKILL');
    await Promise.race([finished, delay(3000)]);
    assert.ok(closed, 'SQLite writer did not exit');
  }
}

/** Stop only a server launched by this runner; never kill an arbitrary PID.
 * For an uncommitted route, the marker must identify that exact process.
 */
async function killOwnedServer(endpoints, index, observedPid) {
  const entry = servers.find(item => !item.closed && item.endpoint === endpoints[index]);
  assert.ok(entry, 'Owned server not found');
  if (observedPid !== undefined) assert.equal(observedPid, entry.child.pid,
    'Route worker is not the owned server process');
  assert.ok(entry.child.kill('SIGKILL'), 'Failed to terminate owned server');
  await Promise.race([entry.finished, delay(5000)]);
  assert.ok(entry.closed, 'Terminated server did not exit');
}

/** Force process termination after real writes, before COMMIT, then recover. */
async function runCrash(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 2);
  const id = 'req-crash';
  await controlFile(f, id, '.pause-before-commit.json', {attempt: 1});
  const input = s.candidate === 'R' ? f.recovery : f.invalid;
  const pending = submit(endpoints[0], f.challenges[0], input, f.group, id, true);
  await waitReady(f.control, [id]);
  await release(f.control, id);
  await waitReady(f.control, [id + '-uncommitted']);
  const marker = JSON.parse(await readFile(join(f.control, id + '.uncommitted.json'), 'utf8'));
  assert.deepEqual(marker, {pid: marker.pid, attempt: 1, phase: 'before-commit',
    candidate: s.candidate === 'R' ? 'success' : 'failure'});
  assert.ok(Number.isSafeInteger(marker.pid) && marker.pid > 0);
  await killOwnedServer(endpoints, 0, marker.pid);
  const interrupted = await pending;
  assert.notEqual(interrupted.status, 200, 'Uncommitted request returned success');
  assert.deepEqual(await snapshot(f.id), f.before);
  assert.equal((await witness(f.id)).length, 0);
  endpoints[0] = await startServer(await freePort());
  const result = await submit(endpoints[0], f.challenges[1], input, f.group);
  const expected = s.candidate === 'R' ? 200 : 400;
  checkResponse(result, expected);
  const final = await snapshot(f.id);
  if (expected === 200) {
    checkState(final, {codes: [f.hashes[1]], count: 0, used: f.challenges[1]});
    checkRetryWrites(await witness(f.id), 200, {initialCount: 0,
      challengeId: f.challenges[1], sessionId: final.sessions[0].id});
  } else {
    assert.deepEqual(final, {...f.before, attempt: {...f.before.attempt,
      failCount: 1, updatedAt: final.attempt.updatedAt}});
    checkRetryWrites(await witness(f.id), 400, {initialCount: 0});
  }
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    recovered: true, status: expected, witness: true}));
}

/** Verify a committed consumption persists past full server restart. */
async function runRestartCommitted(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 2);
  await checkGenerationLogin(endpoints[0], f.id, f.challenges[0],
    {recoveryCode: f.recovery}, [f.hashes[1]], 7n);
  const committed = await snapshot(f.id);
  const trace = await witness(f.id);
  checkRetryWrites(trace, 200, {initialCount: 0, challengeId: f.challenges[0],
    sessionId: committed.sessions[0].id});
  for (let i = 0; i < 2; i++) await killOwnedServer(endpoints, i);
  assert.deepEqual(await snapshot(f.id), committed);
  assert.deepEqual(await witness(f.id), trace);
  for (let i = 0; i < 2; i++) endpoints[i] = await startServer(await freePort());
  checkResponse(await submit(endpoints[1], f.challenges[1], f.recovery, f.group), 400);
  const final = await snapshot(f.id);
  assert.deepEqual(final, {...committed, attempt: {...committed.attempt,
    failCount: 1, updatedAt: final.attempt.updatedAt}});
  const observed = await witness(f.id);
  assert.deepEqual(observed.slice(0, trace.length), trace);
  checkRetryWrites(observed.slice(trace.length), 400, {initialCount: 0});
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    statuses: [200, 400], witness: true}));
}

/** One fresh, isolated fixture per exact lock boundary and credential kind.
 * Only final guards see the test clock, not the admission or TOTP clock.
 */
async function runLockBoundary(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 1);
  const {authenticator} = require('otplib');
  const plain = authenticator.generateSecret();
  await db.user.update({where: {id: f.id}, data: {
    totpSecretEnc: sealTotpSecret(plain, env.TOTP_SECRET_KEY),
  }});
  const admitted = await snapshot(f.id);
  const id = 'req-boundary';
  const input = s.candidate === 'TOTP' ? {code: authenticator.generate(plain)} :
    {recoveryCode: s.candidate === 'R' ? f.recovery : f.invalid};
  const pending = submit(endpoints[0], f.challenges[0], input, f.group, id, true);
  await waitReady(f.control, [id]);
  assert.deepEqual(await snapshot(f.id), admitted);
  assert.equal((await witness(f.id)).length, 0);
  // Keep the Challenge valid across the entire +/-1ms boundary.
  const lockAt = new Date(admitted.challenges[0].expiresAt.getTime() - 60000);
  if (s.lock === 'old') {
    await db.user.update({where: {id: f.id}, data: {lockUntil: lockAt}});
  } else {
    await db.mfaLoginAttempt.update({where: {userId: f.id}, data: {
      failCount: 5, lockedUntil: lockAt,
    }});
  }
  const baseline = await snapshot(f.id);
  const trace = await witness(f.id);
  await controlFile(f, id, '.clock.json', {now: new Date(lockAt.getTime() + s.offset).toISOString()});
  await release(f.control, id);
  checkResponse(await pending, s.status);
  const final = await snapshot(f.id);
  const observed = await witness(f.id);
  assert.deepEqual(observed.slice(0, trace.length), trace);
  const delta = observed.slice(trace.length);
  if (s.status === 401 || s.status === 429) {
    assert.deepEqual(final, baseline);
    assert.equal(delta.length, 0);
  } else if (s.status === 400) {
    assert.deepEqual(final, {...baseline, attempt: {...baseline.attempt,
      failCount: 1, lockedUntil: null, updatedAt: final.attempt.updatedAt}});
    if (s.lock === 'old') checkRetryWrites(delta, 400, {initialCount: 0});
    else {
      // Accept one atomic 5->1 or a reset followed by the sole increment.
      assert.ok(delta.length === 1 || delta.length === 2);
      assert.ok(delta.every(row => row.operation === 'counter_update'));
      assert.equal(delta[0].oldCount, 5);
      assert.notEqual(delta[0].oldLock, null);
      if (delta.length === 2) {
        assert.equal(delta[0].newCount, 0);
        assert.equal(delta[0].newLock, null);
        assert.equal(delta[1].oldCount, 0);
        assert.equal(delta[1].oldLock, null);
      }
      assert.equal(delta.at(-1).newCount, 1);
      assert.equal(delta.at(-1).newLock, null);
    }
  } else {
    checkState(final, {codes: s.candidate === 'TOTP' ? f.hashes : [f.hashes[1]],
      count: 0, used: f.challenges[0]});
    if (s.lock === 'old') checkRetryWrites(delta, 200, {initialCount: 0,
      challengeId: f.challenges[0], sessionId: final.sessions[0].id});
    else {
      const reset = delta.filter(row => row.operation === 'counter_update');
      assert.equal(reset.length, 1);
      assert.equal(reset[0].oldCount, 5);
      assert.notEqual(reset[0].oldLock, null);
      assert.equal(reset[0].newCount, 0);
      assert.equal(reset[0].newLock, null);
      checkRetryWrites(delta.filter(row => row.operation !== 'counter_update'), 200,
        {initialCount: 0, challengeId: f.challenges[0], sessionId: final.sessions[0].id});
    }
  }
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    status: s.status, witness: true}));
}

/** Real TOTP input and fallback precedence; used Challenge must not succeed. */
async function runTotpRegression(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 1);
  const {authenticator} = require('otplib');
  const plain = authenticator.generateSecret();
  await db.user.update({where: {id: f.id}, data: {
    totpSecretEnc: sealTotpSecret(plain, env.TOTP_SECRET_KEY),
  }});
  let code = authenticator.generate(plain);
  if (s.mode === 'fallback') {
    // Select an actual six-digit non-match across a wider window than the
    // runtime allows, avoiding a coincidental valid code near a time slice.
    const oldOptions = authenticator.options;
    try {
      authenticator.options = {...oldOptions, window: 2};
      for (let i = 0; i < 100; i++) {
        code = String(i).padStart(6, '0');
        if (!authenticator.check(code, plain)) break;
      }
      assert.ok(!authenticator.check(code, plain));
    } finally {
      authenticator.options = oldOptions;
    }
  }
  if (s.mode === 'used')
    await db.loginChallenge.update({where: {id: f.challenges[0]}, data: {used: true}});
  const baseline = await snapshot(f.id);
  const trace = await witness(f.id);
  const result = await submit(endpoints[0], f.challenges[0],
    s.mode === 'used' ? {code} : {code, recoveryCode: f.recovery}, f.group);
  const final = await snapshot(f.id);
  const observed = await witness(f.id);
  assert.deepEqual(observed.slice(0, trace.length), trace);
  const delta = observed.slice(trace.length);
  if (s.mode === 'used') {
    checkResponse(result, 404);
    assert.deepEqual(final, baseline);
    assert.equal(delta.length, 0);
  } else {
    checkResponse(result, 200);
    checkState(final, {codes: s.mode === 'priority' ? f.hashes : [f.hashes[1]],
      count: 0, used: f.challenges[0]});
    checkRetryWrites(delta, 200, {initialCount: 0,
      challengeId: f.challenges[0], sessionId: final.sessions[0].id});
  }
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.other)).length, 0);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
    status: result.status, witness: true}));
}

/** Send raw synthetic HTTP; a stalled or malformed response is a failing status. */
async function rawLogin(endpoint, headers, body) {
  return fetch(endpoint, {method: 'POST', headers, body,
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
  }).then(async response => ({status: response.status, body: await response.json(),
    cookies: response.headers.getSetCookie()})).catch(() => ({status: -1}));
}

/** Exercise disabled/unauthorized test control with actual success and failure.
 * Authorized malformed control identifiers fail closed before any auth write.
 */
async function runSafety(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 2);
  const normal = ['normal', 'mode-absent'].includes(s.mode);
  const malformed = ['malformed-group', 'malformed-id'].includes(s.mode);
  const serverEnv = {...env};
  if (normal) {
    delete serverEnv.MFA_RACE_TEST_MODE;
    if (s.mode === 'normal') {
      delete serverEnv.MFA_RACE_TEST_SECRET;
      delete serverEnv.MFA_RACE_TEST_DIR;
    }
  }
  const endpoint = normal ? await startServer(await freePort(), serverEnv) : endpoints[0];
  try {
    const statuses = [];
    for (let i = 0; i < 2; i++) {
      const requestId = 'req-safety-' + i;
      await controlFile(f, requestId, '.fault.json', {attempt: 1, kind: 'fatal'});
      await controlFile(f, requestId, '.clock.json', {now: '2099-01-01T00:00:00.000Z'});
      const files = (await readdir(f.control)).sort();
      const groups = (await readdir(barriers)).sort();
      const headers = {'content-type': 'application/json',
        'x-mfa-race-test-secret': s.mode === 'wrong-secret' ? '0'.repeat(64) : secret,
        'x-mfa-race-test-group': s.mode === 'malformed-group' ? 'bad!group' : f.group,
        'x-mfa-race-test-request-id': s.mode === 'malformed-id' ? 'bad!id' : requestId,
        'x-mfa-race-test-control': '1'};
      if (s.mode === 'missing-secret') delete headers['x-mfa-race-test-secret'];
      // Ensure a wrong secret really differs even in the improbable all-zero case.
      if (s.mode === 'wrong-secret') headers['x-mfa-race-test-secret'] =
        (secret[0] === '0' ? '1' : '0') + secret.slice(1);
      const result = await rawLogin(endpoint, headers, JSON.stringify({
        challengeId: f.challenges[i], recoveryCode: i === 0 ? f.invalid : f.recovery,
      }));
      const status = malformed ? 500 : i === 0 ? 400 : 200;
      checkLoginResponse(result, status);
      statuses.push(status);
      assert.deepEqual((await readdir(f.control)).sort(), files, 'Unexpected control file');
      assert.deepEqual((await readdir(barriers)).sort(), groups, 'Unexpected control directory');
      const final = await snapshot(f.id);
      if (malformed) assert.deepEqual(final, f.before);
      else checkState(final, {codes: i === 0 ? f.hashes : [f.hashes[1]],
        count: i === 0 ? 1 : 0, used: i === 0 ? undefined : f.challenges[i]});
      if (!withoutWitness) {
        const trace = await witness(f.id);
        if (malformed) assert.equal(trace.length, 0);
        else if (i === 0) checkRetryWrites(trace, 400, {initialCount: 0});
        else {
          checkRetryWrites(trace.slice(0, 1), 400, {initialCount: 0});
          checkRetryWrites(trace.slice(1), 200, {initialCount: 1,
            challengeId: f.challenges[i], sessionId: final.sessions[0].id});
        }
      }
    }
    assert.deepEqual(await snapshot(f.other), f.otherBefore);
    if (withoutWitness) {
      const artifacts = await db.$queryRawUnsafe(
        "SELECT name FROM sqlite_schema WHERE name GLOB '_MfaRaceWitness*'");
      assert.equal(artifacts.length, 0, 'Unexpected observer artifacts');
    } else assert.equal((await witness(f.other)).length, 0);
    console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true,
      statuses, witness: !withoutWitness}));
  } finally {
    if (normal) await killOwnedServer([endpoint], 0);
  }
}

/** Invalid input exits before any authenticated state mutation or cookie. */
async function runInvalidRequest(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 1);
  const valid = {challengeId: f.challenges[0], recoveryCode: f.recovery};
  const bodies = {'content-type': JSON.stringify(valid), json: '{', array: '[]',
    challenge: JSON.stringify({recoveryCode: f.recovery}),
    factor: JSON.stringify({challengeId: f.challenges[0]})};
  const result = await rawLogin(endpoints[0],
    {'content-type': s.mode === 'content-type' ? 'text/plain' : 'application/json',
      'x-mfa-race-test-secret': secret, 'x-mfa-race-test-group': f.group,
      'x-mfa-race-test-request-id': 'req-invalid', 'x-mfa-race-test-control': '1'},
    bodies[s.mode]);
  checkLoginResponse(result, 400, 'invalid_request');
  assert.deepEqual(await snapshot(f.id), f.before);
  assert.deepEqual(await snapshot(f.other), f.otherBefore);
  assert.equal((await witness(f.id)).length, 0);
  assert.equal((await witness(f.other)).length, 0);
  assert.deepEqual(await readdir(f.control), []);
  console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true, status: 400}));
}

/** Simulate a real zero-row device bind after auth commit, on the owned DB only.
 * A scoped SQLite trigger ignores that update; production code is unmodified.
 */
async function runDeviceFailure(s, iteration, endpoints) {
  const f = await boundaryFixture(s, iteration, 1);
  await db.mfaLoginAttempt.update({where: {userId: f.id}, data: {failCount: 2}});
  const baseline = await witness(f.id);
  assert.match(f.id, /^[a-zA-Z0-9_-]+$/);
  await db.$executeRawUnsafe(`CREATE TRIGGER "_MfaTestDeviceBindFailure"
    BEFORE UPDATE OF deviceId ON "AuthSession"
    WHEN NEW.userId = '${f.id}' AND NEW.deviceId IS NOT NULL
    BEGIN SELECT RAISE(IGNORE); END`);
  try {
    const result = await submit(endpoints[0], f.challenges[0], f.recovery, f.group);
    checkResponse(result, 500);
    const final = await snapshot(f.id);
    assert.equal(final.user.recoveryCodeGeneration, 7n);
    assert.ok(isDeepStrictEqual(final.user.recoveryCodes, [f.hashes[1]]), 'Recovery set mismatch');
    assert.equal(final.user.totpFailCount, 2);
    assert.ok(final.user.lastLoginAt > initialLogin);
    assert.equal(final.attempt.failCount, 0);
    assert.equal(final.attempt.lockedUntil, null);
    assert.equal(final.challenges[0].used, true);
    assert.equal(final.sessions.length, 1);
    assert.ok(final.sessions[0].revokedAt instanceof Date, 'New session was not revoked');
    assert.equal(final.sessions[0].deviceId, null);
    assert.equal(await db.device.count({where: {userId: f.id}}), 1, 'Device was not registered');
    const trace = await witness(f.id);
    assert.deepEqual(trace.slice(0, baseline.length), baseline);
    checkRetryWrites(trace.slice(baseline.length), 200, {initialCount: 2,
      challengeId: f.challenges[0], sessionId: final.sessions[0].id});
    assert.deepEqual(await snapshot(f.other), f.otherBefore);
    assert.equal((await witness(f.other)).length, 0);
    console.log(JSON.stringify({scenario: s.name, ids: s.ids, iteration, pass: true, status: 500}));
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER "_MfaTestDeviceBindFailure"');
  }
}

/** Stage actual historical/target migrations only inside the owned directory.
 * No external DB path or old/new concurrent release. Target schema supplies
 * the existing SQLite datasource, and deploy is not replaced by db push.
 */
async function setupMigratedDb(mode) {
  const {DatabaseSync} = await import('node:sqlite');
  const source = join(root, 'prisma');
  const history = JSON.parse(await readFile(join(root, 'tests/fixtures/mfa-migration-history.json'), 'utf8'));
  const names = (await readdir(join(source, 'migrations'), {withFileTypes: true}))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.ok(names.length === history.length + 1 && history.every((entry,i) => names[i] === entry.name),
    'Target migration not present');
  for (const entry of history) assert.equal(hash(await readFile(join(source, 'migrations', entry.name, 'migration.sql'))), entry.checksum);
  const targetName = names.at(-1);
  const targetChecksum = hash(await readFile(join(source, 'migrations', targetName, 'migration.sql')));
  const staging = join(directory, 'migration');
  await mkdir(join(staging, 'migrations'), {recursive:true});
  const schema = await readFile(join(source, 'schema.prisma'), 'utf8');
  assert.match(schema, /datasource db\s*\{\s*provider\s*=\s*"sqlite"\s*url\s*=\s*env\("DATABASE_URL"\)\s*\}/);
  assert.equal((schema.match(/datasource\s+\w+\s*\{/g) ?? []).length, 1);
  assert.match(schema, /recoveryCodeGeneration\s+BigInt\s+@default\(0\)/);
  await writeFile(join(staging, 'schema.prisma'), schema, {flag:'wx'});
  await cp(join(source, 'migrations/migration_lock.toml'), join(staging,'migrations/migration_lock.toml'));
  const copyMigration = name => cp(join(source,'migrations',name), join(staging,'migrations',name), {recursive:true,force:false,errorOnExist:true});
  for (const name of (mode === 'upgrade' ? names.slice(0,-1) : names)) await copyMigration(name);
  const cli = cmd => {
    const proc = spawnSync(process.execPath,[resolve(root,'node_modules/prisma/build/index.js'),'migrate',cmd,'--schema',join(staging,'schema.prisma')],
      {cwd:staging,env,stdio:'ignore',timeout:120000,windowsHide:true});
    assert.equal(proc.status,0,'Isolated migrate command failed');
  };
  const inspect = operation => {
    const sql = new DatabaseSync(join(directory,'isolated.db'));
    try { sql.exec('PRAGMA foreign_keys=ON'); return operation(sql); }
    finally { sql.close(); }
  };
  const ledger = (state, manifest) => {
    const rows = state.data._prisma_migrations;
    assert.equal(rows.length,manifest.length);
    for (const entry of manifest) {
      const matches = rows.filter(row => row.migration_name === entry.name);
      assert.ok(matches.length === 1 && matches[0].checksum === entry.checksum &&
        matches[0].finished_at !== null && matches[0].rolled_back_at === null &&
        matches[0].applied_steps_count > 0n,'Unexpected migration ledger');
    }
  };
  cli('deploy'); cli('status');
  await stat(join(directory,'isolated.db'));
  let before, credentials;
  if (mode === 'upgrade') {
    const {authenticator} = require('otplib');
    credentials = {totp:authenticator.generateSecret(), live:randomBytes(32).toString('base64url'),
      revoked:randomBytes(32).toString('base64url'), expired:randomBytes(32).toString('base64url')};
    const fixture = await readFile(join(root,'tests/fixtures/mfa-migration-fixture.sql'),'utf8');
    before = inspect(sql => {
      sql.exec(fixture);
      // Replace preservation-only dummy values with real synthetic auth material
      // BEFORE migration so the regression demonstrates legacy data retention.
      sql.prepare('UPDATE "User" SET totpSecretEnc=? WHERE id=?')
        .run(sealTotpSecret(credentials.totp,env.TOTP_SECRET_KEY),'mfa-r');
      for (const key of ['live','revoked','expired'])
        assert.equal(sql.prepare('UPDATE "AuthSession" SET tokenHash=? WHERE id=?')
          .run(hash(credentials[key]),'s-'+key).changes,1);
      const insert = sql.prepare('INSERT INTO "LoginChallenge"(id,userId,expiresAt) VALUES (?,?,?)');
      for (const id of ['c-mig-replay','c-mig-old']) insert.run(id,'mfa-r','2099-01-01T00:00:00Z');
      const state = readMigrationState(sql);
      ledger(state,history);
      return state;
    });
    await copyMigration(targetName);
    cli('deploy'); cli('status');
  }
  inspect(sql => {
    assertTarget(sql);
    const after = readMigrationState(sql);
    ledger(after,[...history,{name:targetName,checksum:targetChecksum}]);
    if (before) assertPreserved(before,after,{migration_name:targetName,checksum:targetChecksum});
  });
  return credentials;
}

/** MFA-MIG-007: one real HTTP sequence using rows that predate migration.
 * Runs once on the upgraded DB before regular RACE fixtures; no auth bypass.
 */
async function runMigratedAuth(endpoints, credentials) {
  const id = 'mfa-r';
  const before = await snapshot(id);
  checkGeneration(before.user,0n);
  assert.ok(isDeepStrictEqual(before.user.recoveryCodes,['MIG-r','MIG-r2'].map(hash)));
  for (const key of ['live','revoked','expired']) {
    const result = await callApi(endpoints[0],'/api/auth/me','GET',undefined,credentials[key]);
    assert.equal(result.status,200);
    assert.ok(isDeepStrictEqual(result.body,key === 'live' ? {ok:true,user:{id,userId:id}} : {ok:false,user:null}),
      'Migrated session contract mismatch');
    assert.equal(result.cookie,null);
  }
  const locked = await snapshot('mfa-lock');
  checkResponse(await submit(endpoints[1],'c-locked','MIG-lock'),429);
  assert.ok(isDeepStrictEqual(await snapshot('mfa-lock'),locked),'Migrated lock changed');
  if (!withoutWitness) assert.equal((await witness('mfa-lock')).length,0);

  let previous = await checkGenerationLogin(endpoints[0],id,'c-live',{recoveryCode:'MIG-r'},[hash('MIG-r2')],0n);
  for (const [challenge,code,count] of [['c-mig-replay','MIG-r',1],['c-mig-old','MIG-consumed',2]]) {
    const trace = withoutWitness ? [] : await witness(id);
    checkResponse(await submit(endpoints[1],challenge,code),400);
    const after = await snapshot(id);
    assert.ok(isDeepStrictEqual(after.user,previous.user),'Failed replay changed User');
    assert.ok(isDeepStrictEqual(after.challenges,previous.challenges),'Failed replay changed Challenge');
    assert.ok(isDeepStrictEqual(after.sessions,previous.sessions),'Failed replay changed Session');
    assert.equal(after.attempt.failCount,count);
    assert.equal(after.attempt.lockedUntil,null);
    if (!withoutWitness) checkRetryWrites((await witness(id)).slice(trace.length),400,{initialCount:count-1});
    previous = after;
  }
  const {authenticator} = require('otplib');
  const result = await callApi(endpoints[0],'/api/auth/totp/recovery/reissue','POST',
    {code:authenticator.generate(credentials.totp)},credentials.live);
  checkManagementCommit('reissue',result,previous,await snapshot(id),1n);
  console.log(JSON.stringify({scenario:'migration-retained-auth',ids:'MFA-MIG-007',pass:true,witness:!withoutWitness}));
}

try {
  stage = 'target build';
  await stat(resolve(root, '.next/BUILD_ID'));
  const { PrismaClient } = require('@prisma/client');
  await mkdir(barriers);
  stage = migration ? 'isolated migration ' + migration : 'isolated db push';
  let legacyCredentials;
  if (migration) legacyCredentials = await setupMigratedDb(migration);
  else {
    const setup = spawnSync(process.execPath, [
      resolve(root, 'node_modules/prisma/build/index.js'), 'db', 'push',
      '--schema', 'prisma/schema.prisma', '--skip-generate',
    ], { cwd: root, env, stdio: 'ignore', timeout: 120000 });
    assert.equal(setup.status, 0, 'Isolated DB setup failed');
  }
  console.log(JSON.stringify({suite:'mfa-race',databaseMode:migration ?? 'db-push',witness:!withoutWitness,repeat}));
  db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  stage = 'target schema';
  const columns = await db.$queryRawUnsafe('PRAGMA table_info("User")');
  assert.ok(columns.some(column => column.name === 'recoveryCodeGeneration'),
    'Target generation column missing; tests precede implementation');
  const oldTables = await db.$queryRawUnsafe(
    "SELECT name FROM sqlite_schema WHERE name IN ('MfaAuthEvent','MfaRecoveryRedemption','_MfaRaceWitness')");
  assert.equal(oldTables.length, 0, 'Old tables or witness unexpectedly present');
  if (!withoutWitness) {
    stage = 'witness installation';
    const sql = await readFile(join(root, 'tests/fixtures/mfa-race-witness.sql'), 'utf8');
    const statements = sql.split(/^-- @statement\r?$/m).slice(1).map(part => part.trim());
    assert.equal(statements.length, 6, 'Unexpected witness statement count');
    await db.$transaction(async tx => {
      for (const statement of statements) await tx.$executeRawUnsafe(statement);
    });
  }
  await writeFile(join(directory, '.mfa-test-db'), 'isolated-mfa-test-v1', {flag: 'wx', mode: 0o600});
  stage = 'server startup';
  const endpoints = [await startServer(await freePort()), await startServer(await freePort())];
  if (legacyCredentials) {
    stage = 'MFA-MIG-007 retained authentication';
    await runMigratedAuth(endpoints,legacyCredentials);
  }
  for (let iteration = 1; iteration <= repeat; iteration++) {
    for (const s of selected) {
      stage = s.name + '/' + iteration;
      if (s.kind === 'guard') await runGuard(s, iteration, endpoints);
      else if (s.kind === 'lock') await runLock(s, iteration, endpoints);
      else if (s.kind === 'generation') await runGeneration(s, iteration, endpoints);
      else if (s.kind === 'limit') await runGenerationLimit(s, iteration, endpoints);
      else if (s.kind === 'lifecycle') await runGenerationLifecycle(s, iteration, endpoints);
      else if (s.kind === 'retry') await runRetryScenario(s, iteration, endpoints);
      else if (s.kind === 'admission-before') await runPreAdmission(s, iteration, endpoints);
      else if (s.kind === 'contention') await runContention(s, iteration, endpoints);
      else if (s.kind === 'crash') await runCrash(s, iteration, endpoints);
      else if (s.kind === 'restart-committed') await runRestartCommitted(s, iteration, endpoints);
      else if (s.kind === 'lock-boundary') await runLockBoundary(s, iteration, endpoints);
      else if (s.kind === 'totp-regression') await runTotpRegression(s, iteration, endpoints);
      else if (s.kind === 'safety') await runSafety(s, iteration, endpoints);
      else if (s.kind === 'invalid-request') await runInvalidRequest(s, iteration, endpoints);
      else if (s.kind === 'device-failure') await runDeviceFailure(s, iteration, endpoints);
      else await runScenario(s, iteration, endpoints);
    }
  }
} catch (error) {
  // Never emit raw HTTP payloads, Prisma parameters or process logs.
  console.error(JSON.stringify({ pass: false, stage, kind: error?.name ?? 'Error',
    code: error?.code ?? null }));
  process.exitCode = 1;
} finally {
  abort.abort();
  for (const entry of servers) if (!entry.closed) entry.child.kill();
  for (const entry of servers) {
    await Promise.race([entry.finished, delay(3000)]);
    if (!entry.closed) entry.child.kill('SIGKILL');
    await Promise.race([entry.finished, delay(3000)]);
  }
  if (db) await db.$disconnect();
  if (servers.every(entry => entry.closed)) await rm(directory, { recursive: true, force: true });
  else {
    process.exitCode = 1;
    console.error('Isolated server did not exit; runner-owned directory retained.');
  }
}
