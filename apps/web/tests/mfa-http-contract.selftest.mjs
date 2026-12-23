/** Independent response-oracle tests; synthetic cookie values only. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkLoginResponse } from './mfa-http-contract.mjs';

const session = 'hk_session=' + 'a'.repeat(43) + '; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=lax';
const device = 'hk_device=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.' + 'b'.repeat(43) +
  '; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax';
const success = {status: 200, body: {ok: true}, cookies: [session, device]};

test('MFA-RACE-028-H01: exact success body, two secure cookies and no additional values', () => {
  checkLoginResponse(success, 200);
  checkLoginResponse({...success, cookies: [device, session]}, 200);
  for (const cookies of [[], [session], [device, device], [session, device, 'extra=x'],
    [session.replace('Secure; ', ''), device], [session.replace('HttpOnly; ', ''), device],
    [session.replace('Path=/', 'Path=/api'), device], [session.replace('SameSite=lax', 'SameSite=none'), device],
    [session.replace('2592000', '1'), device], [session.replace('a'.repeat(43), 'short'), device],
    [session, device.replace('b'.repeat(43), 'short')], [session, device + '; Domain=example.com']])
    assert.throws(() => checkLoginResponse({...success, cookies}, 200));
  assert.throws(() => checkLoginResponse({...success, body: {ok: true, generation: '7'}}, 200));
});

test('MFA-RACE-028-H02: exact rejection body, no cookie or extra information', () => {
  for (const [status, error] of [[400,'invalid_request'],[400,'auth_failed'],[401,'unauthorized'],
    [404,'not_found'],[429,'too_many_attempts'],[500,'internal_error']]) {
    const result = {status, body: {ok: false, error}, cookies: []};
    const expected = error === 'invalid_request' ? error : undefined;
    checkLoginResponse(result, status, expected);
    assert.throws(() => checkLoginResponse({...result, body: {...result.body, reason: 'secret'}}, status, expected));
    assert.throws(() => checkLoginResponse({...result, cookies: [session]}, status, expected));
  }
  assert.throws(() => checkLoginResponse({...success, status: -1}, 200));
});
