/** Synthetic-only fixture helpers for GC-R01. Never import into runtime code. */
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

/**
 * Produce independent test expectations with a deterministic, valid ten-code
 * replacement set. These values must only be used with disposable test users.
 * @param {'aba'|'removed'|'appeared'|'unrelated'} mode Scenario variant.
 * @returns {object} Original/replacement inputs, admitted input, expected status.
 */
export function makeReissueFixture(mode) {
  const recovery = 'RABC-2345';
  const invalid = 'XABC-2345';
  const original = [recovery, 'SABC-2345'];
  const variants = {
    aba: {input: recovery, first: recovery, status: 404},
    removed: {input: recovery, first: 'ZABC-2345', status: 404},
    appeared: {input: invalid, first: invalid, status: 400},
    unrelated: {input: invalid, first: 'ZABC-2345', status: 400},
  };
  assert.ok(Object.hasOwn(variants, mode), 'Invalid generation fixture mode');
  const {input, first, status} = variants[mode];
  const replacement = [first, ...Array.from('23456789A', ch => 'YABC-234' + ch)];
  return {original, replacement, input, status};
}

/**
 * Encrypt a synthetic TOTP secret in the existing runtime format.
 * @param {string} plain Base32 secret generated for the fixture.
 * @param {string} keyBase64 Runner-owned 32-byte AES key, base64 encoded.
 * @returns {string} Base64 IV + authentication tag + ciphertext.
 */
export function sealTotpSecret(plain, keyBase64) {
  const key = Buffer.from(keyBase64, 'base64');
  assert.equal(key.length, 32, 'Invalid fixture key length');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

/**
 * Verify reissue response without including credential values in assertion output.
 * @param {object} result HTTP status, parsed body and Set-Cookie header.
 * @param {string[]} replacement Exact expected generated values.
 */
export function checkReissueResult(result, replacement) {
  assert.equal(result.status, 200, 'Reissue HTTP status mismatch');
  assert.ok(isDeepStrictEqual(result.body, {ok: true, recoveryCodes: replacement}),
    'Reissue response mismatch');
  assert.equal(result.cookie, null, 'Reissue unexpectedly set a cookie');
}
