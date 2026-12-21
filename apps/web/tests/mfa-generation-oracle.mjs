/** Test-only expectations for the persisted generation and management response. */
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

export const MAX_GENERATION = 9223372036854775807n;

/** Check a Prisma User's exact signed int64 generation without Number coercion. */
export function checkGeneration(user, expected) {
  assert.ok(typeof expected === 'bigint' && expected >= 0n && expected <= MAX_GENERATION,
    'Invalid expected generation');
  assert.equal(user.recoveryCodeGeneration, expected, 'Generation mismatch');
}

/** Validate issuance response; return the synthetic plain codes for DB checks. */
export function checkIssuedCodes(result) {
  assert.equal(result.status, 200);
  assert.equal(result.cookie, null);
  const codes = result.body?.recoveryCodes;
  assert.ok(Array.isArray(codes) && codes.length === 10 &&
    codes.every(code => typeof code === 'string' && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) &&
    new Set(codes).size === 10, 'Malformed issuance response');
  assert.ok(isDeepStrictEqual(result.body, {ok: true, recoveryCodes: codes}),
    'Unexpected issuance body fields');
  return codes;
}

/** Reject overflow without accepting a successful issuance or cookie. */
export function checkOverflowResponse(result, disable) {
  assert.equal(result.status, 500);
  assert.equal(result.cookie, null);
  if (disable) {
    assert.ok(result.body === null || (result.body.ok !== true &&
      !Object.hasOwn(result.body, 'recoveryCodes')), 'Unexpected disable overflow response');
  } else {
    assert.ok(isDeepStrictEqual(result.body, {ok: false, error: 'internal_error'}),
      'Overflow response mismatch');
  }
}
