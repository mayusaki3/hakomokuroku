/** Independent test-first checks of the generation boundary test oracle. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_GENERATION, checkGeneration, checkIssuedCodes, checkOverflowResponse } from './mfa-generation-oracle.mjs';

test('MFA-RACE-024-G01: signed int64 boundary is exact BigInt, not Number', () => {
  assert.equal(MAX_GENERATION, 9223372036854775807n);
  checkGeneration({recoveryCodeGeneration: MAX_GENERATION}, MAX_GENERATION);
  checkGeneration({recoveryCodeGeneration: 0n}, 0n);
  for (const value of [Number(MAX_GENERATION), MAX_GENERATION.toString(), MAX_GENERATION - 1n])
    assert.throws(() => checkGeneration({recoveryCodeGeneration: value}, MAX_GENERATION));
  assert.throws(() => checkGeneration({recoveryCodeGeneration: MAX_GENERATION + 1n}, MAX_GENERATION + 1n));
  assert.throws(() => checkGeneration({recoveryCodeGeneration: -1n}, -1n));
  assert.throws(() => checkGeneration({recoveryCodeGeneration: 0n}, 0));
});
test('MFA-RACE-023-G02: issue response requires ten distinct correctly shaped codes', () => {
  const codes = Array.from('0123456789', ch => 'ABCD-234' + ch);
  const good = {status: 200, body: {ok: true, recoveryCodes: codes}, cookie: null};
  assert.deepEqual(checkIssuedCodes(good), codes);
  for (const bad of [
    {...good, status: 500}, {...good, body: null}, {...good, cookie: 'unexpected'},
    {...good, body: {ok: false, recoveryCodes: codes}},
    {...good, body: {...good.body, recoveryCodeGeneration: '8'}},
    {...good, body: {ok: true, recoveryCodes: codes.slice(1)}},
    {...good, body: {ok: true, recoveryCodes: Array(10).fill(codes[0])}},
    {...good, body: {ok: true, recoveryCodes: [...codes.slice(1), 'bad']}},
  ]) assert.throws(() => checkIssuedCodes(bad));
});
test('MFA-RACE-024-G03: overflow rejects and does not return new code or cookie', () => {
  const json = {status: 500, body: {ok: false, error: 'internal_error'}, cookie: null};
  const empty = {status: 500, body: null, cookie: null};
  checkOverflowResponse(json, false);
  checkOverflowResponse(empty, true);
  // Disable's documented 500 body is unspecified, but codes are not permitted.
  checkOverflowResponse(json, true);
  for (const bad of [
    {...json, status: 200}, {...json, cookie: 'unexpected'},
    {...json, body: {...json.body, recoveryCodes: ['ABCD-2345']}},
    {...json, body: {ok: true}}, empty,
  ]) assert.throws(() => checkOverflowResponse(bad, false));
  assert.throws(() => checkOverflowResponse({...empty, body: {recoveryCodes: []}}, true));
});
