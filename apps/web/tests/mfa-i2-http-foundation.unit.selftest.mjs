/** Dependency-free numbered Node unit RED entry point. */
import { test } from 'node:test';
import { registerFoundationCases } from './mfa-i2-http-foundation-cases.mjs';
registerFoundationCases(test);
