/**
 * Assert the committed sequence for the unlocked fixtures (one success,
 * zero or one eligible failure, an existing counter row). Not an auth policy.
 * Other fixtures (lock rollover, absent counter, multiple successes) must use
 * their own assertions rather than interpreting this limited oracle loosely.
 */
import assert from 'node:assert/strict';

/**
 * @param {Array<object>} trace Committed witness rows for one synthetic user,
 * sorted by seq (bigint/number), with numeric counts and null lock values.
 * @param {object} expected Independent HTTP/fixture expectations.
 * @returns {string} Observed failure/success order.
 * @throws {AssertionError} On lost/extra updates or inconsistent witness/state.
 */
export function checkUnlockedTrace(trace, expected) {
  let count = expected.initialCount;
  let previous = 0n;
  const failures = [];
  const resets = [];
  const claims = [];
  const sessions = [];
  for (const row of trace) {
    const seq = BigInt(row.seq);
    assert.ok(seq > previous, 'Witness sequence is not strictly increasing');
    previous = seq;
    assert.equal(row.oldLock, null, 'Unexpected old lock in unlocked fixture');
    assert.equal(row.newLock, null, 'Unexpected new lock in unlocked fixture');
    switch (row.operation) {
      case 'counter_update':
        assert.equal(row.oldCount, count, 'Counter trace discontinuity');
        if (row.newCount === count + 1) failures.push(seq);
        else {
          assert.equal(row.newCount, 0, 'Unexpected counter transition');
          resets.push(seq);
        }
        count = row.newCount;
        break;
      case 'challenge_claim':
        assert.equal(row.entityId, expected.challengeId);
        claims.push(seq);
        break;
      case 'session_insert':
        assert.equal(row.entityId, expected.sessionId);
        sessions.push(seq);
        break;
      default:
        assert.fail('Unexpected witness operation in seeded-counter fixture');
    }
  }
  assert.equal(claims.length, 1, 'Expected one committed challenge claim');
  assert.equal(sessions.length, 1, 'Expected one committed session');
  const firstSuccess = claims[0] < sessions[0] ? claims[0] : sessions[0];
  const lastSuccess = claims[0] > sessions[0] ? claims[0] : sessions[0];
  assert.equal(failures.length, expected.failures, 'Wrong committed failure count');
  assert.ok(resets.length <= 1, 'Extra counter reset');
  assert.equal(count, expected.finalCount, 'Witness/DB final count mismatch');
  if (expected.failures === 0) {
    assert.equal(count, 0, 'Success did not clear the counter');
    return 'success-only';
  }
  const failure = failures[0];
  if (failure < firstSuccess) {
    assert.equal(resets.length, 1, 'A preceding failure must be reset');
    assert.ok(failure < resets[0], 'Reset preceded the failure');
    assert.equal(count, 0);
    return 'failure-first';
  }
  assert.ok(failure > lastSuccess, 'Failure interleaved with successful writes');
  assert.ok(resets.every(seq => seq < failure), 'Reset after a subsequent failure');
  assert.equal(count, 1);
  return 'success-first';
}
