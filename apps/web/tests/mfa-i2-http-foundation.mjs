/**
 * I2-06-A test-only HTTP foundation. No production application imports or
 * ambient service datasource. All owned paths and launch profiles are fixed.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, readFile, readdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { checkLoginResponse } from './mfa-http-contract.mjs';
import { checkRetryWrites } from './mfa-retry-oracle.mjs';
import { createLogGuard } from './mfa-i2-log-guard.mjs';

const equal = (a,b,message) => assert.ok(isDeepStrictEqual(a,b),message);
const variants=['normal','instrumented'];
const profiles={normal:['all-absent','mode-absent','enabled-looking'],instrumented:['enabled','disabled']};
const maxCapture=8*1024*1024;
// Load the fixed inventory synchronously during module collection; no pending I/O.
const expectedInventory=JSON.parse(readFileSync(new URL('./fixtures-a-scenario-list.json',import.meta.url),'utf8'));

const safetyNames=['normal','mode-absent','wrong-secret','missing-secret','malformed-group','malformed-id'].map(x=>'safety-'+x);
const witnessNames=['_MfaRaceWitness','_MfaRaceWitness_challenge_claim','_MfaRaceWitness_counter_delete',
  '_MfaRaceWitness_counter_insert','_MfaRaceWitness_counter_update','_MfaRaceWitness_session_insert'];

/**
 * Return exactly the control environment for a named, fixed variant/profile.
 * No caller-supplied environment map is accepted.
 * @param {string} variant normal or instrumented
 * @param {string} profile Fixed startup profile
 * @param {object} cfg Owned synthetic configuration
 * @returns {object} Control variables only
 */
export function selectProfile(variant,profile,cfg) {
  assert.ok(variants.includes(variant)&&profiles[variant].includes(profile)&&!Object.hasOwn(cfg,'env'),'Invalid fixed profile');
  if(profile==='all-absent') return {};
  const env={MFA_RACE_TEST_SECRET:cfg.secret,MFA_RACE_TEST_DIR:cfg.controlDir,
    MFA_I2_OWNER_ROOT:cfg.ownerRoot,MFA_I2_OWNER_ID:cfg.ownerId};
  if(profile!=='mode-absent') env.MFA_RACE_TEST_MODE=profile==='disabled'?'0':'1';
  return env;
}

/**
 * Replace all five control keys on the harness's already allowlisted base
 * environment. This is the same function used before real runtime spawn.
 * @returns {object} New environment, leaving the caller's base unchanged
 */
export function applyControlProfile(base,variant,profile,cfg) {
  const environment={...base};
  for(const key of ['MFA_RACE_TEST_MODE','MFA_RACE_TEST_SECRET','MFA_RACE_TEST_DIR','MFA_I2_OWNER_ROOT','MFA_I2_OWNER_ID']) delete environment[key];
  return {...environment,...selectProfile(variant,profile,cfg)};
}

/**
 * Select only the six connected old scenarios, with exact immutable IDs.
 * Listing is non-executing; no other old-runner flag or fallback is permitted.
 */
export function selectFoundationScenarios(list,args) {
  equal(list,expectedInventory,'Foundation inventory mismatch');
  assert.ok(Array.isArray(args)&&args.filter(x=>x==='--foundation').length===1&&
    args.filter(x=>x==='--list').length<=1&&
    args.every(x=>x==='--foundation'||x==='--list'||(typeof x==='string'&&x.startsWith('--scenario='))),
    'Invalid foundation arguments');
  const requested=args.filter(x=>x.startsWith('--scenario='));
  assert.ok(requested.length<=1,'Duplicate foundation scenario');
  const name=requested.length===1?requested[0].slice('--scenario='.length):null;
  assert.ok(name===null||safetyNames.includes(name),'FOUNDATION_SCENARIO_NOT_CONNECTED');
  return list.filter(x=>safetyNames.includes(x.scenario)&&(name===null||x.scenario===name));
}

/** Confirm witness objects are exactly the intended six or entirely absent. */
export function checkWitnessSchema(variant,names) {
  assert.ok(variants.includes(variant),'Unknown witness variant');
  equal([...names].sort(),variant==='normal'?[]:witnessNames,'Witness schema mismatch');
}

const same=(a,b)=>relative(a,b)==='';
const inside=(root,path)=>{
  const r=relative(root,path);
  return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));
};
/** Validate canonical regular paths before any DB or process action. */
async function canonical(path,dir) {
  const st=await lstat(path);
  assert.ok(!st.isSymbolicLink()&&same(path,await realpath(path))&&
    (dir?st.isDirectory():st.isFile()&&st.nlink===1),'Unsafe foundation path');
}
/** Check separate exact owned source/DB/marker paths with no caller env overrides. */
export async function validateBuildPair({criteria,normal,instrumented},databaseExists) {
  const {repository,commit,workRoot}=criteria;
  const backup=process.env.MFA_I2_PROOF_ROOT;
  assert.ok(typeof backup==='string'&&isAbsolute(backup)&&isAbsolute(workRoot)&&isAbsolute(repository)&&
    /^[a-f0-9]{40}$/.test(commit)&&commit===process.env.MFA_I2_PROOF_COMMIT,'Invalid proof criteria');
  const root=dirname(workRoot);
  assert.ok(basename(workRoot)==='sources'&&basename(root).startsWith('i2-next-proof-')&&
    same(dirname(root),backup)&&!inside(repository,backup)&&!inside(backup,repository),'Overlapping or unowned foundation roots');
  for(const p of [repository,backup,root,workRoot]) await canonical(p,true);
  assert.ok(normal.ownerId!==instrumented.ownerId&&normal.secret!==instrumented.secret&&
    normal.totpKey!==instrumented.totpKey,'Shared proof credential or owner');
  for(const [variant,cfg,source] of [['normal',normal,'normal-source'],['instrumented',instrumented,'test-source']]) {
    const owner=join(root,variant+'-owner'),db=join(owner,'isolated.db'),marker=join(owner,'.mfa-i2-owner.json');
    assert.ok(cfg.variant===variant&&!Object.hasOwn(cfg,'env')&&cfg.sourceDir===join(workRoot,source)&&
      cfg.ownerRoot===owner&&cfg.controlDir===join(owner,'barriers')&&cfg.databaseUrl==='file:'+db.replaceAll('\\','/')&&
      /^[a-f0-9]{32}$/.test(cfg.ownerId)&&/^[a-f0-9]{64}$/.test(cfg.secret)&&
      typeof cfg.totpKey==='string'&&Buffer.from(cfg.totpKey,'base64').length===32&&
      Buffer.from(cfg.totpKey,'base64').toString('base64')===cfg.totpKey,'Invalid proof owner configuration');
    for(const p of [cfg.sourceDir,owner,cfg.controlDir]) await canonical(p,true);
    await canonical(marker,false);
    const data=JSON.parse(await readFile(marker,'utf8'));
    assert.ok(data.ownerId===cfg.ownerId&&data.database==='isolated.db'&&data.control==='barriers','Owner marker mismatch');
    if(databaseExists) await canonical(db,false);
    else assert.ok(!(await readdir(owner)).some(name=>name.toLowerCase()==='isolated.db'),'Proof DB already exists');
  }
}

/**
 * Keep independent private runtime byte buffers until all streams close.
 * Late registered values are checked across chunks of the same child/stream.
 * Overflow is terminal for the proof, not a silent ring buffer truncation.
 */
export function createRuntimeCapture({limit=maxCapture}={}) {
  assert.ok(Number.isSafeInteger(limit)&&limit>0&&limit<=maxCapture,'Invalid capture limit');
  const children=new Map(),needles=new Set();
  let summary,overflow=false;
  const open=()=>assert.ok(!summary,'Capture already finished');
  return {
    register(value) {
      open();
      assert.ok(typeof value==='string'&&value.length>0,'Invalid capture value');
      needles.add(value);
    },
    observe(child,stream,chunk) {
      open();
      assert.ok(typeof child==='string'&&child.length>0&&['stdout','stderr'].includes(stream)&&Buffer.isBuffer(chunk),'Invalid capture stream');
      if(!children.has(child)) children.set(child,new Map());
      const streams=children.get(child);
      if(!streams.has(stream)) streams.set(stream,{chunks:[],size:0});
      const entry=streams.get(stream);
      if(entry.size+chunk.length>limit) {overflow=true;throw Error('Runtime capture overflow');}
      entry.chunks.push(Buffer.from(chunk)); entry.size+=chunk.length;
    },
    finish() {
      if(summary) return summary;
      let pass=!overflow;
      try {
        for(const streams of children.values()) for(const {chunks} of streams.values()) {
          const data=Buffer.concat(chunks);
          try {for(const needle of needles) if(data.includes(Buffer.from(needle))) pass=false;}
          finally {data.fill(0);for(const chunk of chunks) chunk.fill(0);}
        }
      } finally {children.clear();needles.clear();}
      summary=Object.freeze({pass,retainedBytes:0});
      return summary;
    },
  };
}

/** Roll back only the handles registered by this batch, not any existing peer. */
async function startBatch(launchers,start,stop) {
  const made=[];
  try {
    for(const launch of launchers) made.push(await start(launch));
    return made;
  } catch {
    const outcomes=await Promise.allSettled(made.reverse().map(stop));
    if(outcomes.some(x=>x.status==='rejected')) throw Error('Owned startup cleanup failed');
    throw Error('Owned startup batch failed');
  }
}

/**
 * Private reference-identity registry. Numeric PID/port is evidence only and
 * can never authorize a stop operation. The raw launch handle stays private.
 */
export function createOwnedChildren() {
  const active=new Map(); let failed=false;
  const get=h=>{assert.ok(active.has(h),'Unknown or stopped owned child');return active.get(h);};
  function register(raw) {
    assert.ok(Number.isSafeInteger(raw.pid)&&raw.pid>0&&Number.isInteger(raw.port)&&raw.port>0&&raw.port<=65535&&
      typeof raw.startId==='string'&&raw.startId.length>0&&typeof raw.closed?.then==='function'&&typeof raw.stop==='function','Invalid child evidence');
    assert.ok([...active.keys()].every(h=>h.pid!==raw.pid&&h.port!==raw.port&&h.startId!==raw.startId),'Duplicate active child');
    const h=Object.freeze({pid:raw.pid,port:raw.port,startId:raw.startId,variant:raw.variant,closed:raw.closed});
    const entry={raw,closed:false,stopping:false};
    active.set(h,entry);
    raw.closed.then(()=>{entry.closed=true;},()=>{failed=true;});
    return h;
  }
  async function stop(h) {
    const entry=get(h);
    assert.ok(!entry.stopping,'Child stop already pending');
    entry.stopping=true;
    let result,success=false;
    try {
      result=await entry.raw.stop();
      await h.closed;
      assert.ok(result.exited===true,'Owned child did not close');
      success=true;
    } catch {
      failed=true;
    } finally {
      if(entry.closed) active.delete(h);
      else entry.stopping=false;
    }
    assert.ok(success,'Owned child stop failed');
    return result;
  }
  return {
    register,stop,
    async status(h){return get(h).raw.status();},
    async startAll(launchers){return startBatch(launchers,async launch=>register(await launch()),stop);},
    handles:()=>[...active.keys()],
    get size(){return active.size;},
    get failed(){return failed;},
  };
}

/** Open only the already-validated, private DB. Install witness exactly once. */
async function installWitness(cfg) {
  const statements=await readFile(join(cfg.sourceDir,'apps/web/tests/fixtures/mfa-race-witness.sql'),'utf8');
  // Defer native SQLite loading until owned DB access; bypass Vite 5 builtin resolution.
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db=new DatabaseSync(join(cfg.ownerRoot,'isolated.db'));
  const names=()=>db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB '_MfaRaceWitness*' ORDER BY name").all().map(x=>x.name);
  try {
    checkWitnessSchema('normal',names());
    if(cfg.variant==='instrumented') db.exec('BEGIN IMMEDIATE;\n'+statements+'\nCOMMIT;');
    checkWitnessSchema(cfg.variant,names());
  } finally {db.close();}
}

/**
 * Own two independently prepared builds and an explicit set of active children.
 * The injected harness is the exact staged V04 harness in real proofs; unit
 * tests substitute a synthetic launcher. No raw child output is returned.
 */
export async function createFoundation({criteria,normal,instrumented,harness}) {
  const pair={criteria,normal:Object.freeze({...normal}),instrumented:Object.freeze({...instrumented})};
  await validateBuildPair(pair,false);
  const children=createOwnedChildren(),capture=createRuntimeCapture(),history=[];
  const configs={normal:pair.normal,instrumented:pair.instrumented};
  const guards=[]; let state='new',summary;
  const known=[normal.secret,normal.totpKey,instrumented.secret,instrumented.totpKey];
  for(const value of known) capture.register(value);
  async function prepare() {
    assert.ok(state==='new','Foundation cannot prepare twice');
    state='preparing';
    const builds={};
    for(const variant of variants) {
      const guard=createLogGuard(known.map((value,i)=>({id:'known-'+i,value})));guards.push(guard);
      builds[variant]=await harness.prepareBuild({...configs[variant],observe:(stream,chunk)=>guard.observe(stream,chunk)});
      assert.ok(guard.result().pass,'Known synthetic value in build output');
    }
    await validateBuildPair(pair,true);
    for(const variant of variants) await installWitness(configs[variant]);
    state='ready';
    return builds;
  }
  async function start(variant,profile) {
    assert.ok(state==='ready','Foundation not ready');
    const cfg=configs[variant];
    assert.ok(variants.includes(variant),'Unknown foundation variant');
    selectProfile(variant,profile,cfg);
    await validateBuildPair(pair,true);
    const key=randomUUID(); let entry,ownedClose;
    const raw=await harness.startServer({...cfg,profile,
      observe:(stream,chunk)=>capture.observe(key,stream,chunk),
      onRuntime(identity) {
        entry={variant,pid:identity.pid,startId:identity.startId,ready:false,closed:false};
        history.push(entry);ownedClose=identity.closed;
        identity.closed.then(()=>{entry.closed=true;},()=>{entry.closeFailed=true;});
      },
    });
    try {
      assert.ok(entry&&entry.pid===raw.pid&&entry.startId===raw.startId&&ownedClose===raw.closed,'Missing owned runtime evidence');
      const h=children.register({...raw,variant});
      entry.port=h.port;entry.ready=true;
      return h;
    } catch {
      await raw.stop();await raw.closed;
      throw Error('Owned registration failed');
    }
  }
  async function finish() {
    if(summary) return summary;
    state='finished';
    const results=await Promise.allSettled(children.handles().map(h=>children.stop(h)));
    const scanned=capture.finish();
    const closed=history.filter(x=>x.closed).length;
    const buildsClean=guards.every(x=>x.result().pass);guards.length=0;
    summary=Object.freeze({pass:scanned.pass&&buildsClean&&!children.failed&&
      results.every(x=>x.status==='fulfilled')&&children.size===0&&closed===history.length,
      activeChildren:children.size,runtimeChildren:history.length,closedStreams:closed*2,retainedBytes:scanned.retainedBytes});
    return summary;
  }
  return {
    prepare,start,stop:children.stop,status:children.status,register:capture.register,
    startAll:specs=>startBatch(specs,([variant,profile])=>start(variant,profile),children.stop),
    lifecycle:()=>history.map(x=>({...x})),finish,
  };
}

const ignore=(o,keys)=>Object.fromEntries(Object.entries(o).filter(([k])=>!keys.includes(k)));
const digest=value=>createHash('sha256').update(value).digest('hex');
/** Return the newly added row while proving prior committed rows unchanged. */
function added(before,after,idKey) {
  equal(after.filter(r=>before.some(p=>p[idKey]===r[idKey])),before,'Existing row changed');
  const delta=after.filter(r=>!before.some(p=>p[idKey]===r[idKey]));
  assert.ok(delta.length===1,'Expected exactly one new row');
  return delta[0];
}

/**
 * Verify a sequential Recovery Code request using independent before/after
 * snapshots, exact HTTP contract, cookie hashes and optional committed witness.
 * Error messages contain no state values or credentials.
 */
export function checkRecoveryTransition({before,after,result,status,codeHash,challengeId,startAt,endAt,witness}) {
  assert.ok([200,400,403].includes(status),'Unsupported foundation response');
  checkLoginResponse(result,status,status===403?'forbidden':undefined);
  if(status===403) {
    equal(after,before,'Denial changed authentication state');
    if(witness!==null) equal(witness,[],'Denial wrote witness');
    return;
  }
  assert.ok(after.user.recoveryCodeGeneration===7n&&after.user.totpFailCount===2&&after.attempt.lockedUntil===null,'Authentication invariant mismatch');
  equal(ignore(after.attempt,['failCount','updatedAt']),ignore(before.attempt,['failCount','updatedAt']),'Attempt unrelated state changed');
  if(status===400) {
    assert.ok(after.attempt.failCount===before.attempt.failCount+1,'Failure counter mismatch');
    equal(ignore(after,['attempt']),ignore(before,['attempt']),'Failure changed committed state');
    if(witness!==null) {
      try {checkRetryWrites(witness,400,{initialCount:before.attempt.failCount});}
      catch {throw Error('Failure witness mismatch');}
      assert.ok(witness[0].entityId===before.user.id,'Wrong counter witness identity');
    }
    return;
  }
  assert.ok(after.attempt.failCount===0&&before.user.recoveryCodes.includes(codeHash)&&
    before.challenges.some(c=>c.id===challengeId&&!c.used),'Success did not consume eligible recovery/challenge');
  equal(after.user.recoveryCodes,before.user.recoveryCodes.filter(x=>x!==codeHash),'Recovery set changed incorrectly');
  assert.ok(after.user.lastLoginAt>before.user.lastLoginAt&&after.user.lastLoginAt.getTime()>=startAt&&after.user.lastLoginAt.getTime()<=endAt,'Login timestamp mismatch');
  equal(ignore(after.user,['recoveryCodes','lastLoginAt','updatedAt']),ignore(before.user,['recoveryCodes','lastLoginAt','updatedAt']),'Unrelated user state changed');
  equal(after.challenges,before.challenges.map(c=>c.id===challengeId?{...c,used:true}:c),'Challenge state mismatch');
  const session=added(before.sessions,after.sessions,'id'),device=added(before.devices,after.devices,'deviceId'),prefix=added(before.prefixes,after.prefixes,'prefix');
  const value=name=>result.cookies.find(x=>x.startsWith(name+'=')).split(';')[0].slice(name.length+1);
  const [deviceId,credential]=value('hk_device').split('.');
  assert.ok(session.userId===before.user.id&&device.userId===before.user.id&&prefix.userId===before.user.id&&
    session.revokedAt===null&&session.deviceId===deviceId&&device.deviceId===deviceId&&prefix.deviceId===deviceId&&
    prefix.prefix===device.activePrefix&&prefix.retiredAt===null,'Session/device/prefix relation mismatch');
  assert.ok(session.tokenHash===digest(value('hk_session'))&&device.credentialHash===digest(credential),'Credential hash mismatch');
  assert.ok(session.expiresAt.getTime()>=startAt+2592000000&&session.expiresAt.getTime()<=endAt+2592000000,'Session expiry mismatch');
  if(witness!==null) {
    try {checkRetryWrites(witness,200,{initialCount:before.attempt.failCount,challengeId,sessionId:session.id});}
    catch {throw Error('Success witness mismatch');}
    equal(witness.map(r=>r.operation),['challenge_claim','session_insert','counter_update'],'Committed write order mismatch');
    assert.ok(witness[2].entityId===before.user.id,'Wrong reset witness identity');
  }
}
