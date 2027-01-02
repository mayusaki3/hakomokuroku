/**
 * GC-R01-I2-06-B-V01-01: shared gate/phase authorization contracts.
 * Uses only synthetic owner fixtures inside the caller's canonical proof root.
 * The current gate intentionally fails the new contracts. No mock gate is used.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, link, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { backupRoot, git, preflight } from './mfa-i2-http-foundation-test-support.mjs';

const prefix = 'MFA-RACE-027-I2-B-';
const route = '/api/auth/login/totp';
const internal = 'x-mfa-i2-capability';
const targetPath = 'apps/web/tests/mfa-i2-control-gate.mjs';

/** Require exact tracked source; only an explicit contract mismatch is RED. */
async function verifyTarget() {
  await preflight();
  assert.ok(git(['ls-tree', 'HEAD', '--', targetPath]) !== '', 'Gate prerequisite absent');
  assert.equal(git(['diff', 'HEAD', '--', targetPath]), '', 'Gate source identity mismatch');
}

/**
 * Allocate a private synthetic gate fixture. Keep evidence under proof root.
 * @param {string} mode Gate mode (only synthetic values).
 * @returns {Promise<object>} Marker, paths, and a synthetic request factory.
 */
async function fixture(mode = '1') {
  const ownerRoot = await mkdtemp(join(backupRoot, 'b-gate-'));
  const controlDir = join(ownerRoot, 'barriers');
  const group = 'group-a', requestId = 'req-a', dir = join(controlDir, group);
  await mkdir(dir, { recursive: true });
  const ownerId = randomBytes(16).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const db = join(ownerRoot, 'isolated.db');
  await writeFile(db, '', { flag: 'wx' });
  await writeFile(join(ownerRoot, '.mfa-i2-owner.json'),
    JSON.stringify({ ownerId, database: 'isolated.db', control: 'barriers' }), { flag: 'wx' });
  const context = { method: 'POST', route, group, requestId };
  const request = () => ({
    method: context.method, url: context.route, socket: { remoteAddress: '127.0.0.1' },
    headers: {
      'x-mfa-race-test-secret': secret, 'x-mfa-race-test-control': '1',
      'x-mfa-race-test-group': group, 'x-mfa-race-test-request-id': requestId,
    },
    rawHeaders: [],
  });
  return {
    cfg: { mode, secret, ownerRoot, ownerId, controlDir, databaseUrl: 'file:' + db.replaceAll('\\', '/') },
    dir, context, request, plan: join(dir, requestId + '.admission.json'),
  };
}

/** Run against the real gate and always clear its process-local capabilities. */
async function withGate(target, mode, fn) {
  const f = await fixture(mode), gate = await target.createRequestGate(f.cfg);
  try { await fn(f, gate); }
  finally { gate.close(); assert.equal(gate.size(), 0, 'Gate cleanup failed'); }
}

/** New phase fixture must fail before the listener invokes a route. */
async function expectDenied(f, gate, req = f.request()) {
  const before = (await readdir(f.dir)).sort();
  const out = await gate.authorize(req);
  // This is the exact old behavior that the new contract must replace.
  if (out.kind === 'control' && gate.size() === 1 && typeof req.headers[internal] === 'string') {
    assert.fail('B_EXPECTED_RED: ADMISSION_FIXTURE_NOT_REJECTED');
  }
  assert.equal(out.kind, 'denied', 'Invalid phase fixture was not denied');
  assert.ok(!Object.hasOwn(req.headers, internal), 'Unexpected internal capability');
  assert.equal(gate.size(), 0, 'Denied request retained authority');
  assert.deepEqual((await readdir(f.dir)).sort(), before, 'Denied request modified control files');
}

/** Authorize the explicit phase and require the new single-use phase-bound consume API. */
async function authorizePhase(f, gate, phase) {
  await writeFile(f.plan, JSON.stringify({ phase }), { flag: 'wx' });
  const req = f.request();
  const out = await gate.authorize(req);
  assert.equal(out.kind, 'control', 'Valid phase fixture not authorized');
  const token = req.headers[internal];
  assert.ok(typeof token === 'string' && token.length > 0, 'Missing capability');
  assert.equal(gate.size(), 1, 'Capability registry mismatch');
  if (typeof gate.consumeAdmission !== 'function') {
    assert.fail('B_EXPECTED_RED: ADMISSION_PHASE_CONSUME_MISSING');
  }
  return token;
}

/** Register the same numbered contracts for native Node and Vitest. */
export function registerAdmissionGateCases(test, target) {
  function contract(id, name, fn) {
    test(prefix + id + ': ' + name, async () => {
      await verifyTarget();
      await fn();
    });
  }
  contract('U01-P01', 'legacy no-fixture gate contract remains unchanged', async () => {
    await withGate(target, '1', async (f, gate) => {
      const req = f.request();
      assert.equal((await gate.authorize(req)).kind, 'control');
      assert.equal(gate.consume(req.headers[internal], f.context), true);
      assert.equal(gate.consume(req.headers[internal], f.context), false);
      assert.equal(gate.size(), 0);
      assert.deepEqual(await readdir(f.dir), []);
    });
  });
  contract('U01-P02', 'unauthorized request never consumes invalid phase fixture', async () => {
    for (const variant of ['disabled', 'wrong-secret', 'missing-secret', 'non-loopback', 'no-command']) {
      await withGate(target, variant === 'disabled' ? '0' : '1', async (f, gate) => {
        await writeFile(f.plan, '{', { flag: 'wx' });
        const req = f.request();
        if (variant === 'wrong-secret') req.headers['x-mfa-race-test-secret'] = 'invalid';
        if (variant === 'missing-secret') delete req.headers['x-mfa-race-test-secret'];
        if (variant === 'non-loopback') req.socket.remoteAddress = '192.0.2.1';
        if (variant === 'no-command') delete req.headers['x-mfa-race-test-control'];
        assert.equal((await gate.authorize(req)).kind, 'ordinary');
        assert.ok(!Object.hasOwn(req.headers, internal));
        assert.equal(gate.size(), 0);
        assert.equal(await readFile(f.plan, 'utf8'), '{');
        assert.deepEqual(await readdir(f.dir), ['req-a.admission.json']);
      });
    }
  });
  contract('U01-P03', 'forged inbound capability stripped without authority', async () => {
    await withGate(target, '1', async (f, gate) => {
      await writeFile(f.plan, '{"phase":"post"}', { flag: 'wx' });
      const req = f.request();
      delete req.headers['x-mfa-race-test-secret'];
      req.headers[internal] = 'forged';
      req.rawHeaders = ['X-Mfa-I2-Capability', 'forged'];
      assert.equal((await gate.authorize(req)).kind, 'ordinary');
      assert.ok(!Object.hasOwn(req.headers, internal));
      assert.equal(req.rawHeaders.length, 0);
      assert.equal(gate.size(), 0);
    });
  });
  for (const [id, phase] of [['01','pre'],['02','post'],['03','both']]) {
    contract('U01-' + id, 'authorized phase is bound: ' + phase, async () => {
      await withGate(target, '1', async (f, gate) => {
        const token = await authorizePhase(f, gate, phase);
        assert.deepEqual(gate.consumeAdmission(token, f.context), { phase });
        assert.equal(gate.size(), 0);
        assert.equal(gate.consumeAdmission(token, f.context), null);
        assert.deepEqual(await readdir(f.dir), ['req-a.admission.json']);
      });
    });
  }
  const invalid = [
    ['04','malformed JSON','{'],
    ['05','array','[]'],
    ['06','unknown phase','{"phase":"retry"}'],
    ['07','extra key','{"phase":"post","clock":true}'],
    ['08','non-string phase','{"phase":1}'],
    ['09','oversized fixture',' '.repeat(4097) + '{"phase":"post"}'],
    ['10','missing phase','{}'],
    ['11','null fixture','null'],
  ];
  for (const [id, name, content] of invalid) {
    contract('U01-' + id, 'reject ' + name, async () => {
      await withGate(target, '1', async (f, gate) => {
        await writeFile(f.plan, content, { flag: 'wx' });
        await expectDenied(f, gate);
        assert.equal(await readFile(f.plan, 'utf8'), content);
      });
    });
  }
  contract('U01-12', 'reject hardlinked phase fixture', async () => {
    await withGate(target, '1', async (f, gate) => {
      const sibling = join(f.dir, 'owned-sibling.json');
      await writeFile(sibling, '{"phase":"post"}', { flag: 'wx' });
      await link(sibling, f.plan);
      await expectDenied(f, gate);
      assert.equal(await readFile(sibling, 'utf8'), '{"phase":"post"}');
    });
  });
  contract('U01-13', 'reject directory at fixture path', async () => {
    await withGate(target, '1', async (f, gate) => {
      await mkdir(f.plan);
      await expectDenied(f, gate);
    });
  });
  contract('U01-14', 'reject admission phase on reissue route', async () => {
    await withGate(target, '1', async (f, gate) => {
      await writeFile(f.plan, '{"phase":"post"}', { flag: 'wx' });
      const req = f.request();
      req.url = '/api/auth/totp/recovery/reissue';
      await expectDenied(f, gate, req);
    });
  });
  contract('U02-01', 'phase authority is one-use context-bound and cannot lower to legacy', async () => {
    await withGate(target, '1', async (f, gate) => {
      const token = await authorizePhase(f, gate, 'both');
      assert.equal(gate.consumeAdmission(token, { ...f.context, requestId: 'req-b' }), null);
      assert.equal(gate.size(), 1);
      assert.equal(gate.consume(token, f.context), false, 'Legacy consumption downgraded the phase');
      assert.equal(gate.size(), 1);
      assert.deepEqual(gate.consumeAdmission(token, f.context), { phase: 'both' });
      assert.equal(gate.consumeAdmission(token, f.context), null);
      assert.equal(gate.size(), 0);
    });
  });
  contract('U01-15', 'duplicate phase keys are denied rather than silently overwritten', async () => {
    await withGate(target, '1', async (f, gate) => {
      await writeFile(f.plan, '{"phase":"pre","phase":"post"}', { flag: 'wx' });
      await expectDenied(f, gate);
    });
  });
  contract('U01-16', 'one escaped JSON member still binds exactly its decoded phase', async () => {
    await withGate(target, '1', async (f, gate) => {
      await writeFile(f.plan, ' { "\\u0070hase" : "p\\u006fst" } \n', { flag: 'wx' });
      const req = f.request();
      assert.equal((await gate.authorize(req)).kind, 'control');
      if (typeof gate.consumeAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_PHASE_CONSUME_MISSING');
      assert.deepEqual(gate.consumeAdmission(req.headers[internal], f.context), {phase:'post'});
    });
  });
  contract('U01-17', 'legacy token cannot be consumed through admission API', async () => {
    await withGate(target, '1', async (f, gate) => {
      const req = f.request();
      assert.equal((await gate.authorize(req)).kind, 'control');
      if (typeof gate.consumeAdmission !== 'function') assert.fail('B_EXPECTED_RED: ADMISSION_PHASE_CONSUME_MISSING');
      assert.equal(gate.consumeAdmission(req.headers[internal], f.context), null);
      assert.equal(gate.size(), 1);
      assert.equal(gate.consume(req.headers[internal], f.context), true);
    });
  });
  contract('U01-18', 'expired, invalid-context and closed gate never consume a phase token', async () => {
    const f = await fixture();let time=0;
    const gate=await target.createRequestGate({...f.cfg,capabilities:{ttlMs:10,now:()=>time}});
    try {
      const token=await authorizePhase(f,gate,'post');
      assert.equal(gate.consumeAdmission(token,{...f.context,method:'GET'}),null);
      assert.equal(gate.size(),1);
      time=10;
      assert.equal(gate.consumeAdmission(token,f.context),null);
      assert.equal(gate.size(),0);
      const req=f.request();
      assert.equal((await gate.authorize(req)).kind,'control');
      gate.close();
      assert.equal(gate.consumeAdmission(req.headers[internal],f.context),null);
      assert.equal(gate.size(),0);
    } finally {gate.close();}
  });
  contract('U01-19', 'gate closing during asynchronous validation cannot issue late authority', async () => {
    await withGate(target,'1',async(f,gate)=>{
      await writeFile(f.plan,'{"phase":"post"}',{flag:'wx'});
      const req=f.request(), pending=gate.authorize(req);
      gate.close();
      const result=await pending;
      if(result.kind==='control'&&gate.size()===1)assert.fail('B_EXPECTED_RED: ADMISSION_LATE_ISSUE');
      assert.notEqual(result.kind,'control');
      assert.ok(!Object.hasOwn(req.headers,internal));
      assert.equal(gate.size(),0);
    });
  });
  contract('U01-20', 'registry rejects unsupported phase or route before issuing capability', async () => {
    const registry=target.createCapabilityRegistry();
    const context={method:'POST',route,group:'group-a',requestId:'req-a'};
    for(const [ctx,phase] of [[context,'unknown'],[{...context,route:'/api/auth/totp/recovery/reissue'},'post']]){
      let rejected=false;
      try {registry.issue(ctx,phase);} catch {rejected=true;}
      if(!rejected)assert.fail('B_EXPECTED_RED: ADMISSION_REGISTRY_PHASE_NOT_REJECTED');
      assert.equal(registry.size(),0);
    }
  });
  contract('U01-21', 'wrong JSON member and invalid escape are denied', async () => {
    for (const content of ['{"other":"post"}', '{"phase":"p\\qst"}']) {
      await withGate(target,'1',async(f,gate)=>{
        await writeFile(f.plan,content,{flag:'wx'});
        await expectDenied(f,gate);
        assert.equal(await readFile(f.plan,'utf8'),content);
      });
    }
  });
  contract('U05-P01', 'fixed 70-case mapping matches original 145 invariant inventory', async () => {
    const source = JSON.parse(await readFile(new URL('./fixtures-a-scenario-list.json', import.meta.url), 'utf8'));
    const actual = JSON.parse(await readFile(new URL('./fixtures-b-scenario-list.json', import.meta.url), 'utf8'));
    const names = ['valid-simultaneous','valid-a-first','valid-b-first','replay-distinct','replay-used',
      'mixed-simultaneous','mixed-invalid-first','mixed-valid-first','same-challenge-valid','same-challenge-mixed',
      'used-unconsumed', ...source.filter(x => x.scenario.startsWith('guard-')).map(x => x.scenario),
      'lock-sequential-rollover','lock-failure-first','lock-reset-middle','lock-success-first','admission-before-read'];
    assert.equal(source.length, 145);
    assert.equal(new Set(source.map(x => x.scenario)).size, 145);
    assert.equal(names.length, 70);
    assert.equal(new Set(names).size, 70);
    const expected = names.map((name, i) => {
      const entry = source.find(x => x.scenario === name);
      assert.ok(entry, 'Missing legacy scenario');
      return { caseId: 'MFA-RACE-027-I2-S08-B-R' + String(i + 1).padStart(2, '0'), ...entry };
    });
    assert.deepEqual(actual, expected);
  });
}
