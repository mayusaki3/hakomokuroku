/**
 * GC-R01-I2-06-B-V01-04: actual login route, synthetic DB/control boundaries.
 * The route and candidate policy are not mocked. No real DB or HTTP listener.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { POST } from '../src/app/api/auth/login/totp/route';

const routePath = 'apps/web/src/app/api/auth/login/totp/route.ts';
const policyPath = 'apps/web/src/server/mfa-login-policy.ts';

/** Exact clean tracked target and independent evidence directory. */
function preflight() {
  const repo = resolve(import.meta.dirname, '../../..');
  // Preserve the declared ProcessEnv fields (including NODE_ENV) while
  // removing inherited Git overrides from a private copy.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  const git = (args: string[]) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: repo, encoding: 'utf8', windowsHide: true, env,
  }).trim();
  const commit = process.env.MFA_I2_PROOF_COMMIT ?? '';
  expect(commit).toMatch(/^[a-f0-9]{40}$/);
  expect(git(['rev-parse', 'HEAD'])).toBe(commit);
  for (const path of [routePath, policyPath]) {
    expect(git(['ls-tree', commit, '--', path])).not.toBe('');
    expect(git(['diff', 'HEAD', '--', path])).toBe('');
  }
  const root = process.env.MFA_I2_PROOF_ROOT ?? '';
  expect(isAbsolute(root)).toBe(true);
  expect(lstatSync(root).isDirectory() && !lstatSync(root).isSymbolicLink()).toBe(true);
  expect(relative(resolve(root), realpathSync(root))).toBe('');
  const inside = (a: string, b: string) => {
    const r = relative(a, b);
    return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
  };
  expect(inside(repo, root) || inside(root, repo)).toBe(false);
}

type User = { id: string; isActive: boolean; totpEnabled: boolean; totpSecretEnc: string;
  recoveryCodes: string[]; recoveryCodeGeneration: bigint; lockUntil: Date | null };
type Challenge = { id: string; userId: string; used: boolean; expiresAt: Date };
type Attempt = { failCount: number; lockedUntil: Date | null };

/** Controlled boundary doubles, returning copies to model separate committed snapshots. */
const doubles = vi.hoisted(() => {
  const events: string[] = [];
  const state = { user: null as User | null, challenge: null as Challenge | null,
    attempt: null as Attempt | null };
  const tx = {
    loginChallenge: {
      findUnique: vi.fn(async () => state.challenge && { ...state.challenge }),
      updateMany: vi.fn(async () => { if (state.challenge) state.challenge.used = true; return { count: 1 }; }),
    },
    user: {
      findUnique: vi.fn(async () => state.user && { ...state.user, recoveryCodes: [...state.user.recoveryCodes] }),
      update: vi.fn(async ({ data }: { data: Partial<User> }) => {
        if (state.user) Object.assign(state.user, data);
        return state.user;
      }),
    },
    mfaLoginAttempt: {
      findUnique: vi.fn(async () => state.attempt && { ...state.attempt }),
      upsert: vi.fn(async ({ update }: { update: Attempt }) => { state.attempt = { ...update }; return state.attempt; }),
      updateMany: vi.fn(async () => { if (state.attempt) state.attempt = { failCount: 0, lockedUntil: null }; return { count: 1 }; }),
    },
    authSession: { create: vi.fn(async () => ({ id: 'synthetic-session' })) },
  };
  const admission = vi.fn(async (fn: (value: typeof tx) => Promise<unknown>) => {
    events.push('read-start'); const result = await fn(tx); events.push('read-end'); return result;
  });
  const writer = vi.fn(async (fn: (value: typeof tx) => Promise<unknown>) => {
    events.push('writer-start'); const result = await fn(tx); events.push('writer-end'); return result;
  });
  const check = vi.fn((_code: string, _secret: string) => { events.push('totp-check'); return true; });
  const legacy = vi.fn(async (_req: Request) => { events.push('legacy'); return null; });
  const before = vi.fn(async () => { events.push('pre'); });
  const after = vi.fn(async () => { events.push('post'); });
  const close = vi.fn(async () => {});
  const status = vi.fn(() => ({ closed: false, activeWaiters: 0 }));
  const acquire = vi.fn(async (_req: Request): Promise<null | { beforeAdmission: typeof before;
    afterAdmission: typeof after; close: typeof close; status: typeof status }> => {
    events.push('acquire'); return { beforeAdmission: before, afterAdmission: after, close, status };
  });
  const attach = vi.fn(async () => 'synthetic-device');
  const revoke = vi.fn(async (_token?: string) => {});
  return { events, state, tx, admission, writer, check, legacy, before, after, close, status, acquire, attach, revoke };
});

vi.mock('@/server/prisma', () => ({ prisma: { $transaction: doubles.admission } }));
vi.mock('@/server/mfa-write-transaction', () => ({ mfaWriteTransaction: doubles.writer }));
vi.mock('@/server/mfa-i2-control', () => ({
  getMfaTestControl: doubles.legacy, getMfaAdmissionControl: doubles.acquire,
}));
vi.mock('@/server/crypto', () => ({ decryptStr: async () => 'synthetic-secret' }));
vi.mock('otplib', () => ({ authenticator: { check: doubles.check } }));
vi.mock('@/server/auth', () => ({
  SESSION_COOKIE: 'hk_session', sessionCookieOptions: () => ({ path: '/', httpOnly: true }),
  sessionTokenHash: (token: string) => createHash('sha256').update(token).digest('hex'),
  revokeSession: doubles.revoke,
}));
vi.mock('@/server/device-login', () => ({
  DEVICE_COOKIE: 'hk_device', deviceCookieOptions: () => ({ path: '/', httpOnly: true }),
  attachLoginDevice: doubles.attach,
}));

const request = (body: unknown = { challengeId: 'C1', code: '123456' }) =>
  new Request('http://localhost/api/auth/login/totp', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
const code = 'synthetic-recovery';
const hash = createHash('sha256').update(code).digest('hex');

/**
 * Run the actual route. Only the exact old adapter call with its expected
 * business result is classified as RED, never an arbitrary exception.
 */
async function run(req: Request, legacyStatus: number) {
  const response = await POST(req);
  if (doubles.acquire.mock.calls.length === 0 && doubles.legacy.mock.calls.length === 1) {
    expect(doubles.legacy).toHaveBeenCalledWith(req);
    expect(response.status).toBe(legacyStatus);
    expect(doubles.before).not.toHaveBeenCalled();
    expect(doubles.after).not.toHaveBeenCalled();
    throw new Error('B_EXPECTED_RED: ADMISSION_ROUTE_HOOK_MISSING');
  }
  expect(doubles.acquire).toHaveBeenCalledTimes(1);
  expect(doubles.acquire).toHaveBeenCalledWith(req);
  expect(doubles.legacy).not.toHaveBeenCalled();
  return response;
}

/** Rejections before writer must leave all write/side-effect doubles untouched. */
function noWriter() {
  expect(doubles.writer).not.toHaveBeenCalled();
  expect(doubles.tx.loginChallenge.updateMany).not.toHaveBeenCalled();
  expect(doubles.tx.user.update).not.toHaveBeenCalled();
  expect(doubles.tx.mfaLoginAttempt.upsert).not.toHaveBeenCalled();
  expect(doubles.tx.authSession.create).not.toHaveBeenCalled();
  expect(doubles.attach).not.toHaveBeenCalled();
  expect(doubles.revoke).not.toHaveBeenCalled();
}

describe('MFA-RACE-027-I2-B route admission ordering', () => {
  beforeEach(() => {
    preflight();
    vi.clearAllMocks();
    // Reset pending one-shot hooks left unused by the expected old route.
    doubles.acquire.mockReset().mockImplementation(async (_req: Request) => {
      doubles.events.push('acquire'); return { beforeAdmission: doubles.before, afterAdmission: doubles.after,
        close: doubles.close, status: doubles.status };
    });
    doubles.before.mockReset().mockImplementation(async () => { doubles.events.push('pre'); });
    doubles.after.mockReset().mockImplementation(async () => { doubles.events.push('post'); });
    doubles.check.mockReset().mockImplementation((_code: string, _secret: string) => { doubles.events.push('totp-check'); return true; });
    doubles.events.length = 0;
    doubles.state.user = { id: 'U1', isActive: true, totpEnabled: true, totpSecretEnc: 'enc',
      recoveryCodes: [], recoveryCodeGeneration: 0n, lockUntil: null };
    doubles.state.challenge = { id: 'C1', userId: 'U1', used: false, expiresAt: new Date(Date.now() + 60000) };
    doubles.state.attempt = null;
  });

  it('MFA-RACE-027-I2-B-U06-P01: malformed input never opens control or DB', async () => {
    const res = await POST(request({ challengeId: 'C1' }));
    expect(res.status).toBe(400);
    expect(doubles.legacy).not.toHaveBeenCalled();
    expect(doubles.acquire).not.toHaveBeenCalled();
    expect(doubles.admission).not.toHaveBeenCalled();
    noWriter();
  });

  it('MFA-RACE-027-I2-B-U06-P02: ordinary successful login retains HTTP and writes', async () => {
    doubles.acquire.mockResolvedValueOnce(null);
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('hk_session=');
    expect(doubles.admission).toHaveBeenCalledTimes(1);
    expect(doubles.writer).toHaveBeenCalledTimes(1);
    expect(doubles.tx.authSession.create).toHaveBeenCalledTimes(1);
    expect(doubles.before).not.toHaveBeenCalled();
    expect(doubles.after).not.toHaveBeenCalled();
  });

  it('MFA-RACE-027-I2-B-U06-01: normal null context performs no phase waits', async () => {
    doubles.acquire.mockImplementationOnce(async () => { doubles.events.push('acquire'); return null; });
    expect((await run(request(), 200)).status).toBe(200);
    expect(doubles.events).toEqual(['acquire','read-start','read-end','totp-check','writer-start','writer-end']);
  });

  it('MFA-RACE-027-I2-B-U06-02: post follows completed admission and candidate, precedes writer', async () => {
    expect((await run(request(), 200)).status).toBe(200);
    expect(doubles.events).toEqual(['acquire','pre','read-start','read-end','totp-check','post','writer-start','writer-end']);
    expect(doubles.before).toHaveBeenCalledWith();
    expect(doubles.after).toHaveBeenCalledWith();
    expect(doubles.before).toHaveBeenCalledTimes(1);
    expect(doubles.after).toHaveBeenCalledTimes(1);
  });

  it('MFA-RACE-027-I2-B-U06-03: missing challenge bypasses post and writer', async () => {
    doubles.state.challenge = null;
    const res = await run(request(), 404);
    expect(res.status).toBe(404);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(doubles.events).toEqual(['acquire','pre','read-start','read-end']);
    noWriter();
  });

  it('MFA-RACE-027-I2-B-U06-04: used challenge without recovery bypasses post', async () => {
    doubles.state.challenge!.used = true;
    expect((await run(request(), 404)).status).toBe(404);
    expect(doubles.events).toEqual(['acquire','pre','read-start','read-end']);
    noWriter();
  });

  it('MFA-RACE-027-I2-B-U06-05: pre cancellation stops before admission read', async () => {
    doubles.before.mockRejectedValueOnce(new Error('synthetic cancellation'));
    const res = await run(request(), 200);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'internal_error' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(doubles.admission).not.toHaveBeenCalled();
    expect(doubles.after).not.toHaveBeenCalled();
    noWriter();
  });

  it('MFA-RACE-027-I2-B-U06-06: post cancellation stops before writer', async () => {
    doubles.after.mockRejectedValueOnce(new Error('synthetic cancellation'));
    const res = await run(request(), 200);
    expect(res.status).toBe(500);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(doubles.admission).toHaveBeenCalledTimes(1);
    expect(doubles.check).toHaveBeenCalledTimes(1);
    noWriter();
  });

  it('MFA-RACE-027-I2-B-U06-07: recovery invalid at admission stays failure after code appears', async () => {
    doubles.after.mockImplementationOnce(async () => {
      doubles.events.push('post'); doubles.state.user!.recoveryCodes = [hash];
    });
    const res = await run(request({ challengeId: 'C1', recoveryCode: code }), 400);
    expect(res.status).toBe(400);
    expect(doubles.state.user!.recoveryCodes).toEqual([hash]);
    expect(doubles.state.attempt?.failCount).toBe(1);
    expect(doubles.tx.authSession.create).not.toHaveBeenCalled();
    expect(doubles.state.challenge!.used).toBe(false);
  });

  it('MFA-RACE-027-I2-B-U06-08: generation replacement rejects admitted recovery candidate', async () => {
    doubles.state.user!.recoveryCodes = [hash];
    doubles.after.mockImplementationOnce(async () => {
      doubles.events.push('post'); doubles.state.user!.recoveryCodeGeneration = 1n;
    });
    const res = await run(request({ challengeId: 'C1', recoveryCode: code }), 200);
    expect(res.status).toBe(404);
    expect(doubles.state.user!.recoveryCodes).toEqual([hash]);
    expect(doubles.state.challenge!.used).toBe(false);
    expect(doubles.tx.mfaLoginAttempt.upsert).not.toHaveBeenCalled();
    expect(doubles.tx.authSession.create).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('MFA-RACE-027-I2-B-U06-09: TOTP candidate is not recalculated after post wait', async () => {
    doubles.after.mockImplementationOnce(async () => {
      doubles.events.push('post'); doubles.check.mockReturnValueOnce(false);
    });
    expect((await run(request(), 200)).status).toBe(200);
    expect(doubles.check).toHaveBeenCalledTimes(1);
    expect(doubles.admission).toHaveBeenCalledTimes(1);
    expect(doubles.writer).toHaveBeenCalledTimes(1);
  });

  it('MFA-RACE-027-I2-B-U06-10: failed admission read never reaches post or writer', async () => {
    doubles.admission.mockRejectedValueOnce(new Error('synthetic read failure'));
    const res = await run(request(), 500);
    expect(res.status).toBe(500);
    expect(doubles.before).toHaveBeenCalledTimes(1);
    expect(doubles.after).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
    noWriter();
  });
  it('MFA-RACE-027-I2-B-U06-11: cancelled acquisition cannot fall back to ordinary login', async () => {
    doubles.acquire.mockRejectedValueOnce(new Error('synthetic acquisition cancellation'));
    const res = await run(request(), 200);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'internal_error' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(doubles.before).not.toHaveBeenCalled();
    expect(doubles.after).not.toHaveBeenCalled();
    expect(doubles.admission).not.toHaveBeenCalled();
    noWriter();
  });
  it('MFA-RACE-027-I2-B-U06-12: used challenge with a recovery code counts one failure without consuming it', async () => {
    doubles.state.challenge!.used = true;
    doubles.state.user!.recoveryCodes = [hash];
    const res = await run(request({ challengeId: 'C1', recoveryCode: code }), 400);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'auth_failed' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(doubles.events).toEqual(['acquire','pre','read-start','read-end','post','writer-start','writer-end']);
    expect(doubles.state.challenge!.used).toBe(true);
    expect(doubles.state.user!.recoveryCodes).toEqual([hash]);
    expect(doubles.state.attempt?.failCount).toBe(1);
    expect(doubles.tx.loginChallenge.updateMany).not.toHaveBeenCalled();
    expect(doubles.tx.user.update).not.toHaveBeenCalled();
    expect(doubles.tx.authSession.create).not.toHaveBeenCalled();
    expect(doubles.attach).not.toHaveBeenCalled();
    expect(doubles.revoke).not.toHaveBeenCalled();
  });

  it('MFA-RACE-027-I2-B-U06-13: device attachment failure revokes only the newly issued session', async () => {
    doubles.attach.mockRejectedValueOnce(new Error('synthetic attachment failure'));
    const req = request();
    req.headers.set('cookie', 'hk_session=synthetic-previous');
    const res = await run(req, 500);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'internal_error' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(doubles.writer).toHaveBeenCalledTimes(1);
    expect(doubles.tx.authSession.create).toHaveBeenCalledTimes(1);
    expect(doubles.attach).toHaveBeenCalledWith('U1', 'synthetic-session', req);
    expect(doubles.revoke).toHaveBeenCalledTimes(1);
    const revoked = doubles.revoke.mock.calls[0]?.[0];
    expect(typeof revoked).toBe('string');
    if (!revoked) throw new Error('Synthetic newly issued token was not revoked');
    expect(revoked).not.toBe('synthetic-previous');
    expect(doubles.tx.authSession.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'U1', tokenHash: createHash('sha256').update(revoked).digest('hex'),
      }),
    });
  });
});
