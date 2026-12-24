import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finalCandidate, nextFailure, nextGeneration } from '../src/server/mfa-login-policy.ts';

test('MFA-RACE-023-U01: generation boundaries', () => {
  const max = 9223372036854775807n;
  assert.equal(nextGeneration(0n), 1n);
  assert.equal(nextGeneration(max - 1n), max);
  assert.throws(() => nextGeneration(max));
  assert.throws(() => nextGeneration(-1n));
});
test('MFA-RACE-009-U02: immutable admission candidate', () => {
  const good = { kind: 'recovery', hash: 'h', generation: 1n };
  assert.equal(finalCandidate({kind:'failure'}, true, 2n, ['h']), 'failure');
  assert.equal(finalCandidate({kind:'totp'}, false, 2n, null), 'success');
  assert.equal(finalCandidate({kind:'totp'}, true, 2n, null), 'reject');
  assert.equal(finalCandidate(good, false, 1n, ['h']), 'success');
  assert.equal(finalCandidate(good, false, 2n, ['h']), 'reject');
  assert.equal(finalCandidate(good, false, 1n, null), 'reject');
  assert.equal(finalCandidate(good, false, 1n, []), 'reject');
});
test('MFA-RACE-004-U03: expired locks restart count; fifth failure locks', () => {
  const now = new Date(10000);
  assert.deepEqual(nextFailure(null, now), {failCount:1,lockedUntil:null});
  assert.deepEqual(nextFailure({failCount:4,lockedUntil:null}, now), {failCount:5,lockedUntil:new Date(910000)});
  assert.deepEqual(nextFailure({failCount:5,lockedUntil:now}, now), {failCount:1,lockedUntil:null});
});
