/** MFA-MIG-001..003: actual Prisma migration verification on disposable DBs.
 * Run from repository root with Node 24 and installed web dependencies.
 * Never accepts a database URL, never calls db push/reset, never uses a live DB.
 * Target migration and target schema must already exist; this script creates
 * no production migration. Staging, generated client and DBs are runner-owned.
 */
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPreserved, assertTarget, readMigrationState } from './mfa-migration-oracle.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'prisma');
const fixtureDir = join(root, 'tests', 'fixtures');
const prisma = join(root, 'node_modules', 'prisma', 'build', 'index.js');
const ids = ['MFA-MIG-001','MFA-MIG-002','MFA-MIG-003'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// Match the existing SQLite HTTP runner's absolute file URL convention.
const dbUrl = database => 'file:' + database.replaceAll('\\', '/');

if (process.argv.slice(2).join(' ') === '--list') {
  console.log(JSON.stringify(ids));
  process.exit(0);
}
assert.equal(process.argv.length, 2, 'No DB/path arguments allowed');
let stage = 'target migration prerequisites';
let workspace;

/** Spawn only the local Prisma CLI; no shell, inherited DB URL or process logs. */
function cli(directory, database, ...args) {
  const result = spawnSync(process.execPath, [prisma, ...args, '--schema', join(directory, 'schema.prisma')], {
    cwd: directory, env: {...process.env, DATABASE_URL: dbUrl(database),
      PRISMA_GENERATE_SKIP_AUTOINSTALL: '1'},
    stdio: 'ignore', timeout: 120000, windowsHide: true,
  });
  assert.ok(result.status === 0, 'Prisma command failed');
}

/** Read only a runner-owned DB, then close before spawning another process. */
function inspect(path, operation) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys=ON');
    return operation(db);
  } finally {
    db.close();
  }
}

/** Require every ledger entry once, successful, with exact SQL checksum. */
function checkLedger(state, manifest) {
  const rows = state.data._prisma_migrations;
  assert.equal(rows.length, manifest.length, 'Ledger length mismatch');
  for (const {name, checksum} of manifest) {
    const match = rows.filter(row => row.migration_name === name);
    assert.ok(match.length === 1 && match[0].checksum === checksum &&
      match[0].finished_at !== null && match[0].rolled_back_at === null &&
      match[0].applied_steps_count > 0n, 'Ledger entry mismatch');
  }
}

/** Copy the exact migration set into an isolated Prisma schema directory. */
async function prepare(directory, schema, names) {
  await mkdir(join(directory, 'migrations'), {recursive: true});
  await writeFile(join(directory, 'schema.prisma'), schema, {flag: 'wx'});
  await cp(join(source, 'migrations', 'migration_lock.toml'),
    join(directory, 'migrations', 'migration_lock.toml'), {errorOnExist: true, force: false});
  for (const name of names) await cp(join(source, 'migrations', name), join(directory, 'migrations', name),
    {recursive: true, errorOnExist: true, force: false});
}

/** Verify the generated target Client sees BigInt on new and migrated users. */
async function checkClient(directory, database, createFresh) {
  cli(directory, database, 'generate');
  const {PrismaClient} = await import(pathToFileURL(join(directory, 'client', 'index.js')).href);
  const client = new PrismaClient({datasources: {db: {url: dbUrl(database)}}});
  try {
    if (createFresh) {
      const user = await client.user.create({data: {id: 'fresh', userId: 'fresh', passwordHash: 'synthetic'},
        select: {recoveryCodeGeneration: true}});
      assert.equal(user.recoveryCodeGeneration, 0n, 'Client default mismatch');
    }
    const users = await client.user.findMany({select: {recoveryCodeGeneration: true}});
    assert.ok(users.length > 0 && users.every(user => user.recoveryCodeGeneration === 0n),
      'Client generation type/default mismatch');
  } finally {
    await client.$disconnect();
  }
}

try {
  const history = JSON.parse(await readFile(join(fixtureDir, 'mfa-migration-history.json'), 'utf8'));
  const entries = await readdir(join(source, 'migrations'), {withFileTypes: true});
  const actual = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.ok(actual.length === history.length + 1 &&
    history.every((entry, i) => actual[i] === entry.name), 'Expected exactly one new migration after historical ten');
  for (const entry of history) {
    assert.equal(hash(await readFile(join(source, 'migrations', entry.name, 'migration.sql'))),
      entry.checksum, 'Historical migration changed');
  }
  const name = actual.at(-1);
  const checksum = hash(await readFile(join(source, 'migrations', name, 'migration.sql')));
  const manifest = [...history, {name, checksum}];
  const originalSchema = await readFile(join(source, 'schema.prisma'), 'utf8');
  assert.match(originalSchema, /recoveryCodeGeneration\s+BigInt\s+@default\(0\)/);
  // Lock the datasource shape before using any copied Prisma schema.
  assert.match(originalSchema, /datasource db\s*\{\s*provider\s*=\s*"sqlite"\s*url\s*=\s*env\("DATABASE_URL"\)\s*\}/);
  assert.equal((originalSchema.match(/datasource\s+\w+\s*\{/g) ?? []).length, 1);
  assert.equal((originalSchema.match(/generator\s+\w+\s*\{/g) ?? []).length, 1);
  assert.match(originalSchema, /generator client\s*\{\s*provider\s*=\s*"prisma-client-js"\s*\}/);
  const schema = originalSchema.replace(/generator client\s*\{\s*provider\s*=\s*"prisma-client-js"\s*\}/,
    'generator client {\n  provider = "prisma-client-js"\n  output = "./client"\n}');
  await stat(prisma);
  workspace = await mkdtemp(join(root, '.mfa-migration-test-'));
  const fresh = join(workspace, 'fresh');
  const upgrade = join(workspace, 'upgrade');
  const freshDb = join(fresh, 'isolated.sqlite');
  const upgradeDb = join(upgrade, 'isolated.sqlite');

  stage = 'MFA-MIG-001';
  await prepare(fresh, schema, actual);
  cli(fresh, freshDb, 'migrate', 'deploy');
  cli(fresh, freshDb, 'migrate', 'status');
  await stat(freshDb);
  const freshState = inspect(freshDb, db => {
    assertTarget(db);
    const result = readMigrationState(db);
    checkLedger(result, manifest);
    return result;
  });
  await checkClient(fresh, freshDb, true);
  inspect(freshDb, assertTarget);
  console.log(JSON.stringify({id: ids[0], pass: true}));

  stage = 'MFA-MIG-002';
  // The historical deployment uses only historical SQL; no old Client is started.
  await prepare(upgrade, schema, history.map(entry => entry.name));
  cli(upgrade, upgradeDb, 'migrate', 'deploy');
  cli(upgrade, upgradeDb, 'migrate', 'status');
  await stat(upgradeDb);
  const fixture = await readFile(join(fixtureDir, 'mfa-migration-fixture.sql'), 'utf8');
  const before = inspect(upgradeDb, db => {
    db.exec(fixture);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    const result = readMigrationState(db);
    checkLedger(result, history);
    return result;
  });
  await cp(join(source, 'migrations', name), join(upgrade, 'migrations', name),
    {recursive: true, errorOnExist: true, force: false});
  cli(upgrade, upgradeDb, 'migrate', 'deploy');
  cli(upgrade, upgradeDb, 'migrate', 'status');
  const after = inspect(upgradeDb, db => {
    assertTarget(db);
    const result = readMigrationState(db);
    checkLedger(result, manifest);
    assertPreserved(before, result, {migration_name: name, checksum});
    return result;
  });
  await checkClient(upgrade, upgradeDb, false);
  console.log(JSON.stringify({id: ids[1], pass: true}));

  stage = 'MFA-MIG-003';
  assert.ok(isDeepStrictEqual(after.catalog, freshState.catalog) &&
    isDeepStrictEqual(after.tables, freshState.tables), 'Fresh and migrated schema differ');
  console.log(JSON.stringify({id: ids[2], pass: true}));
} catch (error) {
  // Do not emit DB row contents, credentials, process stderr, or SQL parameters.
  console.error(JSON.stringify({pass: false, stage, prerequisite: stage === 'target migration prerequisites', kind: error?.name ?? 'Error', code: error?.code ?? null}));
  process.exitCode = 1;
} finally {
  if (workspace) await rm(workspace, {recursive: true, force: true});
}
