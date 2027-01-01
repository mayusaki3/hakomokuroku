/** Native Node entry for the B phase authorization unit contracts. */
import { test } from 'node:test';
import * as target from './mfa-i2-control-gate.mjs';
import { registerAdmissionGateCases } from './mfa-i2-admission-gate-cases.mjs';
registerAdmissionGateCases(test, target);
