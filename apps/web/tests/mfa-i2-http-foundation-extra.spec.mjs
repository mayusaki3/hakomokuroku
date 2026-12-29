/** Shared numbered contracts, with static target import for Istanbul instrumentation. */
import { test } from 'vitest';
import * as target from './mfa-i2-http-foundation.mjs';
import { preflight, requireTarget } from './mfa-i2-http-foundation-test-support.mjs';
import { registerExtraFoundationCases } from './mfa-i2-http-foundation-extra-cases.mjs';
registerExtraFoundationCases(test,async()=>{await preflight();await requireTarget();return target;});
