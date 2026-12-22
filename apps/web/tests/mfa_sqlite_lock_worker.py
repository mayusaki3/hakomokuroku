"""Hold a real SQLite write reservation in a runner-owned disposable DB.

No application rows are written. The worker is a separate process and always
rolls back before clean exit; a finite timeout protects the isolated test run.
"""
from pathlib import Path
import sqlite3
import sys
import time


def main(root_arg, control_arg):
    """Validate private fixture paths and hold BEGIN IMMEDIATE until released."""
    root = Path(root_arg).resolve(strict=True)
    control = Path(control_arg).resolve(strict=True)
    if (not root.name.startswith("hakomokuroku-mfa-snapshot-")
            or control.parent != root / "barriers"
            or (root / ".mfa-test-db").read_text(encoding="utf-8") != "isolated-mfa-test-v1"):
        raise ValueError("Not a runner-owned test fixture")
    path = root / "isolated.db"
    if path.is_symlink() or not path.is_file():
        raise ValueError("Invalid fixture database")
    db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True,
                         timeout=10, isolation_level=None)
    try:
        db.execute("BEGIN IMMEDIATE")
        (control / "sqlite-writer.ready").touch(exist_ok=False)
        deadline = time.monotonic() + 25
        while not (control / "sqlite-writer.release").is_file():
            if time.monotonic() >= deadline:
                raise TimeoutError("Writer release timed out")
            time.sleep(.02)
        db.execute("ROLLBACK")
    finally:
        db.close()


if __name__ == "__main__":
    main(*sys.argv[1:])
