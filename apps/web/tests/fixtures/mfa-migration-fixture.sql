-- MFA-MIG-002: synthetic data for the historical 10-migration schema only.
-- Apply to a newly owned isolated DB, with foreign_keys enabled.
-- Recovery hashes are SHA-256 of synthetic MIG-r, MIG-r2, MIG-old,
-- MIG-lock, MIG-consumed and MIG-invalid; no real credentials.
INSERT INTO "User"(id,userId,passwordHash,userName,totpEnabled,totpSecretEnc,totpPendingSecretEnc,totpPendingAt,recoveryCodes,totpFailCount,lockUntil,lastLoginAt,updatedAt) VALUES
 ('mfa-r','mfa-r','synthetic-pw-r','R',1,'synthetic-secret-r',NULL,NULL,'["f47bba96b1684c8c3f83c55475cce203011c4c917aaabd12a6fb3515a8c09918","86ddad7ff31a8dcb463204c5acd733cde61c4236fbbefddff2a2924cb26c2b8d"]',2,NULL,'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z'),
 ('mfa-empty','mfa-empty','synthetic-pw-empty',NULL,1,'synthetic-secret-empty',NULL,NULL,'[]',1,NULL,NULL,'2026-01-02T00:00:00Z'),
 ('mfa-disabled','mfa-disabled','synthetic-pw-disabled',NULL,0,NULL,NULL,NULL,NULL,0,NULL,NULL,'2026-01-02T00:00:00Z'),
 ('mfa-pending','mfa-pending','synthetic-pw-pending',NULL,0,NULL,'synthetic-pending','2026-01-03T00:00:00Z',NULL,4,NULL,NULL,'2026-01-02T00:00:00Z'),
 ('mfa-old-lock','mfa-old-lock','synthetic-pw-old',NULL,1,'synthetic-secret-old',NULL,NULL,'["3078ad14da22db9d0c57322d6d277fc2fb49955947a5b6322f8d8934bba03add"]',5,'2099-01-01T00:00:00Z',NULL,'2026-01-02T00:00:00Z'),
 ('mfa-lock','mfa-lock','synthetic-pw-lock',NULL,1,'synthetic-secret-lock',NULL,NULL,'["f54cceb420574bc830276319a2d796b730650320fb0a3d436dda056f7648b49a"]',3,NULL,NULL,'2026-01-02T00:00:00Z');
INSERT INTO "User"(id,userId,passwordHash,totpEnabled,totpSecretEnc,recoveryCodes,updatedAt) VALUES
 ('mfa-f1','mfa-f1','synthetic-pw-1',1,'synthetic-secret-1','[]','2026-01-02T00:00:00Z'),
 ('mfa-f3','mfa-f3','synthetic-pw-3',1,'synthetic-secret-3','[]','2026-01-02T00:00:00Z'),
 ('mfa-f4','mfa-f4','synthetic-pw-4',1,'synthetic-secret-4','[]','2026-01-02T00:00:00Z');
INSERT INTO "MfaLoginAttempt"(userId,failCount,lockedUntil,updatedAt) VALUES
 ('mfa-r',0,NULL,'2026-01-02T00:00:00Z'),('mfa-empty',2,NULL,'2026-01-02T00:00:00Z'),
 ('mfa-old-lock',5,'2020-01-01T00:00:00Z','2026-01-02T00:00:00Z'),
 ('mfa-lock',5,'2099-01-01T00:00:00Z','2026-01-02T00:00:00Z'),
 ('mfa-f1',1,NULL,'2026-01-02T00:00:00Z'),('mfa-f3',3,NULL,'2026-01-02T00:00:00Z'),
 ('mfa-f4',4,NULL,'2026-01-02T00:00:00Z');
INSERT INTO "LoginChallenge"(id,userId,expiresAt,used) VALUES
 ('c-live','mfa-r','2099-01-01T00:00:00Z',0),('c-used','mfa-r','2099-01-01T00:00:00Z',1),
 ('c-expired','mfa-r','2020-01-01T00:00:00Z',0),('c-expired-used','mfa-r','2020-01-01T00:00:00Z',1),
 ('c-locked','mfa-lock','2099-01-01T00:00:00Z',0),('c-empty','mfa-empty','2099-01-01T00:00:00Z',0);
INSERT INTO "Device"(userId,deviceId,activePrefix,createdAt,lastUsedAt,credentialHash) VALUES
 ('mfa-r','device-r','prefix-r','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','synthetic-device-hash');
INSERT INTO "DevicePrefix"(userId,prefix,deviceId,allocatedAt,activatedAt) VALUES
 ('mfa-r','prefix-r','device-r','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
INSERT INTO "AuthSession"(id,userId,tokenHash,expiresAt,revokedAt,deviceId) VALUES
 ('s-live','mfa-r','synthetic-session-live','2099-01-01T00:00:00Z',NULL,'device-r'),
 ('s-revoked','mfa-r','synthetic-session-revoked','2099-01-01T00:00:00Z','2026-01-02T00:00:00Z',NULL),
 ('s-expired','mfa-r','synthetic-session-expired','2020-01-01T00:00:00Z',NULL,NULL);
INSERT INTO "MfaAuthEvent"(id,userId,challengeId,kind,codeHash,admissionId) VALUES
 (1,'mfa-r','c-used','ADMISSION','b618a945c937aa400966942307d1c7b60d0b10dd428a5bb9eecde0f52dc8ed81',NULL),
 (2,'mfa-r','c-used','REDEMPTION','b618a945c937aa400966942307d1c7b60d0b10dd428a5bb9eecde0f52dc8ed81',1),
 (3,'mfa-r','c-used','SUCCESS','b618a945c937aa400966942307d1c7b60d0b10dd428a5bb9eecde0f52dc8ed81',1),
 (4,'mfa-empty','c-empty','ADMISSION','5ddfa14091b4eafd4b616630678c2acad9d69b06f024f8bc7f80a7a3d248a6b7',NULL),
 (5,'mfa-empty','c-empty','FAILURE',NULL,4);
INSERT INTO "MfaRecoveryRedemption"(id,userId,codeHash,admissionId,eventId) VALUES ('old-redeem','mfa-r','b618a945c937aa400966942307d1c7b60d0b10dd428a5bb9eecde0f52dc8ed81',1,2);
INSERT INTO "BoxLocation"(userId,id,name,thumbs,createdAt,updatedAt,revision,contentHash,syncSeq) VALUES
 ('mfa-r','loc','Location','["image-ref"]','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z',9007199254740993,'hash-loc',10);
INSERT INTO "Box"(userId,id,code,name,locationId,tags,thumbs,createdAt,updatedAt,revision,contentHash,syncSeq) VALUES
 ('mfa-r','box','code','Box','loc','["tag"]','[]','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z',9007199254740994,'hash-box',11);
INSERT INTO "Item"(userId,id,boxId,name,tags,thumbs,meta,createdAt,updatedAt,deletedAt,revision,contentHash,syncSeq) VALUES
 ('mfa-r','item','box','Item','[]','["image-ref"]','{"n":1,"nullable":null}','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','2026-01-03T00:00:00Z',9007199254740995,'hash-item',12);
INSERT INTO "SyncSequence"(id,lastSeq) VALUES ('global',9007199254740995);
INSERT INTO "SyncChangeLog"(syncSeq,userId,entityType,entityId,revision,contentHash,deleted,payload,serverUpdatedAt) VALUES
 (12,'mfa-r','ITEM','item',9007199254740995,'hash-item',1,'{"id":"item"}','2026-01-03T00:00:00Z');
INSERT INTO "SyncHistoryBoundary"(userId,minValidCursor) VALUES ('mfa-r',9);
INSERT INTO "SyncConflict"(id,userId,entityType,entityId,clientBaseRevision,clientContentHash,clientPayload,serverRevisionAtConflict,serverContentHashAtConflict,serverPayloadAtConflict,updatedAt) VALUES
 ('conflict','mfa-r','ITEM','item',1,'hash-client','{}',2,'hash-server','{"id":"item"}','2026-01-02T00:00:00Z');
INSERT INTO "SyncPushReceipt"(userId,operationId,requestFingerprint,result) VALUES ('mfa-r','op','fingerprint','{"ok":true}');
INSERT INTO "RestoreLock"(userId,lockTokenHash,expiresAt,createdAt,renewedAt) VALUES
 ('mfa-r','synthetic-restore-hash','2099-01-01T00:00:00Z','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z');
INSERT INTO "RestoreApplyResult"(userId,applyId,requestDigest,status,committedAt) VALUES ('mfa-r','apply','digest','COMMITTED','2026-01-02T00:00:00Z');
INSERT INTO "FullResyncSnapshot"(snapshotId,userId,snapshotSeq,createdAt,expiresAt,status) VALUES
 ('snapshot','mfa-r',12,'2026-01-01T00:00:00Z','2099-01-01T00:00:00Z','ACTIVE');
INSERT INTO "FullResyncSnapshotEntity"(snapshotId,entityType,entityId,payload,revision,contentHash,syncSeq,serverUpdatedAt,deleted) VALUES
 ('snapshot','ITEM','item','{"id":"item"}',9007199254740995,'hash-item',12,'2026-01-02T00:00:00Z',0);
INSERT INTO "Theme"(id,userId,name,baseTheme,tokens,wallpaper,updatedAt) VALUES ('theme','mfa-r','Theme','dark','{"x":"red"}',NULL,'2026-01-02T00:00:00Z');
INSERT INTO "UserSetting"(userId,activeTheme,uiSettings,updatedAt) VALUES ('mfa-r','theme','{"x":true}','2026-01-02T00:00:00Z');
