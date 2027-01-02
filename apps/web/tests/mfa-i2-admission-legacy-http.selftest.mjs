/** B-V01-07: exact 70 legacy scenario contracts on the owned HTTP foundation. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { sealTotpSecret } from './mfa-reissue-fixture.mjs';
import { checkUnlockedTrace } from './mfa-race-unlocked-oracle.mjs';
import { checkLoginResponse } from './mfa-http-contract.mjs';
import { fixture,timeout,equal,sha,seed,withChildren,two,observation,compare,unchanged,participant,
  send,recovery,ready,release,check,checkpoint,idle,exists,marker } from './mfa-i2-admission-http-support.mjs';
import { preflight,git,commit } from './mfa-i2-http-foundation-test-support.mjs';
const prefix='MFA-RACE-027-I2-S08-B-R';
const inventory=JSON.parse(await readFile(new URL('./fixtures-b-scenario-list.json',import.meta.url),'utf8'));
const legacy=JSON.parse(await readFile(new URL('./fixtures-a-scenario-list.json',import.meta.url),'utf8'));
const raceSpecs={
  'valid-simultaneous':{order:'simultaneous'},'valid-a-first':{order:'a-first',count:2},
  'valid-b-first':{order:'b-first'},'replay-distinct':{order:'late'},'replay-used':{order:'late',same:true},
  'mixed-simultaneous':{order:'simultaneous',mixed:true},'mixed-invalid-first':{order:'b-first',mixed:true},
  'mixed-valid-first':{order:'a-first',mixed:true},'same-challenge-valid':{order:'simultaneous',same:true},
  'same-challenge-mixed':{order:'a-first',same:true,mixed:true},'used-unconsumed':{order:'late',same:true,remaining:true}
};
const guardSpecs={
  a:[404,{challenge:'delete'}], b:[404,{challenge:'expired'}], c:[401,{user:'delete'}],
  d:[401,{user:'inactive'}], e:[401,{user:'disabled'}], f:[401,{user:'no-secret'}],
  g:[404,{user:'changed-secret'}], h:[401,{oldLock:true}], i:[429,{mfaLock:true}],
  j:[404,{challenge:'expired',user:'inactive',oldLock:true,mfaLock:true}],
  k:[401,{user:'disabled',oldLock:true,mfaLock:true}], l:[404,{user:'changed-secret',oldLock:true}],
  m:[401,{oldLock:true,mfaLock:true}], n:[429,{consumed:true,mfaLock:true}]
};
const lockSpecs={'lock-sequential-rollover':'XXXXX','lock-failure-first':'XXXXXR','lock-reset-middle':'XXXRXX','lock-success-first':'RXXXXX'};
const guardPattern=/^guard-(?:(totp)-)?([a-n])(-absent)?(?:-(totp))?-(pre|post)$/;
/** Validate exact set of implemented scenarios without treating an unknown name as a race. */
function resolveCase(name) {
  if(Object.hasOwn(raceSpecs,name))return {kind:'race',...raceSpecs[name]};
  if(Object.hasOwn(lockSpecs,name))return {kind:'lock',order:lockSpecs[name],sequential:name==='lock-sequential-rollover'};
  if(name==='admission-before-read')return {kind:'admission'};
  const match=guardPattern.exec(name);
  assert.ok(match,'Unknown mapped scenario');
  const [,before,letter,absent,after,phase]=match;
  assert.ok(!(before&&after)&&(!absent||letter==='j')&&(!after||absent),'Invalid guard name');
  assert.ok(phase==='post'||!['g','l','n'].includes(letter),'Invalid pre guard');
  const [status,change]=guardSpecs[letter];
  return {kind:'guard',status,change:{...change,...(absent?{challenge:'delete'}:{})},totp:!!(before||after),phase};
}
function validateInventory() {
  assert.equal(inventory.length,70);assert.equal(legacy.length,145);
  assert.equal(new Set(inventory.map(x=>x.scenario)).size,70);
  const counts={race:0,guard:0,lock:0,admission:0};
  inventory.forEach((row,i)=>{
    assert.equal(row.caseId,prefix+String(i+1).padStart(2,'0'));
    assert.ok(legacy.some(x=>x.scenario===row.scenario&&x.ids===row.ids),'Legacy inventory mismatch');
    counts[resolveCase(row.scenario).kind]++;
  });
  equal(counts,{race:11,guard:54,lock:4,admission:1},'Legacy group counts mismatch');
}
validateInventory();

/** No-control request still traverses the real instrumented HTTP application. */
async function ordinary(s,h,id,body) {
  const p=await participant(s,id,null);
  delete p.headers['x-mfa-race-test-secret'];
  return send(p,h,body);
}
const omit=(o,keys)=>Object.fromEntries(Object.entries(o).filter(([k])=>!keys.includes(k)));

/** Concurrent releases have no intermediate HTTP-derived snapshot. Inspect the
 * final committed state and actual witness order instead of inventing one. */
async function simultaneous(s,base,qs,indices,expectedFailure) {
  const results=await Promise.all(qs.map(q=>q.promise)),v=await compare(s,base),a=v.after;
  const winners=results.map((r,i)=>r.result.status===200?i:-1).filter(i=>i>=0);
  assert.equal(winners.length,1,'Exactly one success required');
  const win=winners[0], r=results[win], challenge=s.challenges[indices[win]];
  if(expectedFailure)assert.equal(win,0,'Invalid recovery succeeded');
  checkLoginResponse(r.result,200);
  checkLoginResponse(results[1-win].result,expectedFailure?400:404);
  equal(v.controlAfter,v.controlBefore,'Peer changed');equal(v.controlWitnessAfter,v.controlWitnessBefore,'Peer witness changed');
  equal(v.normalAfter,v.normalBefore,'Normal DB changed');
  equal(v.witnessAfter.slice(0,v.witnessBefore.length),v.witnessBefore,'Witness prefix changed');
  const delta=v.witnessAfter.slice(v.witnessBefore.length);
  assert.equal(a.sessions.length,1);assert.equal(a.devices.length,1);assert.equal(a.prefixes.length,1);
  const session=a.sessions[0],device=a.devices[0],p=a.prefixes[0];
  const value=name=>r.result.cookies.find(c=>c.startsWith(name+'=')).split(';')[0].slice(name.length+1);
  const [deviceId,credential]=value('hk_device').split('.');
  assert.ok(session.userId===s.id&&session.deviceId===deviceId&&session.revokedAt===null&&session.tokenHash===sha(value('hk_session'))&&
    device.deviceId===deviceId&&device.userId===s.id&&s.f.device.verifyDeviceCredential(credential,device.credentialHash)&&
    p.deviceId===deviceId&&p.userId===s.id&&p.prefix===device.activePrefix&&p.retiredAt===null,'Authentication row relation mismatch');
  assert.ok(session.expiresAt.getTime()>=r.startAt+2592000000&&session.expiresAt.getTime()<=r.endAt+2592000000,'Session expiry mismatch');
  assert.ok(a.user.lastLoginAt.getTime()>=r.startAt&&a.user.lastLoginAt.getTime()<=r.endAt,'Login time mismatch');
  equal(a.user.recoveryCodes,[s.hashes[1]],'Recovery consumption mismatch');
  equal(omit(a.user,['recoveryCodes','lastLoginAt','updatedAt']),omit(base.before.user,['recoveryCodes','lastLoginAt','updatedAt']),'Unrelated user change');
  equal(a.challenges,base.before.challenges.map(c=>({...c,used:c.id===challenge})),'Challenge result mismatch');
  equal(omit(a.attempt,['failCount','updatedAt']),omit(base.before.attempt,['failCount','updatedAt']),'Unrelated attempt change');
  assert.ok(delta.every(row=>row.operation!=='counter_update'||row.entityId===s.id),'Counter witness identity mismatch');
  const order=checkUnlockedTrace(delta,{initialCount:base.before.attempt.failCount,failures:expectedFailure?1:0,
    finalCount:a.attempt.failCount,challengeId:challenge,sessionId:session.id});
  assert.ok(expectedFailure?['failure-first','success-first'].includes(order):order==='success-only','Unexpected commit order');
}
async function race(f,spec,a,b) {
  const s=await seed(f,'instrumented',{count:spec.count??0}),indices=[0,spec.same?0:1],codes=[s.R,spec.mixed?s.X:spec.remaining?s.R2:s.R];
  const h=[a,b],base=await observation(s);
  if(spec.order==='late') {
    await check(s,base,await ordinary(s,a,'a',recovery(s,0)),200);
    const middle=await observation(s);
    await check(s,middle,await ordinary(s,b,'b',recovery(s,indices[1],codes[1])),400);
  } else {
    const ps=await Promise.all(['a','b'].map(id=>participant(s,id,'post')));
    const qs=ps.map((p,i)=>send(p,h[i],recovery(s,indices[i],codes[i])));
    for(let i=0;i<2;i++)await ready(ps[i],'post',qs[i]);
    await checkpoint(s,base,ps,qs,['post','post']);
    if(spec.order==='simultaneous') {
      await Promise.all(ps.map(p=>release(p,'post')));
      await simultaneous(s,base,qs,indices,!!spec.mixed);
    } else {
      const first=spec.order==='a-first'?0:1,second=1-first;
      await release(ps[first],'post');
      await check(s,base,qs[first],spec.mixed&&first===1?400:200,{index:indices[first],code:codes[first]});
      assert.ok(!qs[second].done,'Unreleased request completed');
      const middle=await observation(s);await release(ps[second],'post');
      await check(s,middle,qs[second],spec.mixed?(second===0?200:400):404,{index:indices[second],code:codes[second]});
    }
  }
  await idle(f,a);await idle(f,b);
}

/** Real encrypted TOTP secret and code; encryption occurs before guard changes. */
async function totpInput(s) {
  const require=createRequire(join(s.cfg.sourceDir,'apps/web/package.json'));
  const {authenticator}=require('otplib'),plain=authenticator.generateSecret(),other=authenticator.generateSecret();
  const encrypted=sealTotpSecret(plain,s.cfg.totpKey),changed=sealTotpSecret(other,s.cfg.totpKey);
  for(const v of [plain,other,encrypted,changed])s.f.core.register(v);
  await s.f.dbs.writer.user.update({where:{id:s.id},data:{totpSecretEnc:encrypted}});
  // Use a fresh time window if needed, leaving time for admission and explicit release.
  const remaining=30000-Date.now()%30000;
  if(remaining<12000)await new Promise(ok=>setTimeout(ok,remaining+100));
  const code=authenticator.generate(plain);s.f.core.register(code);
  return {code,changed};
}
/** External writer commits only the stated guard transition before HTTP resumes. */
async function applyGuard(s,change,changed) {
  const f=s.f,now=Date.now();
  await f.dbs.writer.$transaction(async tx=>{
    const where={userId:s.id};
    if(change.challenge==='delete')await tx.loginChallenge.deleteMany({where});
    if(change.challenge==='expired')await tx.loginChallenge.updateMany({where,data:{expiresAt:new Date(now-60000)}});
    const changes={inactive:{isActive:false},disabled:{totpEnabled:false},'no-secret':{totpSecretEnc:null},
      'changed-secret':{totpSecretEnc:changed??'synthetic-changed'}};
    if(change.user==='delete')await tx.user.delete({where:{id:s.id}});
    else {
      const data={...changes[change.user]};
      if(change.oldLock)data.lockUntil=new Date(now+600000);
      if(change.consumed){data.recoveryCodes=[s.hashes[1]];await tx.loginChallenge.updateMany({where,data:{used:true}});}
      if(Object.keys(data).length)await tx.user.update({where:{id:s.id},data});
    }
    if(change.mfaLock)await tx.mfaLoginAttempt.update({where,data:{failCount:5,lockedUntil:new Date(now+600000)}});
  });
}
async function guard(f,spec,a,b) {
  const n=spec.totp?1:2,s=await seed(f,'instrumented',{size:n});
  const t=spec.totp?await totpInput(s):null,base=await observation(s);
  const ps=await Promise.all(Array.from({length:n},(_,i)=>participant(s,'r'+i,spec.phase==='pre'?'both':'post')));
  const qs=ps.map((p,i)=>send(p,[a,b][i],spec.totp?{challengeId:s.challenges[i],code:t.code}:recovery(s,i,i?s.X:s.R)));
  for(let i=0;i<n;i++)await ready(ps[i],spec.phase,qs[i]);
  await checkpoint(s,base,ps,qs,Array(n).fill(spec.phase));
  await applyGuard(s,spec.change,t?.changed);
  const changed=await observation(s);
  equal(changed.controlBefore,base.controlBefore,'External writer harmed peer');
  equal(changed.controlWitnessBefore,base.controlWitnessBefore,'External writer harmed peer witness');
  equal(changed.normalBefore,base.normalBefore,'External writer harmed normal DB');
  if(spec.change.user==='delete'){assert.equal(changed.before.user,null);assert.equal(changed.before.challenges.length,n,'Orphan challenge did not survive');}
  for(let i=0;i<n;i++){
    assert.ok(!qs[i].done,'Request finished before release');
    await release(ps[i],spec.phase);await check(s,changed,qs[i],spec.status);
    if(spec.phase==='pre')assert.ok(!await exists(join(ps[i].dir,marker(ps[i],'post','ready'))),'Early guard reached post');
  }
  await idle(f,a);await idle(f,b);
}

/** Check every counter transition against the independent before/after rows.
 * The release timestamp tightens the 15-minute lock interval. */
async function failure(s,base,q,count,releaseAt) {
  const {result,startAt,endAt}=await q.promise, status=count===5?429:400;
  checkLoginResponse(result,status);
  await s.f.mod.checkAdmissionFailure({...await compare(s,base),status,result,expectedCount:count,startAt:Math.max(startAt,releaseAt),endAt});
}
async function lock(f,spec,a,b) {
  const s=await seed(f,'instrumented',{size:7}),inputs=Array.from(spec.order),n=inputs.length,h=[a,b];
  const base=await observation(s),ps=spec.sequential?[]:await Promise.all(inputs.map((_,i)=>participant(s,'r'+i,'post')));
  const body=i=>recovery(s,spec.sequential?0:i,inputs[i]==='R'?s.R:s.X);
  const qs=ps.map((p,i)=>send(p,h[i%2],body(i)));
  if(!spec.sequential){for(let i=0;i<n;i++)await ready(ps[i],'post',qs[i]);await checkpoint(s,base,ps,qs,Array(n).fill('post'));}
  let count=0,locked=false,success=false;
  for(let i=0;i<n;i++){
    const before=await observation(s),start=Date.now();
    let q;
    if(spec.sequential)q=await ordinary(s,h[i%2],'r'+i,body(i));
    else {assert.ok(!qs[i].done,'Premature release');await release(ps[i],'post');q=qs[i];}
    if(locked)await check(s,before,q,429);
    else if(inputs[i]==='R'){await check(s,before,q,200,{index:i});count=0;success=true;}
    else {count++;locked=count===5;await failure(s,before,q,count,start);}
  }
  assert.equal((await observation(s)).before.sessions.length,success?1:0);
  if(locked)for(const [i,code] of [s.R,s.X].entries()){
    const before=await observation(s);await check(s,before,await ordinary(s,a,'locked'+i,recovery(s,6,code)),429);
  }
  if(spec.sequential){
    await f.dbs.writer.mfaLoginAttempt.update({where:{userId:s.id},data:{lockedUntil:new Date(Date.now()-60000)}});
    const expired=await observation(s);assert.equal(expired.before.attempt.failCount,5);
    await failure(s,expired,await ordinary(s,b,'rollover',recovery(s,6,s.X)),1,Date.now()-1000);
  }
  await idle(f,a);await idle(f,b);
}
async function admission(f,a,b) {
  const s=await seed(f,'instrumented'),p=await participant(s,'b','both'),base=await observation(s),q=send(p,b,recovery(s,1));
  await ready(p,'pre',q);await unchanged(s,base);
  await check(s,base,await ordinary(s,a,'a',recovery(s,0)),200);
  const middle=await observation(s);await release(p,'pre');await ready(p,'post',q);await unchanged(s,middle);
  await release(p,'post');await check(s,middle,q,400);await idle(f,a);await idle(f,b);
}
const args=process.argv.slice(2);
let selected=inventory;
// The production CLI will dispatch only explicit admitted scenarios. No fallback.
if(args.length){
  assert.ok(args.includes('--admission')&&!args.includes('--list'),'Use the runner for listing');
  const {selectAdmissionScenarios}=await import('./mfa-i2-http-foundation.mjs');
  selected=selectAdmissionScenarios(legacy,args);
}
for(const row of selected){
  const spec=resolveCase(row.scenario);
  test(row.caseId+': '+row.scenario,{timeout},async()=>{
    await preflight();
    for(const name of ['fixtures-a-scenario-list.json','fixtures-b-scenario-list.json','mfa-i2-admission-http-support.mjs']){
      const path='apps/web/tests/'+name;
      assert.ok(git(['ls-tree',commit,'--',path]),'Missing tracked scenario prerequisite');
      assert.equal(git(['diff','HEAD','--',path]),'','Scenario prerequisite differs from commit');
    }
    const f=await fixture();
    await withChildren(f,two,async(a,b)=>{
      if(spec.kind==='race')await race(f,spec,a,b);
      else if(spec.kind==='guard')await guard(f,spec,a,b);
      else if(spec.kind==='lock')await lock(f,spec,a,b);
      else await admission(f,a,b);
    });
  });
}
