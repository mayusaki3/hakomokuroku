/** Reuse numbered unit cases for Vitest/Istanbul GREEN. */
import { test } from 'vitest';
import { registerFoundationCases } from './mfa-i2-http-foundation-cases.mjs';
registerFoundationCases(test);
