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
import { createRequestGate } from './mfa-i2-control-gate.mjs';

// Mock only the dependency boundary; calls delegate to the real API by default.
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, writeFile: vi.fn(actual.writeFile), lstat: vi.fn(actual.lstat), readFile: vi.fn(actual.readFile), realpath: vi.fn(actual.realpath) };
});
const actual = await vi.importActual('node:fs/promises');
afterEach(() => {
  for (const key of ['writeFile', 'lstat', 'readFile', 'realpath']) {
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

/** Admission fixture filesystem faults fail closed, without reading or granting authority. */
for (const [id, kind] of [['22','lstat'],['23','realpath'],['24','readFile']]) {
  test('MFA-RACE-027-I2-B-U01-'+id+': owned admission fixture '+kind+' failure is denied', async () => withRoot(async root => {
    const cfg=await gateFixture(root), target=join(cfg.controlDir,'g','a.admission.json');
    const value='{"phase":"post"}';
    await actual.writeFile(target,value,{flag:'wx'});
    const gate=await createRequestGate(cfg);
    try {
      let hits=0;
      const fault=Object.assign(new Error('synthetic fixture access failure'),{code:'EACCES'});
      fs[kind].mockImplementation(async (path,...args)=>{
        if(path!==target)return actual[kind](path,...args);
        hits++;
        if(kind==='realpath')return join(cfg.controlDir,'g','different.json');
        throw fault;
      });
      fs.readFile.mockClear();
      const request={method:'POST',url:'/api/auth/login/totp',socket:{remoteAddress:'127.0.0.1'},headers:{
        'x-mfa-race-test-secret':cfg.secret,'x-mfa-race-test-control':'1',
        'x-mfa-race-test-group':'g','x-mfa-race-test-request-id':'a'
      }};
      assert.deepEqual(await gate.authorize(request),{kind:'denied'});
      assert.equal(hits,1);
      assert.equal(gate.size(),0);
      assert.ok(!Object.hasOwn(request.headers,'x-mfa-i2-capability'));
      if(kind!=='readFile')assert.ok(!fs.readFile.mock.calls.some(([path])=>path===target));
      assert.equal(await actual.readFile(target,'utf8'),value);
    } finally {gate.close();}
  }),30000);
}
