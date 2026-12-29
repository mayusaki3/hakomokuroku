/** A real Next/SQLite acceptance suite. Only owned synthetic inputs are used. */
import assert from 'node:assert/strict';
import { before, after, test as nodeTest } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, writeFile, realpath, rename } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { stageSources, verifyStagedSources, verifyBuildSeparation } from './mfa-i2-build-isolation.mjs';
import { checkLoginResponse } from './mfa-http-contract.mjs';
import { checkRetryWrites } from './mfa-retry-oracle.mjs';
import { repository, targetPath, commit, backupRoot, git, preflight, requireTarget } from './mfa-i2-http-foundation-test-support.mjs';

const prefix = 'MFA-RACE-027-I2-';
const timeout = 30 * 60 * 1000;
const sha = x => createHash('sha256').update(x).digest('hex');
const random = () => randomBytes(32).toString('hex');
const equal = (a, b, label) => assert.ok(isDeepStrictEqual(a, b), label);
const oldLogin = new Date('2026-01-01T00:00:00Z');
const route = '/api/auth/login/totp';
const safety = ['normal','mode-absent','wrong-secret','missing-secret','malformed-group','malformed-id'].map(x => 'safety-' + x);
// The legacy runner delegates explicitly selected safety cases here. Default
// node --test invocation still registers all 13 original acceptance cases.
const cliArgs=process.argv.slice(2);
let selectedIds=null;
if(cliArgs.length) {
  assert.ok(!cliArgs.includes('--list'),'Use the runner for scenario listing');
  const {selectFoundationScenarios}=await import('./mfa-i2-http-foundation.mjs');
  const inventory=JSON.parse(await readFile(new URL('./fixtures-a-scenario-list.json',import.meta.url),'utf8'));
  const map={'safety-normal':'S07-A04','safety-mode-absent':'S07-A05','safety-wrong-secret':'S08-A08',
    'safety-missing-secret':'S08-A09','safety-malformed-group':'S08-A10a','safety-malformed-id':'S08-A10b'};
  selectedIds=new Set(selectFoundationScenarios(inventory,cliArgs).map(x=>prefix+map[x.scenario]));
}
function test(title,options,fn) {
  if(selectedIds===null||selectedIds.has(title.split(':')[0])) nodeTest(title,options,fn);
}

let setup, beforeRepo, completed = false;
const handles = new Set(), stopped = [];

/** Compare tracked source status and critical files without reading service data. */
async function repoWitness() {
  const h = createHash('sha256').update(git(['status','--porcelain','--untracked-files=no']));
  for (const p of ['pnpm-lock.yaml','apps/web/src/server/mfa-i2-control.ts','apps/web/src/app/api/auth/login/totp/route.ts'])
    h.update(await readFile(join(repository,p)));
  return h.digest('hex');
}
before(async () => { await preflight(); beforeRepo = await repoWitness(); });

/** Create independent owner markers with no pre-existing database. */
async function config(root, variant, sourceDir) {
  const ownerRoot = join(root, variant + '-owner'), controlDir = join(ownerRoot,'barriers');
  await mkdir(controlDir,{recursive:true});
  const ownerId = randomBytes(16).toString('hex'), secret = random(), totpKey = randomBytes(32).toString('base64');
  await writeFile(join(ownerRoot,'.mfa-i2-owner.json'),JSON.stringify({ownerId,database:'isolated.db',control:'barriers'}),{flag:'wx'});
  return {variant,sourceDir,ownerRoot,controlDir,ownerId,secret,totpKey,databaseUrl:'file:'+join(ownerRoot,'isolated.db').replaceAll('\\','/')};
}

/** Inspect only an owned canonical DB; logical fingerprint includes all tables. */
async function dbInspect(cfg, fn) {
  const path = join(cfg.ownerRoot,'isolated.db'), st = await lstat(path);
  assert.ok(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && relative(path,await realpath(path)) === '', 'Unsafe owned database');
  const db = new DatabaseSync(path,{readOnly:true});
  try { return fn(db); } finally { db.close(); }
}
const json = x => JSON.stringify(x,(_,v)=>typeof v==='bigint'?{bigint:String(v)}:v);
const dbFingerprint = cfg => dbInspect(cfg, db => {
  const schema = db.prepare('SELECT name, type, sql FROM sqlite_schema ORDER BY name').all();
  const h = createHash('sha256').update(json(schema));
  for (const t of schema.filter(t=>t.type==='table')) {
    const q = db.prepare('SELECT * FROM "'+t.name.replaceAll('"','""')+'"');
    q.setReadBigInts(true);
    h.update(json(q.all().map(json).sort()));
  }
  return h.digest('hex');
});
const witnessSchema = cfg => dbInspect(cfg,db=>db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB '_MfaRaceWitness*' ORDER BY name").all().map(x=>x.name));
const migration = cfg => dbInspect(cfg,db=>sha(json(db.prepare('SELECT * FROM "_prisma_migrations" ORDER BY migration_name').all())));
/** Hash control tree, including old inert fixture contents and filenames. */
async function files(dir) {
  const result = [];
  for (const n of (await readdir(dir)).sort()) {
    const p = join(dir,n), st = await lstat(p);
    assert.ok(!st.isSymbolicLink(),'Unexpected control link');
    result.push([n,st.isDirectory()?await files(p):sha(await readFile(p))]);
  }
  return result;
}

/** Stage and build exactly once; future foundation manages owned children. */
async function prepare() {
  const root = await mkdtemp(join(backupRoot,'i2-next-proof-'));
  const workRoot = join(root,'sources'); await mkdir(workRoot);
  const criteria = {repository,commit,workRoot};
  const src = await stageSources(criteria); await verifyStagedSources(criteria,src);
  const normal = await config(root,'normal',src.normalDir), instrumented = await config(root,'instrumented',src.testDir);
  const mod = await import(pathToFileURL(join(src.normalDir,targetPath)).href);
  const harness = await import(pathToFileURL(join(src.normalDir,'apps/web/tests/mfa-i2-next-harness.mjs')).href);
  const core = await mod.createFoundation({criteria,normal,instrumented,harness});
  const f = {root,normal,instrumented,core,mod,dbs:{},builds:null};
  // Publish cleanup ownership before doing any external build.
  setup = Promise.resolve(f);
  for (const cfg of [normal,instrumented]) {
    await assert.rejects(()=>lstat(join(cfg.ownerRoot,'isolated.db')),{code:'ENOENT'});
    for (const v of [cfg.secret,cfg.totpKey]) core.register(v);
  }
  f.builds = await core.prepare();
  // Also verify artifacts when CLI selection does not include S07-A01.
  await verifyBuildSeparation({normalDir:join(normal.sourceDir,'apps/web/.next'),testDir:join(instrumented.sourceDir,'apps/web/.next')});
  for (const cfg of [normal,instrumented]) {
    const versions = f.builds[cfg.variant];
    assert.ok(versions?.pnpm==='9.15.9' && versions?.next==='14.2.5','Build version mismatch');
    const web=join(cfg.sourceDir,'apps/web');
    assert.ok(JSON.parse(await readFile(join(web,'node_modules/next/package.json'),'utf8')).version==='14.2.5','Installed Next mismatch');
    const require = createRequire(join(web,'package.json'));
    const {PrismaClient} = require('@prisma/client');
    await dbInspect(cfg,db=>assert.ok(db.prepare('SELECT count(*) AS n FROM "User"').get().n===0,'Fresh database required'));
    f.dbs[cfg.variant] = new PrismaClient({datasources:{db:{url:cfg.databaseUrl}}});
  }
  f.migrations = await Promise.all([normal,instrumented].map(migration));
  f.device = await import(pathToFileURL(join(src.normalDir,'apps/web/src/server/device-credential.ts')).href);
  return f;
}
let pending, owned;
async function fixture() {
  await requireTarget();
  pending ??= prepare().then(f=>(owned=f,f));
  return pending;
}

/** Start and stop only registered handles; verify real socket closure and close promise. */
async function start(f,variant,profile) {
  const h = await f.core.start(variant,profile); handles.add(h);
  assert.ok(Number.isSafeInteger(h.pid)&&h.pid>0&&Number.isInteger(h.port)&&h.port>0&&h.port<=65535&&
    typeof h.startId==='string'&&h.startId.length>0&&typeof h.closed?.then==='function','Invalid child evidence');
  return h;
}
const endpoint = h => 'http://127.0.0.1:'+h.port;
async function stop(f,h) {
  const result = await f.core.stop(h);
  assert.ok(result.exited===true,'Child not closed');
  await h.closed;
  if (h.variant==='instrumented') assert.ok(result.activeCapabilities===0&&result.bridgePresent===false,'Bridge retained');
  await assert.rejects(()=>fetch(endpoint(h)+'/',{signal:AbortSignal.timeout(2000)}),'Stopped port reachable');
  handles.delete(h); stopped.push(h);
}
async function withChildren(f,specs,fn) {
  const hs=[];
  try {
    for (const [v,p] of specs) hs.push(await start(f,v,p));
    return await fn(...hs);
  } finally { for(const h of hs.reverse()) if(handles.has(h)) await stop(f,h); }
}
/** Save only non-secret lifecycle/scan evidence to the unique owned proof root. */
async function saveSummary(f,summary) {
  const evidence={commit,summary,lifecycle:await f.core.lifecycle()};
  await writeFile(join(f.root,'foundation-summary.json'),JSON.stringify(evidence,null,2)+'\n',{flag:'wx'});
}
after(async () => {
  const f = owned ?? (setup && await setup);
  if(f) {
    try {
      if(!completed) {
        const summary=await f.core.finish();
        await saveSummary(f,summary);
        assert.ok(summary.pass,'Foundation cleanup or log capture failed');
      }
    }
    finally { for(const db of Object.values(f.dbs)) await db.$disconnect(); }
  }
  if(beforeRepo) assert.ok(await repoWitness()===beforeRepo,'Original repository changed');
});

/** Separate parent read connection; no child-reported authentication state. */
async function snapshot(db,id) {
  const where={userId:id};
  const [user,attempt,challenges,sessions,devices,prefixes]=await db.$transaction([
    db.user.findUnique({where:{id}}),db.mfaLoginAttempt.findUnique({where}),
    db.loginChallenge.findMany({where,orderBy:{id:'asc'}}),db.authSession.findMany({where,orderBy:{id:'asc'}}),
    db.device.findMany({where,orderBy:{deviceId:'asc'}}),db.devicePrefix.findMany({where,orderBy:{prefix:'asc'}})]);
  return {user,attempt,challenges,sessions,devices,prefixes};
}
async function trace(db,id,w) {
  if(!w) return [];
  const rows=await db.$queryRawUnsafe('SELECT operation,entityId,oldCount,newCount,oldLock,newLock FROM "_MfaRaceWitness" WHERE userId=? ORDER BY seq',id);
  return rows.map(r=>({...r,oldCount:r.oldCount===null?null:Number(r.oldCount),newCount:r.newCount===null?null:Number(r.newCount)}));
}
/** Unique row set per case, never remove other case data. */
async function seed(f,variant) {
  const cfg=f[variant], db=f.dbs[variant], w=variant==='instrumented';
  const id='a-'+randomBytes(16).toString('hex'), other=id+'-other', group=id;
  const R='R-'+random(), R2='R2-'+random(), X='X-'+random(), hashes=[sha(R),sha(R2)];
  const challenges=[0,1,2].map(i=>id+'-c'+i);
  for(const v of [R,R2,X,...hashes,...challenges,sha('other-'+id)]) f.core.register(v);
  await mkdir(join(cfg.controlDir,group));
  for(const u of [id,other]) {
    await db.user.create({data:{id:u,userId:u,passwordHash:'isolated',totpEnabled:true,totpSecretEnc:'synthetic-unused',
      recoveryCodes:u===id?hashes:[sha('other-'+id)],recoveryCodeGeneration:u===id?7n:9n,lastLoginAt:oldLogin,totpFailCount:2}});
    await db.mfaLoginAttempt.create({data:{userId:u,failCount:u===id?0:3}});
  }
  for(const c of challenges) await db.loginChallenge.create({data:{id:c,userId:id,expiresAt:new Date(Date.now()+600000)}});
  await db.loginChallenge.create({data:{id:other+'-c',userId:other,expiresAt:new Date(Date.now()+600000)}});
  const initial=await snapshot(db,id), otherBefore=await snapshot(db,other);
  assert.ok(initial.attempt.failCount===0&&initial.attempt.lockedUntil===null&&initial.user.recoveryCodeGeneration===7n&&
    initial.sessions.length===0&&initial.devices.length===0&&initial.prefixes.length===0&&initial.challenges.every(c=>!c.used),'Invalid initial fixture');
  equal(initial.user.recoveryCodes,hashes,'Initial code set mismatch');
  return {f,cfg,db,w,id,other,group,R,R2,X,hashes,challenges,initial,otherBefore,otherTrace:await trace(db,other,w)};
}
/** Exact headers for each safety profile, including old inert files. */
async function headers(s,i,mode) {
  const req='req-'+i, dir=join(s.cfg.controlDir,s.group);
  await writeFile(join(dir,req+'.fault.json'),JSON.stringify({attempt:1,kind:'fatal'}),{flag:'wx'});
  await writeFile(join(dir,req+'.clock.json'),JSON.stringify({now:'2099-01-01T00:00:00.000Z'}),{flag:'wx'});
  const h={'x-mfa-race-test-secret':s.cfg.secret,'x-mfa-race-test-group':s.group,'x-mfa-race-test-request-id':req,'x-mfa-race-test-control':'1'};
  if(mode==='wrong-secret') {h['x-mfa-race-test-secret']=(s.cfg.secret[0]==='0'?'1':'0')+s.cfg.secret.slice(1);s.f.core.register(h['x-mfa-race-test-secret']);}
  if(mode==='missing-secret') delete h['x-mfa-race-test-secret'];
  if(mode==='malformed-group') h['x-mfa-race-test-group']='bad!group';
  if(mode==='malformed-id') h['x-mfa-race-test-request-id']='bad!id';
  return h;
}
const ignore = (o,keys) => Object.fromEntries(Object.entries(o).filter(([k])=>!keys.includes(k)));
/** Verify every request independently; the target oracle must agree with DB evidence. */
async function request(s,h,index,code,status,extra={}) {
  const before=await snapshot(s.db,s.id), witnesses=await trace(s.db,s.id,s.w), control=await files(s.cfg.controlDir);
  const completeBefore=status===403?await dbFingerprint(s.cfg):null;
  const startAt=Date.now();
  let result;
  try {
    const r=await fetch(endpoint(h)+route,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(30000),
      headers:{'content-type':'application/json',...extra},body:JSON.stringify({challengeId:s.challenges[index],recoveryCode:code})});
    result={status:r.status,body:await r.json(),cookies:r.headers.getSetCookie()};
  } catch { assert.fail('Owned HTTP failed'); }
  const endAt=Date.now(), after=await snapshot(s.db,s.id), rows=await trace(s.db,s.id,s.w);
  // Register any response cookie before asserting its validity; never echo it.
  for(const cookie of result.cookies) {
    const value=cookie.split(';')[0].split('=').slice(1).join('=');
    if(value) { s.f.core.register(value); s.f.core.register(sha(value)); if(value.includes('.')) {
      const credential=value.split('.').at(-1); if(credential){s.f.core.register(credential);s.f.core.register(sha(credential));}
    }}
  }
  checkLoginResponse(result,status,status===403?'forbidden':undefined);
  const delta=rows.slice(witnesses.length);
  equal(rows.slice(0,witnesses.length),witnesses,'Prior witness changed');
  if(status===403) {equal(after,before,'Denied request changed state');equal(delta,[],'Denied request wrote witness');assert.ok(await dbFingerprint(s.cfg)===completeBefore,'Denied request changed complete DB');}
  else {
    assert.ok(after.user.recoveryCodeGeneration===7n&&after.user.totpFailCount===2&&after.attempt.lockedUntil===null,'Generation/counter invariant failed');
    equal(ignore(after.attempt,['failCount','updatedAt']),ignore(before.attempt,['failCount','updatedAt']),'Attempt unrelated state changed');
    if(status===400) {
      assert.ok(after.attempt.failCount===before.attempt.failCount+1,'Failure counter mismatch');
      equal(ignore(after,['attempt']),ignore(before,['attempt']),'Failure modified success state');
      if(s.w) checkRetryWrites(delta,400,{initialCount:before.attempt.failCount});
    } else {
      assert.ok(after.attempt.failCount===0,'Success did not reset counter');
      equal(after.user.recoveryCodes,before.user.recoveryCodes.filter(x=>x!==sha(code)),'Recovery consumption mismatch');
      assert.ok(after.user.lastLoginAt>before.user.lastLoginAt&&after.user.lastLoginAt.getTime()>=startAt&&after.user.lastLoginAt.getTime()<=endAt,'Login timestamp mismatch');
      equal(ignore(after.user,['recoveryCodes','lastLoginAt','updatedAt']),ignore(before.user,['recoveryCodes','lastLoginAt','updatedAt']),'User unrelated state changed');
      equal(after.challenges,before.challenges.map(c=>c.id===s.challenges[index]?{...c,used:true}:c),'Challenge update mismatch');
      const added={};
      for(const [key,idKey] of [['sessions','id'],['devices','deviceId'],['prefixes','prefix']]) {
        const previous=before[key], actual=after[key];
        equal(actual.filter(v=>previous.some(p=>p[idKey]===v[idKey])),previous,'Existing row changed');
        const newRows=actual.filter(v=>!previous.some(p=>p[idKey]===v[idKey]));
        assert.ok(newRows.length===1,'New row count mismatch');added[key]=newRows[0];
      }
      const session=added.sessions,device=added.devices,p=added.prefixes;
      const value=name=>result.cookies.find(x=>x.startsWith(name+'=')).split(';')[0].slice(name.length+1);
      const [deviceId,credential]=value('hk_device').split('.');
      assert.ok(session.userId===s.id&&device.userId===s.id&&p.userId===s.id&&session.revokedAt===null&&
        session.deviceId===deviceId&&device.deviceId===deviceId&&p.deviceId===deviceId&&p.prefix===device.activePrefix&&p.retiredAt===null,'Session/device/prefix relation mismatch');
      assert.ok(session.tokenHash===sha(value('hk_session'))&&s.f.device.verifyDeviceCredential(credential,device.credentialHash),'Stored credential hash mismatch');
      assert.ok(session.expiresAt.getTime()>=startAt+2592000000&&session.expiresAt.getTime()<=endAt+2592000000,'Session expiry mismatch');
      if(s.w) {
        checkRetryWrites(delta,200,{initialCount:before.attempt.failCount,challengeId:s.challenges[index],sessionId:session.id});
        equal(delta.map(r=>r.operation),['challenge_claim','session_insert',...(before.attempt.failCount>0?['counter_update']:delta.length===3?['counter_update']:[])],'Unexpected committed write order');
      }
    }
  }
  await s.f.mod.checkRecoveryTransition({before,after,result,status,codeHash:sha(code),challengeId:s.challenges[index],startAt,endAt,witness:s.w?delta:null});
  equal(await snapshot(s.db,s.other),s.otherBefore,'Other user changed');
  equal(await trace(s.db,s.other,s.w),s.otherTrace,'Other user witness changed');
  equal(await files(s.cfg.controlDir),control,'Control fixtures changed');
  if(h.variant==='instrumented') assert.ok((await s.f.core.status(h)).activeCapabilities===0,'Capability retained');
}

/** Case A01: independent artifacts, exact scenario inventory, and witness isolation. */
test(prefix+'S07-A01: exact build pair and scenario mapping',{timeout},async()=>{
  const f=await fixture();
  await verifyBuildSeparation({normalDir:join(f.normal.sourceDir,'apps/web/.next'),testDir:join(f.instrumented.sourceDir,'apps/web/.next')});
  async function scan(dir) {
    for(const n of await readdir(dir)) {
      const p=join(dir,n),st=await lstat(p);
      assert.ok(!st.isSymbolicLink(),'Build artifact link');
      assert.ok(!/mfa-i2-http-foundation/i.test(n),'Foundation artifact in normal build');
      if(st.isDirectory()) await scan(p);
      else if(/\.(js|mjs|cjs|json|map)$/.test(n)) assert.ok(!/mfa-i2-http-foundation/i.test(await readFile(p,'utf8')),'Foundation trace in normal build');
    }
  }
  await scan(join(f.normal.sourceDir,'apps/web/.next'));
  assert.ok(f.normal.ownerId!==f.instrumented.ownerId&&f.normal.totpKey!==f.instrumented.totpKey&&
    f.normal.secret!==f.instrumented.secret&&f.normal.databaseUrl!==f.instrumented.databaseUrl,'Build ownership overlap');
  equal(await witnessSchema(f.normal),[],'Ordinary witness installed');
  equal(await witnessSchema(f.instrumented),['_MfaRaceWitness','_MfaRaceWitness_challenge_claim','_MfaRaceWitness_counter_delete','_MfaRaceWitness_counter_insert','_MfaRaceWitness_counter_update','_MfaRaceWitness_session_insert'],'Witness schema mismatch');
  const list=JSON.parse(await readFile(new URL('./fixtures-a-scenario-list.json',import.meta.url),'utf8'));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['path','systemroot','windir','pathext','comspec','home','userprofile','temp','tmp','tmpdir'].includes(k.toLowerCase())));
  const run=spawnSync(process.execPath,[join(f.normal.sourceDir,'apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs'),'--list'],{env,cwd:f.normal.sourceDir,encoding:'utf8',windowsHide:true,timeout:30000});
  assert.ok(run.status===0&&!run.error,'Existing list command failed');
  equal(JSON.parse(run.stdout),list,'Existing scenario inventory changed');
  assert.ok(list.length===145&&new Set(list.map(x=>x.scenario)).size===145,'Scenario count mismatch');
  equal(f.mod.selectFoundationScenarios(list,['--foundation']),list.filter(x=>safety.includes(x.scenario)),'Foundation selection mismatch');
  for(const name of safety) equal(f.mod.selectFoundationScenarios(list,['--foundation','--scenario='+name]),list.filter(x=>x.scenario===name),'Single selection mismatch');
  assert.throws(()=>f.mod.selectFoundationScenarios(list,['--foundation','--scenario=valid-a-first']));
  // Check the actual CLI entry point, not only its helper. List is intentionally non-executing.
  const cli=(args)=>spawnSync(process.execPath,[join(f.normal.sourceDir,'apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs'),...args],{env,cwd:f.normal.sourceDir,encoding:'utf8',windowsHide:true,timeout:30000});
  const selected=cli(['--foundation','--list']);
  assert.ok(selected.status===0&&!selected.error,'Foundation CLI list failed');
  equal(JSON.parse(selected.stdout),list.filter(x=>safety.includes(x.scenario)),'Foundation CLI scope mismatch');
  const rejected=cli(['--foundation','--scenario=valid-a-first']);
  assert.ok(rejected.status!==null&&rejected.status!==0&&!rejected.error&&/FOUNDATION_SCENARIO_NOT_CONNECTED/.test(rejected.stderr),'Unconnected scenario not specifically rejected');
  assert.ok(await repoWitness()===beforeRepo,'Original repository changed');
});

/** Case A02: reject only synthetic owned negative controls; preserve peer. */
test(prefix+'S08-A02: owned path and handle rejection',{timeout},async()=>{
  const f=await fixture();
  await withChildren(f,[['instrumented','enabled']],async h=>{
    const dbs=await Promise.all([f.normal,f.instrumented].map(dbFingerprint));
    const controls=await Promise.all([f.normal,f.instrumented].map(c=>files(c.controlDir)));
    const base={criteria:{repository,commit,workRoot:join(f.root,'sources')},normal:f.normal,instrumented:f.instrumented};
    for(const patch of [
      {instrumented:{...f.instrumented,ownerRoot:f.normal.ownerRoot}},
      {instrumented:{...f.instrumented,databaseUrl:f.normal.databaseUrl}},
      {instrumented:{...f.instrumented,sourceDir:f.normal.sourceDir}},
      {instrumented:{...f.instrumented,ownerId:randomBytes(16).toString('hex')}},
    ]) await assert.rejects(async()=>f.mod.validateBuildPair({...base,...patch},true));
    await assert.rejects(async()=>f.core.stop({...h}));
    await assert.rejects(async()=>f.core.start('instrumented','unknown'));
    await assert.rejects(async()=>f.core.start('normal','enabled'));
    // Fail the second startup with an absent owned normal BUILD_ID. Restore it
    // before any other case. The already-active instrumented peer is not part
    // of this startup batch and must survive its rollback.
    const buildId=join(f.normal.sourceDir,'apps/web/.next/BUILD_ID'), held=buildId+'.a02-held';
    const history=await f.core.lifecycle();
    await rename(buildId,held);
    try {
      await assert.rejects(()=>f.core.startAll([['instrumented','enabled'],['normal','all-absent']]));
    } finally {await rename(held,buildId);}
    const newChildren=(await f.core.lifecycle()).slice(history.length);
    assert.ok(newChildren.some(x=>x.variant==='instrumented'&&x.ready===true&&x.closed===true),'Partial startup child was not closed');
    assert.ok(newChildren.every(x=>x.closed===true),'Failed startup left child alive');
    for(const x of newChildren.filter(x=>x.ready)) await assert.rejects(()=>fetch('http://127.0.0.1:'+x.port+'/',{signal:AbortSignal.timeout(2000)}));
    assert.ok((await f.core.status(h)).activeCapabilities===0,'Peer damaged');
    equal(await Promise.all([f.normal,f.instrumented].map(dbFingerprint)),dbs,'Rejected input changed DB');
    equal(await Promise.all([f.normal,f.instrumented].map(c=>files(c.controlDir))),controls,'Rejected input changed controls');
  });
});

/** Two independent processes commit sequentially on the same instrumented database. */
test(prefix+'S08-A03: shared DB cross-child sequential authentication',{timeout},async()=>{
  const f=await fixture(), normal=await dbFingerprint(f.normal);
  await withChildren(f,[['instrumented','enabled'],['instrumented','enabled']],async(a,b)=>{
    assert.ok(a.pid!==b.pid&&a.port!==b.port&&a.startId!==b.startId,'Children not independent');
    for(const [x,r] of [[a,b],[b,a]]) {
      const s=await seed(f,'instrumented');
      await request(s,x,0,s.X,400);
      await request(s,r,1,s.R,200);
    }
  });
  assert.ok(await dbFingerprint(f.normal)===normal,'Normal DB changed');
});

/** Separate safety profiles: use real invalid/valid Recovery Code requests. */
const cases=[
  ['S07-A04','normal','all-absent','normal',false],
  ['S07-A05','normal','mode-absent','mode-absent',false],
  ['S07-A06','normal','enabled-looking','enabled-looking',false],
  ['S08-A07','instrumented','disabled','disabled',false],
  ['S08-A08','instrumented','enabled','wrong-secret',false],
  ['S08-A09','instrumented','enabled','missing-secret',false],
  ['S08-A10a','instrumented','enabled','malformed-group',true],
  ['S08-A10b','instrumented','enabled','malformed-id',true],
];
for(const [id,v,profile,mode,deny] of cases) test(prefix+id+': '+mode,{timeout},async()=>{
  const f=await fixture(), other=v==='normal'?f.instrumented:f.normal;
  const before=await dbFingerprint(other);
  await withChildren(f,[[v,profile]],async h=>{
    const s=await seed(f,v);
    for(const [i,code] of [[0,s.X],[1,s.R]]) {
      const hd=await headers(s,i,mode);
      await request(s,h,i,code,deny?403:i===0?400:200,hd);
    }
  });
  assert.ok(await dbFingerprint(other)===before,'Other build database changed');
  if(v==='normal') equal(await witnessSchema(f.normal),[],'Ordinary witness present');
});

/** Normal close and restart only; replay must not consume another code. */
test(prefix+'S08-A11: committed state survives owned restart',{timeout},async()=>{
  const f=await fixture(), normal=await dbFingerprint(f.normal), s=await seed(f,'instrumented');
  const m=await migration(f.instrumented);
  await withChildren(f,[['instrumented','enabled'],['instrumented','enabled']],async(a,b)=>{
    await request(s,a,0,s.R,200);
    await stop(f,a);
    await assert.rejects(async()=>f.core.stop(a));
    await request(s,b,1,s.R,400);
    const restart=await start(f,'instrumented','enabled');
    try {
      assert.ok(restart.startId!==a.startId&&restart.pid!==b.pid&&restart.port!==b.port,'Restart ownership mismatch');
      await request(s,restart,2,s.R2,200);
      assert.ok(await migration(f.instrumented)===m,'Migration history changed');
      assert.ok(await dbFingerprint(f.normal)===normal,'Normal DB changed');
    } finally { await stop(f,restart); }
  });
});

/** End of all real streams, bounded retrospective scan and closed child evidence. */
test(prefix+'S08-A12: safe log summary and cleanup',{timeout},async()=>{
  const f=await fixture();
  assert.ok(handles.size===0,'Runner owns live children');
  for(const h of stopped) await h.closed;
  const positive=f.mod.createRuntimeCapture({limit:8*1024*1024});
  positive.observe('child','stdout',Buffer.from('split-'));
  positive.observe('child','stdout',Buffer.from('value'));
  positive.register('split-value');
  assert.ok(positive.finish().pass===false,'Retrospective positive control missed');
  const summary=await f.core.finish();
  assert.ok(summary.pass===true&&summary.activeChildren===0&&Number.isSafeInteger(summary.runtimeChildren)&&summary.runtimeChildren>=stopped.length&&summary.closedStreams===summary.runtimeChildren*2&&summary.retainedBytes===0,'Unsafe finish summary');
  await saveSummary(f,summary);
  completed=true;
  equal(await Promise.all([f.normal,f.instrumented].map(migration)),f.migrations,'Migration state changed');
  assert.ok(await repoWitness()===beforeRepo,'Original repository changed');
});
