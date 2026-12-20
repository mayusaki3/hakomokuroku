/**
 * MFA-RACE-027: controller/participant protocol self-tests.
 * Run directly with node --test; deliberately outside the Vitest glob.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { waitReady, release, readyAndWait } from './mfa-controlled-barrier.mjs';

async function withDirectory(fn) {
  const directory = await mkdtemp(join(tmpdir(), 'mfa-controlled-test-'));
  try { await fn(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test('MFA-RACE-027-B01: independent process participants, same challenge, controlled release', async () => {
  await withDirectory(async directory => {
    const children = [];
    const moduleUrl = new URL('./mfa-controlled-barrier.mjs', import.meta.url).href;
    const worker = `import { readyAndWait } from ${JSON.stringify(moduleUrl)};
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const [directory, id] = process.argv.slice(1);
await readyAndWait(directory, id);
await writeFile(join(directory, id + '-done.ready'), '', { flag: 'wx' });`;
    const start = id => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', worker, directory, id],
        { stdio: 'ignore', windowsHide: true });
      children.push(child);
      return new Promise(resolve => {
        child.once('error', () => resolve(-1));
        child.once('close', code => resolve(code));
      });
    };
    const finished = [start('req-a'), start('req-b')];
    try {
      await waitReady(directory, ['req-a', 'req-b']);
      assert.deepEqual((await readdir(directory)).sort(), ['req-a.ready', 'req-b.ready']);
      await release(directory, 'req-b');
      await waitReady(directory, ['req-b-done']);
      assert.ok(!(await readdir(directory)).includes('req-a-done.ready'));
      await release(directory, 'req-a');
      await waitReady(directory, ['req-a-done']);
      assert.deepEqual(await Promise.all(finished), [0, 0]);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      await Promise.all(finished);
    }
  });
});

test('MFA-RACE-027-B02: simultaneous release, separate request IDs', async () => {
  await withDirectory(async directory => {
    const a = readyAndWait(directory, 'a');
    const b = readyAndWait(directory, 'b');
    const settled = Promise.all([a, b]);
    try {
      await waitReady(directory, ['a', 'b']);
      await Promise.all([release(directory, 'a'), release(directory, 'b')]);
      await settled;
    } finally { await Promise.allSettled([a, b, settled]); }
  });
});

test('MFA-RACE-027-B03: invalid IDs, duplicate IDs, invalid timeout', async () => {
  await withDirectory(async directory => {
    for (const id of ['../x', '', 'a'.repeat(65), null]) {
      await assert.rejects(readyAndWait(directory, id), /Invalid request ID/);
      await assert.rejects(release(directory, id), /Invalid request ID/);
      await assert.rejects(waitReady(directory, [id]), /Invalid request ID/);
    }
    for (const ids of [[], ['a', 'a'], null]) {
      await assert.rejects(waitReady(directory, ids), /Invalid request list/);
    }
    for (const timeout of [0, -1, 1.5, 60_001, NaN]) {
      await assert.rejects(readyAndWait(directory, 'a', timeout), /Invalid timeout/);
      await assert.rejects(waitReady(directory, ['a'], timeout), /Invalid timeout/);
    }
    assert.deepEqual(await readdir(directory), []);
  });
});

test('MFA-RACE-027-B04: bounded wait, no release before ready, duplicate files rejected', async () => {
  await withDirectory(async directory => {
    await assert.rejects(waitReady(directory, ['absent'], 30), /Barrier timeout/);
    await assert.rejects(release(directory, 'absent'), /not ready/);
    const a = readyAndWait(directory, 'a', 1000);
    const done = a.then(() => true, () => false);
    try {
      await waitReady(directory, ['a']);
      await assert.rejects(readyAndWait(directory, 'a'), { code: 'EEXIST' });
      await release(directory, 'a');
      await assert.rejects(release(directory, 'a'), { code: 'EEXIST' });
      assert.equal(await done, true);
      await assert.rejects(readyAndWait(directory, 'b', 30), /Barrier timeout/);
    } finally { await done; }
  });
});
