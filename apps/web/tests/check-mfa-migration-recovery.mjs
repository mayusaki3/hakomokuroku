/** MFA-MIG-005/006 independent integration tests using actual SQLite files,
 * historical SQL, synthetic DDL and a synthetic ledger (not Prisma or service
 * deployment). No externally supplied database or filesystem paths.
 * Run: node --test apps/web/tests/check-mfa-migration-recovery.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, copyFileSync, statSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertIdentical, assertPreserved, assertTarget, readMigrationState } from './mfa-migration-oracle.mjs';

const root = fileURLToPath(new URL('../prisma/migrations/', import.meta.url));
const ownedRoot = fileURLToPath(new URL('../', import.meta.url));
const fixture = readFileSync(new URL('./fixtures/mfa-migration-fixture.sql', import.meta.url), 'utf8');
const history = JSON.parse(readFileSync(new URL('./fixtures/mfa-migration-history.json', import.meta.url), 'utf8'));
const worker = fileURLToPath(new URL('./mfa-migration-interruption-worker.mjs', import.meta.url));
const target = {migration_name: 'synthetic_target', checksum: 'synthetic-checksum'};

/** Seed a private historical DB. Only the ledger is synthetic. */
function createFixture(t, journal) {
  const directory = realpathSync(mkdtempSync(join(ownedRoot, '.hakomokuroku-mig-recovery-')));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const owner = randomUUID();
  writeFileSync(join(directory, 'owner'), owner, {flag: 'wx', mode: 0o600});
  const database = join(directory, 'working.sqlite');
  const db = new DatabaseSync(database);
  try {
    for (const {name, checksum} of history) {
      const sql = readFileSync(join(root, name, 'migration.sql'));
      assert.equal(createHash('sha256').update(sql).digest('hex'), checksum);
      db.exec(sql.toString('utf8'));
    }
    db.exec('PRAGMA foreign_keys=ON');
    db.exec(fixture);
    db.exec(`CREATE TABLE "_prisma_migrations" (
      id TEXT PRIMARY KEY, migration_name TEXT NOT NULL, checksum TEXT NOT NULL,
      finished_at DATETIME, rolled_back_at DATETIME, applied_steps_count INTEGER NOT NULL)`);
    const insert = db.prepare('INSERT INTO "_prisma_migrations" VALUES (?,?,?, ?,NULL,1)');
    for (const {name, checksum} of history) insert.run(name, name, checksum, 'old-finished');
    assert.equal(db.prepare('PRAGMA journal_mode=' + journal).get().journal_mode, journal.toLowerCase());
  } finally { db.close(); }
  return {directory, owner, database};
}

/** Open for a bounded diagnostic operation and close even on assertion failure. */
function withDb(path, operation) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys=ON');
    return operation(db);
  } finally { db.close(); }
}

/** Only a successful synthetic transition for recovery rehearsal. */
function applySyntheticTarget(db) {
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE "User" ADD COLUMN "recoveryCodeGeneration" BIGINT NOT NULL DEFAULT 0;
    DROP TABLE "MfaRecoveryRedemption";
    DROP TABLE "MfaAuthEvent";
    COMMIT;`);
  db.prepare('INSERT INTO "_prisma_migrations" VALUES (?,?,?, ?,NULL,1)')
    .run('target-id', target.migration_name, target.checksum, 'new-finished');
}

/** Wait for a child marker or fail if it exits or exceeds the deadline. */
async function expectMarker(child, expected, exited) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const marker = await Promise.race([
      once(child, 'message', {signal: controller.signal}).then(([message]) => message),
      exited.then(() => { throw new Error('Worker exited before marker'); }),
    ]);
    assert.deepEqual(marker, expected);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Stop only our child process at a confirmed synthetic boundary. */
async function interrupt(fixture, boundary, mode) {
  const child = fork(worker, [], {stdio: ['ignore','ignore','ignore','ipc'], execArgv: []});
  // Register before sending anything, and wait for actual process termination.
  const exited = once(child, 'exit');
  try {
    const ready = expectMarker(child, {ready: boundary}, exited);
    child.send({directory: fixture.directory, owner: fixture.owner, boundary});
    await ready;
    if (mode === 'fault') {
      const faulted = expectMarker(child, {faulted: boundary}, exited);
      child.send('fault');
      await faulted;
      assert.deepEqual(await exited, [23, null]);
    } else {
      assert.ok(child.kill('SIGKILL'), 'Owned child was not terminated');
      const [code, signal] = await exited;
      assert.equal(code, null);
      assert.equal(signal, 'SIGKILL');
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}

/** Save a complete logical SQLite database into a new owned file. */
async function saveDatabase(db, destination) {
  await backup(db, destination);
}

/** Both rollback-journal and WAL, all four boundaries, fault and kill. */
test('MFA-MIG-005-I01: interruption boundary and recovery', async t => {
  for (const journal of ['DELETE', 'WAL']) {
    for (const mode of ['fault', 'kill']) {
      for (const boundary of [1, 2, 3, 4]) {
        await t.test(journal + '/' + mode + '/' + boundary, async st => {
          const f = createFixture(st, journal);
          const before = withDb(f.database, readMigrationState);
          const saved = join(f.directory, 'before.sqlite');
          const source = new DatabaseSync(f.database);
          try { await saveDatabase(source, saved); }
          finally { source.close(); }
          await interrupt(f, boundary, mode);
          const actual = withDb(f.database, db => {
            assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
            assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
            return readMigrationState(db);
          });
          if (boundary < 4) {
            assertIdentical(before, actual);
          } else {
            // DDL has committed but its ledger has not: no release approval.
            withDb(f.database, assertTarget);
            assert.throws(() => assertPreserved(before, actual, target));
            assert.deepEqual(actual.data._prisma_migrations, before.data._prisma_migrations);
          }
          const restored = join(f.directory, 'restored.sqlite');
          copyFileSync(saved, restored);
          withDb(restored, db => {
            assertIdentical(before, readMigrationState(db));
            applySyntheticTarget(db);
            assertTarget(db);
            assertPreserved(before, readMigrationState(db), target);
          });
        });
      }
    }
  }
});

/** WAL-backed pre-publication recovery must include committed WAL-only changes. */
test('MFA-MIG-006-I02: consistent WAL backup and pre-publication restore', async t => {
  const f = createFixture(t, 'WAL');
  const writer = new DatabaseSync(f.database);
  const reader = new DatabaseSync(f.database);
  const saved = join(f.directory, 'before.sqlite');
  let before;
  try {
    writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
    reader.exec('BEGIN');
    const oldName = reader.prepare('SELECT name FROM "Item"').get().name;
    writer.exec(`UPDATE "Item" SET name='committed-in-wal'`);
    assert.equal(reader.prepare('SELECT name FROM "Item"').get().name, oldName);
    const progress = writer.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    assert.ok(progress.log > progress.checkpointed && statSync(f.database + '-wal').size > 32);
    before = readMigrationState(writer);
    await saveDatabase(writer, saved);
  } finally {
    reader.close();
    writer.close();
  }
  // Synthetic release/config/storage assets are saved alongside the DB.
  const assets = ['old-release.txt', 'config.txt', 'storage.txt'];
  for (const asset of assets) {
    writeFileSync(join(f.directory, asset), 'synthetic ' + asset, {flag: 'wx', mode: 0o600});
    copyFileSync(join(f.directory, asset), join(f.directory, 'backup-' + asset));
  }
  withDb(f.database, applySyntheticTarget);
  for (const asset of assets) writeFileSync(join(f.directory, asset), 'changed before publication');
  const restored = join(f.directory, 'restored.sqlite');
  copyFileSync(saved, restored);
  for (const asset of assets) {
    copyFileSync(join(f.directory, 'backup-' + asset), join(f.directory, 'restored-' + asset));
    assert.equal(readFileSync(join(f.directory, 'restored-' + asset), 'utf8'), 'synthetic ' + asset);
  }
  withDb(restored, db => {
    assertIdentical(before, readMigrationState(db));
    assert.equal(db.prepare('SELECT name FROM "Item"').get().name, 'committed-in-wal');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    // Rehearse applying the target only after the old-state comparison succeeds.
    applySyntheticTarget(db);
    assertTarget(db);
    assertPreserved(before, readMigrationState(db), target);
  });
});

/** Exercise a post-publication failure without restoring the stale backup. */
test('MFA-MIG-006-I03: preserve post-publication authentication and business writes', async t => {
  const f = createFixture(t, 'WAL');
  const beforeFile = join(f.directory, 'before.sqlite');
  const currentFile = join(f.directory, 'current.sqlite');
  const db = new DatabaseSync(f.database);
  let committed;
  try {
    db.exec('PRAGMA foreign_keys=ON');
    await saveDatabase(db, beforeFile);
    applySyntheticTarget(db);
    assertTarget(db);
    // Synthetic committed public operations; not actual auth or business API tests.
    const codes = JSON.parse(db.prepare('SELECT recoveryCodes FROM "User" WHERE id=?').get('mfa-r').recoveryCodes);
    assert.equal(codes.length, 2);
    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE "User" SET recoveryCodes=? WHERE id=?').run(JSON.stringify([codes[1]]), 'mfa-r');
    db.exec(`UPDATE "LoginChallenge" SET used=1 WHERE id='c-live';
      UPDATE "AuthSession" SET revokedAt='2026-12-24T00:00:00Z' WHERE id='s-live';
      UPDATE "MfaLoginAttempt" SET failCount=1 WHERE userId='mfa-r';
      UPDATE "Item" SET name='published-change' WHERE id='item'; COMMIT;`);
    committed = readMigrationState(db);
    await saveDatabase(db, currentFile);
  } finally { db.close(); }
  // Read the pre-publication backup only; it demonstrably cannot preserve these writes.
  const stale = new DatabaseSync(beforeFile, {readOnly: true});
  try {
    const old = readMigrationState(stale);
    assert.equal(JSON.parse(old.data.User.find(row => row.id === 'mfa-r').recoveryCodes).length, 2);
    assert.equal(old.data.AuthSession.find(row => row.id === 's-live').revokedAt, null);
    assert.equal(old.data.MfaLoginAttempt.find(row => row.userId === 'mfa-r').failCount, 0n);
    assert.notEqual(old.data.Item[0].name, 'published-change');
    assert.throws(() => assertIdentical(committed, old));
  } finally { stale.close(); }
  // Simulated repaired release reads the current preserved state, never the old backup.
  const forward = join(f.directory, 'forward.sqlite');
  copyFileSync(currentFile, forward);
  withDb(forward, current => {
    assertIdentical(committed, readMigrationState(current));
    assertTarget(current);
    assert.equal(JSON.parse(current.prepare('SELECT recoveryCodes FROM "User" WHERE id=?').get('mfa-r').recoveryCodes).length, 1);
    assert.ok(current.prepare('SELECT revokedAt FROM "AuthSession" WHERE id=?').get('s-live').revokedAt);
    assert.equal(current.prepare('SELECT failCount FROM "MfaLoginAttempt" WHERE userId=?').get('mfa-r').failCount, 1);
    assert.equal(current.prepare('SELECT name FROM "Item" WHERE id=?').get('item').name, 'published-change');
  });
  withDb(f.database, current => assertIdentical(committed, readMigrationState(current)));
});
