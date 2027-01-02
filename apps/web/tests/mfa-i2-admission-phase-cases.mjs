/**
 * B-V01-02: request-local admission lifecycle and owned phase-file contracts.
 * Only synthetic files in a dedicated proof root; no database or HTTP access.
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, lstat, writeFile, link, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { backupRoot, git, preflight } from './mfa-i2-http-foundation-test-support.mjs';

const targetPath = 'apps/web/tests/mfa-i2-control-files.mjs';

/** Allocate separate owner fixtures for each case. Keep evidence intact. */
async function fixture() {
  const controlDir = await mkdtemp(join(backupRoot, 'b-phase-'));
  const group = 'group-a', requestId = 'req-a', dir = join(controlDir, group);
  await mkdir(dir);
  return { dir, ref: { controlDir, group, requestId, timeoutMs: 2000 } };
}

/** Await actual ready-file evidence, never a fixed sleep as ordering proof. */
async function ready(f, suffix) {
  const path = join(f.dir, f.ref.requestId + suffix);
  const deadline = performance.now() + 1500;
  for (;;) {
    try {
      const info = await lstat(path);
      assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
      assert.equal(await readFile(path, 'utf8'), '');
      return;
    } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    assert.ok(performance.now() < deadline, 'Ready marker was not observed');
    await delay(5);
  }
}

/** Attach rejection handling immediately; expose settlement for order assertions. */
function observe(promise) {
  const state = { settled: false };
  state.done = Promise.resolve(promise).then(
    value => { state.settled = true; return { ok: true, value }; },
    error => { state.settled = true; return { ok: false, error }; },
  );
  return state;
}

async function files(f, expected) {
  assert.deepEqual((await readdir(f.dir)).sort(), expected.map(s => f.ref.requestId + s).sort());
}

function success(result) { assert.equal(result.ok, true, 'Phase failed unexpectedly'); }
function failure(result) { assert.equal(result.ok, false, 'Phase unexpectedly succeeded'); assert.ok(result.error instanceof Error); }

/** Verify prerequisites before classifying an absent new export as expected RED. */
export function registerAdmissionPhaseCases(test, target) {
  function contract(id, name, fn) {
    test('MFA-RACE-027-I2-B-' + id + ': ' + name, async () => {
      await preflight();
      assert.ok(git(['ls-tree', 'HEAD', '--', targetPath]));
      assert.equal(git(['diff', 'HEAD', '--', targetPath]), '', 'Phase target identity mismatch');
      await fn();
    });
  }

  /** Internal API of the owned file layer, called only with gate-derived phase. */
  async function claim(f, phase, ref = f.ref) {
    if (typeof target.claimAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_CONTEXT_MISSING');
    return target.claimAdmission({ ...ref, phase });
  }
  async function release(f, phase) {
    if (typeof target.releaseAdmissionPhase !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_RELEASE_MISSING');
    return target.releaseAdmissionPhase({ ...f.ref, phase });
  }
  /** Always close the request context, even when an assertion fails. */
  async function withContext(f, phase, fn, ref = f.ref) {
    const ctx = await claim(f, phase, ref);
    try { await fn(ctx); }
    finally { await ctx.close(); assert.deepEqual(ctx.status(), { closed: true, activeWaiters: 0 }); }
  }
  function active(ctx, n) { assert.deepEqual(ctx.status(), { closed: false, activeWaiters: n }); }

  contract('U03-P01', 'legacy ready and release remain compatible', async () => {
    const f = await fixture(), wait = observe(target.readyAndWaitOwned(f.ref));
    await ready(f, '.ready');
    assert.equal(wait.settled, false);
    await target.releaseOwned(f.ref);
    success(await wait.done);
    await files(f, ['.ready', '.release']);
  });
  contract('U03-P02', 'legacy early and duplicate release are rejected', async () => {
    const f = await fixture();
    await assert.rejects(target.releaseOwned(f.ref));
    await files(f, []);
    const wait = observe(target.readyAndWaitOwned(f.ref));
    await ready(f, '.ready');
    await target.releaseOwned(f.ref);
    success(await wait.done);
    await assert.rejects(target.releaseOwned(f.ref));
    await files(f, ['.ready', '.release']);
  });
  contract('U02-02', 'pre-only context claims once and skips post', async () => {
    const f = await fixture();
    await withContext(f, 'pre', async ctx => {
      active(ctx, 0);
      await ready(f, '.admission.claim');
      const wait = observe(ctx.beforeAdmission());
      await ready(f, '.pre.ready'); active(ctx, 1); assert.equal(wait.settled, false);
      await release(f, 'pre'); success(await wait.done); active(ctx, 0);
      await ctx.afterAdmission();
      await files(f, ['.admission.claim', '.pre.ready', '.pre.release']);
    });
  });
  contract('U02-03', 'post-only context skips pre and waits only post', async () => {
    const f = await fixture();
    await withContext(f, 'post', async ctx => {
      await ctx.beforeAdmission();
      await files(f, ['.admission.claim']);
      const wait = observe(ctx.afterAdmission());
      await ready(f, '.post.ready'); active(ctx, 1); assert.equal(wait.settled, false);
      await release(f, 'post'); success(await wait.done);
      await files(f, ['.admission.claim', '.post.ready', '.post.release']);
    });
  });
  contract('U02-04', 'both phases are strictly ordered and one-shot', async () => {
    const f = await fixture();
    await withContext(f, 'both', async ctx => {
      await assert.rejects(async () => ctx.afterAdmission());
      const pre = observe(ctx.beforeAdmission());
      await ready(f, '.pre.ready');
      await assert.rejects(async () => ctx.beforeAdmission());
      await assert.rejects(async () => ctx.afterAdmission());
      await assert.rejects(target.releaseOwned(f.ref));
      await release(f, 'pre'); success(await pre.done);
      await assert.rejects(async () => ctx.beforeAdmission());
      const post = observe(ctx.afterAdmission());
      await ready(f, '.post.ready'); assert.equal(post.settled, false);
      await release(f, 'post'); success(await post.done);
      await assert.rejects(async () => ctx.afterAdmission());
      await files(f, ['.admission.claim', '.pre.ready', '.pre.release', '.post.ready', '.post.release']);
    });
  });
  contract('U02-05', 'close cancels outstanding wait and never advances another phase', async () => {
    for (const phase of ['pre', 'post']) {
      const f = await fixture();
      await withContext(f, phase, async ctx => {
        if (phase === 'post') await ctx.beforeAdmission();
        const wait = observe(phase === 'pre' ? ctx.beforeAdmission() : ctx.afterAdmission());
        await ready(f, '.' + phase + '.ready'); active(ctx, 1);
        await ctx.close(); failure(await wait.done);
        await assert.rejects(async () => ctx.afterAdmission());
        await files(f, ['.admission.claim', '.' + phase + '.ready']);
      });
    }
  });
  contract('U02-06', 'release and close race settles once and leaves no waiter', async () => {
    const f = await fixture();
    await withContext(f, 'both', async ctx => {
      const wait = observe(ctx.beforeAdmission());
      await ready(f, '.pre.ready');
      await Promise.allSettled([release(f, 'pre'), ctx.close()]);
      const result = await wait.done;
      if (result.ok) await ready(f, '.pre.release'); else failure(result);
      assert.deepEqual(ctx.status(), { closed: true, activeWaiters: 0 });
      await assert.rejects(async () => ctx.afterAdmission());
      assert.ok(!(await readdir(f.dir)).some(n => n.includes('.post.')));
    });
  });
  contract('U03-01', 'exclusive claim permits one owner and persists after close', async () => {
    const f = await fixture();
    // Check export before starting parallel contenders, so RED is not swallowed.
    if (typeof target.claimAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_CONTEXT_MISSING');
    const results = await Promise.allSettled([claim(f, 'both'), claim(f, 'both')]);
    const owners = results.filter(r => r.status === 'fulfilled');
    try {
      assert.equal(owners.length, 1);
      assert.equal(results.filter(r => r.status === 'rejected').length, 1);
      await ready(f, '.admission.claim');
    } finally { await Promise.all(owners.map(r => r.value.close())); }
    await assert.rejects(claim(f, 'pre'));
    await files(f, ['.admission.claim']);
  });
  contract('U03-02', 'invalid phase, path IDs, and timeout cannot create claim', async () => {
    const f = await fixture();
    if (typeof target.claimAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_CONTEXT_MISSING');
    for (const [phase, ref] of [
      ['unknown', f.ref], ['pre', { ...f.ref, group: '..' }],
      ['pre', { ...f.ref, requestId: 'req.a' }],
      ['pre', { ...f.ref, controlDir: 'relative' }],
      ...[0, -1, 1.5, 60001, NaN].map(timeoutMs => ['pre', { ...f.ref, timeoutMs }]),
    ]) await assert.rejects(claim(f, phase, ref));
    await files(f, []);
  });
  contract('U03-03', 'early, wrong-phase and duplicate release never create extra marker', async () => {
    const f = await fixture();
    // Test release API separately even before claim API exists.
    if (typeof target.releaseAdmissionPhase !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_RELEASE_MISSING');
    await assert.rejects(release(f, 'pre'));
    await files(f, []);
    await withContext(f, 'pre', async ctx => {
      await assert.rejects(release(f, 'pre'));
      const wait = observe(ctx.beforeAdmission());
      await ready(f, '.pre.ready');
      await assert.rejects(release(f, 'post'));
      await assert.rejects(release(f, '../pre'));
      await files(f, ['.admission.claim', '.pre.ready']);
      await release(f, 'pre'); success(await wait.done);
      await assert.rejects(release(f, 'pre'));
      await files(f, ['.admission.claim', '.pre.ready', '.pre.release']);
    });
  });
  contract('U03-04', 'phase timeout fails closed without release or later phase', async () => {
    for (const phase of ['pre', 'post']) {
      const f = await fixture();
      await withContext(f, phase, async ctx => {
        if (phase === 'post') await ctx.beforeAdmission();
        const start = performance.now();
        const result = await observe(phase === 'pre' ? ctx.beforeAdmission() : ctx.afterAdmission()).done;
        failure(result);
        assert.ok(performance.now() - start >= 40, 'Wait returned before deadline');
        assert.equal(ctx.status().activeWaiters, 0);
        await assert.rejects(async () => ctx.afterAdmission());
        await files(f, ['.admission.claim', '.' + phase + '.ready']);
      }, { ...f.ref, timeoutMs: 40 });
    }
  });
  contract('U03-05', 'precreated phase release is rejected, never consumed', async () => {
    const f = await fixture();
    if (typeof target.claimAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_CONTEXT_MISSING');
    await writeFile(join(f.dir, 'req-a.pre.release'), 'sentinel', { flag: 'wx' });
    // The claim or the selected wait may reject, but the barrier must not succeed.
    let ctx;
    try {
      const result = await observe(claim(f, 'pre')).done;
      if (result.ok) {
        ctx = result.value;
        failure(await observe(ctx.beforeAdmission()).done);
      } else failure(result);
      assert.equal(await readFile(join(f.dir, 'req-a.pre.release'), 'utf8'), 'sentinel');
      assert.ok(!(await readdir(f.dir)).includes('req-a.pre.ready'));
    } finally { if (ctx) await ctx.close(); }
  });
  contract('U03-06', 'linked claim marker cannot be replaced or accepted', async () => {
    const f = await fixture();
    if (typeof target.claimAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_CONTEXT_MISSING');
    const sibling = join(f.dir, 'sentinel');
    await writeFile(sibling, 'untouched', { flag: 'wx' });
    await link(sibling, join(f.dir, 'req-a.admission.claim'));
    await assert.rejects(claim(f, 'both'));
    assert.equal(await readFile(sibling, 'utf8'), 'untouched');
    assert.equal((await lstat(sibling)).nlink, 2);
  });
  contract('U03-07', 'independent request IDs cannot release or claim one another', async () => {
    const f = await fixture(), other = { ...f, ref: { ...f.ref, requestId: 'req-b' } };
    await withContext(f, 'pre', async a => {
      await withContext(other, 'pre', async b => {
        const wa = observe(a.beforeAdmission()), wb = observe(b.beforeAdmission());
        await ready(f, '.pre.ready'); await ready(other, '.pre.ready');
        await release(other, 'pre'); success(await wb.done);
        assert.equal(wa.settled, false);
        await release(f, 'pre'); success(await wa.done);
        assert.deepEqual((await readdir(f.dir)).sort(), ['req-a','req-b'].flatMap(id =>
          ['.admission.claim','.pre.ready','.pre.release'].map(s => id+s)).sort());
      });
    });
  });
  contract('U02-07', 'default timeout and immediate close leave no active waiter', async () => {
    const f = await fixture();
    await withContext(f, 'pre', async ctx => {
      const wait = observe(ctx.beforeAdmission());
      await ready(f, '.pre.ready');
      await release(f, 'pre'); success(await wait.done);
      await ctx.afterAdmission();
    }, { ...f.ref, timeoutMs: undefined });
    const g = await fixture();
    await withContext(g, 'both', async ctx => {
      const wait = observe(ctx.beforeAdmission());
      await ctx.close(); failure(await wait.done);
      await assert.rejects(async () => ctx.beforeAdmission());
      await files(g, ['.admission.claim']);
    });
    const h = await fixture();
    await withContext(h, 'post', async ctx => {
      await ctx.close();
      await assert.rejects(async () => ctx.beforeAdmission());
      await files(h, ['.admission.claim']);
    });
  });
  contract('U03-08', 'legacy and admission markers cannot switch protocol for an ID', async () => {
    if (typeof target.claimAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_CONTEXT_MISSING');
    const f = await fixture();
    const wait = observe(target.readyAndWaitOwned(f.ref));
    await ready(f, '.ready');
    await assert.rejects(claim(f, 'pre'));
    await target.releaseOwned(f.ref); success(await wait.done);
    await files(f, ['.ready', '.release']);
    const g = await fixture();
    await withContext(g, 'pre', async () => {
      await assert.rejects(target.readyAndWaitOwned(g.ref));
      await assert.rejects(target.releaseOwned(g.ref));
      await files(g, ['.admission.claim']);
    });
  });
  contract('U03-09', 'stale phase markers prevent fresh claim without changing evidence', async () => {
    if (typeof target.claimAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_CONTEXT_MISSING');
    for (const suffix of ['.pre.ready', '.post.ready', '.pre.release', '.post.release', '.release']) {
      const f = await fixture();
      const path = join(f.dir, f.ref.requestId + suffix);
      await writeFile(path, 'stale', { flag: 'wx' });
      await assert.rejects(claim(f, 'both'));
      assert.equal(await readFile(path, 'utf8'), 'stale');
      await files(f, [suffix]);
    }
  });
  contract('U03-10', 'nonempty or linked release markers cannot advance a phase', async () => {
    for (const linked of [false, true]) {
      const f = await fixture();
      await withContext(f, 'both', async ctx => {
        const wait = observe(ctx.beforeAdmission());
        await ready(f, '.pre.ready');
        const path = join(f.dir, 'req-a.pre.release');
        if (linked) {
          const sentinel = join(f.dir, 'sentinel');
          await writeFile(sentinel, '');
          await link(sentinel, path);
        } else {
          // Publish only a completed invalid marker; opening the final name first
          // can expose a valid empty release to the concurrent polling reader.
          const staged = join(f.dir, 'invalid-release');
          await writeFile(staged, 'bad', { flag: 'wx' });
          await rename(staged, path);
        }
        const result = await wait.done;
        failure(result);
        assert.equal(result.error.message, linked ? 'I2 unsafe control file' : 'I2 nonempty admission marker');
        active(ctx, 0);
        await assert.rejects(async () => ctx.afterAdmission());
        assert.ok(!(await readdir(f.dir)).includes('req-a.post.ready'));
      });
    }
  });
  contract('U03-11', 'controller requires empty owned claim and matching ready evidence', async () => {
    if (typeof target.releaseAdmissionPhase !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_RELEASE_MISSING');
    for (const invalid of ['claim', 'ready']) {
      const f = await fixture();
      await writeFile(join(f.dir, 'req-a.admission.claim'), invalid === 'claim' ? 'bad' : '');
      await writeFile(join(f.dir, 'req-a.pre.ready'), invalid === 'ready' ? 'bad' : '');
      await assert.rejects(release(f, 'pre'));
      await files(f, ['.admission.claim', '.pre.ready']);
    }
  });
  contract('U03-12', 'release created after claim but before phase ready is rejected', async () => {
    for (const phase of ['pre', 'post']) {
      const f = await fixture();
      await withContext(f, phase, async ctx => {
        if (phase === 'post') await ctx.beforeAdmission();
        await writeFile(join(f.dir, 'req-a.' + phase + '.release'), '', { flag: 'wx' });
        failure(await observe(phase === 'pre' ? ctx.beforeAdmission() : ctx.afterAdmission()).done);
        await assert.rejects(async () => ctx.afterAdmission());
        await files(f, ['.admission.claim', '.' + phase + '.release']);
      });
    }
  });
}
