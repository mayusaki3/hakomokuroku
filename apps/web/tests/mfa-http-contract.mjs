/** Test-only login response oracle. Assertion messages never include payloads. */
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

const errors = {400: 'auth_failed', 401: 'unauthorized', 404: 'not_found',
  429: 'too_many_attempts', 500: 'internal_error'};

/**
 * Verify exact login JSON and production cookie policy; do not log credentials.
 * @param {object} result HTTP status, parsed body and separate Set-Cookie values.
 * @param {number} status Expected HTTP status.
 * @param {string} [error] Explicit error for invalid_request.
 */
export function checkLoginResponse(result, status, error) {
  assert.ok(result.status === status, 'Unexpected HTTP status');
  if (status !== 200) {
    assert.ok(isDeepStrictEqual(result.body, {ok: false, error: error ?? errors[status]}),
      'Failure body mismatch');
    assert.ok(result.cookies.length === 0, 'Unexpected failure cookie');
    return;
  }
  assert.ok(isDeepStrictEqual(result.body, {ok: true}), 'Success body mismatch');
  assert.ok(result.cookies.length === 2, 'Expected exactly two cookies');
  for (const [name, format, age] of [
    ['hk_session', /^[A-Za-z0-9_-]{43}$/, 2592000],
    ['hk_device', /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/, 31536000],
  ]) {
    const matches = result.cookies.filter(cookie => cookie.startsWith(name + '='));
    assert.ok(matches.length === 1, 'Missing or duplicate cookie');
    const [pair, ...attributes] = matches[0].split(';').map(part => part.trim());
    assert.ok(format.test(pair.slice(name.length + 1)), 'Invalid cookie format');
    const lower = attributes.map(part => part.toLowerCase());
    for (const required of ['path=/', 'max-age=' + age, 'httponly', 'secure', 'samesite=lax'])
      assert.ok(lower.filter(part => part === required).length === 1, 'Cookie policy mismatch');
    assert.ok(!lower.some(part => part.startsWith('domain=')), 'Cookie must be host-only');
  }
}
