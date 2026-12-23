/** Test-only SQLite schema and data oracle for MFA-MIG-001..003.
 * Inputs are connections to runner-owned synthetic DBs, never deployment DBs.
 */
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

const retired = new Set(['MfaAuthEvent', 'MfaRecoveryRedemption']);
const generation = 'recoveryCodeGeneration';
const ledger = '_prisma_migrations';
const quote = name => '"' + name.replaceAll('"', '""') + '"';

/** Preserve int64 exactly; metadata integers also use BigInt. */
function read(db, sql) {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  return statement.all().map(row => ({...row}));
}

/** Compare values without rendering possibly sensitive data in assertion output. */
function equal(actual, expected, label) {
  assert.ok(isDeepStrictEqual(actual, expected), label);
}

/** Canonical storage representation includes SQLite integer/real/text/null/blob distinction. */
function typed(value) {
  if (value instanceof Uint8Array) return ['blob', Buffer.from(value).toString('hex')];
  return [typeof value, String(value)];
}

/** Compare row multisets (including duplicate rows) independent of row order. */
function canonical(rows) {
  return rows.map(row => JSON.stringify(Object.entries(row)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, typed(value)]))).sort();
}

/**
 * Capture all application data and semantic catalog metadata, not physical page numbers.
 * @param {import('node:sqlite').DatabaseSync} db Open isolated DB connection.
 * @returns {object} Catalog, columns, indices, foreign keys, and full row multisets.
 */
export function readMigrationState(db) {
  const catalog = read(db, 'SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name');
  const tables = {};
  const data = {};
  for (const {name} of catalog.filter(item => item.type === 'table')) {
    const columns = read(db, 'PRAGMA table_xinfo(' + quote(name) + ')');
    const indexes = read(db, 'PRAGMA index_list(' + quote(name) + ')')
      .map(({seq, ...index}) => ({...index, columns: read(db,
        'PRAGMA index_xinfo(' + quote(index.name) + ')')}))
      .sort((a, b) => a.name.localeCompare(b.name));
    tables[name] = {columns, indexes, foreignKeys: read(db, 'PRAGMA foreign_key_list(' + quote(name) + ')')};
    data[name] = read(db, 'SELECT * FROM ' + quote(name));
  }
  return {catalog, tables, data};
}

/**
 * Validate the target physical schema and initial zero-valued generation.
 * @param {import('node:sqlite').DatabaseSync} db Fresh or just-migrated isolated DB.
 */
export function assertTarget(db) {
  const state = readMigrationState(db);
  assert.ok(!state.catalog.some(item => retired.has(item.name) || retired.has(item.tbl_name) ||
    item.name.startsWith('_MfaRaceWitness') || item.tbl_name.startsWith('_MfaRaceWitness')),
    'Legacy or observer artifact remains');
  const column = state.tables.User.columns.find(col => col.name === generation);
  assert.ok(column && column.type.toUpperCase() === 'BIGINT' && column.notnull === 1n &&
    column.dflt_value === '0' && column.pk === 0n && column.hidden === 0n, 'Generation column contract mismatch');
  assert.ok(state.data.User.every(user => user[generation] === 0n), 'Initial generation is not integer zero');
  equal(read(db, 'PRAGMA integrity_check'), [{integrity_check: 'ok'}], 'SQLite integrity check failed');
  equal(read(db, 'PRAGMA foreign_key_check'), [], 'SQLite foreign key check failed');
}

/** Preserve original User SQL except the explicitly added column.
 * Strict catalog comparison intentionally rejects unexpected DDL, including
 * equivalent but unreviewed rewrites. No migration SQL is executed here.
 */
function withoutGenerationSql(sql) {
  return sql.replace(/,\s*"recoveryCodeGeneration"\s+BIGINT\s+NOT NULL\s+DEFAULT\s+0(?=\s*[,\)])/i, '');
}

/**
 * Check all allowed differences in a just-migrated populated DB.
 * Caller separately calls assertTarget for integrity and generation checks.
 * @param {object} before Historical snapshot.
 * @param {object} after Migrated snapshot.
 * @param {object} target Expected migration_name and checksum.
 */
export function assertPreserved(before, after, target) {
  const expectedCatalog = before.catalog.filter(item => !retired.has(item.tbl_name));
  const actualCatalog = after.catalog.map(item => item.name === 'User'
    ? {...item, sql: withoutGenerationSql(item.sql)} : item);
  equal(actualCatalog, expectedCatalog, 'Unexpected SQLite catalog difference');
  equal(Object.keys(after.tables).sort(), Object.keys(before.tables).filter(name => !retired.has(name)).sort(),
    'Unexpected table set');
  for (const name of Object.keys(after.tables)) {
    const previous = before.tables[name];
    const current = after.tables[name];
    const oldColumns = current.columns.filter(col => !(name === 'User' && col.name === generation))
      .map((col, cid) => ({...col, cid: BigInt(cid)}));
    equal(oldColumns, previous.columns, 'Column mismatch: ' + name);
    // SQLite cid shifts if an approved column is inserted within the User table.
    // Compare indexed column name and all other properties, not its physical cid.
    const indexShape = indexes => indexes.map(index => ({...index, columns:
      index.columns.map(({cid, ...col}) => ({...col, cid: cid < 0n ? cid : 0n}))}));
    equal(indexShape(current.indexes), indexShape(previous.indexes), 'Index mismatch: ' + name);
    equal(current.foreignKeys, previous.foreignKeys, 'Foreign key mismatch: ' + name);
    if (name === ledger) continue;
    const expected = before.data[name].filter(row => !(name === 'sqlite_sequence' && retired.has(row.name)));
    const actual = after.data[name].map(row => {
      if (name !== 'User') return row;
      const {[generation]: value, ...existing} = row;
      assert.ok(value === 0n, 'Existing generation must be zero');
      return existing;
    });
    equal(canonical(actual), canonical(expected), 'Data mismatch: ' + name);
  }
  const added = after.data[ledger].filter(row => row.migration_name === target.migration_name);
  assert.ok(added.length === 1, 'Expected one new ledger row');
  const row = added[0];
  assert.ok(row.checksum === target.checksum && row.finished_at !== null &&
    row.rolled_back_at === null && row.applied_steps_count > 0n, 'New migration ledger not successful');
  equal(canonical(after.data[ledger].filter(item => item.migration_name !== target.migration_name)),
    canonical(before.data[ledger]), 'Historical ledger changed');
}

/**
 * Require complete schema, ledger and typed-row equality across rerun/restore.
 * Unlike assertPreserved this permits no migration delta or generation reset.
 * @param {object} before Snapshot of a runner-owned synthetic DB.
 * @param {object} after Independently read snapshot.
 */
export function assertIdentical(before, after) {
  equal(after.catalog, before.catalog, 'Catalog changed');
  equal(after.tables, before.tables, 'Table metadata changed');
  equal(Object.keys(after.data).sort(), Object.keys(before.data).sort(), 'Data table set changed');
  for (const name of Object.keys(before.data))
    equal(canonical(after.data[name]), canonical(before.data[name]), 'Rows changed: ' + name);
}
