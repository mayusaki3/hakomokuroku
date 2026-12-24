/** Request-local MFA admission outcomes. Never persist credentials or admission history. */
export type Candidate =
  | { kind: 'failure' }
  | { kind: 'totp' }
  | { kind: 'recovery'; hash: string; generation: bigint };

/** Increment an issuance generation without overflowing SQLite's signed int64. */
export function nextGeneration(current: bigint): bigint {
  if (current < 0n || current >= 9223372036854775807n) {
    throw new Error('MFA_GENERATION_OUT_OF_RANGE');
  }
  return current + 1n;
}

/** Classify the immutable admission candidate against the latest committed state. */
export function finalCandidate(
  candidate: Candidate, used: boolean, generation: bigint, codes: unknown,
): 'failure' | 'success' | 'reject' {
  if (candidate.kind === 'failure') return 'failure';
  if (used) return 'reject';
  if (candidate.kind === 'recovery' &&
      (candidate.generation !== generation || !Array.isArray(codes) ||
       !codes.includes(candidate.hash))) return 'reject';
  return 'success';
}

/** Calculate one failure after the caller has excluded active locks. */
export function nextFailure(
  attempt: { failCount: number; lockedUntil: Date | null } | null, now: Date,
): { failCount: number; lockedUntil: Date | null } {
  const failCount = (attempt?.lockedUntil ? 0 : attempt?.failCount ?? 0) + 1;
  return { failCount, lockedUntil: failCount >= 5 ? new Date(now.getTime() + 900000) : null };
}
