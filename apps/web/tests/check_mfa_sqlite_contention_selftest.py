"""Independent MFA-RACE-016 SQLite checks; not HTTP route verification."""
import multiprocessing
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

from check_mfa_witness_selftest import (
    CHALLENGE, USER, connect, failure, install, make_db, rows, seed_attempt, success,
)

WORKER = Path(__file__).with_name("mfa_sqlite_lock_worker.py")


def uncommitted_writer(path, candidate, ready):
    """Write a real transaction and signal before commit; parent kills process."""
    db = connect(path)
    try:
        db.execute("BEGIN IMMEDIATE")
        (success if candidate == "R" else failure)(db)
        ready.set()
        time.sleep(30)
        db.execute("COMMIT")
    finally:
        db.close()


class ContentionTests(unittest.TestCase):
    def test_016_L01_real_writer_lock(self):
        """An independent worker actually excludes another SQLite writer."""
        for journal in ("DELETE", "WAL"):
            with self.subTest(journal=journal), tempfile.TemporaryDirectory(
                    prefix="hakomokuroku-mfa-snapshot-") as directory:
                root = Path(directory)
                path = root / "isolated.db"
                make_db(path, journal)
                control = root / "barriers" / "test"
                control.mkdir(parents=True)
                (root / ".mfa-test-db").write_text("isolated-mfa-test-v1", encoding="utf-8")
                child = subprocess.Popen([sys.executable, str(WORKER), str(root), str(control)],
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                db = connect(path)
                try:
                    deadline = time.monotonic() + 10
                    while not (control / "sqlite-writer.ready").exists():
                        self.assertIsNone(child.poll())
                        self.assertLess(time.monotonic(), deadline)
                        time.sleep(.02)
                    db.execute("PRAGMA busy_timeout=0")
                    with self.assertRaises(sqlite3.OperationalError) as error:
                        db.execute("BEGIN IMMEDIATE")
                    self.assertEqual(error.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)
                    (control / "sqlite-writer.release").touch(exist_ok=False)
                    self.assertEqual(child.wait(timeout=10), 0)
                    db.execute("BEGIN IMMEDIATE")
                    db.execute("ROLLBACK")
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=5)
                    db.close()

    def test_016_L02_kill_uncommitted_writer(self):
        """A killed writer rolls back both synthetic auth rows and witness."""
        context = multiprocessing.get_context("spawn")
        for journal in ("DELETE", "WAL"):
            for candidate in ("R", "X"):
                with self.subTest(journal=journal, candidate=candidate), tempfile.TemporaryDirectory() as directory:
                    path = Path(directory) / "isolated.db"
                    make_db(path, journal)
                    db = connect(path)
                    seed_attempt(db)
                    install(db)
                    db.close()
                    ready = context.Event()
                    child = context.Process(target=uncommitted_writer, args=(path, candidate, ready))
                    child.start()
                    try:
                        self.assertTrue(ready.wait(10))
                        reader = connect(path)
                        try:
                            self.assertEqual(rows(reader), [])
                        finally:
                            reader.close()
                        child.kill()
                        child.join(5)
                        self.assertFalse(child.is_alive())
                        self.assertNotEqual(child.exitcode, 0)
                        db = connect(path)
                        try:
                            self.assertEqual(rows(db), [])
                            self.assertEqual(db.execute('SELECT failCount FROM "MfaLoginAttempt" WHERE userId=?', (USER,)).fetchone(), (0,))
                            self.assertEqual(db.execute('SELECT used FROM "LoginChallenge" WHERE id=?', (CHALLENGE,)).fetchone(), (0,))
                            self.assertEqual(db.execute('SELECT count(*) FROM "AuthSession"').fetchone(), (0,))
                            # Confirm a new writer is usable after recovery.
                            db.execute("BEGIN IMMEDIATE")
                            failure(db)
                            db.execute("COMMIT")
                            self.assertEqual(len(rows(db)), 1)
                        finally:
                            db.close()
                    finally:
                        if child.is_alive():
                            child.kill()
                        child.join(5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
