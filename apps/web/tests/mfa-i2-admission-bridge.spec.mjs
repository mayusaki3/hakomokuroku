/** Vitest runner; static imports are retained for Istanbul. */
import { test } from 'vitest';
import * as normal from '../src/server/mfa-i2-control.ts';
import * as instrumented from './mfa-i2-control.instrumented.ts';
import * as gateTarget from './mfa-i2-control-gate.mjs';
import { registerAdmissionBridgeCases } from './mfa-i2-admission-bridge-cases.mjs';
registerAdmissionBridgeCases(test, { normal, instrumented, gateTarget });
