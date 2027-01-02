/** B admission boundary: real isolated Next/SQLite; no service data. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, writeFile, realpath, link } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { stageSources, verifyStagedSources, verifyBuildSeparation } from './mfa-i2-build-isolation.mjs';
import { checkLoginResponse } from './mfa-http-contract.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import * as phaseTarget from './mfa-i2-control-files.mjs';
import { sealTotpSecret } from './mfa-reissue-fixture.mjs';
import { repository, targetPath, commit, backupRoot, git, preflight, requireTarget } from './mfa-i2-http-foundation-test-support.mjs';

const prefix = 'MFA-RACE-027-I2-S08-B-';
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
  const rows=await db.$queryRawUnsafe('SELECT seq,operation,entityId,oldCount,newCount,oldLock,newLock FROM "_MfaRaceWitness" WHERE userId=? ORDER BY seq',id);
  return rows.map(r=>({...r,oldCount:r.oldCount===null?null:Number(r.oldCount),newCount:r.newCount===null?null:Number(r.newCount),seq:BigInt(r.seq),oldLock:r.oldLock===null?null:new Date(typeof r.oldLock==='bigint'?Number(r.oldLock):r.oldLock),newLock:r.newLock===null?null:new Date(typeof r.newLock==='bigint'?Number(r.newLock):r.newLock)}));
}
/** Unique row set per case, never remove other case data. */
async function seed(f,variant) {
  const cfg=f[variant], db=f.dbs[variant], w=variant==='instrumented';
  const id='b-'+randomBytes(16).toString('hex'), other=id+'-other', group=id;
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
function boundary(id,title,fn) {test(prefix+id+': '+title,{timeout},async()=>fn(await fixture()));}

/** Legacy and each new phase: exact files and no early write. */
boundary('01','legacy, pre, post and both phase order',async f=>{
  await withChildren(f,[two[0]],async h=>{
    for(const phase of [null,'pre','post','both']) {
      const s=await seed(f,'instrumented'),p=await participant(s,'r',phase),b=await observation(s),q=send(p,h,recovery(s,0));
      const phases=phase==='both'?['pre','post']:[phase];
      const expected=phase===null?[]:['r.admission.json','r.admission.claim'];
      for(const x of phases) {
        await ready(p,x,q);await unchanged(s,b);
        expected.push(marker(p,x,'ready'));
        equal((await readdir(p.dir)).sort(),[...expected].sort(),'Unexpected phase files');
        await release(p,x);expected.push(marker(p,x,'release'));
      }
      await check(s,b,q,200);await idle(f,h);
      equal((await readdir(p.dir)).sort(),expected.sort(),'Unexpected final phase files');
    }
  });
});
boundary('02','same recovery and same challenge across two children',async f=>{
  await withChildren(f,two,async(a,b)=>{
    const s=await seed(f,'instrumented'),p=await participant(s,'a','post'),r=await participant(s,'b','post'),base=await observation(s);
    const x=send(p,a,recovery(s,0)),y=send(r,b,recovery(s,0));
    await ready(p,'post',x);await ready(r,'post',y);await checkpoint(s,base,[p,r],[x,y],['post','post']);
    await release(p,'post');await check(s,base,x,200);assert.ok(!y.done,'Second released prematurely');
    const middle=await observation(s);await release(r,'post');await check(s,middle,y,404);
    assert.equal((await snapshot(s.db,s.id)).sessions.length,1);await idle(f,a);await idle(f,b);
  });
});
boundary('03','independent writer commits while both post waits are pending',async f=>{
  await withChildren(f,two,async(a,b)=>{
    const s=await seed(f,'instrumented'),p=await participant(s,'a','post'),r=await participant(s,'b','post'),base=await observation(s);
    const x=send(p,a,recovery(s,0)),y=send(r,b,recovery(s,1,s.X));
    await ready(p,'post',x);await ready(r,'post',y);await checkpoint(s,base,[p,r],[x,y],['post','post']);
    await f.dbs.writer.$transaction([
      f.dbs.writer.user.update({where:{id:s.id},data:{recoveryCodeGeneration:8n}}),
      f.dbs.writer.user.update({where:{id:s.other},data:{totpFailCount:3}})]);
    const changed=await observation(s);assert.equal(changed.before.user.recoveryCodeGeneration,8n);
    assert.equal(changed.controlBefore.user.totpFailCount,3);assert.ok(!x.done&&!y.done,'Writer committed after release');
    equal(changed.witnessBefore,base.witnessBefore,'Independent change unexpectedly wrote witness');
    await release(p,'post');await check(s,changed,x,404);
    const next=await observation(s);await release(r,'post');await check(s,next,y,400);await idle(f,a);await idle(f,b);
  });
});
boundary('04','invalid recovery stays invalid after independent code addition',async f=>{
  await withChildren(f,[two[0]],async h=>{
    const s=await seed(f,'instrumented'),p=await participant(s,'r','post'),base=await observation(s),q=send(p,h,recovery(s,0,s.X));
    await ready(p,'post',q);await unchanged(s,base);f.core.register(sha(s.X));
    await f.dbs.writer.user.update({where:{id:s.id},data:{recoveryCodes:[...s.hashes,sha(s.X)]}});
    const changed=await observation(s);equal(changed.before.user.recoveryCodes,[...s.hashes,sha(s.X)],'Independent addition missing');
    assert.ok(!q.done,'Pending request finished');await release(p,'post');await check(s,changed,q,400);await idle(f,h);
  });
});
boundary('05','admitted TOTP loses to another committed challenge claim',async f=>{
  await withChildren(f,two,async(a,b)=>{
    const s=await seed(f,'instrumented'),code=await totp(s),p=await participant(s,'a','post'),r=await participant(s,'b','post'),base=await observation(s);
    const x=send(p,a,{challengeId:s.challenges[0],code}),y=send(r,b,recovery(s,0));
    await ready(p,'post',x);await ready(r,'post',y);await checkpoint(s,base,[p,r],[x,y],['post','post']);
    await release(r,'post');await check(s,base,y,200);const changed=await observation(s);
    await release(p,'post');await check(s,changed,x,404);await idle(f,a);await idle(f,b);
  });
});
boundary('06','input and early guard rejection never reach post ready',async f=>{
  await withChildren(f,[two[0]],async h=>{
    for(const variant of ['input','missing','used-totp','locked','orphan']) {
      const s=await seed(f,'instrumented'),p=await participant(s,'r','post');
      let body=recovery(s,0),status=404,error;
      if(variant==='input'){body={};status=400;error='invalid_request';}
      if(variant==='missing')await s.db.loginChallenge.delete({where:{id:s.challenges[0]}});
      if(variant==='used-totp'){body={challengeId:s.challenges[0],code:await totp(s)};await s.db.loginChallenge.update({where:{id:s.challenges[0]},data:{used:true}});}
      if(variant==='locked'){await s.db.mfaLoginAttempt.update({where:{userId:s.id},data:{failCount:5,lockedUntil:new Date(Date.now()+300000)}});status=429;}
      if(variant==='orphan'){/* A disabled factor is an early unauthorized guard. */await s.db.user.update({where:{id:s.id},data:{totpEnabled:false}});status=401;}
      const base=await observation(s),q=send(p,h,body);
      await check(s,base,q,status,{error});assert.ok(!await exists(join(p.dir,'r.post.ready')),'Rejected request reached post');await idle(f,h);
    }
  });
});
boundary('07','normal and unauthorized profiles cannot activate new fixtures',async f=>{
  for(const [v,profile,mode] of [['normal','enabled-looking','normal'],['instrumented','disabled','disabled'],
    ['instrumented','enabled','wrong'],['instrumented','enabled','missing'],['instrumented','enabled','forged']]){
    await withChildren(f,[[v,profile]],async h=>{
      const s=await seed(f,v),p=await participant(s,'r','both');
      if(mode==='wrong'){p.headers['x-mfa-race-test-secret']='0'+s.cfg.secret+'1';f.core.register(p.headers['x-mfa-race-test-secret']);}
      if(mode==='missing'||mode==='forged')delete p.headers['x-mfa-race-test-secret'];
      if(mode==='forged')p.headers['x-mfa-i2-capability']='forged';
      const control=await files(s.cfg.controlDir),base=await observation(s);
      await check(s,base,send(p,h,recovery(s,0,s.X)),400);
      equal(await files(s.cfg.controlDir),control,'Unauthorized fixture changed');
      if(s.w)await idle(f,h);
    });
  }
  await verifyBuildSeparation({normalDir:join(f.normal.sourceDir,'apps/web/.next'),testDir:join(f.instrumented.sourceDir,'apps/web/.next')});
});
boundary('08','malformed or linked fixture and other route denied',async f=>{
  await withChildren(f,[two[0]],async h=>{
    for(const variant of ['type','unknown','oversized','linked','other-route']){
      const s=await seed(f,'instrumented'),p=await participant(s,'r',variant==='linked'?null:'post',
        variant==='type'?'{"phase":1}':variant==='unknown'?'{"phase":"later"}':variant==='oversized'?' '.repeat(4097):undefined);
      if(variant==='linked'){const target=join(p.dir,'owned.json');await writeFile(target,'{"phase":"post"}',{flag:'wx'});await link(target,join(p.dir,'r.admission.json'));}
      const control=await files(s.cfg.controlDir),base=await observation(s),full=await dbFingerprint(s.cfg);
      await check(s,base,send(p,h,recovery(s,0),variant==='other-route'?{route:'/api/auth/totp/recovery/reissue'}:{}),403);
      equal(await files(s.cfg.controlDir),control,'Denied control changed');
      assert.equal(await dbFingerprint(s.cfg),full);await idle(f,h);
    }
  });
});
boundary('09','exclusive cross-process claim and invalid releases',async f=>{
  await withChildren(f,two,async(a,b)=>{
    const s=await seed(f,'instrumented'),p=await participant(s,'r','post'),base=await observation(s);
    await assert.rejects(()=>release(p,'post'));const x=send(p,a,recovery(s,0));
    await ready(p,'post',x);await assert.rejects(()=>release(p,'pre'));
    await check(s,base,send(p,b,recovery(s,0)),500);assert.ok(!x.done,'Original claim lost');
    await release(p,'post');await assert.rejects(()=>release(p,'post'));await check(s,base,x,200);
    await idle(f,a);await idle(f,b);
  });
});
boundary('10','finite pre and post timeouts leave no committed change',async f=>{
  await withChildren(f,[two[0]],async h=>{
    for(const phase of ['pre','post']){
      const s=await seed(f,'instrumented'),p=await participant(s,'r',phase),base=await observation(s),start=performance.now(),q=send(p,h,recovery(s,0));
      await ready(p,phase,q);await check(s,base,q,500);
      assert.ok(performance.now()-start>=9500&&performance.now()-start<30000,'Unexpected timeout interval');
      assert.ok(!await exists(join(p.dir,marker(p,phase,'release'))),'Unexpected release');await idle(f,h);
    }
  });
});
boundary('11','disconnect and owned stop cancel without releasing or harming peer',async f=>{
  for(const kind of ['disconnect','stop'])await withChildren(f,two,async(a,b)=>{
    const s=await seed(f,'instrumented'),p=await participant(s,'r','post'),base=await observation(s),q=send(p,a,recovery(s,0));
    await ready(p,'post',q);await unchanged(s,base);
    if(kind==='disconnect'){q.controller.abort();await assert.rejects(q.promise);await idle(f,a);}
    else {await stop(f,a);await assert.rejects(q.promise);}
    await unchanged(s,base);assert.ok(!await exists(join(p.dir,'r.post.release')),'Cancellation released barrier');
    const next=await seed(f,'instrumented'),r=await participant(next,'peer',null),before=await observation(next);
    // Peer uses no control authority, proving ordinary service continues.
    delete r.headers['x-mfa-race-test-secret'];await check(next,before,send(r,b,recovery(next,0)),200);
    await unchanged(s,base);await idle(f,b);
  });
});
boundary('12','exact CLI inventory, unconnected rejection and owned cleanup',async f=>{
  equal(await witnessSchema(f.normal),[],'Normal witness present');
  assert.ok((await witnessSchema(f.instrumented)).includes('_MfaRaceWitness'),'Instrumented witness missing');
  const list=JSON.parse(await readFile(new URL('./fixtures-a-scenario-list.json',import.meta.url),'utf8'));
  const mapping=JSON.parse(await readFile(new URL('./fixtures-b-scenario-list.json',import.meta.url),'utf8'));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['path','systemroot','windir','pathext','comspec','home','userprofile','temp','tmp','tmpdir'].includes(k.toLowerCase())));
  const cli=args=>spawnSync(process.execPath,[join(f.normal.sourceDir,'apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs'),...args],{env,cwd:f.normal.sourceDir,encoding:'utf8',windowsHide:true,timeout:30000});
  const dbs=await Promise.all([f.normal,f.instrumented].map(dbFingerprint));
  for(const [args,expected] of [[['--list'],list],[['--admission','--list'],mapping]]) {
    const r=cli(args);assert.ok(r.status===0&&!r.error,'List failed');equal(JSON.parse(r.stdout),expected,'CLI inventory differs');
  }
  const r=cli(['--admission','--scenario=safety-normal']);
  assert.ok(r.status!==null&&r.status!==0&&!r.error&&/ADMISSION_SCENARIO_NOT_CONNECTED/.test(r.stderr),'Unsupported CLI did not reject specifically');
  equal(await Promise.all([f.normal,f.instrumented].map(dbFingerprint)),dbs,'CLI changed DB');
  assert.ok(handles.size===0,'Live owned handles remain');for(const h of stopped)await h.closed;
  equal(await Promise.all([f.normal,f.instrumented].map(migration)),f.migrations,'Migration history changed');
  const positive=f.mod.createRuntimeCapture({limit:8*1024*1024});
  positive.observe('child','stdout',Buffer.from('split-'));positive.observe('child','stdout',Buffer.from('value'));
  positive.register('split-value');assert.ok(!positive.finish().pass,'Late detection failed');
  const summary=await f.core.finish();await saveSummary(f,summary);completed=true;
  assert.ok(summary.pass&&summary.activeChildren===0&&summary.runtimeChildren>=stopped.length&&summary.closedStreams===summary.runtimeChildren*2&&summary.retainedBytes===0,'Cleanup evidence failed');
});
