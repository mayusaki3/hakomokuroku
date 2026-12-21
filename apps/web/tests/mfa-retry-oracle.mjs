/** Test-only committed-write oracle for seeded, unlocked admission fixtures. */
import assert from 'node:assert/strict';

/**
 * Validate only the trace delta for the resumed request. Earlier independent
 * changes must be excluded using an independently read committed baseline.
 * @param {object[]} rows Witness rows since the baseline.
 * @param {number} status Expected HTTP outcome.
 * @param {object} expected Initial count and successful entity identifiers.
 */
export function checkRetryWrites(rows, status, expected) {
  if (status === 200) {
    const claims = rows.filter(r => r.operation === 'challenge_claim');
    const sessions = rows.filter(r => r.operation === 'session_insert');
    const resets = rows.filter(r => r.operation === 'counter_update');
    assert.deepEqual(claims.map(r => r.entityId), [expected.challengeId]);
    assert.deepEqual(sessions.map(r => r.entityId), [expected.sessionId]);
    assert.ok(resets.length <= 1 && rows.length === 2 + resets.length);
    if (expected.initialCount > 0) assert.equal(resets.length, 1);
    for (const row of resets) {
      assert.equal(row.oldCount, expected.initialCount);
      assert.equal(row.newCount, 0);
      assert.equal(row.oldLock, null);
      assert.equal(row.newLock, null);
    }
  } else if (status === 400) {
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.operation, 'counter_update');
    assert.equal(row.oldCount, expected.initialCount);
    assert.equal(row.newCount, expected.initialCount + 1);
    assert.equal(row.oldLock, null);
    assert.equal(row.newLock, null);
  } else {
    assert.ok([404, 429, 500].includes(status), 'Unsupported retry outcome');
    assert.equal(rows.length, 0, 'Unexpected committed write on rejection');
  }
}
