/**
 * B-V01-03: adapter authority and request lifetime contracts.
 * Synthetic dependencies control completion order; real targets are imported.
 * No Next process, network, database, or real credentials are used.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { backupRoot, git, preflight } from './mfa-i2-http-foundation-test-support.mjs';

const key = Symbol.for('MFA_I2_INSTRUMENTED_ONLY');
const route = '/api/auth/login/totp';
const context = { method: 'POST', route, group: 'g', requestId: 'a' };
const header = 'x-mfa-i2-capability';
const paths = ['apps/web/src/server/mfa-i2-control.ts',
  'apps/web/tests/mfa-i2-control.instrumented.ts', 'apps/web/tests/mfa-i2-control-gate.mjs'];

/** Request factory with intentionally synthetic capability. */
function request({ token = 'a', url = route, method = 'POST', headers = {} } = {}) {
  return new Request('http://localhost' + url, { method, headers: {
    ...(token === null ? {} : { [header]: token }),
    'x-mfa-race-test-group': 'g', 'x-mfa-race-test-request-id': 'a', ...headers,
  } });
}

/** Install only a test-local bridge and restore process global state. */
async function withBridge(bridge, fn) {
  assert.ok(!Object.hasOwn(globalThis, key), 'Existing bridge prerequisite failed');
  if (bridge !== null) Object.defineProperty(globalThis, key, { value: bridge, configurable: true });
  try { await fn(); }
  finally { delete globalThis[key]; }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function observe(p) {
  return Promise.resolve(p).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
}

/** Controllable file-layer double; bridge itself is never mocked in lifecycle tests. */
function phaseContext() {
  const entered = deferred(), pending = deferred();
  let closed = false, activeWaiters = 0, closes = 0;
  return {
    entered: entered.promise, get closes() { return closes; },
    handle: {
      async beforeAdmission() {
        if (closed) throw new Error('closed');
        activeWaiters++; entered.resolve();
        try { await pending.promise; } finally { activeWaiters--; }
      },
      async afterAdmission() { if (closed) throw new Error('closed'); },
      async close() {
        if (closed) return;
        closed = true; closes++;
        if (activeWaiters) { pending.reject(new Error('cancelled')); await pending.promise.catch(() => {}); }
      },
      status: () => ({ closed, activeWaiters }),
    },
  };
}

/** Wrap synthetic gate authority and record exact operations, never print tokens. */
function gateDouble() {
  const entries = new Map(), calls = [];
  const consume = (token, ctx, phase) => {
    calls.push({ token, ctx, phase });
    const e = entries.get(token);
    if (!e || JSON.stringify(e.ctx) !== JSON.stringify(ctx) || (phase ? !e.phase : e.phase)) return phase ? null : false;
    entries.delete(token);
    return phase ? { phase: e.phase } : true;
  };
  return { calls, issue: (token, ctx, phase) => entries.set(token, { ctx, phase }),
    consumeAdmission: (token, ctx) => consume(token, ctx, true),
    consume: (token, ctx) => consume(token, ctx, false),
    discard: token => entries.delete(token), size: () => entries.size, close: () => entries.clear() };
}

/** Synthetic response events model request end and disconnect, not actual sockets. */
function response() { return Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false }); }
function stats(bridge, capabilities, contexts, waiters) {
  assert.deepEqual(bridge.status(), { activeCapabilities: capabilities, activeContexts: contexts, activeWaiters: waiters });
}

export function registerAdmissionBridgeCases(test, targets) {
  const { normal, instrumented, gateTarget } = targets;
  function contract(id, title, fn) {
    test('MFA-RACE-027-I2-B-' + id + ': ' + title, async () => {
      await preflight();
      for (const path of paths) {
        assert.ok(git(['ls-tree', 'HEAD', '--', path]), 'Target prerequisite absent');
        assert.equal(git(['diff', 'HEAD', '--', path]), '', 'Target identity mismatch');
      }
      await fn();
    });
  }
  function getter(target) {
    if (typeof target.getMfaAdmissionControl !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_ADAPTER_MISSING');
    return target.getMfaAdmissionControl;
  }
  /** Use real bridge export with injected file operations and authority. */
  async function withLifecycle(fn, override = {}) {
    if (typeof gateTarget.createAdmissionBridge !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_BRIDGE_MISSING');
    const controlDir = await mkdtemp(join(backupRoot, 'b-bridge-'));
    const gate = gateDouble(), claims = [], legacy = [];
    const bridge = gateTarget.createAdmissionBridge({ gate, controlDir,
      claimAdmission: async ref => { const c = phaseContext(); claims.push({ ref, ...c, item: c }); return c.handle; },
      readyAndWaitOwned: async ref => { legacy.push(ref); }, ...override });
    try { await fn({ bridge, gate, claims, legacy, controlDir }); }
    finally { await bridge.close(); stats(bridge, 0, 0, 0); }
  }
  function attach(bridge, token, res = response()) {
    const finish = bridge.attachRequest(token, res);
    assert.equal(typeof finish, 'function');
    return { res, finish };
  }

  contract('U04-P01', 'normal adapter remains inert with bridge present', async () => {
    await withBridge({ waitBeforeAdmission: () => assert.fail('normal invoked bridge') }, async () => {
      assert.equal(await normal.getMfaTestControl(request()), null);
    });
  });
  contract('U04-P02', 'legacy instrumented adapter passes exact token and context', async () => {
    const calls = [];
    await withBridge({ waitBeforeAdmission: async (token, ctx) => calls.push({ token, ctx }) }, async () => {
      assert.equal(await instrumented.getMfaTestControl(request()), null);
      assert.deepEqual(calls, [{ token: 'a', ctx: context }]);
    });
  });
  contract('U04-01', 'new normal adapter never inspects request or bridge', async () => {
    const acquire = getter(normal);
    await withBridge({ openAdmission: () => assert.fail('normal invoked bridge') }, async () => {
      const unreadable = new Proxy({}, { get() { assert.fail('normal inspected request'); } });
      assert.equal(await acquire(unreadable), null);
    });
  });
  contract('U04-02', 'instrumented adapter requires bridge and token, rejects query', async () => {
    const acquire = getter(instrumented);
    await withBridge(null, async () => assert.equal(await acquire(request()), null));
    await withBridge({}, async () => assert.equal(await acquire(request()), null));
    await withBridge({ openAdmission: () => assert.fail('invalid request reached bridge') }, async () => {
      assert.equal(await acquire(request({ token: null })), null);
      assert.equal(await acquire(request({ url: route + '?x=1' })), null);
    });
  });
  contract('U04-03', 'instrumented adapter forwards only exact context and preserves result or rejection', async () => {
    const acquire = getter(instrumented), handle = phaseContext().handle, calls = [];
    await withBridge({ openAdmission: async (token, ctx) => { calls.push({ token, ctx }); return handle; } }, async () => {
      assert.equal(await acquire(request({ headers: { 'x-mfa-phase': 'post' } })), handle);
      assert.deepEqual(calls, [{ token: 'a', ctx: context }]);
    });
    const fault = new Error('synthetic bridge fault');
    await withBridge({ openAdmission: async () => { throw fault; } }, async () => {
      await assert.rejects(() => acquire(request()), e => e === fault);
    });
  });
  contract('U04-04', 'bound authority creates exactly one context with selected phase', async () => {
    await withLifecycle(async ({ bridge, gate, claims, controlDir }) => {
      gate.issue('a', context, 'post');
      const bound = attach(bridge, 'a');
      stats(bridge, 1, 0, 0);
      assert.equal(await bridge.openAdmission('a', { ...context, requestId: 'wrong' }), null);
      stats(bridge, 1, 0, 0);
      const handle = await bridge.openAdmission('a', context);
      assert.equal(handle, claims[0]?.handle);
      assert.equal(claims.length, 1);
      assert.deepEqual(claims[0].ref, { controlDir, group: 'g', requestId: 'a', phase: 'post', timeoutMs: 10000 });
      assert.equal(await bridge.openAdmission('a', context), null);
      stats(bridge, 0, 1, 0);
      await bound.finish(); stats(bridge, 0, 0, 0);
      assert.equal(claims[0].item.closes, 1);
    });
  });
  contract('U04-05', 'unbound or forged token cannot claim; legacy path remains distinct', async () => {
    await withLifecycle(async ({ bridge, gate, claims, legacy, controlDir }) => {
      gate.issue('a', context, 'pre');
      assert.equal(await bridge.openAdmission('a', context), null);
      assert.equal(gate.size(), 1);
      assert.equal(await bridge.openAdmission('forged', context), null);
      const bound = attach(bridge, 'a'); await bound.finish();
      gate.issue('old', context, null);
      const old = attach(bridge, 'old');
      assert.equal(await bridge.openAdmission('old', context), null);
      assert.deepEqual(legacy, [{ controlDir, group: 'g', requestId: 'a', timeoutMs: 10000 }]);
      assert.equal(claims.length, 0);
      await old.finish();
      stats(bridge, 0, 0, 0);
    });
  });
  contract('U04-06', 'response close cancels active waiter and removes context', async () => {
    await withLifecycle(async ({ bridge, gate, claims }) => {
      gate.issue('a', context, 'both');
      const bound = attach(bridge, 'a');
      const handle = await bridge.openAdmission('a', context);
      const wait = observe(handle.beforeAdmission());
      await claims[0].item.entered;
      stats(bridge, 0, 1, 1);
      bound.res.destroyed = true;
      bound.res.emit('close');
      assert.equal((await wait).ok, false);
      await bound.finish(); await bound.finish();
      await assert.rejects(() => handle.afterAdmission());
      assert.equal(claims[0].item.closes, 1);
      assert.equal(bound.res.listenerCount('close'), 0);
      stats(bridge, 0, 0, 0);
    });
  });
  contract('U04-07', 'close during pending claim closes late context before exposing it', async () => {
    const entered = deferred(), pending = deferred(), c = phaseContext();
    await withLifecycle(async ({ bridge, gate }) => {
      gate.issue('a', context, 'post');
      const bound = attach(bridge, 'a');
      const opening = observe(bridge.openAdmission('a', context));
      await entered.promise;
      bound.res.destroyed = true; bound.res.emit('close');
      pending.resolve(c.handle);
      const result = await opening;
      assert.equal(result.ok, false, 'Cancelled claim must reject rather than continue without control');
      await bound.finish();
      assert.equal(c.closes, 1);
      stats(bridge, 0, 0, 0);
    }, { claimAdmission: async () => { entered.resolve(); return pending.promise; } });
  });
  contract('U04-08', 'claim fault propagates and finalizer discards authority', async () => {
    const fault = new Error('synthetic claim fault');
    await withLifecycle(async ({ bridge, gate }) => {
      gate.issue('a', context, 'pre');
      const bound = attach(bridge, 'a');
      await assert.rejects(() => bridge.openAdmission('a', context), e => e === fault);
      await bound.finish(); stats(bridge, 0, 0, 0);
    }, { claimAdmission: async () => { throw fault; } });
  });
  contract('U04-09', 'shutdown cancels all waits and revokes unused authorities', async () => {
    await withLifecycle(async ({ bridge, gate, claims }) => {
      const second = { ...context, requestId: 'b' };
      gate.issue('a', context, 'pre'); gate.issue('b', second, 'pre'); gate.issue('unused', context, 'post');
      const a = attach(bridge, 'a'), b = attach(bridge, 'b');
      const handles = [await bridge.openAdmission('a', context), await bridge.openAdmission('b', second)];
      const waits = handles.map(h => observe(h.beforeAdmission()));
      await Promise.all(claims.map(c => c.item.entered));
      stats(bridge, 1, 2, 2);
      await bridge.close();
      assert.deepEqual((await Promise.all(waits)).map(r => r.ok), [false, false]);
      assert.equal(claims.every(c => c.item.closes === 1), true);
      assert.equal(await bridge.openAdmission('unused', context), null);
      await a.finish(); await b.finish();
      stats(bridge, 0, 0, 0);
    });
  });
  contract('U04-10', 'closing one response does not cancel another request', async () => {
    await withLifecycle(async ({ bridge, gate, claims }) => {
      const second = { ...context, requestId: 'b' };
      gate.issue('a', context, 'pre'); gate.issue('b', second, 'pre');
      const a = attach(bridge, 'a'), b = attach(bridge, 'b');
      const ha = await bridge.openAdmission('a', context), hb = await bridge.openAdmission('b', second);
      const wa = observe(ha.beforeAdmission()), wb = observe(hb.beforeAdmission());
      await Promise.all(claims.map(c => c.item.entered));
      await a.finish(); assert.equal((await wa).ok, false);
      stats(bridge, 0, 1, 1);
      assert.equal(claims[1].item.closes, 0);
      await b.finish(); assert.equal((await wb).ok, false);
      stats(bridge, 0, 0, 0);
    });
  });
  contract('U04-11', 'duplicate or closed response attachment cannot replace authority', async () => {
    await withLifecycle(async ({ bridge, gate }) => {
      gate.issue('a', context, 'pre');
      const first = attach(bridge, 'a');
      assert.throws(() => bridge.attachRequest('a', response()));
      assert.equal(first.res.listenerCount('close'), 1);
      gate.issue('b', context, 'post');
      const dead = response(); dead.destroyed = true;
      assert.throws(() => bridge.attachRequest('b', dead));
      assert.equal(gate.size(), 1);
      gate.issue('c', context, 'post');
      const ended = response(); ended.writableEnded = true;
      assert.throws(() => bridge.attachRequest('c', ended));
      assert.equal(gate.size(), 1);
      await first.finish();
      await bridge.close();
      assert.throws(() => bridge.attachRequest('d', response()));
    });
  });
  contract('U04-12', 'legacy bridge waits only for bound authority, propagates failures', async () => {
    const fault = new Error('synthetic legacy wait fault');
    let calls = 0;
    await withLifecycle(async ({ bridge, gate }) => {
      gate.issue('old', context, null);
      await bridge.waitBeforeAdmission('old', context);
      assert.equal(calls, 0);
      const bound = attach(bridge, 'old');
      await bridge.waitBeforeAdmission('old', { ...context, requestId: 'wrong' });
      assert.equal(calls, 0);
      await assert.rejects(() => bridge.waitBeforeAdmission('old', context), e => e === fault);
      assert.equal(calls, 1);
      await bridge.waitBeforeAdmission('old', context);
      assert.equal(calls, 1);
      await bound.finish();
    }, { readyAndWaitOwned: async () => { calls++; throw fault; } });
  });
  contract('U04-13', 'shutdown waits for pending claim and closes its late context', async () => {
    const started = deferred(), pending = deferred(), c = phaseContext();
    await withLifecycle(async ({ bridge, gate }) => {
      gate.issue('a', context, 'post');
      const bound = attach(bridge, 'a');
      const opening = observe(bridge.openAdmission('a', context));
      await started.promise;
      const stopping = bridge.close();
      pending.resolve(c.handle);
      assert.equal((await opening).ok, false, 'Cancelled claim must reject rather than continue without control');
      await stopping;
      await bound.finish();
      assert.equal(c.closes, 1);
    }, { claimAdmission: async () => { started.resolve(); return pending.promise; } });
  });
  contract('U04-14', 'adapter missing identifiers pass empty fields without deriving phase', async () => {
    const acquire = getter(instrumented), calls = [];
    const req = new Request('http://localhost' + route, { method: 'POST', headers: { [header]: 'a' } });
    await withBridge({ openAdmission: async (token, ctx) => { calls.push({ token, ctx }); return null; } },
      async () => assert.equal(await acquire(req), null));
    assert.deepEqual(calls, [{ token: 'a', ctx: { ...context, group: '', requestId: '' } }]);
  });
  contract('U04-15', 'legacy pending wait is visible and finalizer awaits settlement', async () => {
    const started = deferred(), pending = deferred();
    await withLifecycle(async ({ bridge, gate }) => {
      gate.issue('old', context, null);
      const bound = attach(bridge, 'old');
      const waiting = bridge.openAdmission('old', context);
      await started.promise;
      stats(bridge, 0, 0, 1);
      const finishing = bound.finish();
      pending.resolve();
      assert.equal(await waiting, null);
      await finishing;
      stats(bridge, 0, 0, 0);
    }, { readyAndWaitOwned: async () => { started.resolve(); await pending.promise; } });
  });
  contract('U04-16', 'response close failure remains observable and shutdown fails closed', async () => {
    if (typeof gateTarget.createAdmissionBridge !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_BRIDGE_MISSING');
    const controlDir = await mkdtemp(join(backupRoot, 'b-bridge-'));
    const gate = gateDouble(), fault = new Error('synthetic close fault');
    const item = phaseContext();
    const bridge = gateTarget.createAdmissionBridge({ gate, controlDir,
      claimAdmission: async () => ({ ...item.handle, close: async () => { throw fault; } }),
      readyAndWaitOwned: async () => {},
    });
    gate.issue('a', context, 'pre');
    const bound = attach(bridge, 'a');
    await bridge.openAdmission('a', context);
    bound.res.emit('close');
    await assert.rejects(bound.finish(), error => error === fault);
    await assert.rejects(bridge.close(), error => error === fault);
    assert.equal(bound.res.listenerCount('close'), 0);
    stats(bridge, 0, 1, 0);
  });
  contract('U04-17', 'response close before adapter acquisition rejects rather than downgrades', async () => {
    await withLifecycle(async ({ bridge, gate, claims }) => {
      gate.issue('a', context, 'pre');
      const bound = attach(bridge, 'a');
      bound.res.destroyed = true;
      bound.res.emit('close');
      await assert.rejects(() => bridge.openAdmission('a', context));
      assert.equal(claims.length, 0);
      await bound.finish();
      stats(bridge, 0, 0, 0);
    });
  });
}
