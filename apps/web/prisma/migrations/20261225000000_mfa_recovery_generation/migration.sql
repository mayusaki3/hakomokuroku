-- Replace durable MFA event history with a per-user issuance generation.
-- All existing non-event rows remain unchanged.
BEGIN IMMEDIATE;
ALTER TABLE "User" ADD COLUMN "recoveryCodeGeneration" BIGINT NOT NULL DEFAULT 0;
DROP TABLE "MfaRecoveryRedemption";
DROP TABLE "MfaAuthEvent";
COMMIT;
