/**
 * I2 standard-library boundary fault tests. Actual fixture creation and all
 * unrelated filesystem operations remain real. No application DB is accessed.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { withRoot, repoFixture, gateFixture } from './mfa-i2-isolation-cases.mjs';
import { stageSources, verifyStagedSources } from './mfa-i2-build-isolation.mjs';
import { readControlFixture } from './mfa-i2-control-files.mjs';

// Mock only the dependency boundary; calls delegate to the real API by default.
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, writeFile: vi.fn(actual.writeFile), lstat: vi.fn(actual.lstat), readFile: vi.fn(actual.readFile) };
});
const actual = await vi.importActual('node:fs/promises');
afterEach(() => {
  for (const key of ['writeFile', 'lstat', 'readFile']) {
    fs[key].mockReset();
    fs[key].mockImplementation(actual[key]);
  }
});

/** Reject the first designated staging write after both output roots exist. */
test('MFA-RACE-027-I2-S01-g: staging write error rolls back only owned outputs', async () => withRoot(async root => {
  const f = await repoFixture(root);
  const sentinel = join(root, 'outside.txt');
  await actual.writeFile(sentinel, 'preserve');
  const target = join(f.workRoot, 'normal-source', 'README.md');
  const fault = Object.assign(new Error('synthetic write failure'), { code: 'EIO' });
  let hits = 0;
  fs.writeFile.mockImplementation(async (path, ...args) => {
    if (path === target && hits === 0) {
      hits++;
      assert.ok((await actual.lstat(join(f.workRoot, 'normal-source'))).isDirectory());
      assert.ok((await actual.lstat(join(f.workRoot, 'test-source'))).isDirectory());
      throw fault;
    }
    return actual.writeFile(path, ...args);
  });
  await assert.rejects(() => stageSources(f), error => error === fault);
  assert.equal(hits, 1);
  assert.deepEqual(await actual.readdir(f.workRoot), []);
  assert.equal(await actual.readFile(sentinel, 'utf8'), 'preserve');
  assert.equal(await actual.readFile(join(f.repository, 'README.md'), 'utf8'), 'synthetic tracked source\n');
}), 30000);

/** Model a special entry without requiring POSIX FIFO support on Windows. */
test('MFA-RACE-027-I2-S01-h: special tree entry rejected before reading bytes', async () => withRoot(async root => {
  const f = await repoFixture(root);
  const result = await stageSources(f);
  const target = join(result.normalDir, 'README.md');
  const sentinel = join(root, 'outside.txt');
  await actual.writeFile(sentinel, 'preserve');
  let hits = 0;
  fs.readFile.mockClear();
  fs.lstat.mockImplementation(async (path, ...args) => {
    const info = await actual.lstat(path, ...args);
    if (path !== target) return info;
    hits++;
    return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false };
  });
  await assert.rejects(() => verifyStagedSources(f, result), /I2 tree contains special entry/);
  assert.equal(hits, 1);
  assert.ok(!fs.readFile.mock.calls.some(([path]) => path === target));
  assert.equal(await actual.readFile(target, 'utf8'), 'synthetic tracked source\n');
  assert.equal(await actual.readFile(sentinel, 'utf8'), 'preserve');
}), 30000);

/** A true access error must not be treated as an absent optional fixture. */
test('MFA-RACE-027-I2-S05-f: fixture access error propagates unchanged', async () => withRoot(async root => {
  const cfg = await gateFixture(root);
  const ref = { controlDir: cfg.controlDir, group: 'g', requestId: 'a', kind: 'clock' };
  const target = join(cfg.controlDir, 'g', 'a.clock.json');
  const value = '{"now":"2026-12-27T00:00:00.000Z"}';
  await actual.writeFile(target, value);
  const fault = Object.assign(new Error('synthetic access failure'), { code: 'EACCES' });
  let hits = 0;
  fs.readFile.mockClear();
  fs.lstat.mockImplementation(async (path, ...args) => {
    if (path === target) { hits++; throw fault; }
    return actual.lstat(path, ...args);
  });
  await assert.rejects(() => readControlFixture(ref), error => error === fault);
  assert.equal(hits, 1);
  assert.ok(!fs.readFile.mock.calls.some(([path]) => path === target));
  assert.equal(await actual.readFile(target, 'utf8'), value);
}), 30000);
