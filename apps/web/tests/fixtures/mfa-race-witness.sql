-- MFA-RACE-027: install ONLY on a fresh, disposable, runner-owned test DB.
-- Each section is one SQLite statement. A future Prisma runner may split on
-- the exact "-- @statement" line (never split trigger bodies at semicolons).
-- No user credentials, recovery codes/hashes, or session tokens are recorded.
-- IDs below are synthetic fixture IDs; order is committed write order, not
-- admission order. The trigger insert participates in its source transaction.
-- @statement
CREATE TABLE "_MfaRaceWitness" (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    operation TEXT NOT NULL,
    userId TEXT NOT NULL,
    entityId TEXT NOT NULL,
    oldCount INTEGER,
    newCount INTEGER,
    oldLock DATETIME,
    newLock DATETIME
);
-- @statement
CREATE TRIGGER "_MfaRaceWitness_counter_insert"
AFTER INSERT ON "MfaLoginAttempt"
BEGIN
    INSERT INTO "_MfaRaceWitness"
        (operation,userId,entityId,newCount,newLock)
        VALUES ('counter_insert',NEW.userId,NEW.userId,NEW.failCount,NEW.lockedUntil);
END;
-- @statement
CREATE TRIGGER "_MfaRaceWitness_counter_update"
AFTER UPDATE ON "MfaLoginAttempt"
BEGIN
    INSERT INTO "_MfaRaceWitness"
        (operation,userId,entityId,oldCount,newCount,oldLock,newLock)
        VALUES ('counter_update',NEW.userId,NEW.userId,OLD.failCount,NEW.failCount,
                OLD.lockedUntil,NEW.lockedUntil);
END;
-- @statement
CREATE TRIGGER "_MfaRaceWitness_counter_delete"
AFTER DELETE ON "MfaLoginAttempt"
BEGIN
    INSERT INTO "_MfaRaceWitness"
        (operation,userId,entityId,oldCount,oldLock)
        VALUES ('counter_delete',OLD.userId,OLD.userId,OLD.failCount,OLD.lockedUntil);
END;
-- @statement
CREATE TRIGGER "_MfaRaceWitness_challenge_claim"
AFTER UPDATE OF used ON "LoginChallenge"
WHEN OLD.used = 0 AND NEW.used = 1
BEGIN
    INSERT INTO "_MfaRaceWitness" (operation,userId,entityId)
        VALUES ('challenge_claim',NEW.userId,NEW.id);
END;
-- @statement
CREATE TRIGGER "_MfaRaceWitness_session_insert"
AFTER INSERT ON "AuthSession"
BEGIN
    INSERT INTO "_MfaRaceWitness" (operation,userId,entityId)
        VALUES ('session_insert',NEW.userId,NEW.id);
END;
