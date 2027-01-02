export const runtime = 'nodejs';

import { randomBytes, createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { authenticator } from 'otplib';
import { prisma } from '@/server/prisma';
import { decryptStr } from '@/server/crypto';
import { getMfaAdmissionControl } from '@/server/mfa-i2-control';
import { finalCandidate, nextFailure, type Candidate } from '@/server/mfa-login-policy';
import { mfaWriteTransaction } from '@/server/mfa-write-transaction';
import { SESSION_COOKIE, sessionCookieOptions, sessionTokenHash, revokeSession } from '@/server/auth';
import { attachLoginDevice, DEVICE_COOKIE, deviceCookieOptions } from '@/server/device-login';

type Rejection = 401 | 404 | 429;
type FinalResult = { status: Rejection | 400 } | { status: 200; token: string; sessionId: string };
type AdmissionIdentity = { userId: string; secret: string };

/** Read a coherent state and enforce guard priority; the final read runs under a write reservation. */
async function guardedState(
  tx: Prisma.TransactionClient, challengeId: string, now: Date, admitted?: AdmissionIdentity,
) {
  const challenge = await tx.loginChallenge.findUnique({ where: { id: challengeId } });
  if (!challenge || challenge.expiresAt <= now ||
      (admitted && challenge.userId !== admitted.userId)) return { status: 404 as const };
  const user = await tx.user.findUnique({ where: { id: challenge.userId } });
  if (!user || !user.isActive || !user.totpEnabled || !user.totpSecretEnc) {
    return { status: 401 as const };
  }
  if (admitted && user.totpSecretEnc !== admitted.secret) return { status: 404 as const };
  if (user.lockUntil && user.lockUntil > now) return { status: 401 as const };
  const attempt = await tx.mfaLoginAttempt.findUnique({ where: { userId: user.id } });
  if (attempt?.lockedUntil && attempt.lockedUntil > now) return { status: 429 as const };
  return { status: 200 as const, challenge, user, attempt, secret: user.totpSecretEnc };
}

/** Keep HTTP rejection details independent of the particular credential or competing request. */
function reject(status: Rejection | 400) {
  const errors = { 400: 'auth_failed', 401: 'unauthorized', 404: 'not_found', 429: 'too_many_attempts' };
  return NextResponse.json({ ok: false, error: errors[status] }, { status });
}

export async function POST(req: Request) {
  const invalid = () => NextResponse.json({ ok: false, error: 'invalid_request' }, { status: 400 });
  if (!req.headers.get('content-type')?.includes('application/json')) return invalid();
  let body: unknown;
  try { body = await req.json(); } catch { return invalid(); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid();
  const input = body as Record<string, unknown>;
  if (typeof input.challengeId !== 'string' || !input.challengeId ||
      (typeof input.code !== 'string' && typeof input.recoveryCode !== 'string')) return invalid();
  const challengeId = input.challengeId;

  try {
    // Acquire once after validation. Null is the inert/legacy adapter result.
    // The private listener owns the context lifetime, including early returns.
    const control = await getMfaAdmissionControl(req);
    if (control) await control.beforeAdmission();
    // The committed read is the admission point. Release the transaction before credential checking.
    const admitted = await prisma.$transaction(tx => guardedState(tx, challengeId, new Date()));
    if (admitted.status !== 200) return reject(admitted.status);
    const { challenge, user, secret } = admitted;
    const recoveryHash = typeof input.recoveryCode === 'string'
      ? createHash('sha256').update(input.recoveryCode.trim()).digest('hex') : null;
    if (challenge.used && recoveryHash === null) return reject(404);

    let candidate: Candidate = { kind: 'failure' };
    if (!challenge.used) {
      if (typeof input.code === 'string') {
        const normalized = input.code.replace(/[０-９]/g, ch =>
          String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
        if (/^\d{6}$/.test(normalized) && authenticator.check(normalized, await decryptStr(secret))) {
          candidate = { kind: 'totp' };
        }
      }
      if (candidate.kind !== 'totp' && recoveryHash !== null &&
          Array.isArray(user.recoveryCodes) && user.recoveryCodes.includes(recoveryHash)) {
        candidate = { kind: 'recovery', hash: recoveryHash, generation: user.recoveryCodeGeneration };
      }
    }

    // Test-only post-admission pause: the read is committed and the candidate
    // is fixed. Cancellation must fail before entering the write reservation.
    if (control) await control.afterAdmission();

    // Only final state and its update are serialized. No durable admission or redemption records.
    const result = await mfaWriteTransaction<FinalResult>(async tx => {
      const now = new Date();
      const fresh = await guardedState(tx, challengeId, now, { userId: user.id, secret });
      if (fresh.status !== 200) return { status: fresh.status };
      const decision = finalCandidate(candidate, fresh.challenge.used,
        fresh.user.recoveryCodeGeneration, fresh.user.recoveryCodes);
      if (decision === 'reject') return { status: 404 as const };
      if (decision === 'failure') {
        const data = nextFailure(fresh.attempt, now);
        await tx.mfaLoginAttempt.upsert({
          where: { userId: user.id }, create: { userId: user.id, ...data }, update: data,
        });
        return { status: data.lockedUntil ? 429 as const : 400 as const };
      }
      const claimed = await tx.loginChallenge.updateMany({
        where: { id: challengeId, userId: user.id, used: false, expiresAt: { gt: now } },
        data: { used: true },
      });
      if (claimed.count !== 1) throw new Error('MFA_FINAL_CLAIM_FAILED');
      const data: Prisma.UserUpdateInput = { lastLoginAt: now };
      if (candidate.kind === 'recovery') {
        // finalCandidate has established membership; the writer reservation prevents concurrent replacement.
        const hash = candidate.hash;
        data.recoveryCodes = (fresh.user.recoveryCodes as Prisma.JsonArray)
          .filter(code => code !== hash) as Prisma.InputJsonArray;
      }
      await tx.user.update({ where: { id: user.id }, data });
      const token = randomBytes(32).toString('base64url');
      const session = await tx.authSession.create({
        data: { userId: user.id, tokenHash: sessionTokenHash(token),
          expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) },
      });
      await tx.mfaLoginAttempt.updateMany({
        where: { userId: user.id }, data: { failCount: 0, lockedUntil: null },
      });
      return { status: 200 as const, token, sessionId: session.id };
    });
    if (result.status !== 200) return reject(result.status);

    let deviceCookie: string;
    try {
      deviceCookie = await attachLoginDevice(user.id, result.sessionId, req);
    } catch (error) {
      await revokeSession(result.token);
      throw error;
    }
    const previous = req.headers.get('cookie')?.split(';').map(v => v.trim())
      .find(v => v.startsWith(SESSION_COOKIE + '='))?.slice(SESSION_COOKIE.length + 1);
    await revokeSession(previous);
    const response = NextResponse.json({ ok: true });
    response.cookies.set(SESSION_COOKIE, result.token, sessionCookieOptions());
    response.cookies.set(DEVICE_COOKIE, deviceCookie, deviceCookieOptions());
    return response;
  } catch {
    console.error('POST /api/auth/login/totp failed');
    return NextResponse.json({ ok: false, error: 'internal_error' }, { status: 500 });
  }
}
