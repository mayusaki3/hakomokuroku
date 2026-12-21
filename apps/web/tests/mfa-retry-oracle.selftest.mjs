/** Independent checks of the committed-write assertions for retries. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRetryWrites } from './mfa-retry-oracle.mjs';

const counter = (oldCount, newCount) => ({operation: 'counter_update', oldCount, newCount,
  oldLock: null, newLock: null});
const claim = {operation: 'challenge_claim', entityId: 'C'};
const session = {operation: 'session_insert', entityId: 'S'};
const expected = {challengeId: 'C', sessionId: 'S', initialCount: 0};

test('MFA-RACE-025-R01: success once, optional reset at zero, mandatory reset from nonzero', () => {
  checkRetryWrites([claim, session], 200, expected);
  checkRetryWrites([counter(0, 0), claim, session], 200, expected);
  checkRetryWrites([session, counter(2, 0), claim], 200, {...expected, initialCount: 2});
  for (const bad of [[claim], [claim, session, session], [claim, session, counter(0, 1)],
    [claim, session, counter(0, 0), counter(0, 0)], [claim, {...session, entityId: 'wrong'}],
    [{...claim, entityId: 'wrong'}, session], [claim, session, {operation: 'unexpected'}]])
    assert.throws(() => checkRetryWrites(bad, 200, expected));
  assert.throws(() => checkRetryWrites([claim, session], 200, {...expected, initialCount: 2}));
});
test('MFA-RACE-025-R02: failure exactly once without success or lock', () => {
  checkRetryWrites([counter(0, 1)], 400, expected);
  for (const bad of [[], [counter(0, 1), counter(1, 2)], [claim],
    [counter(1, 2)], [counter(0, 2)], [{...counter(0, 1), oldLock: 'x'}],
    [{...counter(0, 1), newLock: 'x'}]])
    assert.throws(() => checkRetryWrites(bad, 400, expected));
});
test('MFA-RACE-025-R03: non-additive rejection and fatal rollback have no committed writes', () => {
  for (const status of [404, 429, 500]) {
    checkRetryWrites([], status, expected);
    assert.throws(() => checkRetryWrites([counter(0, 1)], status, expected));
  }
  assert.throws(() => checkRetryWrites([], 201, expected));
});
