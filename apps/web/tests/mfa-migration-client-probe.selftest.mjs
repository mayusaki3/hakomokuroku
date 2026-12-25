import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { runMigrationClientProbe } from './mfa-migration-client-probe.mjs';

// A synthetic client exercises the process boundary, not the actual Prisma engine.
async function fixture(t, rows) {
  const root = await mkdtemp(join(import.meta.dirname, '.client-probe-selftest-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  await mkdir(join(root,'client'));
  const database = join(root,'isolated.sqlite');
  await writeFile(database, JSON.stringify(rows));
  await writeFile(join(root,'client','index.js'), `
    const fs = require('node:fs');
    exports.PrismaClient = class {
      constructor(options) {
        if (options.datasources.db.url !== process.env.DATABASE_URL) throw Error('wrong datasource');
        this.path = process.env.DATABASE_URL.slice(5);
        fs.writeFileSync('child-pid', String(process.pid));
        this.user = {
          create: async ({data}) => {
            const rows = JSON.parse(fs.readFileSync(this.path,'utf8'));
            rows.push({id:data.id,generation:'0'});
            fs.writeFileSync(this.path,JSON.stringify(rows));
            return {recoveryCodeGeneration:0n};
          },
          findMany: async () => JSON.parse(fs.readFileSync(this.path,'utf8')).map(r =>
            ({id:r.id,recoveryCodeGeneration:BigInt(r.generation)}))
        };
      }
      async $disconnect() { fs.writeFileSync('disconnected','yes'); }
    };
  `);
  return {root,database};
}

test('MFA-MIG-004-P01: client probe executes and exits in a separate process', async t => {
  const {root,database}=await fixture(t,[]);
  runMigrationClientProbe(root,database,true);
  assert.notEqual(Number(await readFile(join(root,'child-pid'),'utf8')),process.pid);
  assert.equal(await readFile(join(root,'disconnected'),'utf8'),'yes');
  assert.deepEqual(JSON.parse(await readFile(database,'utf8')),[{id:'fresh',generation:'0'}]);
});

test('MFA-MIG-004-P02: repeated client probes observe new committed generation', async t => {
  const {root,database}=await fixture(t,[{id:'mfa-r',generation:'0'}]);
  runMigrationClientProbe(root,database,false);
  await writeFile(database,JSON.stringify([{id:'mfa-r',generation:'7'}]));
  runMigrationClientProbe(root,database,false,new Map([['mfa-r',7n]]));
});

test('MFA-MIG-004-P03: wrong generation or missing user fails the parent probe', async t => {
  const {root,database}=await fixture(t,[{id:'mfa-r',generation:'7'}]);
  assert.throws(()=>runMigrationClientProbe(root,database,false),/Client probe failed/);
  await writeFile(database,JSON.stringify([{id:'other',generation:'0'}]));
  assert.throws(()=>runMigrationClientProbe(root,database,false,new Map([['missing',7n]])),/Client probe failed/);
});
