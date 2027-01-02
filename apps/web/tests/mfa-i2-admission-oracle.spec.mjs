/** Vitest entry with static target import for Istanbul. */
import { test } from 'vitest';
import * as target from './mfa-i2-http-foundation.mjs';
import { registerAdmissionOracleCases } from './mfa-i2-admission-oracle-cases.mjs';
// The CLI listing contract starts bounded native children; allow Windows startup overhead.
registerAdmissionOracleCases((name,fn)=>test(name,fn,60000),target);
