/** Node runner for bridge and adapter contracts. */
import { test } from 'node:test';
import * as normal from '../src/server/mfa-i2-control.ts';
import * as instrumented from './mfa-i2-control.instrumented.ts';
import * as gateTarget from './mfa-i2-control-gate.mjs';
import { registerAdmissionBridgeCases } from './mfa-i2-admission-bridge-cases.mjs';
registerAdmissionBridgeCases(test, { normal, instrumented, gateTarget });
