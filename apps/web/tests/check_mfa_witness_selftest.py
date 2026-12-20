"""MFA-RACE-027: SQLite observer contract against disposable migration DBs.

Run: python apps/web/tests/check_mfa_witness_selftest.py
No external DB path, Prisma dependency or service is required. Only synthetic
fixtures are used. The same SQL will be installed by the HTTP test runner.
"""
import multiprocessing
from pathlib import Path
import sqlite3
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
WITNESS = ROOT / "tests" / "fixtures" / "mfa-race-witness.sql"
STAMP = "2026-01-01T00:00:00Z"
LOCK = "2026-01-01T00:15:00Z"
USER = "fixture-u"
CHALLENGE = "fixture-c"
SESSION = "fixture-s"
TOKEN = "synthetic-token-hash-not-for-witness"


def connect(path):
    """Open a new isolated connection with FK checking and bounded lock wait."""
    db = sqlite3.connect(path, timeout=10, isolation_level=None)
    db.execute("PRAGMA foreign_keys=ON")
    return db


def make_db(path, journal):
    """Apply the repository migration scripts on a newly owned DB (not Prisma ledger)."""
    db = connect(path)
    try:
        for migration in sorted((ROOT / "prisma" / "migrations").glob("*/migration.sql")):
            db.executescript(migration.read_text(encoding="utf-8"))
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute(f"PRAGMA journal_mode={journal}").fetchone()[0].upper() == journal
        db.execute('INSERT INTO "User"(id,userId,passwordHash,updatedAt) VALUES (?,?,?,?)',
                   (USER, USER, "synthetic-password-hash", STAMP))
        db.execute('INSERT INTO "LoginChallenge"(id,userId,expiresAt) VALUES (?,?,?)',
                   (CHALLENGE, USER, LOCK))
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    finally:
        db.close()


def seed_attempt(db):
    """Seed the counter before witness installation; baseline is not an auth event."""
    db.execute('INSERT INTO "MfaLoginAttempt"(userId,failCount,updatedAt) VALUES (?,?,?)',
               (USER, 0, STAMP))


def rows(db):
    """Read only observed synthetic IDs and transitions in committed sequence."""
    return db.execute(
        'SELECT seq, operation, userId, entityId, oldCount, newCount, oldLock, newLock '
        'FROM "_MfaRaceWitness" ORDER BY seq'
    ).fetchall()


def install(db):
    """Install the exact observer statements, in a runner-owned DB only."""
    db.executescript(WITNESS.read_text(encoding="utf-8"))


def failure(db):
    """Synthetic counter increment; not an implementation of the auth route."""
    db.execute('UPDATE "MfaLoginAttempt" SET failCount=failCount+1 WHERE userId=?', (USER,))


def success(db, reset_first=True):
    """Synthetic atomic success; both write orders must be observable."""
    if reset_first:
        db.execute('UPDATE "MfaLoginAttempt" SET failCount=0,lockedUntil=NULL WHERE userId=?', (USER,))
    db.execute('UPDATE "LoginChallenge" SET used=1 WHERE id=?', (CHALLENGE,))
    db.execute('INSERT INTO "AuthSession"(id,userId,tokenHash,expiresAt) VALUES (?,?,?,?)',
               (SESSION, USER, TOKEN, LOCK))
    if not reset_first:
        db.execute('UPDATE "MfaLoginAttempt" SET failCount=0,lockedUntil=NULL WHERE userId=?', (USER,))


def worker(path, operation, ready, release, reset_first):
    """Start independently; parent controls release or releases both concurrently."""
    db = connect(path)
    try:
        ready.set()
        if not release.wait(10):
            raise TimeoutError("worker release timed out")
        db.execute("BEGIN IMMEDIATE")
        if operation == "failure":
            failure(db)
        else:
            success(db, reset_first)
        db.execute("COMMIT")
    finally:
        db.close()


class WitnessTests(unittest.TestCase):
    """Run witness checks in DELETE and WAL modes using fresh databases."""

    def test_027_W01_counter_and_claim_transitions(self):
        """MFA-RACE-027-W01: every observed transition, including zero reset."""
        for journal in ("DELETE", "WAL"):
            with self.subTest(journal=journal), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "test.db"
                make_db(path, journal)
                db = connect(path)
                try:
                    install(db)
                    seed_attempt(db)
                    db.execute('UPDATE "MfaLoginAttempt" SET failCount=1,lockedUntil=? WHERE userId=?',
                               (LOCK, USER))
                    db.execute('UPDATE "MfaLoginAttempt" SET failCount=0,lockedUntil=NULL WHERE userId=?',
                               (USER,))
                    db.execute("BEGIN IMMEDIATE")
                    success(db)
                    db.execute("COMMIT")
                    db.execute('UPDATE "LoginChallenge" SET used=1 WHERE id=?', (CHALLENGE,))
                    db.execute('DELETE FROM "MfaLoginAttempt" WHERE userId=?', (USER,))
                    expected = [
                        ("counter_insert", USER, USER, None, 0, None, None),
                        ("counter_update", USER, USER, 0, 1, None, LOCK),
                        ("counter_update", USER, USER, 1, 0, LOCK, None),
                        ("counter_update", USER, USER, 0, 0, None, None),
                        ("challenge_claim", USER, CHALLENGE, None, None, None, None),
                        ("session_insert", USER, SESSION, None, None, None, None),
                        ("counter_delete", USER, USER, 0, None, None, None),
                    ]
                    actual = rows(db)
                    self.assertEqual([r[1:] for r in actual], expected)
                    self.assertEqual([r[0] for r in actual], sorted(set(r[0] for r in actual)))
                    self.assertNotIn(TOKEN, repr(actual))
                    columns = [r[1] for r in db.execute('PRAGMA table_info("_MfaRaceWitness")')]
                    self.assertEqual(columns, ["seq", "operation", "userId", "entityId",
                                               "oldCount", "newCount", "oldLock", "newLock"])
                finally:
                    db.close()

    def test_027_W02_rollback_no_witness(self):
        """MFA-RACE-027-W02: another reader sees only commits, all trigger writes roll back."""
        for journal in ("DELETE", "WAL"):
            with self.subTest(journal=journal), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "test.db"
                make_db(path, journal)
                db, reader = connect(path), connect(path)
                try:
                    seed_attempt(db)
                    install(db)
                    db.execute("BEGIN IMMEDIATE")
                    failure(db)
                    success(db)
                    db.execute('DELETE FROM "MfaLoginAttempt" WHERE userId=?', (USER,))
                    seed_attempt(db)
                    self.assertEqual(len(rows(db)), 6)
                    self.assertEqual(rows(reader), [])
                    db.execute("ROLLBACK")
                    self.assertEqual(rows(reader), [])
                    self.assertEqual(reader.execute('SELECT failCount FROM "MfaLoginAttempt"').fetchall(), [(0,)])
                    self.assertEqual(reader.execute('SELECT used FROM "LoginChallenge"').fetchall(), [(0,)])
                    self.assertEqual(reader.execute('SELECT count(*) FROM "AuthSession"').fetchone(), (0,))
                    failure(db)
                    self.assertEqual([r[1:] for r in rows(reader)],
                                     [("counter_update", USER, USER, 0, 1, None, None)])
                finally:
                    db.close()
                    reader.close()

    def test_027_W03_cross_process_order(self):
        """MFA-RACE-027-W03: failure-first, success-first, and concurrent writers."""
        context = multiprocessing.get_context("spawn")
        for journal in ("DELETE", "WAL"):
            for mode in ("failure-first", "success-first", "simultaneous"):
                for reset_first in (True, False):
                    with self.subTest(journal=journal, mode=mode, reset_first=reset_first), tempfile.TemporaryDirectory() as directory:
                        path = Path(directory) / "test.db"
                        make_db(path, journal)
                        db = connect(path)
                        children = []
                        try:
                            seed_attempt(db)
                            install(db)
                            ready = [context.Event(), context.Event()]
                            permits = [context.Event(), context.Event()]
                            for index, operation in enumerate(("failure", "success")):
                                child = context.Process(target=worker, args=(path, operation, ready[index], permits[index], reset_first))
                                child.start()
                                children.append(child)
                            self.assertTrue(all(signal.wait(10) for signal in ready))
                            if mode == "simultaneous":
                                for permit in permits:
                                    permit.set()
                            else:
                                first = 0 if mode == "failure-first" else 1
                                permits[first].set()
                                children[first].join(15)
                                self.assertEqual(children[first].exitcode, 0)
                                self.assertEqual(db.execute('SELECT failCount FROM "MfaLoginAttempt"').fetchone(),
                                                 (1 if first == 0 else 0,))
                                permits[1-first].set()
                            for child in children:
                                child.join(15)
                                self.assertEqual(child.exitcode, 0)
                            actual = rows(db)
                            operations = [r[1] for r in actual]
                            self.assertEqual(len(actual), 4)
                            self.assertEqual([r[0] for r in actual], sorted(set(r[0] for r in actual)))
                            increments = [i for i, r in enumerate(actual)
                                          if r[1] == "counter_update" and r[5] == r[4]+1]
                            self.assertEqual(len(increments), 1)
                            claim = operations.index("challenge_claim")
                            self.assertEqual(operations[claim+1], "session_insert")
                            reset = claim - 1 if reset_first else claim + 2
                            self.assertEqual(operations[reset], "counter_update")
                            self.assertEqual(actual[reset][5], 0)
                            # The entire success transaction must be contiguous;
                            # classify success by claim/session, not reset alone.
                            success_indices = {claim, claim+1, reset}
                            self.assertEqual(success_indices, set(range(min(success_indices), max(success_indices)+1)))
                            self.assertNotIn(increments[0], success_indices)
                            final = int(increments[0] > max(success_indices))
                            if mode != "simultaneous":
                                self.assertEqual(final, int(mode == "success-first"))
                            self.assertEqual(db.execute('SELECT failCount FROM "MfaLoginAttempt"').fetchone(), (final,))
                            self.assertEqual(db.execute('SELECT used FROM "LoginChallenge"').fetchone(), (1,))
                            self.assertEqual(db.execute('SELECT count(*) FROM "AuthSession"').fetchone(), (1,))
                        finally:
                            for child in children:
                                if child.is_alive():
                                    child.terminate()
                                child.join(5)
                            db.close()

    def test_027_W04_uninstrumented_schema(self):
        """MFA-RACE-027-W04: migrations alone never create test observer artifacts."""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test.db"
            make_db(path, "DELETE")
            db = connect(path)
            try:
                self.assertEqual(db.execute(
                    "SELECT name FROM sqlite_schema WHERE name LIKE '_MfaRaceWitness%'"
                ).fetchall(), [])
                seed_attempt(db)
                failure(db)
                db.execute("BEGIN IMMEDIATE")
                success(db)
                db.execute("COMMIT")
                self.assertEqual(db.execute('SELECT failCount FROM "MfaLoginAttempt"').fetchone(), (0,))
            finally:
                db.close()


    def test_027_W05_counter_absent_and_lock_rollover(self):
        """MFA-RACE-027-W05: success without counter row and 5-to-1 failure transition."""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test.db"
            make_db(path, "DELETE")
            db = connect(path)
            try:
                install(db)
                db.execute("BEGIN IMMEDIATE")
                success(db, reset_first=False)
                db.execute("COMMIT")
                self.assertEqual([r[1] for r in rows(db)], ["challenge_claim", "session_insert"])
                seed_attempt(db)
                db.execute('UPDATE "MfaLoginAttempt" SET failCount=5,lockedUntil=? WHERE userId=?',
                           (LOCK, USER))
                db.execute('UPDATE "MfaLoginAttempt" SET failCount=1,lockedUntil=NULL WHERE userId=?',
                           (USER,))
                self.assertEqual(rows(db)[-1][1:],
                                 ("counter_update", USER, USER, 5, 1, LOCK, None))
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
