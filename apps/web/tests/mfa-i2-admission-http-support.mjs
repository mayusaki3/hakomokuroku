/** Shared B real isolated Next/SQLite proof support; synthetic data only. */
import assert from 'node:assert/strict';
import { after } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { lstat, mkdir, mkdtemp, readFile, readdir, writeFile, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { stageSources, verifyStagedSources, verifyBuildSeparation } from './mfa-i2-build-isolation.mjs';
import { checkLoginResponse } from './mfa-http-contract.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import * as phaseTarget from './mfa-i2-control-files.mjs';
import { sealTotpSecret } from './mfa-reissue-fixture.mjs';
import { repository, targetPath, commit, backupRoot, git, preflight, requireTarget } from './mfa-i2-http-foundation-test-support.mjs';

const timeout = 30 * 60 * 1000;
const sha = x => createHash('sha256').update(x).digest('hex');
const random = () => randomBytes(32).toString('hex');
const equal = (a, b, label) => assert.ok(isDeepStrictEqual(a, b), label);
const oldLogin = new Date('2026-01-01T00:00:00Z');
const route = '/api/auth/login/totp';
let setup, beforeRepo, completed = false;
const handles = new Set(), stopped = [];

/** Compare tracked source status and critical files without reading service data. */
async function repoWitness() {
  const h = createHash('sha256').update(git(['status','--porcelain','--untracked-files=no']));
  for (const p of ['pnpm-lock.yaml','apps/web/src/server/mfa-i2-control.ts','apps/web/src/app/api/auth/login/totp/route.ts'])
    h.update(await readFile(join(repository,p)));
  return h.digest('hex');
}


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
    if(cfg.variant==='instrumented') f.dbs.writer = new PrismaClient({datasources:{db:{url:cfg.databaseUrl}}});
  }
  f.migrations = await Promise.all([normal,instrumented].map(migration));
  f.device = await import(pathToFileURL(join(src.normalDir,'apps/web/src/server/device-credential.ts')).href);
  return f;
}
let pending, owned;
async function fixture() {
  await preflight();
  await requireTarget();
  const phasePath='apps/web/tests/mfa-i2-control-files.mjs';
  assert.ok(git(['ls-tree',commit,'--',phasePath]),'Missing phase target');
  assert.equal(git(['diff','HEAD','--',phasePath]),'','Phase target differs');
  assert.equal(git(['status','--porcelain','--untracked-files=no']),'','Tracked checkout must be clean');
  if(typeof phaseTarget.releaseAdmissionPhase!=='function') assert.fail('B_EXPECTED_RED: ADMISSION_HTTP_PHASE_RELEASE_MISSING');
  beforeRepo ??= await repoWitness();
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
  if (h.variant==='instrumented') assert.ok(result.activeCapabilities===0&&result.activeContexts===0&&result.activeWaiters===0&&result.bridgePresent===false,'Bridge retained');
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
  await writeFile(join(f.root,'admission-summary.json'),JSON.stringify(evidence,null,2)+'\n',{flag:'wx'});
}
after(async () => {
  const f = owned ?? (setup && await setup);
  if(f) {
    try {
      if(!completed) {
        if(f.migrations && handles.size===0) await finishProof(f);
        else {
          const summary=await f.core.finish();
          await saveSummary(f,summary);
          assert.ok(summary.pass,'Foundation cleanup or log capture failed');
        }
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
  const rows=await db.$queryRawUnsafe('SELECT seq,operation,entityId,oldCount,newCount,oldLock,newLock FROM "_MfaRaceWitness" WHERE userId=? ORDER BY seq',id);
  return rows.map(r=>({...r,oldCount:r.oldCount===null?null:Number(r.oldCount),newCount:r.newCount===null?null:Number(r.newCount),seq:BigInt(r.seq),oldLock:r.oldLock===null?null:new Date(typeof r.oldLock==='bigint'?Number(r.oldLock):r.oldLock),newLock:r.newLock===null?null:new Date(typeof r.newLock==='bigint'?Number(r.newLock):r.newLock)}));
}
/** Unique row set per case, never remove other case data. */
async function seed(f,variant,{size=3,count=0}={}) {
  const cfg=f[variant], db=f.dbs[variant], w=variant==='instrumented';
  const id='b-'+randomBytes(16).toString('hex'), other=id+'-other', group=id;
  const R='R-'+random(), R2='R2-'+random(), X='X-'+random(), hashes=[sha(R),sha(R2)];
  const challenges=Array.from({length:size},(_,i)=>id+'-c'+i);
  for(const v of [R,R2,X,...hashes,...challenges,sha('other-'+id)]) f.core.register(v);
  await mkdir(join(cfg.controlDir,group));
  for(const u of [id,other]) {
    await db.user.create({data:{id:u,userId:u,passwordHash:'isolated',totpEnabled:true,totpSecretEnc:'synthetic-unused',
      recoveryCodes:u===id?hashes:[sha('other-'+id)],recoveryCodeGeneration:u===id?7n:9n,lastLoginAt:oldLogin,totpFailCount:2}});
    await db.mfaLoginAttempt.create({data:{userId:u,failCount:u===id?count:3}});
  }
  for(const c of challenges) await db.loginChallenge.create({data:{id:c,userId:id,expiresAt:new Date(Date.now()+600000)}});
  await db.loginChallenge.create({data:{id:other+'-c',userId:other,expiresAt:new Date(Date.now()+600000)}});
  const initial=await snapshot(db,id), otherBefore=await snapshot(db,other);
  assert.ok(initial.attempt.failCount===count&&initial.attempt.lockedUntil===null&&initial.user.recoveryCodeGeneration===7n&&
    initial.sessions.length===0&&initial.devices.length===0&&initial.prefixes.length===0&&initial.challenges.every(c=>!c.used),'Invalid initial fixture');
  equal(initial.user.recoveryCodes,hashes,'Initial code set mismatch');
  return {f,cfg,db,w,id,other,group,R,R2,X,hashes,challenges,initial,otherBefore,otherTrace:await trace(db,other,w)};
}

/** A separate Prisma connection and independent read snapshots supply the evidence. */
async function observation(s) {
  return {before:await snapshot(s.db,s.id),witnessBefore:await trace(s.db,s.id,s.w),
    controlBefore:await snapshot(s.db,s.other),controlWitnessBefore:await trace(s.db,s.other,s.w),
    normalBefore:await dbFingerprint(s.w?s.f.normal:s.f.instrumented),normalWitnessBefore:[]};
}
async function compare(s,b) {
  const a=await observation(s);
  return {...b,...Object.fromEntries(Object.entries(a).map(([k,v])=>[k==='before'?'after':k.replace('Before','After'),v]))};
}
async function unchanged(s,b) {
  equal(await observation(s),b,'Unexpected committed change');
}
/** Create fixed named fixture before issuing any request. */
async function participant(s,requestId,phase,raw) {
  const dir=join(s.cfg.controlDir,s.group), ref={controlDir:s.cfg.controlDir,group:s.group,requestId};
  if(phase!==null) await writeFile(join(dir,requestId+'.admission.json'),raw??JSON.stringify({phase}),{flag:'wx'});
  const headers={'x-mfa-race-test-secret':s.cfg.secret,'x-mfa-race-test-group':s.group,'x-mfa-race-test-request-id':requestId,'x-mfa-race-test-control':'1'};
  return {s,dir,ref,requestId,headers};
}
function send(p,h,body,options={}) {
  const controller=new AbortController(), startAt=Date.now();
  let done=false;
  const promise=(async()=>{
    const r=await fetch(endpoint(h)+(options.route??route),{method:'POST',redirect:'manual',
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]),
      headers:{'content-type':'application/json',...p.headers,...options.headers},body:JSON.stringify(body)});
    const result={status:r.status,body:await r.json(),cookies:r.headers.getSetCookie()};
    for(const cookie of result.cookies) {
      const value=cookie.split(';')[0].split('=').slice(1).join('=');
      if(value) {p.s.f.core.register(value);p.s.f.core.register(sha(value));if(value.includes('.')){
        const v=value.split('.').at(-1);p.s.f.core.register(v);p.s.f.core.register(sha(v));}}
    }
    return {result,startAt,endAt:Date.now()};
  })().finally(()=>{done=true;});
  // Observe rejection immediately; the caller still must await and assert it.
  promise.catch(()=>{});
  return {promise,controller,get done(){return done;}};
}
const recovery=(s,i,code=s.R)=>({challengeId:s.challenges[i],recoveryCode:code});
const marker=(p,phase,suffix)=>p.requestId+(phase?'.'+phase:'')+'.'+suffix;
async function exists(path) {
  try {await lstat(path);return true;} catch(e){if(e.code==='ENOENT')return false;throw e;}
}
/** Check actual marker, not elapsed time or HTTP delivery order. */
async function ready(p,phase,q) {
  const deadline=performance.now()+8000, path=join(p.dir,marker(p,phase,'ready'));
  while(!await exists(path)) {
    assert.ok(!q.done,'Request finished before ready');
    assert.ok(performance.now()<deadline,'Expected owned ready not reached');
    await delay(20);
  }
  assert.ok(!q.done,'Request not pending');
  const st=await lstat(path);
  assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.size===0,'Invalid ready marker');
}
const release=(p,phase)=>phase===null?phaseTarget.releaseOwned(p.ref):phaseTarget.releaseAdmissionPhase({...p.ref,phase});
async function check(s,b,q,status,opts={}) {
  const {result,startAt,endAt}=await q.promise;
  checkLoginResponse(result,status,opts.error??(status===403?'forbidden':undefined));
  const v={...await compare(s,b),status,result,startAt,endAt};
  if(opts.error==='invalid_request') {await unchanged(s,b);return;}
  if(!s.w) {
    equal(v.controlAfter,v.controlBefore,'Peer changed');
    equal(v.normalAfter,v.normalBefore,'Other build changed');
    assert.equal(v.after.attempt.failCount,v.before.attempt.failCount+1);
    equal({...v.after,attempt:v.before.attempt},v.before,'Normal failure changed unrelated state');
    equal({...v.after.attempt,failCount:v.before.attempt.failCount,updatedAt:v.before.attempt.updatedAt},v.before.attempt,'Normal attempt changed unrelated state');
  } else if(status===200) {
    await s.f.mod.checkAdmissionSuccess({...v,factor:opts.factor??'recovery',challengeId:s.challenges[opts.index??0],codeHash:opts.factor==='totp'?null:sha(opts.code??s.R)});
    const value=result.cookies.find(x=>x.startsWith('hk_device=')).split(';')[0].slice(10);
    const [id,credential]=value.split('.');
    assert.ok(s.f.device.verifyDeviceCredential(credential,v.after.devices.find(x=>x.deviceId===id).credentialHash),'Stored device credential differs');
  } else if(status===400) await s.f.mod.checkAdmissionFailure({...v,expectedCount:b.before.attempt.failCount+1});
  else await s.f.mod.checkAdmissionRejection(v);
}
async function idle(f,h) {
  const deadline=performance.now()+5000;
  for(;;) {
    const st=await f.core.status(h);
    if(st.activeCapabilities===0&&st.activeContexts===0&&st.activeWaiters===0)return;
    assert.ok(performance.now()<deadline,'Outstanding control state');
    await delay(20);
  }
}
async function checkpoint(s,b,ps,qs,phases) {
  const names=(await readdir(ps[0].dir)).filter(n=>n.endsWith('.ready')).map(n=>n.slice(0,-6));
  const expectedReady=ps.map((p,i)=>p.requestId+'.'+phases[i]);
  await s.f.mod.checkAdmissionCheckpoint({...await compare(s,b),expectedReady,ready:names,pending:ps.filter((p,i)=>!qs[i].done).map(p=>p.requestId)});
}
const two=[['instrumented','enabled'],['instrumented','enabled']];
/** Install a genuine encrypted, synthetic TOTP secret using staged dependencies. */
async function totp(s) {
  const require=createRequire(join(s.cfg.sourceDir,'apps/web/package.json'));
  const {authenticator}=require('otplib'), secret=authenticator.generateSecret(), enc=sealTotpSecret(secret,s.cfg.totpKey);
  for(const x of [secret,enc])s.f.core.register(x);
  await s.db.user.update({where:{id:s.id},data:{totpSecretEnc:enc}});
  // Avoid admission near the end of the current real 30-second TOTP window.
  const remaining=30000-Date.now()%30000;
  if(remaining<12000)await delay(remaining+100);
  const code=authenticator.generate(secret);
  s.f.core.register(code);return code;
}

/** Finish a successful suite with independently checked lifecycle and DB evidence. */
async function finishProof(f) {
  assert.ok(handles.size===0,'Live owned handles remain');for(const h of stopped)await h.closed;
  equal(await Promise.all([f.normal,f.instrumented].map(migration)),f.migrations,'Migration history changed');
  const summary=await f.core.finish();await saveSummary(f,summary);completed=true;
  assert.ok(summary.pass&&summary.activeChildren===0&&summary.runtimeChildren>=stopped.length&&summary.closedStreams===summary.runtimeChildren*2&&summary.retainedBytes===0,'Cleanup evidence failed');
  assert.ok(await repoWitness()===beforeRepo,'Original repository changed');
}
export {timeout,sha,equal,fixture,withChildren,stop,handles,stopped,snapshot,trace,seed,observation,compare,unchanged,participant,send,recovery,marker,exists,ready,release,check,idle,checkpoint,two,totp,dbFingerprint,witnessSchema,migration,files,saveSummary,repoWitness,finishProof};
