/**
 * GC-R01 replacement schema regression (MFA-RACE-023/024/027, MFA-MIG-001/003).
 * Run: pnpm --dir apps/web exec vitest run tests/mfa-event-schema.spec.ts
 * The prior durable-event schema test is preserved in Git history. The
 * historical migration SQL remains immutable, while the current schema must
 * implement the approved generation architecture. Actual DB constraints and
 * row retention are verified by run-mfa-migration-sqlite.mjs.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { describe, it } from 'vitest';

const root = process.cwd();
const schema = readFileSync(resolve(root, 'prisma/schema.prisma'), 'utf8');
const directory = resolve(root, 'prisma/migrations');
const history: {name: string; checksum: string}[] = JSON.parse(
  readFileSync(resolve(root, 'tests/fixtures/mfa-migration-history.json'), 'utf8'));

/** Return the exact model body, rejecting absent/duplicate declarations. */
function model(name: string): string {
  const matches = [...schema.matchAll(new RegExp('^model ' + name + ' \\{([\\s\\S]*?)^\\}', 'gm'))];
  assert.equal(matches.length, 1, name + ' model must exist exactly once');
  return matches[0][1];
}

describe('MFA replacement schema', () => {
  it('MFA-MIG-001-S01: generation is required BigInt with DB default 0, no dedicated index', () => {
    const user = model('User');
    assert.match(user, /^\s+recoveryCodeGeneration\s+BigInt\s+@default\(0\)\s*$/m);
    assert.equal((schema.match(/^\s+recoveryCodeGeneration\s+/gm) ?? []).length, 1);
    assert.doesNotMatch(user, /^\s*@@(?:index|unique|id)\([^\n]*recoveryCodeGeneration/m);
  });

  it('MFA-MIG-001-S02: no production event models, relations or observer artifacts', () => {
    // Remove comments before checking type/DB mapping declarations; the
    // explanatory references to retired models are not runtime schema fields.
    const definitions = schema.replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(definitions, /\b(?:MfaAuthEvent|MfaRecoveryRedemption|mfaAuthEvents|mfaRedemptions)\b/i);
    assert.doesNotMatch(definitions, /_MfaRaceWitness/i);
  });

  it('MFA-MIG-001-S03: dedicated login attempt and existing enrollment state remain separate', () => {
    const user = model('User');
    const attempt = model('MfaLoginAttempt');
    assert.match(user, /^\s+totpFailCount\s+Int\s+@default\(0\)/m);
    assert.match(user, /^\s+mfaLoginAttempt\s+MfaLoginAttempt\?/m);
    assert.match(attempt, /^\s+userId\s+String\s+@id/m);
    assert.match(attempt, /^\s+failCount\s+Int\s+@default\(0\)/m);
    assert.match(attempt, /^\s+lockedUntil\s+DateTime\?/m);
    assert.match(attempt, /onDelete:\s*Cascade/);
  });

  it('MFA-MIG-003-S04: all ten historical migrations retain exact checksums', () => {
    assert.equal(history.length, 10);
    for (const {name, checksum} of history) {
      const actual = createHash('sha256').update(readFileSync(join(directory, name, 'migration.sql'))).digest('hex');
      assert.equal(actual, checksum, 'Historical SQL changed: ' + name);
    }
  });

  it('MFA-MIG-003-S05: one new migration follows the immutable baseline', () => {
    const names = readdirSync(directory, {withFileTypes: true})
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    assert.deepEqual(names.slice(0, history.length), history.map(entry => entry.name));
    assert.equal(names.length, history.length + 1);
    assert.ok(readFileSync(join(directory, names.at(-1)!, 'migration.sql'), 'utf8').trim().length > 0);
  });
});
