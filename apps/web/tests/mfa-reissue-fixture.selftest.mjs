/** GC-R01: verify the deterministic generation-race fixture independently. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDecipheriv } from 'node:crypto';
import { makeReissueFixture, sealTotpSecret, checkReissueResult } from './mfa-reissue-fixture.mjs';

test('MFA-RACE-019-F01: admitted R reappears or is absent in ten-code replacement', () => {
  for (const mode of ['aba', 'removed']) {
    const f = makeReissueFixture(mode);
    assert.ok(f.original.includes(f.input));
    assert.equal(f.replacement.includes(f.input), mode === 'aba');
    assert.equal(f.replacement.length, 10);
    assert.equal(new Set(f.replacement).size, 10);
    assert.ok(f.replacement.every(c => /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c)));
    assert.equal(f.status, 404);
  }
});
test('MFA-RACE-020-F02: initially invalid input appears or remains absent', () => {
  for (const mode of ['appeared', 'unrelated']) {
    const f = makeReissueFixture(mode);
    assert.ok(!f.original.includes(f.input));
    assert.equal(f.replacement.includes(f.input), mode === 'appeared');
    assert.equal(f.status, 400);
    assert.equal(new Set(f.replacement).size, 10);
  }
  assert.throws(() => makeReissueFixture('unknown'));
});
test('MFA-RACE-019-F03: encrypted synthetic TOTP fixture matches existing format', () => {
  const key = Buffer.alloc(32, 7);
  const plain = 'JBSWY3DPEHPK3PXP';
  const payload = Buffer.from(sealTotpSecret(plain, key.toString('base64')), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, 12));
  decipher.setAuthTag(payload.subarray(12, 28));
  assert.equal(Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString(), plain);
  assert.throws(() => sealTotpSecret(plain, Buffer.alloc(16).toString('base64')));
});
test('MFA-RACE-019-F04: exact replacement response only, no generation or cookie leak', () => {
  const f = makeReissueFixture('aba');
  const good = {status: 200, body: {ok: true, recoveryCodes: f.replacement}, cookie: null};
  checkReissueResult(good, f.replacement);
  for (const bad of [
    {...good, status: 500}, {...good, body: null}, {...good, cookie: 'unexpected'},
    {...good, body: {...good.body, recoveryCodeGeneration: '8'}},
    {...good, body: {ok: true, recoveryCodes: f.replacement.slice(1)}},
    {...good, body: {ok: false, recoveryCodes: f.replacement}},
  ]) assert.throws(() => checkReissueResult(bad, f.replacement));
});
