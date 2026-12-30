/** Numbered unit cases shared by Node RED and Vitest GREEN. No live service or DB. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { backupRoot, repository, commit } from './mfa-i2-http-foundation-test-support.mjs';
import { createHash } from 'node:crypto';
import { loadUnitTarget } from './mfa-i2-http-foundation-test-support.mjs';
const prefix='MFA-RACE-027-I2-A-';
const hash=s=>createHash('sha256').update(s).digest('hex');
// Load the fixed inventory synchronously during module collection; no pending I/O.
const list=JSON.parse(readFileSync(new URL('./fixtures-a-scenario-list.json',import.meta.url),'utf8'));
const safety=list.filter(x=>x.scenario.startsWith('safety-'));
const cfg={secret:'a'.repeat(64),controlDir:'owned/barriers',ownerRoot:'owned',ownerId:'b'.repeat(32)};
const keys=['MFA_RACE_TEST_MODE','MFA_RACE_TEST_SECRET','MFA_RACE_TEST_DIR','MFA_I2_OWNER_ROOT','MFA_I2_OWNER_ID'];
const active=mode=>({MFA_RACE_TEST_MODE:mode,MFA_RACE_TEST_SECRET:cfg.secret,MFA_RACE_TEST_DIR:cfg.controlDir,MFA_I2_OWNER_ROOT:cfg.ownerRoot,MFA_I2_OWNER_ID:cfg.ownerId});
const buffer=s=>Buffer.from(s);

/** Synthetic launch results with private object identity; no actual PID is used. */
function child(pid,port) {
  let close;
  const calls=[];
  const h={pid,port,startId:'start-'+pid,closed:new Promise(r=>{close=r;}),async stop(){calls.push('stop');close({code:0});return {exited:true};}};
  return {h,calls};
}

/** Complete state/HTTP fixture for the success oracle; every value is synthetic. */
function success() {
  const now=Date.now(), old=new Date(now-10000), t=new Date(now), token='a'.repeat(43), credential='b'.repeat(43);
  const deviceId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const codeHash=hash('R'), remaining=hash('R2');
  const user={id:'u',recoveryCodeGeneration:7n,recoveryCodes:[codeHash,remaining],totpFailCount:2,lastLoginAt:old,updatedAt:old};
  const attempt={userId:'u',failCount:1,lockedUntil:null,updatedAt:old};
  const challenge={id:'c',userId:'u',used:false,createdAt:old,expiresAt:new Date(now+60000)};
  const before={user,attempt,challenges:[challenge],sessions:[],devices:[],prefixes:[]};
  const session={id:'s',userId:'u',tokenHash:hash(token),deviceId,revokedAt:null,createdAt:t,expiresAt:new Date(now+2592000000)};
  const device={deviceId,userId:'u',credentialHash:hash(credential),activePrefix:'p',createdAt:t,lastUsedAt:t};
  const p={prefix:'p',deviceId,userId:'u',retiredAt:null,allocatedAt:t,activatedAt:t};
  const after={user:{...user,recoveryCodes:[remaining],lastLoginAt:t,updatedAt:t},
    attempt:{...attempt,failCount:0,updatedAt:t},challenges:[{...challenge,used:true}],sessions:[session],devices:[device],prefixes:[p]};
  const attributes='; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=';
  const result={status:200,body:{ok:true},cookies:['hk_session='+token+attributes+'2592000','hk_device='+deviceId+'.'+credential+attributes+'31536000']};
  const row=(operation,entityId,oldCount=null,newCount=null)=>({operation,entityId,oldCount,newCount,oldLock:null,newLock:null});
  return {before,after,result,status:200,codeHash,challengeId:'c',startAt:now-1,endAt:now+1,
    witness:[row('challenge_claim','c'),row('session_insert','s'),row('counter_update','u',1,0)]};
}
function failure(status) {
  const s=success();
  s.status=status;s.result={status,body:{ok:false,error:status===403?'forbidden':'auth_failed'},cookies:[]};
  s.after=structuredClone(s.before);
  if(status===400) {
    s.after.attempt.failCount=2;
    s.witness=[{operation:'counter_update',entityId:'u',oldCount:1,newCount:2,oldLock:null,newLock:null}];
  } else s.witness=[];
  return s;
}

/** Each case loads the target before exercising it. Only exact absence is RED. */
export function registerFoundationCases(test, load=loadUnitTarget) {
  const add=(id,title,fn)=>test(prefix+id+': '+title,async()=>fn(await load()));
  add('U01-01','normal all control environment omitted',m=>assert.deepEqual(m.selectProfile('normal','all-absent',cfg),{}));
  add('U01-02','normal mode omitted only',m=>{
    const expected=active('1');delete expected.MFA_RACE_TEST_MODE;
    assert.deepEqual(m.selectProfile('normal','mode-absent',cfg),expected);
  });
  add('U01-03','normal correct-looking environment',m=>assert.deepEqual(m.selectProfile('normal','enabled-looking',cfg),active('1')));
  add('U01-04','instrumented fixed enabled and disabled',m=>{
    assert.deepEqual(m.selectProfile('instrumented','enabled',cfg),active('1'));
    assert.deepEqual(m.selectProfile('instrumented','disabled',cfg),active('0'));
  });
  add('U01-05','reject unknown and crossed profiles',m=>{
    for(const [v,p] of [['normal','enabled'],['instrumented','all-absent'],['x','enabled'],['normal','unknown']])
      assert.throws(()=>m.selectProfile(v,p,cfg));
    assert.throws(()=>m.selectProfile('normal',{env:{DATABASE_URL:'x'}},cfg));
    assert.throws(()=>m.selectProfile('normal','enabled-looking',{...cfg,env:{DATABASE_URL:'x'}}));
  });
  add('U01-06','no inherited arbitrary control environment',m=>{
    const p=m.selectProfile('normal','all-absent',cfg);
    assert.ok(keys.every(k=>!Object.hasOwn(p,k)));
    assert.ok(!Object.hasOwn(p,'DATABASE_URL'));
  });

  add('U01-07','actual runtime environment composition strips legacy control keys',m=>{
    const base={...active('0'),DATABASE_URL:'file:owned',NODE_ENV:'production'};
    const retained={DATABASE_URL:base.DATABASE_URL,NODE_ENV:'production'};
    for(const [v,p] of [['normal','all-absent'],['normal','mode-absent'],['normal','enabled-looking'],['instrumented','enabled'],['instrumented','disabled']])
      assert.deepEqual(m.applyControlProfile(base,v,p,cfg),{...retained,...m.selectProfile(v,p,cfg)});
    assert.deepEqual(base,{...active('0'),...retained});
  });

  add('U02-01','independent owned handles and individual stop',async m=>{
    const r=m.createOwnedChildren(),a=child(1,10001),b=child(2,10002);
    const ha=r.register(a.h),hb=r.register(b.h);
    assert.ok(ha!==hb&&ha.pid!==hb.pid&&ha.port!==hb.port);
    await r.stop(ha);assert.equal(a.calls.length,1);assert.equal(b.calls.length,0);
    await r.stop(hb);assert.equal(b.calls.length,1);
  });
  add('U02-02','forged or stopped handle rejected',async m=>{
    const r=m.createOwnedChildren(),a=child(1,10001),h=r.register(a.h);
    await assert.rejects(async()=>r.stop({...h}));
    await assert.rejects(async()=>r.stop({pid:1,port:10001}));
    assert.equal(a.calls.length,0);await r.stop(h);
    await assert.rejects(async()=>r.stop(h));assert.equal(a.calls.length,1);
  });
  add('U02-03','duplicate pid or port rejected',async m=>{
    const r=m.createOwnedChildren(),a=child(1,10001),h=r.register(a.h);
    assert.throws(()=>r.register(child(1,10002).h));
    assert.throws(()=>r.register(child(2,10001).h));
    await r.stop(h);
  });
  add('U02-04','restart creates a new ownership identity',async m=>{
    const r=m.createOwnedChildren(),a=child(1,10001),h=r.register(a.h);
    await r.stop(h);
    const b=child(2,10001),next=r.register(b.h);
    assert.ok(next!==h&&next.startId!==h.startId);
    await assert.rejects(async()=>r.stop(h));assert.equal(b.calls.length,0);
    await r.stop(next);
  });
  add('U02-05','partial startup rejection cleans owned children only',async m=>{
    const r=m.createOwnedChildren(),a=child(1,10001),other=child(9,10009);
    await assert.rejects(()=>r.startAll([async()=>a.h,async()=>{throw new Error('synthetic startup failure');}]));
    assert.equal(a.calls.length,1);assert.equal(other.calls.length,0);
    assert.equal(r.size,0);
  });

  add('U03-01','known exact match',m=>{
    const c=m.createRuntimeCapture({limit:32});c.register('needle');c.observe('a','stdout',buffer('a needle b'));
    assert.equal(c.finish().pass,false);
  });
  add('U03-02','negative and exact bytes only',m=>{
    const c=m.createRuntimeCapture({limit:32});c.register('needle');c.observe('a','stdout',buffer('NEEDLE'));
    assert.equal(c.finish().pass,true);
  });
  add('U03-03','known match across chunk boundary',m=>{
    const c=m.createRuntimeCapture({limit:32});c.register('needle');c.observe('a','stderr',buffer('nee'));c.observe('a','stderr',buffer('dle'));
    assert.equal(c.finish().pass,false);
  });
  add('U03-04','late registered value across chunks',m=>{
    const c=m.createRuntimeCapture({limit:32});c.observe('a','stdout',buffer('nee'));c.observe('a','stdout',buffer('dle'));c.register('needle');
    assert.equal(c.finish().pass,false);
  });
  add('U03-05','no false match across different streams or children',m=>{
    const c=m.createRuntimeCapture({limit:32});c.register('needle');
    c.observe('a','stdout',buffer('nee'));c.observe('a','stderr',buffer('dle'));c.observe('b','stdout',buffer('dle'));
    assert.equal(c.finish().pass,true);
  });
  add('U03-06','stream limit is exact, overflow fails closed',m=>{
    const c=m.createRuntimeCapture({limit:4});c.observe('a','stdout',buffer('1234'));c.observe('b','stdout',buffer('1234'));
    assert.throws(()=>c.observe('a','stdout',buffer('5')));
    assert.equal(c.finish().pass,false);
  });
  add('U03-07','invalid capture inputs rejected',m=>{
    for(const limit of [0,-1,Infinity,1.5,8*1024*1024+1]) assert.throws(()=>m.createRuntimeCapture({limit}));
    const c=m.createRuntimeCapture({limit:32});
    for(const v of ['',null,123]) assert.throws(()=>c.register(v));
    assert.throws(()=>c.observe('a','unknown',buffer('x')));assert.throws(()=>c.observe('a','stdout','x'));
    assert.throws(()=>c.observe('','stdout',buffer('x')));
    c.finish();
  });
  add('U03-08','finish is safe metadata and discards bytes',m=>{
    const c=m.createRuntimeCapture({limit:32});c.register('needle');c.observe('a','stdout',buffer('needle'));
    const s=c.finish();assert.equal(s.pass,false);assert.equal(s.retainedBytes,0);
    assert.ok(!JSON.stringify(s).includes('needle'));
    assert.throws(()=>c.register('later'));assert.throws(()=>c.observe('a','stdout',buffer('x')));
  });

  add('U04-01','preserve inventory and select exact six',m=>assert.deepEqual(m.selectFoundationScenarios(list,['--foundation']),safety));
  add('U04-02','select each exact old name and IDs',m=>{
    for(const s of safety) assert.deepEqual(m.selectFoundationScenarios(list,['--foundation','--scenario='+s.scenario]),[s]);
  });
  add('U04-03','reject wrong scope and unknown arguments',m=>{
    for(const args of [[],['--foundation','--scenario=valid-a-first'],['--foundation','--scenario=unknown'],
      ['--foundation','--scenario=safety-normal','--scenario=safety-mode-absent'],['--foundation','--migration=upgrade'],
      ['--foundation','--unknown']]) assert.throws(()=>m.selectFoundationScenarios(list,args));
  });
  add('U04-04','normal DB witness absent/instrumented present',m=>{
    assert.doesNotThrow(()=>m.checkWitnessSchema('normal',[]));
    const names=['_MfaRaceWitness','_MfaRaceWitness_challenge_claim','_MfaRaceWitness_counter_delete','_MfaRaceWitness_counter_insert','_MfaRaceWitness_counter_update','_MfaRaceWitness_session_insert'];
    assert.doesNotThrow(()=>m.checkWitnessSchema('instrumented',names));
    assert.throws(()=>m.checkWitnessSchema('normal',names));
    assert.throws(()=>m.checkWitnessSchema('instrumented',[]));
    assert.throws(()=>m.checkWitnessSchema('instrumented',names.slice(1)));
    assert.throws(()=>m.checkWitnessSchema('instrumented',[...names,'_MfaRaceWitness_unexpected']));
  });

  add('U04-05','canonical distinct owned DB and marker validation',async m=>{
    const root=await mkdtemp(join(backupRoot,'i2-next-proof-')), workRoot=join(root,'sources');
    try {
      await mkdir(workRoot);
      async function owned(variant,sourceName) {
        const sourceDir=join(workRoot,sourceName),ownerRoot=join(root,variant+'-owner'),controlDir=join(ownerRoot,'barriers');
        await mkdir(sourceDir);await mkdir(controlDir,{recursive:true});
        const ownerId=randomBytes(16).toString('hex'),secret=randomBytes(32).toString('hex'),totpKey=randomBytes(32).toString('base64');
        await writeFile(join(ownerRoot,'.mfa-i2-owner.json'),JSON.stringify({ownerId,database:'isolated.db',control:'barriers'}));
        await writeFile(join(ownerRoot,'isolated.db'),'owned synthetic sentinel');
        return {variant,sourceDir,ownerRoot,controlDir,ownerId,secret,totpKey,databaseUrl:'file:'+join(ownerRoot,'isolated.db').replaceAll('\\','/')};
      }
      const normal=await owned('normal','normal-source'),instrumented=await owned('instrumented','test-source');
      const pair={criteria:{repository,commit,workRoot},normal,instrumented};
      await m.validateBuildPair(pair,true);
      for(const patch of [{databaseUrl:normal.databaseUrl},{sourceDir:normal.sourceDir},{ownerRoot:normal.ownerRoot},
        {controlDir:normal.controlDir},{ownerId:normal.ownerId},{secret:normal.secret},{totpKey:normal.totpKey}])
        await assert.rejects(async()=>m.validateBuildPair({...pair,instrumented:{...instrumented,...patch}},true));
    } finally {await rm(root,{recursive:true,force:true});}
  });

  add('U05-01','successful response, state, relation and witness',async m=>m.checkRecoveryTransition(success()));
  add('U05-02','failure and denial unchanged outside counter',async m=>{
    await m.checkRecoveryTransition(failure(400));await m.checkRecoveryTransition(failure(403));
  });
  add('U05-03','normal build no committed-write assertion',async m=>{
    const s=success();s.witness=null;await m.checkRecoveryTransition(s);
  });
  add('U05-04','bad response and cookie policy rejected',async m=>{
    for(const mutate of [s=>s.result.status=500,s=>s.result.body.extra=true,s=>s.result.cookies.pop(),
      s=>s.result.cookies[0]=s.result.cookies[0].replace('; Secure','')]) {
      const s=success();mutate(s);await assert.rejects(async()=>m.checkRecoveryTransition(s));
    }
  });
  add('U05-05','bad user/attempt/challenge rejected',async m=>{
    for(const mutate of [s=>s.after.user.recoveryCodeGeneration=8n,s=>s.after.user.totpFailCount=0,
      s=>s.after.user.recoveryCodes=[],s=>s.after.user.lastLoginAt=s.before.user.lastLoginAt,
      s=>s.after.attempt.failCount=1,s=>s.after.attempt.lockedUntil=new Date(),s=>s.after.challenges[0].used=false]) {
      const s=success();mutate(s);await assert.rejects(async()=>m.checkRecoveryTransition(s));
    }
  });
  add('U05-06','bad session/device/prefix or token rejected',async m=>{
    for(const mutate of [s=>s.after.sessions[0].tokenHash='wrong',s=>s.after.sessions[0].expiresAt=new Date(0),
      s=>s.after.sessions[0].revokedAt=new Date(),s=>s.after.sessions[0].deviceId='wrong',
      s=>s.after.devices[0].credentialHash='wrong',s=>s.after.prefixes[0].prefix='wrong',
      s=>s.after.prefixes[0].retiredAt=new Date(),s=>s.after.devices=[],s=>s.after.sessions.push({...s.after.sessions[0],id:'duplicate'})]) {
      const s=success();mutate(s);await assert.rejects(async()=>m.checkRecoveryTransition(s));
    }
  });
  add('U05-07','bad witness ordering or rejection side effect',async m=>{
    const s=success();s.witness.reverse();await assert.rejects(async()=>m.checkRecoveryTransition(s));
    const x=failure(400);x.after.user.recoveryCodes=[];await assert.rejects(async()=>m.checkRecoveryTransition(x));
    const d=failure(403);d.after.attempt.failCount++;await assert.rejects(async()=>m.checkRecoveryTransition(d));
  });
  add('U05-08','prior committed rows and unrelated challenge remain unchanged',async m=>{
    const s=success();
    const existing=structuredClone(s.after);
    existing.sessions[0].id='older-session';existing.devices[0].deviceId='older-device';existing.prefixes[0].prefix='older-prefix';
    for(const key of ['sessions','devices','prefixes']) {
      s.before[key]=existing[key];s.after[key]=[...existing[key],...s.after[key]];
    }
    const other={...s.before.challenges[0],id:'other',used:false};
    s.before.challenges.push(other);s.after.challenges.push(other);
    await m.checkRecoveryTransition(s);
    s.after.sessions[0]={...s.after.sessions[0],revokedAt:new Date()};await assert.rejects(async()=>m.checkRecoveryTransition(s));
  });
  add('U05-09','witness identity, count, and no-witness rejection paths',async m=>{
    for(const status of [400,403]) {
      const x=failure(status);x.witness=null;await m.checkRecoveryTransition(x);
    }
    const f=failure(400);f.witness[0].newCount=8;await assert.rejects(async()=>m.checkRecoveryTransition(f));
    const successWrong=success();successWrong.witness[1].entityId='wrong';await assert.rejects(async()=>m.checkRecoveryTransition(successWrong));
    const wrongFailure=failure(400);wrongFailure.witness[0].entityId='wrong';await assert.rejects(async()=>m.checkRecoveryTransition(wrongFailure));
    const wrongReset=success();wrongReset.witness[2].entityId='wrong';await assert.rejects(async()=>m.checkRecoveryTransition(wrongReset));
    const denied=failure(403);denied.witness=[{operation:'counter_update'}];await assert.rejects(async()=>m.checkRecoveryTransition(denied));
    const unsupported=failure(400);unsupported.status=500;await assert.rejects(async()=>m.checkRecoveryTransition(unsupported));
  });
  add('U05-10','boolean guard negatives and exact timestamp bounds',async m=>{
    for(const mutate of [s=>s.before.user.recoveryCodes=[],s=>s.before.challenges[0].used=true,
      s=>s.after.user.lastLoginAt=new Date(s.startAt-1),s=>s.after.user.lastLoginAt=new Date(s.endAt+1),
      s=>s.after.sessions[0].userId='other',s=>s.after.devices[0].userId='other',s=>s.after.prefixes[0].userId='other',
      s=>s.after.devices[0].deviceId='other',s=>s.after.prefixes[0].deviceId='other',
      s=>s.after.sessions[0].expiresAt=new Date(s.endAt+2592000001),s=>s.after.challenges=[],
      s=>s.after.attempt.userId='wrong',s=>s.after.user.id='wrong']) {
      const s=success();mutate(s);await assert.rejects(async()=>m.checkRecoveryTransition(s));
    }
  });

}
