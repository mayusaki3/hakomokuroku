/**
 * Node RED entrypoint: target absence is reported separately per case;
 * a nested missing dependency or failed fixture is not an expected RED.
 * Run with node --test from the repository root.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { registerIsolationTests } from './mfa-i2-isolation-cases.mjs';

const targets = {
  build: './mfa-i2-build-isolation.mjs',
  normal: '../src/server/mfa-i2-control.ts',
  instrumented: './mfa-i2-control.instrumented.ts',
  gate: './mfa-i2-control-gate.mjs',
  files: './mfa-i2-control-files.mjs',
  logs: './mfa-i2-log-guard.mjs',
};

/** Test target must exist; never classify an import dependency failure as RED. */
async function load(name) {
  const url = new URL(targets[name], import.meta.url);
  try { await access(url); }
  catch (error) {
    if (error?.code === 'ENOENT') assert.fail('TARGET_NOT_IMPLEMENTED: ' + name);
    throw error;
  }
  return import(url.href);
}

registerIsolationTests(test, load);
