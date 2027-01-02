/** Native Node entry for B selection and oracle contracts. */
import { test } from 'node:test';
import * as target from './mfa-i2-http-foundation.mjs';
import { registerAdmissionOracleCases } from './mfa-i2-admission-oracle-cases.mjs';
registerAdmissionOracleCases(test,target);
