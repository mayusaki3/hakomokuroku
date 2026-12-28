/** Reuse the RED contract without changing assertions; Istanbul instruments imports. */
import { test } from 'vitest';
import { registerIsolationTests } from './mfa-i2-isolation-cases.mjs';
import * as build from './mfa-i2-build-isolation.mjs';
import * as normal from '../src/server/mfa-i2-control.ts';
import * as instrumented from './mfa-i2-control.instrumented.ts';
import * as gate from './mfa-i2-control-gate.mjs';
import * as files from './mfa-i2-control-files.mjs';
import * as logs from './mfa-i2-log-guard.mjs';

const targets = { build, normal, instrumented, gate, files, logs };
registerIsolationTests((name, fn) => test(name, fn, 30000), async name => targets[name]);
