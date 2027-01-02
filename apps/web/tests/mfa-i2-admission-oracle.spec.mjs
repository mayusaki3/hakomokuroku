/** Vitest entry with static target import for Istanbul. */
import { test } from 'vitest';
import * as target from './mfa-i2-http-foundation.mjs';
import { registerAdmissionOracleCases } from './mfa-i2-admission-oracle-cases.mjs';
registerAdmissionOracleCases(test,target);
