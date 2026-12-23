/** Test-only evidence oracle for DB 19.8.1 and common GC 7.1.
 * Booleans represent independently established evidence at cutover boundaries,
 * not runtime flags or authorization. No service or DB is operated here.
 */
const migration = ['testsPassed','rehearsalPassed','auditResolved','approved','oldProcessStopped','newProcessStopped',
  'intakeStopped','workersStopped','gcStopped','managementStopped','storageStopped',
  'inFlightDrained','sourceVerified','backupVerified'];
const publication = ['migrationSucceeded','statusVerified','schemaVerified','integrityVerified',
  'retainedDataVerified','targetClientVerified','targetOnly'];
const gc = ['published','finalGuardVerified','gcCommonVerified','gcRaceVerified'];

/**
 * Calculate expected test permissions from recorded evidence at each stage.
 * Missing, false or non-boolean evidence is insufficient. Historical stop
 * evidence must be revalidated at the corresponding transition in real tests.
 * @param {object} evidence Synthetic verification evidence.
 * @returns {{migrate:boolean,publish:boolean,enableGc:boolean}} Expected permissions.
 */
export function cutoverPermissions(evidence) {
  const verified = keys => keys.every(key => evidence[key] === true);
  const migrate = verified(migration);
  const publish = migrate && verified(publication);
  const enableGc = publish && verified(gc);
  return {migrate, publish, enableGc};
}
