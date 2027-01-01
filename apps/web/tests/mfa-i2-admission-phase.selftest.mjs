/** Native Node entry for admission phase contracts. */
import { test } from 'node:test';
import * as target from './mfa-i2-control-files.mjs';
import { registerAdmissionPhaseCases } from './mfa-i2-admission-phase-cases.mjs';
registerAdmissionPhaseCases(test, target);
