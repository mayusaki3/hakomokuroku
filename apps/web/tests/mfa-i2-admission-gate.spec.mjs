/** Vitest entry with static gate import for later Istanbul coverage. */
import { test } from 'vitest';
import * as target from './mfa-i2-control-gate.mjs';
import { registerAdmissionGateCases } from './mfa-i2-admission-gate-cases.mjs';
registerAdmissionGateCases(test, target);
