/** MFA-MIG-001..003 independent oracle tests on historical SQL and synthetic transitions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationState, assertTarget, assertPreserved, assertIdentical } from './mfa-migration-oracle.mjs';

const root = fileURLToPath(new URL('../prisma/migrations/', import.meta.url));
const fixture = readFileSync(new URL('./fixtures/mfa-migration-fixture.sql', import.meta.url), 'utf8');
const target = {migration_name: 'synthetic_target', checksum: 'synthetic-checksum'};
const history = JSON.parse(readFileSync(new URL('./fixtures/mfa-migration-history.json', import.meta.url), 'utf8'));

/** Build the old SQLite schema from the first ten actual migration SQL scripts.
 * Ledger is synthetic here: this self-test is not Prisma migrate deploy.
 */
function oldDb(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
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
  return db;
}

/** Simulated correct transition used only to test the oracle, not a release migration. */
function simulatedTarget(db, column = '"recoveryCodeGeneration" BIGINT NOT NULL DEFAULT 0') {
  db.exec('ALTER TABLE "User" ADD COLUMN ' + column);
  db.exec('DROP TABLE "MfaRecoveryRedemption"; DROP TABLE "MfaAuthEvent"');
  db.prepare('INSERT INTO "_prisma_migrations" VALUES (?,?,?, ?,NULL,1)')
    .run('target-id', target.migration_name, target.checksum, 'new-finished');
}

test('MFA-MIG-002-O01: historical fixture and valid synthetic transition preserve all tables', t => {
  const db = oldDb(t);
  const before = readMigrationState(db);
  // Every retained application table has data, including references and int64 values.
  assert.equal(Object.keys(before.data).filter(x => !['sqlite_sequence','_prisma_migrations'].includes(x)).length, 22);
  assert.ok(Object.entries(before.data).filter(([name]) => !['sqlite_sequence','_prisma_migrations'].includes(name)).every(([, rows]) => rows.length > 0));
  simulatedTarget(db);
  assertTarget(db);
  assertPreserved(before, readMigrationState(db), target);
  db.exec(`INSERT INTO "User"(id,userId,passwordHash,updatedAt) VALUES ('fresh','fresh','synthetic','2026-01-01')`);
  const statement = db.prepare('SELECT recoveryCodeGeneration FROM "User" WHERE id=?');
  statement.setReadBigInts(true);
  assert.equal(statement.get('fresh').recoveryCodeGeneration, 0n);
});
test('MFA-MIG-001-O02: absent/incorrect generation, nonzero generation and legacy/observer artifact fail', t => {
  for (const column of ['"recoveryCodeGeneration" INTEGER NOT NULL DEFAULT 0',
    '"recoveryCodeGeneration" BIGINT DEFAULT 0', '"recoveryCodeGeneration" BIGINT NOT NULL DEFAULT 1']) {
    const db = oldDb(t);
    simulatedTarget(db, column);
    assert.throws(() => assertTarget(db));
  }
  const base = oldDb(t);
  assert.throws(() => assertTarget(base));
  simulatedTarget(base);
  base.exec('UPDATE "User" SET recoveryCodeGeneration=1');
  assert.throws(() => assertTarget(base));
  base.exec('UPDATE "User" SET recoveryCodeGeneration=0; CREATE TABLE "_MfaRaceWitness"(id TEXT)');
  assert.throws(() => assertTarget(base));
  base.exec('DROP TABLE "_MfaRaceWitness"; CREATE TABLE "MfaAuthEvent"(id TEXT)');
  assert.throws(() => assertTarget(base));
});
test('MFA-MIG-003-O03: unexpected data, schema, reference and ledger changes fail', t => {
  for (const change of [
    'UPDATE "User" SET recoveryCodes=NULL WHERE id=\'mfa-r\'',
    'UPDATE "Item" SET revision=9007199254740996',
    'DELETE FROM "SyncPushReceipt"',
    'DROP INDEX "AuthSession_expiresAt_idx"',
    'CREATE TABLE "unexpected"(id TEXT)',
    'UPDATE "_prisma_migrations" SET checksum=\'changed\' WHERE migration_name=\'synthetic_target\'',
    'UPDATE "_prisma_migrations" SET finished_at=NULL WHERE migration_name=\'synthetic_target\'',
    'UPDATE "_prisma_migrations" SET rolled_back_at=\'x\' WHERE migration_name=\'synthetic_target\'',
    'UPDATE "_prisma_migrations" SET applied_steps_count=0 WHERE migration_name=\'synthetic_target\'',
    'DELETE FROM "_prisma_migrations" WHERE migration_name=\'synthetic_target\'',
    'UPDATE "_prisma_migrations" SET checksum=\'changed\' WHERE migration_name<>\'synthetic_target\'',
    'INSERT INTO sqlite_sequence VALUES (\'unexpected\', 1)',
  ]) {
    const db = oldDb(t);
    const before = readMigrationState(db);
    simulatedTarget(db);
    db.exec(change);
    assert.throws(() => assertPreserved(before, readMigrationState(db), target));
  }
  const db = oldDb(t);
  simulatedTarget(db);
  db.exec('PRAGMA foreign_keys=OFF; UPDATE "Item" SET boxId=\'missing\'');
  assert.throws(() => assertTarget(db));
});
test('MFA-MIG-003-O04: SQLite storage classes and duplicate rows are preserved', t => {
  const db = oldDb(t);
  // A synthetic oracle-only table (not an application schema change).
  db.exec(`CREATE TABLE "oracle_types"(value);
    INSERT INTO "oracle_types" VALUES (x'0011'), (1), (1.0), ('1'), (NULL), (1)`);
  const before = readMigrationState(db);
  simulatedTarget(db);
  assertTarget(db);
  assertPreserved(before, readMigrationState(db), target);
  db.exec('UPDATE "oracle_types" SET value=1 WHERE typeof(value)=\'real\'');
  assert.throws(() => assertPreserved(before, readMigrationState(db), target));
});

test('MFA-MIG-004-O05: rerun comparison retains nonzero generation and original ledger', t => {
  const db = oldDb(t);
  simulatedTarget(db);
  db.exec('UPDATE "User" SET recoveryCodeGeneration=7 WHERE id=\'mfa-r\'');
  const before = readMigrationState(db);
  // Different row order is not a difference; duplicates remain significant.
  const reordered = structuredClone(before);
  for (const name of Object.keys(reordered.data)) reordered.data[name].reverse();
  assertIdentical(before, reordered);
  for (const sql of [
    'UPDATE "User" SET recoveryCodeGeneration=0 WHERE id=\'mfa-r\'',
    'UPDATE "_prisma_migrations" SET finished_at=\'changed\'',
    'DROP INDEX "AuthSession_expiresAt_idx"',
  ]) {
    db.exec('SAVEPOINT negative');
    db.exec(sql);
    assert.throws(() => assertIdentical(before, readMigrationState(db)));
    db.exec('ROLLBACK TO negative; RELEASE negative');
  }
  const missing = structuredClone(before);
  delete missing.data.User;
  assert.throws(() => assertIdentical(before, missing));
});

test('MFA-MIG-002-O06: actual target SQL preserves the seeded historical database', t => {
  const db = oldDb(t);
  const before = readMigrationState(db);
  const name = '20261225000000_mfa_recovery_generation';
  const sql = readFileSync(join(root, name, 'migration.sql'));
  const migration = { migration_name: name, checksum: createHash('sha256').update(sql).digest('hex') };
  db.exec(sql.toString('utf8'));
  // Simulated ledger solely for the oracle: Prisma deploy/status is separately gated.
  db.prepare('INSERT INTO "_prisma_migrations" VALUES (?,?,?, ?,NULL,1)')
    .run('actual-sql-target', name, migration.checksum, 'new-finished');
  assertTarget(db);
  assertPreserved(before, readMigrationState(db), migration);
});
