/** B-V01-05 shared CLI selection and committed-state oracle contracts.
 * Only fixed inventory and synthetic snapshots; no application startup or DB.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { git, preflight } from './mfa-i2-http-foundation-test-support.mjs';
import { checkUnlockedTrace } from './mfa-race-unlocked-oracle.mjs';

const paths = ['mfa-i2-http-foundation.mjs','fixtures-a-scenario-list.json','fixtures-b-scenario-list.json','mfa-race-unlocked-oracle.mjs'];
const prefix = 'MFA-RACE-027-I2-B-';
const digest = value => createHash('sha256').update(value).digest('hex');
const errors = {400:'auth_failed',401:'unauthorized',403:'forbidden',404:'not_found',429:'too_many_attempts',500:'internal_error'};
const response = status => ({status,body:{ok:false,error:errors[status]},cookies:[]});
const row = (seq, operation, entityId, oldCount=null, newCount=null, oldLock=null, newLock=null) =>
  ({seq:BigInt(seq),operation,entityId,oldCount,newCount,oldLock,newLock});

/** All snapshots include the complete authentication rows, not merely counters. */
function state() {
  const old = new Date('2026-01-01T00:00:00Z');
  return {user:{id:'u',recoveryCodes:[digest('R'),digest('R2')],recoveryCodeGeneration:7n,
    totpFailCount:2,lastLoginAt:old,updatedAt:old},
    attempt:{userId:'u',failCount:2,lockedUntil:null,updatedAt:old},
    challenges:[{id:'c',userId:'u',used:false},{id:'other-c',userId:'u',used:false}],
    sessions:[],devices:[],prefixes:[]};
}
const prior = () => [row(5,'counter_insert','u',null,2)];
function observation() {
  const before = state(), control = state(), normal = state(), witnessBefore = prior();
  return {before,after:structuredClone(before),controlBefore:control,controlAfter:structuredClone(control),
    normalBefore:normal,normalAfter:structuredClone(normal),witnessBefore,witnessAfter:structuredClone(witnessBefore),
    controlWitnessBefore:[],controlWitnessAfter:[],normalWitnessBefore:[],normalWitnessAfter:[]};
}
function checkpoint() {
  return {...observation(),expectedReady:['a.post','b.post'],ready:['b.post','a.post'],
    pending:['a','b']};
}
function guard(status=404) {return {...observation(),status,result:response(status)};}
function failure(kind='ordinary') {
  const v=observation(), startAt=Date.parse('2026-01-02T00:00:00Z'),endAt=startAt+100;
  if(kind==='fifth') v.before.attempt.failCount=4;
  if(kind==='expired') {
    v.before.attempt.failCount=5;
    v.before.attempt.lockedUntil=new Date(startAt-60000);
  }
  v.after=structuredClone(v.before);
  v.witnessBefore=[row(5,'counter_insert','u',null,v.before.attempt.failCount,null,v.before.attempt.lockedUntil)];
  v.witnessAfter=structuredClone(v.witnessBefore);
  const count=kind==='expired'?1:v.before.attempt.failCount+1;
  const status=count===5?429:400;
  v.after.attempt.failCount=count;v.after.attempt.lockedUntil=status===429?new Date(startAt+900000):null;
  v.after.attempt.updatedAt=new Date(startAt);
  v.witnessAfter.push(row(9,'counter_update','u',v.before.attempt.failCount,count,
    v.before.attempt.lockedUntil,v.after.attempt.lockedUntil));
  return {...v,status,result:response(status),expectedCount:count,startAt,endAt};
}
/** Valid success fixture for either factor, with genuine independent witness prefix. */
function success(factor='recovery') {
  const v=observation(),startAt=Date.parse('2026-01-02T00:00:00Z'),endAt=startAt+100,t=new Date(startAt);
  const token='a'.repeat(43),credential='b'.repeat(43),deviceId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const codeHash=v.before.user.recoveryCodes[0];
  v.after.user.lastLoginAt=t;v.after.user.updatedAt=t;
  if(factor==='recovery') v.after.user.recoveryCodes=v.before.user.recoveryCodes.slice(1);
  v.after.attempt.failCount=0;v.after.attempt.updatedAt=t;v.after.challenges[0].used=true;
  v.after.sessions=[{id:'s',userId:'u',deviceId,tokenHash:digest(token),revokedAt:null,createdAt:t,expiresAt:new Date(startAt+2592000000)}];
  v.after.devices=[{deviceId,userId:'u',credentialHash:digest(credential),activePrefix:'p',createdAt:t,lastUsedAt:t}];
  v.after.prefixes=[{prefix:'p',deviceId,userId:'u',retiredAt:null,allocatedAt:t,activatedAt:t}];
  v.witnessAfter.push(row(9,'challenge_claim','c'),row(10,'session_insert','s'),row(11,'counter_update','u',2,0));
  const attrs='; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=';
  return {...v,factor,codeHash:factor==='recovery'?codeHash:null,challengeId:'c',startAt,endAt,status:200,
    result:{status:200,body:{ok:true},cookies:['hk_session='+token+attrs+'2592000','hk_device='+deviceId+'.'+credential+attrs+'31536000']}};
}

export function registerAdmissionOracleCases(test,target) {
  let list,mapping;
  function contract(id,title,fn) {
    test(prefix+id+': '+title,async()=>{
      await preflight();
      for(const file of paths) {
        const path='apps/web/tests/'+file;
        assert.ok(git(['ls-tree','HEAD','--',path]),'Target prerequisite absent');
        assert.equal(git(['diff','HEAD','--',path]),'','Target identity mismatch');
      }
      list=JSON.parse(await readFile(new URL('./fixtures-a-scenario-list.json',import.meta.url),'utf8'));
      mapping=JSON.parse(await readFile(new URL('./fixtures-b-scenario-list.json',import.meta.url),'utf8'));
      assert.equal(list.length,145);assert.equal(mapping.length,70);
      await fn();
    });
  }
  function api(name,kind) {
    if(typeof target[name]!=='function') assert.fail('B_EXPECTED_RED: ADMISSION_'+kind+'_MISSING');
    return target[name];
  }
  contract('U05-P02','old foundation selector remains exactly six and rejects admission scope',()=>{
    const actual=target.selectFoundationScenarios(list,['--foundation','--list']);
    assert.equal(actual.length,6);
    assert.deepEqual(actual,list.filter(x=>['safety-normal','safety-mode-absent','safety-wrong-secret',
      'safety-missing-secret','safety-malformed-group','safety-malformed-id'].includes(x.scenario)));
    assert.throws(()=>target.selectFoundationScenarios(list,['--foundation','--admission']));
  });
  contract('U05-P03','existing unlocked witness oracle distinguishes both commit orders',()=>{
    const claim=row(2,'challenge_claim','c'),session=row(3,'session_insert','s'),reset=row(4,'counter_update','u',1,0);
    const expected={initialCount:0,failures:1,finalCount:0,challengeId:'c',sessionId:'s'};
    assert.equal(checkUnlockedTrace([row(1,'counter_update','u',0,1),claim,session,reset],expected),'failure-first');
    assert.equal(checkUnlockedTrace([row(1,'challenge_claim','c'),row(2,'session_insert','s'),row(3,'counter_update','u',0,1)],
      {...expected,finalCount:1}),'success-first');
  });
  contract('U05-01','admission selection is exact 70 with immutable IDs and order',()=>{
    const select=api('selectAdmissionScenarios','SELECTOR');
    assert.deepEqual(select(list,['--admission','--list']),mapping);
    assert.deepEqual(select(list,['--admission']),mapping);
    assert.equal(list.length,145);
  });
  contract('U05-02','every exact scenario selects its own mapped ID only',()=>{
    const select=api('selectAdmissionScenarios','SELECTOR');
    for(const item of mapping) {
      assert.deepEqual(select(list,['--admission','--scenario='+item.scenario]),[item]);
      assert.deepEqual(select(list,['--admission','--list','--scenario='+item.scenario]),[item]);
    }
  });
  contract('U05-03','all nonconnected cases and disallowed flags reject before dispatch',()=>{
    const select=api('selectAdmissionScenarios','SELECTOR');
    const allowed=new Set(mapping.map(x=>x.scenario));
    for(const item of list.filter(x=>!allowed.has(x.scenario))) assert.throws(()=>select(list,['--admission','--scenario='+item.scenario]));
    for(const args of [[],['--admission','--foundation'],['--admission','--repeat=1'],['--admission','--without-witness'],
      ['--admission','--migration=fresh'],['--admission','--scenario='],['--admission','--scenario=unknown'],
      ['--admission','--admission'],['--admission','--list','--list'],
      ['--admission','--scenario='+mapping[0].scenario,'--scenario='+mapping[1].scenario],['--admission','--bad']])
      assert.throws(()=>select(list,args));
  });
  contract('U05-04','inventory change rejects even outside selected scope',()=>{
    const select=api('selectAdmissionScenarios','SELECTOR');
    for(const changed of [list.slice(1),[...list,list[0]],[...list].reverse(),
      list.map((x,i)=>i===0?{...x,ids:'changed'}:x),list.map((x,i)=>i===0?{...x,scenario:'changed'}:x)])
      assert.throws(()=>select(changed,['--admission','--list']));
  });
  contract('U05-05','checkpoint requires exact ready set and no completed pending request',()=>{
    const check=api('checkAdmissionCheckpoint','ORACLE');
    check(checkpoint());
    for(const change of [{ready:['a.post']},{ready:['a.pre','b.post']},{ready:['a.post','a.post','b.post']},{pending:['a']}])
      assert.throws(()=>check({...checkpoint(),...change}));
  });
  contract('U05-06','waiting checkpoint rejects write, peer mutation or witness replacement',()=>{
    const check=api('checkAdmissionCheckpoint','ORACLE');
    for(const alter of [v=>v.after.attempt.failCount++,v=>v.after.sessions.push({id:'bad'}),
      v=>v.controlAfter.user.totpFailCount++,v=>v.normalAfter.challenges[0].used=true,
      v=>v.witnessAfter.push(row(9,'counter_update','u',2,3)),
      v=>v.witnessAfter[0].seq=4n,v=>v.controlWitnessAfter.push(row(12,'counter_insert','other')),
      v=>v.normalWitnessAfter.push(row(12,'counter_insert','normal'))]) {
      const v=checkpoint();alter(v);assert.throws(()=>check(v));
    }
  });
  contract('U05-07','guard rejection preserves committed baseline with exact HTTP and no cookies',()=>{
    const check=api('checkAdmissionRejection','ORACLE');
    for(const status of [401,403,404,429,500]) check(guard(status));
    const orphan=guard(401);orphan.before.user=null;orphan.after.user=null;
    orphan.before.attempt=null;orphan.after.attempt=null;check(orphan);
    for(const alter of [v=>v.result.body={ok:false,error:'wrong'},v=>v.result.cookies=['unexpected'],
      v=>v.result.status=200,v=>v.after.user.recoveryCodes.pop(),v=>v.after.attempt.failCount++,
      v=>v.after.devices.push({id:'bad'}),v=>v.witnessAfter=[],v=>v.controlAfter.sessions.push({id:'bad'})]) {
      const v=guard();alter(v);assert.throws(()=>check(v));
    }
  });
  contract('U05-08','failure counter ordinary, fifth lock and expired rollover',()=>{
    const check=api('checkAdmissionFailure','ORACLE');
    for(const kind of ['ordinary','fifth','expired']) check(failure(kind));
  });
  contract('U05-09','failure rejects count, lock duration, extra updates and wrong witness',()=>{
    const check=api('checkAdmissionFailure','ORACLE');
    for(const alter of [v=>v.after.attempt.failCount++,v=>v.after.attempt.lockedUntil=new Date(v.startAt+899999),
      v=>v.after.attempt.lockedUntil=new Date(v.endAt+900001),v=>v.after.user.totpFailCount++,
      v=>v.witnessAfter[1].entityId='other',v=>v.witnessAfter[1].newCount=6,v=>v.witnessAfter[1].seq=5n,
      v=>v.witnessAfter[0].newCount=9,v=>v.witnessAfter.push(row(12,'session_insert','bad')),
      v=>v.normalAfter.user.recoveryCodeGeneration++,v=>v.result.cookies=['bad']]) {
      const v=failure('fifth');alter(v);assert.throws(()=>check(v));
    }
  });
  contract('U05-10','success recovery and TOTP preserve required rows and committed witness',()=>{
    const check=api('checkAdmissionSuccess','ORACLE');
    check(success('recovery'));check(success('totp'));
  });
  contract('U05-11','success rejects wrong factor consumption, relation or witness identity/order',()=>{
    const check=api('checkAdmissionSuccess','ORACLE');
    for(const alter of [v=>v.after.user.recoveryCodes.pop(),v=>v.after.user.recoveryCodeGeneration++,
      v=>v.after.user.totpFailCount++,v=>v.after.challenges[1].used=true,v=>v.after.sessions[0].deviceId='wrong',
      v=>v.after.sessions[0].tokenHash='wrong',v=>v.after.devices[0].credentialHash='wrong',
      v=>v.after.prefixes[0].deviceId='wrong',v=>v.witnessAfter[2].entityId='wrong',
      v=>v.witnessAfter[3].seq=9n,v=>v.witnessAfter[0].seq=4n,v=>v.controlAfter.attempt.failCount++]) {
      const v=success('totp');alter(v);assert.throws(()=>check(v));
    }
    const recovery=success('recovery');recovery.after.user.recoveryCodes=[...recovery.before.user.recoveryCodes];
    assert.throws(()=>check(recovery));
  });
}
