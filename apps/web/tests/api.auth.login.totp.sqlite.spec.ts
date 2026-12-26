import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

// Must be invoked only by the isolated-db launcher. Never run against dev.db.
const dbUrl = process.env.DATABASE_URL ?? '';
if (process.env.MFA_ISOLATED_TEST !== '1' ||
    !dbUrl.includes('hakomokuroku-mfa-api-')) {
  throw new Error('Refusing to run MFA integration tests outside isolated SQLite database');
}

vi.mock('@/server/crypto', async importOriginal => {
  const original = await importOriginal<typeof import('@/server/crypto')>();
  return { ...original, decryptStr: async () => 'JBSWY3DPEHPK3PXP' };
});
vi.mock('otplib', () => ({
  authenticator: { check: (code: string) => code === '123456' },
}));
const deviceTestState = vi.hoisted(() => ({ fail: false }));
vi.mock('@/server/device-login', () => ({
  DEVICE_COOKIE: 'hk_device',
  deviceCookieOptions: () => ({ path: '/', httpOnly: true }),
  attachLoginDevice: async () => {
    if (deviceTestState.fail) throw new Error('TEST_DEVICE_FAILURE');
    return 'isolated-device';
  },
}));

const db = new PrismaClient({ datasources: { db: { url: dbUrl } } });

/** Observe only actual interactive Prisma calls in this isolated test file.
 * No fabricated engine errors, runtime hook, or timed lock-release guess.
 */
type Observation = { attempts: number; errors: unknown[]; onReject?: (error: unknown, attempt: number) => void | Promise<void> };
let activeObservation: Observation | undefined;
const observedPrisma = new Proxy(db, {
  get(target, key) {
    if (key === '$transaction') {
      return async <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> => {
        const observation = activeObservation;
        const attempt = observation ? ++observation.attempts : 0;
        try {
          return await target.$transaction(callback);
        } catch (error) {
          if (observation) {
            observation.errors.push(error);
            await observation.onReject?.(error, attempt);
          }
          throw error;
        }
      };
    }
    return Reflect.get(target, key, target);
  },
});
vi.mock('@/server/prisma', () => ({ prisma: observedPrisma }));

/** Limit observation to one awaited action, including all retries. */
async function observeTransactions<T>(observation: Observation, action: () => Promise<T>): Promise<T> {
  if (activeObservation) throw new Error('Nested transaction observation');
  activeObservation = observation;
  try { return await action(); }
  finally { activeObservation = undefined; }
}

/** New independent SQLite writer on the exact runner-owned file. */
function openHolder() {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
  };
  if (!dbUrl.startsWith('file:') || !dbUrl.endsWith('/isolated.db')) {
    throw new Error('Refusing unexpected isolated DB URL');
  }
  return new DatabaseSync(dbUrl.slice('file:'.length));
}

const { POST } = await import('../src/app/api/auth/login/totp/route');
const { mfaWriteTransaction } = await import('../src/server/mfa-write-transaction');
const { isMfaLoginLocked, recordMfaLoginFailure } = await import('../src/server/mfa-login-attempt');
function request(challengeId: string, code: string, recoveryCode?: string): Request {
  return new Request('http://localhost/api/auth/login/totp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId, code, ...(recoveryCode ? { recoveryCode } : {}) }),
  });
}
async function user(id: string) {
  return db.user.create({
    data: { id, userId: id, passwordHash: 'isolated-test', isActive: true,
      totpEnabled: true, totpSecretEnc: 'mock-encrypted' },
  });
}
async function challenge(id: string, userId: string) {
  await db.loginChallenge.create({
    data: { id, userId, expiresAt: new Date(Date.now() + 600000) },
  });
}

/**
 * Capture complete persisted auth state for a synthetic user.
 * Compare only in the test; never print tokens, hashes or secret fields.
 */
async function authSnapshot(id: string) {
  const [user, challenges, attempt, sessions] = await Promise.all([
    db.user.findUniqueOrThrow({ where: { id } }),
    db.loginChallenge.findMany({ where: { userId: id }, orderBy: { id: 'asc' } }),
    db.mfaLoginAttempt.findUnique({ where: { userId: id } }),
    db.authSession.findMany({ where: { userId: id }, orderBy: { id: 'asc' } }),
  ]);
  return { user, challenges, attempt, sessions };
}

/**
 * Require an actual Prisma request error; log only bounded, non-sensitive
 * identifiers. An observed code is not a retry classification.
 */
function reportEngineError(id: string, error: unknown, phase: string, calls: number) {
  if (!(error instanceof Error)) throw new Error('Expected Prisma request rejection');
  expect(['PrismaClientKnownRequestError', 'PrismaClientUnknownRequestError']).toContain(error.name);
  const details = error as Error & { code?: unknown; meta?: { code?: unknown } };
  const code = typeof details.code === 'string' && /^P\d{4}$/.test(details.code)
    ? details.code : null;
  const engine = details.meta?.code;
  const engineCode = typeof engine === 'string' && /^[A-Z0-9_]{1,32}$/.test(engine)
    ? engine : typeof engine === 'number' && Number.isSafeInteger(engine) ? engine : null;
  console.log(JSON.stringify({ id, name: error.name, code, engineCode, phase, calls }));
}

describe('MFA API with isolated SQLite (no Prisma mock)', () => {
  beforeAll(async () => {
    await user('mfa_api_a');
    await user('mfa_api_b');
    await challenge('a1', 'mfa_api_a');
    await challenge('b1', 'mfa_api_b');
  });
  afterAll(async () => { await db.$disconnect(); });

  it('concurrent 5 failures count once each and lock user A', async () => {
    const responses = await Promise.allSettled(
      Array.from({ length: 5 }, () => POST(request('a1', '000000'))),
    );
    const statuses = responses.map(result =>
      result.status === 'fulfilled' ? result.value.status : 'rejected');
    const attempt = await db.mfaLoginAttempt.findUnique({ where: { userId: 'mfa_api_a' } });
    console.log('API concurrent statuses:', statuses);
    console.log('API concurrent state:', attempt?.failCount, attempt?.lockedUntil?.toISOString());
    expect(statuses.sort()).toEqual([400, 400, 400, 400, 429]);
    expect(attempt?.failCount).toBe(5);
    expect(attempt?.lockedUntil?.getTime()).toBeGreaterThan(Date.now());
    expect((await POST(request('a1', '123456'))).status).toBe(429);
  });

  it('concurrent failures across distinct challenges share one user lock', async () => {
    await user('mfa_api_multi');
    const ids = Array.from({ length: 5 }, (_, i) => `multi${i + 1}`);
    for (const id of ids) await challenge(id, 'mfa_api_multi');
    const statuses = await Promise.all(ids.map(async id =>
      (await POST(request(id, '000000'))).status));
    expect(statuses.sort()).toEqual([400, 400, 400, 400, 429]);
    const attempt = await db.mfaLoginAttempt.findUniqueOrThrow({
      where: { userId: 'mfa_api_multi' },
    });
    expect(attempt.failCount).toBe(5);
    expect(attempt.lockedUntil?.getTime()).toBeGreaterThan(Date.now());
    for (const id of ids) {
      expect((await db.loginChallenge.findUniqueOrThrow({ where: { id } })).used).toBe(false);
    }
  });

  it('a recovery code is consumed at most once across concurrent challenges', async () => {
    const id = 'mfa_api_recovery';
    const code = 'ISOLATED-RECOVERY-CODE';
    const hash = createHash('sha256').update(code).digest('hex');
    await user(id);
    await db.user.update({ where: { id }, data: { recoveryCodes: [hash] } });
    await challenge('recovery1', id);
    await challenge('recovery2', id);
    const statuses = await Promise.all([
      POST(request('recovery1', '000000', code)),
      POST(request('recovery2', '000000', code)),
    ]).then(responses => responses.map(response => response.status));
    console.log('Recovery concurrent statuses:', statuses);
    expect(statuses.filter(status => status === 200)).toHaveLength(1);
    const loserStatus = statuses.find(status => status !== 200);
    // Non-controlled scheduling can admit the loser before or after the winner.
    // I2's controlled snapshot runner distinguishes these two outcomes exactly.
    expect([400, 404]).toContain(loserStatus);
    expect((await db.mfaLoginAttempt.findUnique({ where: { userId: id } }))?.failCount ?? 0)
      .toBe(loserStatus === 400 ? 1 : 0);
    expect((await db.authSession.count({ where: { userId: id } }))).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id } })).recoveryCodes).toEqual([]);
    const challenges = await db.loginChallenge.findMany({ where: { userId: id } });
    expect(challenges.filter(challenge => challenge.used)).toHaveLength(1);
  });

  it('invalid challenge does not increase MFA failure count', async () => {
    await user('mfa_api_invalid');
    await challenge('invalid-used', 'mfa_api_invalid');
    await challenge('invalid-expired', 'mfa_api_invalid');
    await db.loginChallenge.update({ where: { id: 'invalid-used' }, data: { used: true } });
    await db.loginChallenge.update({ where: { id: 'invalid-expired' },
      data: { expiresAt: new Date(Date.now() - 1000) } });
    const malformed = new Request('http://localhost/api/auth/login/totp', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{invalid',
    });
    expect((await POST(malformed)).status).toBe(400);
    expect((await POST(request('invalid-used', '000000'))).status).toBe(404);
    expect((await POST(request('invalid-expired', '000000'))).status).toBe(404);
    expect(await db.mfaLoginAttempt.findUnique({ where: { userId: 'mfa_api_invalid' } })).toBeNull();
  });

  it('device attach failure revokes newly issued session', async () => {
    const id = 'mfa_api_device_failure';
    await user(id);
    await challenge('device-failure1', id);
    deviceTestState.fail = true;
    let response: Response;
    try {
      response = await POST(request('device-failure1', '123456'));
    } finally {
      deviceTestState.fail = false;
    }
    expect(response.status).toBe(500);
    expect(response.headers.get('set-cookie')).toBeNull();
    const sessions = await db.authSession.findMany({ where: { userId: id } });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].revokedAt).not.toBeNull();
    expect(await db.mfaLoginAttempt.findUnique({ where: { userId: id } })).toBeNull();
  });

  it('lock expiry is exclusive at the exact millisecond boundary', async () => {
    const id = 'mfa_api_boundary';
    await user(id);
    const expiry = new Date('2026-10-15T00:15:00.000Z');
    await db.mfaLoginAttempt.create({
      data: { userId: id, failCount: 5, lockedUntil: expiry },
    });
    expect(await isMfaLoginLocked(id, new Date(expiry.getTime() - 1))).toBe(true);
    expect(await isMfaLoginLocked(id, expiry)).toBe(false);
    expect(await isMfaLoginLocked(id, new Date(expiry.getTime() + 1))).toBe(false);
    expect(await recordMfaLoginFailure(id, expiry)).toBe(false);
    const attempt = await db.mfaLoginAttempt.findUniqueOrThrow({ where: { userId: id } });
    expect(attempt.failCount).toBe(1);
    expect(attempt.lockedUntil).toBeNull();
  });

  it('failure just before lock expiry does not extend the lock', async () => {
    const id = 'mfa_api_boundary_before';
    await user(id);
    const expiry = new Date('2026-10-15T00:15:00.000Z');
    await db.mfaLoginAttempt.create({
      data: { userId: id, failCount: 5, lockedUntil: expiry },
    });
    expect(await recordMfaLoginFailure(id, new Date(expiry.getTime() - 1))).toBe(true);
    const attempt = await db.mfaLoginAttempt.findUniqueOrThrow({ where: { userId: id } });
    expect(attempt.failCount).toBe(5);
    expect(attempt.lockedUntil).toEqual(expiry);
  });

  it('expired lock allows a fresh failure and then successful login', async () => {
    await user('mfa_api_expired');
    await challenge('expired1', 'mfa_api_expired');
    await db.mfaLoginAttempt.create({
      data: {
        userId: 'mfa_api_expired',
        failCount: 5,
        lockedUntil: new Date(Date.now() - 1000),
      },
    });
    expect((await POST(request('expired1', '000000'))).status).toBe(400);
    const afterFailure = await db.mfaLoginAttempt.findUniqueOrThrow({
      where: { userId: 'mfa_api_expired' },
    });
    expect(afterFailure.failCount).toBe(1);
    expect(afterFailure.lockedUntil).toBeNull();
    expect((await POST(request('expired1', '123456'))).status).toBe(200);
    const afterSuccess = await db.mfaLoginAttempt.findUniqueOrThrow({
      where: { userId: 'mfa_api_expired' },
    });
    expect(afterSuccess.failCount).toBe(0);
    expect(afterSuccess.lockedUntil).toBeNull();
  });

  it('user B can log in while A is locked', async () => {
    const response = await POST(request('b1', '123456'));
    expect(response.status).toBe(200);
    expect(await db.mfaLoginAttempt.findUnique({ where: { userId: 'mfa_api_b' } })).toBeNull();
  });

  it('successful login clears prior MFA failures without touching enrollment count', async () => {
    await user('mfa_api_c');
    await challenge('c1', 'mfa_api_c');
    await db.user.update({ where: { id: 'mfa_api_c' }, data: { totpFailCount: 2 } });
    await db.mfaLoginAttempt.create({ data: { userId: 'mfa_api_c', failCount: 3 } });
    const response = await POST(request('c1', '123456'));
    expect(response.status).toBe(200);
    const attempt = await db.mfaLoginAttempt.findUniqueOrThrow({ where: { userId: 'mfa_api_c' } });
    expect(attempt.failCount).toBe(0);
    expect(attempt.lockedUntil).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: 'mfa_api_c' } })).totpFailCount).toBe(2);
  });


  it('MFA-RACE-025-I03a / I1-V09-01: real MFA helper rolls back on callback exception without retry', async () => {
    const id = 'mfa_v09_callback';
    await user(id);
    await challenge('v09-callback', id);
    const before = await authSnapshot(id);
    const fault = new Error('TEST_MFA_CALLBACK_ROLLBACK');
    let calls = 0;
    const observation: Observation = { attempts: 0, errors: [] };
    // Exercise the real writer reservation followed by two actual writes.
    await observeTransactions(observation, async () => {
      await expect(mfaWriteTransaction(async tx => {
        calls++;
        await tx.user.update({ where: { id }, data: { recoveryCodeGeneration: 1n } });
        await tx.loginChallenge.update({ where: { id: 'v09-callback' }, data: { used: true } });
        throw fault;
      })).rejects.toBe(fault);
    });
    expect(observation.attempts).toBe(1);
    expect(observation.errors).toHaveLength(1);
    expect(calls).toBe(1);
    expect(await authSnapshot(id)).toEqual(before);
  });

  it('MFA-RACE-025-I03b / I1-V09-02: real unique constraint error rolls back prior writes without retry', async () => {
    const id = 'mfa_v09_unique';
    await user(id);
    await challenge('v09-unique', id);
    const before = await authSnapshot(id);
    let calls = 0;
    const observation: Observation = { attempts: 0, errors: [] };
    // Force an actual unique-key violation, not a fabricated Prisma error.
    await observeTransactions(observation, async () => {
      await expect(mfaWriteTransaction(async tx => {
        calls++;
        await tx.user.update({ where: { id }, data: { recoveryCodeGeneration: 1n } });
        await tx.loginChallenge.update({ where: { id: 'v09-unique' }, data: { used: true } });
        await tx.user.create({ data: { id, userId: id, passwordHash: 'duplicate-fixture' } });
      })).rejects.toMatchObject({ name: 'PrismaClientKnownRequestError', code: 'P2002' });
    });
    expect(observation.attempts).toBe(1);
    expect(observation.errors).toHaveLength(1);
    expect(calls).toBe(1);
    expect(await authSnapshot(id)).toEqual(before);
    console.log('I1-V09-02: P2002; callback invoked once; snapshot unchanged');
  });

  it('I1-V09-03: final reset failure rolls back recovery login and issued session', async () => {
    const id = 'mfa_v09_success';
    const code = 'ISOLATED-V09-RECOVERY';
    const hash = createHash('sha256').update(code).digest('hex');
    await user(id);
    await db.user.update({ where: { id }, data: { recoveryCodes: [hash], recoveryCodeGeneration: 7n } });
    await challenge('v09-success', id);
    await db.mfaLoginAttempt.create({ data: { userId: id, failCount: 2 } });
    const before = await authSnapshot(id);
    // Static SQL on the disposable DB; abort the last write after the preceding
    // claim, recovery-code consumption, User update and Session insert.
    await db.$executeRawUnsafe(`
      CREATE TRIGGER "v09_abort_reset" AFTER UPDATE ON "MfaLoginAttempt"
      WHEN NEW."userId" = 'mfa_v09_success' AND NEW."failCount" = 0
      BEGIN SELECT RAISE(ABORT, 'TEST_MFA_RESET_ROLLBACK'); END
    `);
    try {
      const response = await POST(request('v09-success', '000000', code));
      expect(response.status).toBe(500);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await authSnapshot(id)).toEqual(before);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER "v09_abort_reset"');
    }

    // Explicitly submit a new request after removing the fault; not auto-retry.
    const response = await POST(request('v09-success', '000000', code));
    expect(response.status).toBe(200);
    const after = await authSnapshot(id);
    expect(after.user.recoveryCodes).toEqual([]);
    expect(after.user.recoveryCodeGeneration).toBe(7n);
    expect(after.user.lastLoginAt).not.toBeNull();
    expect(after.challenges).toHaveLength(1);
    expect(after.challenges[0].used).toBe(true);
    expect(after.sessions).toHaveLength(1);
    expect(after.sessions[0].revokedAt).toBeNull();
    expect(after.attempt?.failCount).toBe(0);
    expect(after.attempt?.lockedUntil).toBeNull();
  });

  it('I1-V09-04: failed counter write rolls back and a new request counts once', async () => {
    const id = 'mfa_v09_failure';
    await user(id);
    await challenge('v09-failure', id);
    await db.mfaLoginAttempt.create({ data: { userId: id, failCount: 2 } });
    const before = await authSnapshot(id);
    // Restrict fault injection to this synthetic user and the expected increment.
    await db.$executeRawUnsafe(`
      CREATE TRIGGER "v09_abort_increment" AFTER UPDATE ON "MfaLoginAttempt"
      WHEN NEW."userId" = 'mfa_v09_failure' AND NEW."failCount" = 3
      BEGIN SELECT RAISE(ABORT, 'TEST_MFA_INCREMENT_ROLLBACK'); END
    `);
    try {
      const response = await POST(request('v09-failure', '000000'));
      expect(response.status).toBe(500);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await authSnapshot(id)).toEqual(before);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER "v09_abort_increment"');
    }

    const response = await POST(request('v09-failure', '000000'));
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    const after = await authSnapshot(id);
    expect(after.user).toEqual(before.user);
    expect(after.challenges).toEqual(before.challenges);
    expect(after.sessions).toEqual(before.sessions);
    expect(after.attempt?.failCount).toBe(3);
    expect(after.attempt?.lockedUntil).toBeNull();
  });


  it('MFA-RACE-025-I01 / I1-V10-01: writer reservation contention rejects before operation and leaves state intact', async () => {
    const id = 'mfa_v10_contention';
    await user(id);
    await challenge('v10-contention', id);
    const before = await authSnapshot(id);
    const holder = openHolder();
    let held = false;
    let calls = 0;
    let observed: unknown;
    const observation: Observation = { attempts: 0, errors: [] };
    try {
      holder.exec('BEGIN IMMEDIATE');
      held = true;
      // Keep the external reservation until the Prisma call has settled.
      try {
        await observeTransactions(observation, () => mfaWriteTransaction(async tx => {
          calls++;
          await tx.user.update({ where: { id }, data: { recoveryCodeGeneration: 1n } });
        }));
      } catch (error) {
        observed = error;
      }
    } finally {
      try {
        if (held) holder.exec('ROLLBACK');
      } finally {
        holder.close();
      }
    }
    reportEngineError('I1-V10-01', observed, 'before-operation', calls);
    expect(calls).toBe(0);
    expect(await authSnapshot(id)).toEqual(before);

    expect(observation.attempts).toBe(2);
    expect(observation.errors).toHaveLength(2);
    for (const error of observation.errors) {
      expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(error).toMatchObject({ code: 'P1008' });
    }
    // New invocation after the reservation is released; no automatic retry.
    await mfaWriteTransaction(async tx => {
      await tx.user.update({ where: { id }, data: { recoveryCodeGeneration: 1n } });
    });
    expect((await authSnapshot(id)).user.recoveryCodeGeneration).toBe(1n);
  }, 30000);

  it('MFA-RACE-025-I03c / I1-V10-02: transaction expiry rolls back completed writes without retry', async () => {
    const id = 'mfa_v10_timeout';
    await user(id);
    await challenge('v10-timeout', id);
    const before = await authSnapshot(id);
    let calls = 0;
    const progress = { phase: 'not-entered' };
    let observed: unknown;
    const observation: Observation = { attempts: 0, errors: [] };
    try {
      await observeTransactions(observation, () => mfaWriteTransaction(async tx => {
        calls++;
        progress.phase = 'initial-writes';
        await tx.user.update({ where: { id }, data: { recoveryCodeGeneration: 1n } });
        await tx.loginChallenge.update({ where: { id: 'v10-timeout' }, data: { used: true } });
        progress.phase = 'waiting';
        // The actual helper uses the Prisma client's default 5-second timeout.
        // Force a query past that deadline after both prior writes succeeded.
        await delay(6500);
        progress.phase = 'post-deadline-query';
        await tx.user.findUniqueOrThrow({ where: { id } });
        progress.phase = 'query-completed';
      }));
    } catch (error) {
      observed = error;
    }
    reportEngineError('I1-V10-02', observed, progress.phase, calls);
    expect(progress.phase).toBe('post-deadline-query');
    expect(calls).toBe(1);
    expect(await authSnapshot(id)).toEqual(before);

    expect(observation.attempts).toBe(1);
    expect(observation.errors).toHaveLength(1);
    // Demonstrate recovery by a separate explicit invocation.
    await mfaWriteTransaction(async tx => {
      await tx.user.update({ where: { id }, data: { recoveryCodeGeneration: 1n } });
      await tx.loginChallenge.update({ where: { id: 'v10-timeout' }, data: { used: true } });
    });
    const after = await authSnapshot(id);
    expect(after.user.recoveryCodeGeneration).toBe(1n);
    expect(after.challenges[0].used).toBe(true);
    expect(after.attempt).toEqual(before.attempt);
    expect(after.sessions).toEqual(before.sessions);
  }, 30000);

  it('MFA-RACE-025-I02: real P1008 rejection ends before holder release and retry commits once', async () => {
    const id = 'mfa_v11_retry';
    await user(id);
    await challenge('v11-retry', id);
    const before = await authSnapshot(id);
    const holder = openHolder();
    let held = false;
    let calls = 0;
    let failedBeforeRelease = false;
    const observation: Observation = {
      attempts: 0, errors: [],
      async onReject(error, attempt) {
        if (attempt !== 1) return;
        // Called only after the actual transaction Promise has rejected.
        expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        expect(error).toMatchObject({ code: 'P1008' });
        expect(calls).toBe(0);
        holder.exec('ROLLBACK');
        held = false;
        expect(await authSnapshot(id)).toEqual(before);
        failedBeforeRelease = true;
      },
    };
    try {
      holder.exec('BEGIN IMMEDIATE');
      held = true;
      await observeTransactions(observation, () => mfaWriteTransaction(async tx => {
        calls++;
        expect(failedBeforeRelease).toBe(true);
        await tx.user.update({ where: { id }, data: { recoveryCodeGeneration: { increment: 1n } } });
        await tx.loginChallenge.update({ where: { id: 'v11-retry' }, data: { used: true } });
      }));
    } finally {
      try { if (held) holder.exec('ROLLBACK'); }
      finally { holder.close(); }
    }
    expect(observation.attempts).toBe(2);
    expect(observation.errors).toHaveLength(1);
    expect(calls).toBe(1);
    const after = await authSnapshot(id);
    expect(after.user.recoveryCodeGeneration).toBe(1n);
    expect(after.challenges[0].used).toBe(true);
    expect(after.sessions).toEqual([]);
    expect(after.attempt).toBeNull();
    console.log('MFA-RACE-025-I02: real P1008, attempts=2, operation=1');
  }, 30000);
});
