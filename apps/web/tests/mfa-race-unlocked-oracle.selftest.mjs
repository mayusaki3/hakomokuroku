/** Test-only assertion oracle for unlocked race fixtures; no application imports. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkUnlockedTrace } from './mfa-race-unlocked-oracle.mjs';

const row = (seq, operation, entityId, oldCount = null, newCount = null) =>
  ({ seq: BigInt(seq), operation, entityId, oldCount, newCount, oldLock: null, newLock: null });
const inc = (seq, before = 0) => row(seq, 'counter_update', 'u', before, before + 1);
const reset = (seq, before) => row(seq, 'counter_update', 'u', before, 0);
const claim = seq => row(seq, 'challenge_claim', 'c');
const session = seq => row(seq, 'session_insert', 's');
const expected = (failures, finalCount, initialCount = 0) =>
  ({ initialCount, failures, finalCount, challengeId: 'c', sessionId: 's' });

test('MFA-RACE-013-O01: failure then success, reset either side of claim/session', () => {
  for (const trace of [
    [inc(1), reset(2, 1), claim(3), session(4)],
    [inc(1), claim(2), session(3), reset(4, 1)],
    [inc(1), session(2), claim(3), reset(4, 1)],
  ]) assert.equal(checkUnlockedTrace(trace, expected(1, 0)), 'failure-first');
});
test('MFA-RACE-013-O02: success then failure, including zero-to-zero reset or no reset', () => {
  for (const trace of [
    [reset(1, 0), claim(2), session(3), inc(4)],
    [claim(1), session(2), reset(3, 0), inc(4)],
    [claim(1), session(2), inc(3)],
  ]) assert.equal(checkUnlockedTrace(trace, expected(1, 1)), 'success-first');
});
test('MFA-RACE-002-O03: benign duplicate has no failure and clears prior count', () => {
  assert.equal(checkUnlockedTrace([claim(1), session(2), reset(3, 2)], expected(0, 0, 2)), 'success-only');
  assert.equal(checkUnlockedTrace([claim(1), session(2)], expected(0, 0)), 'success-only');
});
test('MFA-RACE-013-O04: missing/duplicated failure and wrong final count fail', () => {
  assert.throws(() => checkUnlockedTrace([claim(1), session(2)], expected(1, 0)));
  assert.throws(() => checkUnlockedTrace([claim(1), session(2), inc(3), inc(4, 1)], expected(1, 2)));
  assert.throws(() => checkUnlockedTrace([claim(1), session(2), inc(3)], expected(1, 0)));
});
test('MFA-RACE-013-O05: malformed or interleaved witness rows fail', () => {
  const cases = [
    [claim(1), session(2), session(3)],
    [claim(1), { ...session(2), entityId: 'other' }],
    [{ ...claim(1), entityId: 'other' }, session(2)],
    [claim(1), session(1)],
    [claim(2), session(1)],
    [claim(1), inc(2), session(3), reset(4, 1)],
    [claim(1), session(2), inc(3, 1)],
    [claim(1), session(2), row(3, 'counter_delete', 'u')],
    [claim(1), session(2), { ...inc(3), newLock: 'unexpected' }],
    [claim(1), session(2), row(3, 'counter_update', 'u', 0, 2)],
    [claim(1), session(2), row(3, 'counter_update', 'u', 0, 0), row(4, 'counter_update', 'u', 0, 0)],
    [claim(1), session(2), inc(3), reset(4, 1)],
  ];
  for (const trace of cases) assert.throws(() => checkUnlockedTrace(trace, expected(1, 0)));
});
