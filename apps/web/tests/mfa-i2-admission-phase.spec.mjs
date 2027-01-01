/** Vitest entry with static target import for Istanbul coverage. */
import { test } from 'vitest';
import * as target from './mfa-i2-control-files.mjs';
import { registerAdmissionPhaseCases } from './mfa-i2-admission-phase-cases.mjs';
registerAdmissionPhaseCases(test, target);
