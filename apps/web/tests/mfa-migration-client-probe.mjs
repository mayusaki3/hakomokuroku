/** Isolated generated Prisma Client check. The caller owns all paths and DBs. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// Loading the native query engine in a disposable child process ensures the
// OS has released the engine DLL before regeneration or workspace cleanup.
const probe = String.raw`
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const {createFresh, expectedEntries} = JSON.parse(readFileSync(0,'utf8'));
const expected = new Map(expectedEntries.map(([id,value])=>[id,BigInt(value)]));
const {PrismaClient} = await import(pathToFileURL(resolve('client','index.js')).href);
const client = new PrismaClient({datasources:{db:{url:process.env.DATABASE_URL}}});
try {
  if (createFresh) {
    const user = await client.user.create({
      data:{id:'fresh',userId:'fresh',passwordHash:'synthetic'},
      select:{recoveryCodeGeneration:true}
    });
    assert.equal(user.recoveryCodeGeneration,0n,'Client default mismatch');
  }
  const users = await client.user.findMany({select:{id:true,recoveryCodeGeneration:true}});
  assert.ok(users.length > 0 && users.every(user =>
    user.recoveryCodeGeneration === (expected.get(user.id) ?? 0n)),
    'Client generation type/default mismatch');
  assert.ok([...expected.keys()].every(id=>users.some(user=>user.id===id)),
    'Expected fixture user missing');
} finally {
  await client.$disconnect();
}
`;

/**
 * Check BigInt values through a generated client in a short-lived process.
 * @param {string} directory Runner-owned schema/client directory.
 * @param {string} database Runner-owned SQLite DB.
 * @param {boolean} createFresh Whether to insert the synthetic fresh user.
 * @param {Map<string,bigint>} expected Explicit nonzero expected generations.
 * No child stdout/stderr, row data or credentials enter the parent log.
 */
export function runMigrationClientProbe(directory,database,createFresh,expected=new Map()) {
  const result=spawnSync(process.execPath,['--input-type=module','-e',probe],{
    cwd:directory,
    env:{...process.env,DATABASE_URL:'file:'+database.replaceAll('\\','/')},
    input:JSON.stringify({createFresh,expectedEntries:[...expected].map(([id,value])=>[id,String(value)])}),
    stdio:['pipe','ignore','ignore'],timeout:120000,windowsHide:true
  });
  assert.ok(result.status===0,'Client probe failed');
}
