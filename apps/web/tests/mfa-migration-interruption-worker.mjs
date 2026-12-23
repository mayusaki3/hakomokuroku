/** MFA-MIG-005 diagnostic child: synthetic SQLite DDL only, never Prisma.
 * Invoked by the integration test over IPC, with an owned fixture marker.
 * Holds a precisely identified boundary until the parent kills it or orders
 * a deliberate SQL failure. No direct invocation or arbitrary DB URL.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';

assert.ok(process.send, 'Integration-test IPC required');
const steps = [
  'ALTER TABLE "User" ADD COLUMN "recoveryCodeGeneration" BIGINT NOT NULL DEFAULT 0',
  'DROP TABLE "MfaRecoveryRedemption"',
  'DROP TABLE "MfaAuthEvent"',
  'COMMIT',
];
let db;
const timer = setTimeout(() => process.exit(2), 15000);
process.once('message', command => {
  try {
    assert.ok(basename(command.directory).startsWith('.hakomokuroku-mig-recovery-'));
    const directory = realpathSync(command.directory);
    assert.equal(readFileSync(join(directory, 'owner'), 'utf8'), command.owner);
    const database = join(directory, 'working.sqlite');
    assert.equal(realpathSync(database), database);
    assert.ok(Number.isInteger(command.boundary) && command.boundary >= 1 && command.boundary <= 4);
    db = new DatabaseSync(database);
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    for (const sql of steps.slice(0, command.boundary)) db.exec(sql);
    // A fourth-boundary COMMIT deliberately precedes the synthetic ledger write.
    process.send({ready: command.boundary});
    process.once('message', action => {
      try {
        assert.equal(action, 'fault');
        // A real SQLite error; do not confuse an unexpected prior error with injection.
        let failed = false;
        try { db.exec('INSERT INTO "__synthetic_missing_table" VALUES (1)'); }
        catch (error) {
          assert.equal(error.code, 'ERR_SQLITE_ERROR');
          failed = true;
        }
        assert.ok(failed);
        if (command.boundary < 4) db.exec('ROLLBACK');
        db.close();
        clearTimeout(timer);
        process.send({faulted: command.boundary}, () => process.exit(23));
      } catch {
        process.exit(3);
      }
    });
  } catch {
    process.exit(3);
  }
});
