/** MFA-MIG-008: test-only release evidence contract, no deployment actions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutoverPermissions } from './mfa-cutover-oracle.mjs';

const complete = {
  testsPassed: true, rehearsalPassed: true, auditResolved: true, approved: true,
  oldProcessStopped: true, newProcessStopped: true, intakeStopped: true, workersStopped: true,
  gcStopped: true, managementStopped: true, storageStopped: true, inFlightDrained: true,
  sourceVerified: true, backupVerified: true, migrationSucceeded: true,
  statusVerified: true, schemaVerified: true, integrityVerified: true,
  retainedDataVerified: true, targetClientVerified: true, targetOnly: true,
  published: true, finalGuardVerified: true, gcCommonVerified: true, gcRaceVerified: true,
};

test('MFA-MIG-008-G01: pre-migration conditions each required', () => {
  for (const key of ['testsPassed','rehearsalPassed','auditResolved','approved','oldProcessStopped','newProcessStopped',
    'intakeStopped','workersStopped','gcStopped','managementStopped','storageStopped',
    'inFlightDrained','sourceVerified','backupVerified']) {
    for (const value of [false, undefined, 'true']) {
      const result = cutoverPermissions({...complete, [key]: value});
      assert.deepEqual(result, {migrate:false, publish:false, enableGc:false});
    }
  }
});
test('MFA-MIG-008-G02: migration permitted but publication verification required', () => {
  for (const key of ['migrationSucceeded','statusVerified','schemaVerified','integrityVerified',
    'retainedDataVerified','targetClientVerified','targetOnly']) {
    assert.deepEqual(cutoverPermissions({...complete, [key]: false}),
      {migrate:true, publish:false, enableGc:false});
  }
});
test('MFA-MIG-008-G03: publication and GC enablement are independent', () => {
  for (const key of ['published','finalGuardVerified','gcCommonVerified','gcRaceVerified']) {
    assert.deepEqual(cutoverPermissions({...complete, [key]: false}),
      {migrate:true, publish:true, enableGc:false});
  }
  assert.deepEqual(cutoverPermissions(complete), {migrate:true, publish:true, enableGc:true});
  assert.deepEqual(cutoverPermissions({}), {migrate:false,publish:false,enableGc:false});
});
