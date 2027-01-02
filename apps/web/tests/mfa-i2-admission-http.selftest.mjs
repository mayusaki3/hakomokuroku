/** B admission boundary: real isolated Next/SQLite; no service data. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, writeFile, link } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyBuildSeparation } from './mfa-i2-build-isolation.mjs';
import { timeout,sha,equal,fixture,withChildren,stop,handles,stopped,snapshot,trace,seed,observation,compare,unchanged,participant,send,recovery,marker,exists,ready,release,check,idle,checkpoint,two,totp,dbFingerprint,witnessSchema,migration,files, finishProof } from './mfa-i2-admission-http-support.mjs';

const prefix='MFA-RACE-027-I2-S08-B-';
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
  const positive=f.mod.createRuntimeCapture({limit:8*1024*1024});
  positive.observe('child','stdout',Buffer.from('split-'));positive.observe('child','stdout',Buffer.from('value'));
  positive.register('split-value');assert.ok(!positive.finish().pass,'Late detection failed');
  await finishProof(f);
});
