/** Additional unit contracts for orchestration and boundary branches; no real child or service. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile, link } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { backupRoot, repository, commit, loadUnitTarget } from './mfa-i2-http-foundation-test-support.mjs';

const prefix='MFA-RACE-027-I2-A-';
// Load the fixed inventory synchronously during module collection; no pending I/O.
const list=JSON.parse(readFileSync(new URL('./fixtures-a-scenario-list.json',import.meta.url),'utf8'));

/** Build a wholly owned synthetic root. No migrations or application source are run. */
async function withPair(fn) {
  const root=await mkdtemp(join(backupRoot,'i2-next-proof-')),workRoot=join(root,'sources');
  try {
    await mkdir(workRoot);
    async function cfg(variant,sourceName) {
      const sourceDir=join(workRoot,sourceName),ownerRoot=join(root,variant+'-owner'),controlDir=join(ownerRoot,'barriers');
      await mkdir(join(sourceDir,'apps/web/tests/fixtures'),{recursive:true});
      await mkdir(controlDir,{recursive:true});
      const ownerId=randomBytes(16).toString('hex');
      await writeFile(join(ownerRoot,'.mfa-i2-owner.json'),JSON.stringify({ownerId,database:'isolated.db',control:'barriers'}));
      await writeFile(join(sourceDir,'apps/web/tests/fixtures/mfa-race-witness.sql'),await readFile(new URL('./fixtures/mfa-race-witness.sql',import.meta.url)));
      return {variant,sourceDir,ownerRoot,controlDir,ownerId,secret:randomBytes(32).toString('hex'),totpKey:randomBytes(32).toString('base64'),databaseUrl:'file:'+join(ownerRoot,'isolated.db').replaceAll('\\','/')};
    }
    const normal=await cfg('normal','normal-source'),instrumented=await cfg('instrumented','test-source');
    await fn({criteria:{repository,commit,workRoot},normal,instrumented});
  } finally {await rm(root,{recursive:true,force:true});}
}

/** Minimal real SQLite schema permits installation of the exact witness fixture. */
function makeDb(cfg) {
  // Defer native SQLite loading until owned DB access; bypass Vite 5 builtin resolution.
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db=new DatabaseSync(join(cfg.ownerRoot,'isolated.db'));
  try {db.exec('CREATE TABLE MfaLoginAttempt(userId TEXT, failCount INTEGER, lockedUntil DATETIME); CREATE TABLE LoginChallenge(id TEXT,userId TEXT,used INTEGER); CREATE TABLE AuthSession(id TEXT,userId TEXT)');}
  finally {db.close();}
}

/** A controllable fake harness, never launches or signals an actual process. */
function fakeHarness() {
  const builds=[],runs=[];
  let seq=0,failVariant=null,leak=false;
  const harness={
    async prepareBuild(cfg) {
      builds.push(cfg.variant);
      cfg.observe('stdout',Buffer.from('build'));
      makeDb(cfg);
      return {pnpm:'9.15.9',next:'14.2.5'};
    },
    async startServer(cfg) {
      if(cfg.variant===failVariant) throw Error('synthetic startup failure');
      const pid=++seq,port=10000+pid,startId='owned-'+pid;
      let close;
      const closed=new Promise(resolve=>{close=resolve});
      const h={pid,port,startId,closed,status:async()=>({activeCapabilities:0}),
        async stop(){close({code:0});return {exited:true,activeCapabilities:0,bridgePresent:false}}};
      cfg.onRuntime({pid,startId,closed});
      cfg.observe('stdout',Buffer.from(leak?'private-value':'clean'));
      runs.push({cfg,h});
      return h;
    },
  };
  return {harness,builds,runs,setFail:v=>{failVariant=v},setLeak:v=>{leak=v}};
}

export function registerExtraFoundationCases(test, load=loadUnitTarget) {
  const add=(id,name,fn)=>test(prefix+id+': '+name,async()=>fn(await load()));
  add('U02-06','registry batch success, status, and closed identity',async m=>{
    const r=m.createOwnedChildren();
    let close;
    const raw={pid:1,port:10001,startId:'one',variant:'instrumented',closed:new Promise(x=>{close=x}),status:async()=>({activeCapabilities:0}),stop:async()=>{close({code:0});return {exited:true}}};
    const [h]=await r.startAll([async()=>raw]);
    assert.equal(r.size,1);assert.deepEqual(await r.status(h),{activeCapabilities:0});
    await assert.rejects(()=>r.status({...h}));
    assert.equal((await r.stop(h)).exited,true);assert.equal(r.size,0);
    await h.closed;
  });
  add('U03-09','default bounded capture, buffer copy, idempotent final report',m=>{
    const c=m.createRuntimeCapture();const b=Buffer.from('private-value');
    c.observe('a','stdout',b);b.fill(0);c.register('private-value');c.register('private-value');
    const s=c.finish();assert.equal(s.pass,false);assert.deepEqual(c.finish(),s);
  });
  add('U04-06','list supports only connected inventory and tolerates no changed ID',m=>{
    assert.equal(m.selectFoundationScenarios(list,['--foundation','--list']).length,6);
    assert.throws(()=>m.selectFoundationScenarios([{...list[0],ids:'changed'},...list.slice(1)],['--foundation']));
    assert.throws(()=>m.selectFoundationScenarios(list,['--foundation','--foundation']));
    assert.throws(()=>m.selectFoundationScenarios(list,['--foundation','--list','--list']));
  });
  add('U04-07','missing or pre-existing proof DB and hardlink marker rejected',async m=>withPair(async pair=>{
    await m.validateBuildPair(pair,false);
    await assert.rejects(()=>m.validateBuildPair(pair,true));
    makeDb(pair.normal);
    await assert.rejects(()=>m.validateBuildPair(pair,false));
    makeDb(pair.instrumented);
    await m.validateBuildPair(pair,true);
    await link(join(pair.normal.ownerRoot,'.mfa-i2-owner.json'),join(pair.normal.ownerRoot,'extra-marker'));
    await assert.rejects(()=>m.validateBuildPair(pair,true));
  }));
  add('U02-07','foundation prepares once, shared ownership, batch rollback and cleanup',async m=>withPair(async pair=>{
    const fake=fakeHarness(),f=await m.createFoundation({...pair,harness:fake.harness});
    await assert.rejects(()=>f.start('normal','all-absent'));
    await f.prepare();assert.deepEqual(fake.builds,['normal','instrumented']);
    await assert.rejects(()=>f.prepare());
    const a=await f.start('instrumented','enabled');
    assert.deepEqual(await f.status(a),{activeCapabilities:0});
    fake.setFail('normal');
    await assert.rejects(()=>f.startAll([['instrumented','enabled'],['normal','all-absent']]));
    const history=await f.lifecycle();assert.equal(history.length,2);assert.equal(history[0].closed,false);assert.equal(history[1].closed,true);
    fake.setFail(null);
    const [b]=await f.startAll([['normal','all-absent']]);
    assert.notEqual(a.pid,b.pid);
    await f.stop(b);
    const s=await f.finish();assert.equal(s.pass,true);assert.equal(s.activeChildren,0);assert.equal(s.runtimeChildren,3);assert.equal(s.closedStreams,6);assert.deepEqual(await f.finish(),s);
    await assert.rejects(()=>f.start('normal','all-absent'));
  }));
  add('U03-10','foundation late secret detection fails safe summary',async m=>withPair(async pair=>{
    const fake=fakeHarness(),f=await m.createFoundation({...pair,harness:fake.harness});
    await f.prepare();fake.setLeak(true);
    const h=await f.start('instrumented','enabled');
    await f.stop(h);f.register('private-value');
    const s=await f.finish();assert.equal(s.pass,false);assert.equal(s.retainedBytes,0);assert.ok(!JSON.stringify(s).includes('private-value'));
  }));
  add('U02-08','failed stop is not success and does not discard live ownership',async m=>{
    const r=m.createOwnedChildren();
    let close,attempts=0;
    const raw={pid:1,port:10001,startId:'one',closed:new Promise(x=>{close=x}),async stop(){
      if(++attempts===1) throw Error('synthetic stop failure');
      close({code:0});return {exited:true};
    }};
    const h=r.register(raw);
    await assert.rejects(()=>r.stop(h));assert.equal(r.size,1);assert.equal(r.failed,true);
    await r.stop(h);assert.equal(r.size,0);
    const broken=m.createOwnedChildren();
    const rejected=Promise.reject(Error('synthetic close failure'));
    broken.register({...raw,closed:rejected});
    await Promise.resolve();assert.equal(broken.failed,true);
    const batch=m.createOwnedChildren();
    await assert.rejects(()=>batch.startAll([async()=>({...raw,stop:async()=>{throw Error('synthetic stop failure')}}),async()=>{throw Error('synthetic failure')}]),/cleanup failed/);
  });
  add('U02-09','invalid runtime identity closes launched child without registration',async m=>withPair(async pair=>{
    const fake=fakeHarness();
    const old=fake.harness.startServer;
    fake.harness.startServer=async cfg=>{const h=await old(cfg);return {...h,startId:'wrong'}};
    const f=await m.createFoundation({...pair,harness:fake.harness});
    await f.prepare();
    await assert.rejects(()=>f.start('instrumented','enabled'),/registration failed/);
    await fake.runs[0].h.closed;
    assert.equal((await f.lifecycle())[0].closed,true);
    await f.finish();
  }));
  add('U04-08','invalid criteria, marker contents and unknown witness variant',async m=>withPair(async pair=>{
    await assert.rejects(()=>m.validateBuildPair({...pair,criteria:{...pair.criteria,commit:'bad'}},false));
    await assert.rejects(()=>m.validateBuildPair({...pair,criteria:{...pair.criteria,workRoot:pair.criteria.repository}},false));
    await assert.rejects(()=>m.validateBuildPair({...pair,normal:{...pair.normal,totpKey:'bad'}},false));
    await writeFile(join(pair.normal.ownerRoot,'.mfa-i2-owner.json'),'{}');
    await assert.rejects(()=>m.validateBuildPair(pair,false));
    assert.throws(()=>m.checkWitnessSchema('unknown',[]));
    assert.throws(()=>m.selectFoundationScenarios(list,['--foundation',42]));
    assert.throws(()=>m.selectFoundationScenarios(list,['--foundation','--scenario=']));
  }));

  add('U02-10','rejected close evidence cannot produce passing foundation summary',async m=>withPair(async pair=>{
    const fake=fakeHarness();
    fake.harness.startServer=async cfg=>{
      const closed=Promise.reject(Error('synthetic close error'));
      const h={pid:1,port:10001,startId:'failed',closed,status:async()=>({activeCapabilities:0}),stop:async()=>({exited:true})};
      cfg.onRuntime(h);return h;
    };
    const f=await m.createFoundation({...pair,harness:fake.harness});
    await f.prepare();await f.start('instrumented','enabled');
    const s=await f.finish();assert.equal(s.pass,false);assert.equal(s.closedStreams,0);
    assert.equal((await f.lifecycle())[0].closeFailed,true);
  }));
  add('U03-11','known build value is detected without publishing raw output',async m=>withPair(async pair=>{
    const fake=fakeHarness();
    const old=fake.harness.prepareBuild;
    fake.harness.prepareBuild=async cfg=>{cfg.observe('stderr',Buffer.from(cfg.secret));return old(cfg)};
    const f=await m.createFoundation({...pair,harness:fake.harness});
    await assert.rejects(()=>f.prepare(),/Known synthetic value in build output/);
    assert.equal((await f.finish()).pass,false);
  }));

}
