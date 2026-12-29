/** Dependency-free entry point for additional numbered foundation contracts. */
import { test } from 'node:test';
import { registerExtraFoundationCases } from './mfa-i2-http-foundation-extra-cases.mjs';
registerExtraFoundationCases(test);
