# MFA recovery-code concurrency: test specification

Status: design / tests first. Target: two independent Next.js production processes sharing one SQLite database. For GC-R01, the replacement verification design at the end of this document supersedes the historical durable-event design.

## Existing verified baseline
- Same recovery code submitted concurrently with distinct, valid login challenges: exactly one 200 success; other request is rejected (400 auth_failed or 404 not_found).
- Exactly one active session and used challenge, zero remaining recovery codes.
- 100/100 repetitions passed under this baseline.
- Defect: a 400 auth_failed losing request can increment MfaLoginAttempt.failCount to 1 after the successful request reset it.

## Required behavior and cases

| ID | Scenario | Expected |
| --- | --- | --- |
| MFA-RACE-001 | Two requests begin concurrently with same valid recovery code, distinct challenges | One success, one rejection, one session, one used challenge, code consumed once |
| MFA-RACE-002 | Concurrent losing request observes code already consumed during its processing | No additional MFA failure count or lock caused solely by that race |
| MFA-RACE-003 | Previously consumed recovery code submitted in a new request after redemption | Authentication rejected and counted as invalid attempt |
| MFA-RACE-004 | Five invalid recovery-code submissions | 15-minute MFA lock remains enforced |
| MFA-RACE-005 | A different invalid code submitted concurrently with a valid code | Invalid code must not be classified as a benign race |
| MFA-RACE-006 | Valid recovery code submitted again after process restart | Reuse rejected and counted; no new session |
| MFA-RACE-007 | Concurrent valid code requests with different challenges across two processes | Both process orderings preserve consistency; no 500 or double redemption |
| MFA-RACE-008 | Both HTTP requests are dispatched concurrently but one server starts handling only after the other's commit | Must be treated as a replay, not automatically exempted merely because client-side dispatch was concurrent |
| MFA-RACE-009 | Both requests are recorded by the server before either is allowed to verify or consume the code | Losing request does not increment failures; use an explicit cross-process synchronization barrier in the test harness |
| MFA-RACE-010 | Invalid code request enters the barrier alongside a valid code request | Invalid code increments failure count even though a successful redemption overlaps |

## Design constraints
- A missing hash from the user's remaining recoveryCodes list is **not sufficient** to identify a race.
- The test harness must distinguish a request **observed by the server** before redemption from a later replay; use persisted redemption evidence with a timestamp or equivalent atomic, unambiguous evidence. Client-side concurrent `Promise.all` is insufficient.
- Persisting a consumed hash alone is insufficient: the system must also have a trustworthy, server-side request-start ordering relative to the commit. Design this without letting an attacker supply timestamps or forge an in-flight request.
- If there is no reliable ordering evidence, fail closed and count the invalid authentication attempt rather than suppressing lockout protection.
- The race test must coordinate the two independent server processes with a test-only barrier at a defined pre-validation point. Do not enable this barrier in production configuration.
- Do not exempt all missing recovery codes from rate limiting.
- Keep error responses from disclosing whether a supplied recovery code was ever valid; 400/404 response compatibility requires review.
- Production implementation must be preceded by automated regression tests for MFA-RACE-001 through MFA-RACE-006.
- Check failCount and lockedUntil in addition to HTTP statuses and session/challenge/code state.
- Production build, unit tests, and repeated two-process HTTP tests must pass before declaring fixed.

## Current implementation risk
In `/api/auth/login/totp`, the initial user recoveryCodes read can occur after the other server has committed its redemption. The invalid branch then calls `recordMfaLoginFailure`; depending on request timing this can happen after the successful transaction reset failCount. A post-hoc check of only `lastLoginAt` or challenge creation time is not enough to prove the submitted code was the consumed code.

## Event-ordering design decision (2026-10-18)

The 20-iteration runs of `invalid-first`, `valid-first`, `invalid-barrier` and `barrier` all passed. In `invalid-barrier`, the final failure counter varied between 0 and 1. That is compatible with different serialization orders; it does **not** establish that every failed attempt was counted.

### Required durable evidence

A future schema change must provide two separate concepts:

1. **Attempt admission**: an immutable, server-generated attempt ID associated with a user, login challenge, and the SHA-256 hash of the submitted recovery code. The database must assign a trustworthy ordering point *before* validation and before any successful consumption. A wall-clock timestamp alone is insufficient across server processes.
2. **Redemption event**: an immutable record of the recovery-code hash, consuming attempt ID, and the database ordering point at which the code was consumed. Its creation, recovery-code removal, challenge claim, session creation and successful-login counter reset must be atomic.

A loser may be classified as a benign duplicate **only if** the submitted hash equals the recorded consumed hash **and** its persisted admission ordering point precedes the consuming transaction's ordering point. Otherwise it is a failed authentication attempt. No request-supplied timestamp, client token or client-controlled attempt ID can establish this ordering.

The ordering primitive must be validated against SQLite's actual transaction/locking behavior, including transaction retries and process termination. A database sequence allocated in a transaction that later rolls back cannot be treated as a committed admission event. Avoid a read-then-write transaction that fails with SQLITE_BUSY under competing writers.

### Failure counter semantics

- A committed invalid attempt increases the counter; a subsequent committed successful login resets it.
- A committed successful login followed by an invalid attempt leaves the counter incremented.
- When both overlap, final counter 0 or 1 may be valid **only when durable event ordering proves which commit happened last**.
- A benign duplicate rejection does not create a failure event or increment the counter.
- A post-redemption replay must create a failure event and increment the counter even when it uses a different still-valid challenge.
- Preserve five failures / 15-minute lockout, and ensure that a success cannot bypass a lock committed before its own decision point.

### Additional regression tests before production implementation

| ID | Scenario | Expected |
| --- | --- | --- |
| MFA-RACE-011 | Invalid attempt commits before valid login | Failure event retained, current failCount 0 after successful reset |
| MFA-RACE-012 | Valid login commits before invalid attempt | Failure event retained, current failCount 1 |
| MFA-RACE-013 | Valid and invalid requests overlap | Exactly one failure event; final counter matches persisted event order |
| MFA-RACE-014 | Same valid code admitted twice before redemption | One success, one benign duplicate, no failure event for duplicate |
| MFA-RACE-015 | Same code admitted only after redemption | Rejected as replay, exactly one failure event |
| MFA-RACE-016 | Competing requests under SQLite lock contention and process restart | No duplicate session, no lost event, no unhandled 500 |
| MFA-RACE-017 | Unrelated invalid code overlaps consumed valid code | Failure recorded, never exempted based only on timing |
| MFA-RACE-018 | Five invalid attempts interleaved with a successful login | Lockout and reset follow committed event order |

### Implementation gates

1. Add schema and migration for durable admission/redemption/failure events with bounded retention and no plaintext recovery codes.
2. Add tests that query persisted event rows and verify ordering, not only `failCount`.
3. Implement transaction-safe admission and consumption; then make the route consult persisted evidence before suppressing failure increments.
4. Re-run `race`, `barrier`, `replay`, `invalid-first`, `valid-first`, `invalid-barrier` plus MFA-RACE-011 through MFA-RACE-018 against two real server processes.
5. Do not remove the existing failure-count assertions or weaken replay detection to make concurrency tests pass.

**Security note:** Do not store recovery codes in plaintext or emit submitted hashes in logs. Plan retention and cleanup for admission records; preserve enough redemption evidence for replay classification without retaining unbounded per-request history.


## GC-R01 replacement verification design (2026-12-18)

**Status:** target test design only; tests have not been implemented or run. This section supersedes the durable event requirements, ordering assumptions and implementation gates above for the new architecture. The earlier sections remain historical evidence for the old architecture; their test IDs are retained. The current login/totp API specification (especially 7.6) and DB schema 19.8 are authoritative.

### Evidence and harness

- Admission is the coherent server-side read snapshot, not HTTP dispatch, challenge creation, wall-clock time, receipt-file time or a separately persisted attempt ID. A request's validity and Recovery Code generation at admission remain immutable during final-decision retries. A code that was invalid at admission cannot become valid through subsequent issuance. Final guards and response codes follow the current API specification.
- Adapt the existing two-server HTTP runner and admission barrier. Pause **after** the admission snapshot's read transaction has ended and **before** the final write transaction. Give each test request an independent correlation ID, including requests sharing a challenge. Wait for readiness, then release either request independently or both together. For a later admission, wait for the first HTTP result and verify its commit from an independent connection before admitting the second request. Never open a barrier while holding a write or read transaction. Arrival files alone do not establish relative commit order.
- For forced ordering, read counter, lock, challenge, session and recovery-set state from a fresh independent DB transaction after each completed request. Assert intermediate as well as final state.
- For genuinely overlapping requests, observe committed writes using a witness table and SQLite triggers installed **only by the test runner on a fresh disposable SQLite database**. Use the sequence of committed counter insert/update/delete transitions, challenge claims and session inserts to reconstruct the order of failures and successful logins; a reset even when the counter is already zero must be distinguishable from no failure. Correlate using synthetic fixture identifiers and operation type; never record a recovery code, hash, TOTP secret, session token or real user data. Read the recovery-set membership/count, generation and lastLoginAt separately without printing sensitive values. Witness rows must participate in the same transaction as the writes being observed so aborted writes leave no committed evidence. Verify this property, rollback, sequence ordering across processes and the observer's coverage before relying on it. SQLite serializes writes (https://sqlite.org/isolation.html); transaction behavior reference: https://sqlite.org/lang_transaction.html.
- Do not add witness tables, triggers or durable admission/redemption/failure histories to the production schema or migrations. The runner must create and own the database and remove it and coordination files after completion; never accept a production database as a test target. The barrier is isolated to explicit test mode with secret-gated loopback requests, bounded waits, and independent request IDs; normal deployments must not activate it. Do not use client-provided identifiers or any test observation in authentication decisions.
- Execute both instrumented cases and uninstrumented repeated contention runs; instrumentation can change timing. Uncontrolled stress results alone cannot establish admission order. Controlled admission cases establish the classification rules; the observer establishes whether writes committed and in which order. Validate response status/body, not just counter state. Any unexpected 500, missing evidence, timeout, extra session, unaccounted failure or incorrect lock/reset is a failure, except deliberately injected or specified errors.

### Retained regression coverage

| ID | Replacement verification |
| --- | --- |
| MFA-RACE-001, 007 | Two independent servers, separate challenges, both admitted with the same valid code; release both, reverse server roles; exactly one 200, other 404, one session and one used challenge, one consumption, no extra failure or generation change. |
| MFA-RACE-002, 009, 014 | Both snapshots complete before consumption. Release one, verify its commit, then release loser. Valid-at-admission loser 404, no counter/lock change, no session. |
| MFA-RACE-003, 006, 008, 015 | Admit second request only after verified redemption (also after server restart and with overlapping HTTP dispatch but delayed admission). Invalid-at-admission replay 400 unless the current final guard supersedes it; one failure and no session. |
| MFA-RACE-004 | Five invalid attempts, fifth 429, committed 15-minute lock. Further attempts during lock do not increment or extend it. |
| MFA-RACE-005, 010, 017 | Admit unrelated invalid code and valid code before either final write; force both orders and release together. The unrelated invalid request contributes exactly one committed failure when final guards permit; no timing-based exemption. |
| MFA-RACE-011 | Initial count 0; invalid commits first, observe 1; valid then commits, observe 0. Witness confirms one committed failure and one reset/login. |
| MFA-RACE-012 | Valid commits first, observe 0; invalid then commits, observe 1. Witness confirms one committed login and one failure. |
| MFA-RACE-013 | Release the admitted valid and unrelated invalid requests together. Witness proves exactly one failure, one success and final counter consistent with committed order; 0 or 1 alone does not pass. |
| MFA-RACE-016 | SQLite contention and process restart with isolated DB; no duplicate session, no lost eligible failure, no unexpected 500. Verify aborted writes leave no witness rows; independently verify replay after restart. |
| MFA-RACE-018 | Five eligible invalid attempts and success in controlled schedules (lock first, success resets earlier count, success first). Verify exact per-step count, lock start/end, 429 without extension, and no success bypassing an already committed lock. |

### Additional cases for the replacement architecture

| ID | Scenario / expected |
| --- | --- |
| MFA-RACE-019 | Valid-at-admission code followed by complete set reissue with identical code/hash in synthetic fixture: generation differs; old request 404, no failure/session/consumption of newly issued code. |
| MFA-RACE-020 | Invalid-at-admission code appears in a later set before final decision: cannot succeed; count one failure if final guards permit. |
| MFA-RACE-021 | Two valid requests sharing one challenge; one success, other 404 non-counting. Also invalid-at-admission request sharing challenge with successful request increments when final guards permit. |
| MFA-RACE-022 | Final guard matrix: challenge missing/expired, User absent/inactive, MFA disabled/secret missing or changed, legacy lock, dedicated lock. Assert specified status, no unintended writes/reset and precedence as in API 7.6. |
| MFA-RACE-023 | Initial issuance, reissue, full invalidation and disable advance generation once (including disable with empty set); single consumption including last code leaves generation unchanged. |
| MFA-RACE-024 | At signed int64 maximum, generation-changing operations reject with specified 500 and atomic rollback; no successful issuance response. Single consumption remains possible. |
| MFA-RACE-025 | Force final transaction retry/rollback; retain original admission evidence and do not double-count, double-consume or leave partial session/challenge/lastLoginAt/reset writes. |
| MFA-RACE-026 | Expired challenge/GC boundary: used challenge remains through expiry; expiry or removal before final decision produces specified 404 with no failure/session. |
| MFA-RACE-027 | Observer self-test: committed insert/update/delete and reset to zero detectable, rolled-back writes invisible, independent processes produce consistent committed order; no observer artifacts on uninstrumented schema. |
| MFA-RACE-028 | Existing response contract and security regression: exact status/error codes and guard precedence, no new disclosure of generations, codes, hashes, secrets or admission evidence; review 400/404 distinction against approved contract without changing it in test design. |

### Implementation and migration gates

1. Expand each retained/new ID into fixtures, steps and exact assertions. Map all event-dependent tests, probes and runners (including the old schema test and probe-mfa-sqlite-event-order) to replacements; no silent deletion or skip. Keep existing event-based tests as historical baseline until replacement coverage is established.
2. Create and self-test the independent observer and admission harness; write regression tests before changing production code. Test the proposed generation schema and migration separately; do not alter historical migration files.
3. Specify migration preconditions, preservation of existing users/codes/challenges/sessions/attempt counters/locks, generation initialization, deployment coordination and rollback/recovery before approving the destructive migration. The live old/new implementation mix must not be allowed to make inconsistent decisions. Do not delete old event tables or enable LoginChallenge GC solely because the design exists.
4. Implement only after test specifications and test code are ready. Run unit tests (100% required coverage for the targeted units), migration tests, production build, two-process instrumented and uninstrumented HTTP tests, contention/restart regressions and GC boundary validation. Report actual results; previous baseline passes are not evidence for the replacement.


### Legacy dependency mapping (GC-R01, 2026-12-19)

Static inventory at commit `64eabc8840ad8f57a20b6bb95c59a23c7ca71b79`: 232 source/test/script/config files under apps/web/src, apps/web/tests, apps/web/scripts, tests/schema-validation and .github, selected by TS/TSX/JS/MJS/PS1/PY/SQL/YML/JSON extension; all fetched with matching blob SHA and byte size. Case-insensitive old model/relation-name search found one production source and seven direct test/runner references. The old schema and migration were separately inspected. This is a static inventory, not execution evidence or a guarantee about external consumers.

| Existing path (relative to apps/web) | Replacement / retention |
| --- | --- |
| src/app/api/auth/login/totp/route.ts | Replace event reads/writes with immutable admission snapshot and atomic final decision; all MFA-RACE cases apply. |
| tests/api.auth.login.totp.spec.ts | Replace event/redemption mock state with coherent snapshot, generation and final transaction mocks. Preserve existing numbered API assertions; extend for MFA-RACE-019–025. |
| tests/api.auth.login.totp.sqlite.spec.ts | Replace event row queries with controlled admission and isolated DB observer; retain actual DB assertions for replay, failure, locks and concurrency (001–018, 021–027). |
| tests/api.device-login.spec.ts | Remove event-specific mocks only after replacing transaction mocks; retain device association/login assertions. |
| tests/auth-session.lifecycle.spec.ts | Same mock replacement; retain session lifecycle and device/transaction behavior. |
| tests/mfa-event-schema.spec.ts | Replace old schema contract tests with generation type/default and no production witness or legacy tables; preserve migration history checks (023, 024, 027; migration cases below). |
| tests/run-mfa-http-sqlite.mjs | Retain single-server real HTTP baseline; use controlled admission and observer for classification, plus uninstrumented stress (001–006, 014, 015). |
| tests/run-mfa-http-two-servers-sqlite.mjs | Retain all existing scenarios and expand per the replacement design (001–018, 021, 025–027). |
| tests/probe-mfa-sqlite-event-order.mjs | Historical standalone durable-admission probe; replace its applicability with snapshot and observer self-test (009, 014, 015, 027), preserve history in Git. No production admission insert in new observer. |
| tests/probe-mfa-sqlite-transactions.mjs | Retain isolated transaction/rollback stress; supplement with trigger rollback and ordering evidence (016, 025, 027). |
| tests/mfa-race-barrier.mjs and src/server/mfa-race-test-barrier.ts | Adapt test-only synchronization to independent request IDs, post-read boundary, independent release and bounded wait (008–010, 021, 027). |
| tests/mfa-login-sqlite.integration.mjs, tests/run-mfa-multiprocess-sqlite.mjs, tests/run-mfa-api-sqlite.mjs | Retain independent failure-accounting/API probes; verify against replacement schema and keep lock/restart/contended failure requirements (004, 016, 018). |

### Migration verification design (approved deployment mode, 2026-12-19)

The approved mode is a coordinated offline cutover, no mixed old/new runtime. The authoritative migration requirements are DB schema definition section 19.8.1. Use the existing apps/web Prisma migration chain and a separate new migration. Do not edit the historical event creation migration, use db push as migration proof, reset the existing database, or apply unrelated schema changes. Apply on disposable fixtures first, not the service DB. Exact migration SQL and detailed cases are deferred.

| ID | Scenario / expected |
| --- | --- |
| MFA-MIG-001 | Fresh DB: apply the full historical migration chain followed by the new migration; final schema has required BigInt generation default 0, no legacy tables, no witness artifacts; new user defaults to 0. |
| MFA-MIG-002 | Existing DB at the pre-change migration head: multiple users (MFA on/off, null/empty/nonempty codes, pending setup), live/expired/used challenges, sessions and device links, counters/locks and legacy event rows. Compare all retained fields/rows and relationships to pre-migration snapshot, including business data and migration history; generation is 0 for every existing user, only two retired event tables disappear. No code reissue or lock reset. |
| MFA-MIG-003 | Compare pre/post physical schema, indexes, foreign keys, integrity_check/foreign_key_check and migration status. Verify unrelated columns, indexes, relations and sqlite_sequence values for retained tables are unchanged; exclude only deliberate target deltas and the new migration bookkeeping. |
| MFA-MIG-004 | Deployment migration applied twice using migrate deploy: second run has no pending work and does not reset generation or mutate retained data. Confirm nonzero generation assigned after first migration persists. |
| MFA-MIG-005 | Fail/interruption at each migration boundary (column addition, table drops, migration ledger update). Check actual transaction and Prisma migration bookkeeping behavior; keep service stopped and require either verified complete schema or exact consistent pre-cutover restoration, never partially migrated service. |
| MFA-MIG-006 | Restore rehearsal before reopening service: restore complete pre-cutover database and prior release together, verify schema/history and auth state; no old request can resume. After reopening, stale backup restore is not an automatic rollback: consumed codes, revoked sessions, locks and business updates must not be resurrected/lost. |
| MFA-MIG-007 | On upgraded DB verify a pre-existing unused recovery code succeeds once, an already consumed code cannot be reused, an active lock stays enforced, an existing session remains valid subject to ordinary guards, and reissue increments generation. Run the full race suite on migrated DB as well as on fresh DB. |
| MFA-MIG-008 | Deployment safety: no mixed-version workers or GC while migration runs; failed post-check blocks reopening; enable LoginChallenge GC only after its independent verification gate. |

The migration decision and evidence are recorded in worklog sections 21.24–21.25. Approval of the design does not authorize execution on an actual service database. Do not run destructive migration before test-first implementation, successful rehearsal, operator confirmation of external retention requirements and approval of deployment.


### Detailed testcase specification (2026-12-19)

[MFA race and DB migration detailed test specification (ja-JP)](../../../docs/ja-JP/05_テストケース集/01_ユーザー認証API/mfa_race_migration_testcases.md) defines the fixtures, request ordering, response/state assertions, guard and expiry matrices, and migration verification for MFA-RACE-001–028 and MFA-MIG-001–008. Retain the existing numbered API tests and legacy dependency mapping. This completes the detailed documentation step, not test implementation or test execution. Follow the specification and verify the test harness before modifying production code.


### Observer and controller self-test (2026-12-21)

The test-only controller `mfa-controlled-barrier.mjs` uses unique request IDs, explicit per-request release, exclusive ready/release files and bounded monotonic timeout. Its participant is a simulator, not a route hook. The previous barrier remains unchanged until integration. `fixtures/mfa-race-witness.sql` is shared SQL for installing a witness on a runner-owned disposable database only; split on the exact `-- @statement` separator, never on trigger-body semicolons. Counter transitions, challenge claims and session inserts are observed without collecting credentials. Interpret the trace together with controlled admissions and independent state reads; it is not an admission log or a complete authentication classifier.

From the repository root:

```sh
node --test apps/web/tests/mfa-controlled-barrier.selftest.mjs
python apps/web/tests/check_mfa_witness_selftest.py
```

See the detailed test specification section 3.4 for MFA-RACE-027-B01–B04/W01–W05. The Python self-test uses the SQL migration files directly and Python's SQLite binding, not Prisma migration bookkeeping or the actual Next.js route. The independent self-tests passed locally; the full MFA-RACE-027 gate still requires the production route's test-mode/loopback/secret checks, post-read transaction boundary, uninstrumented production build, actual Prisma runner installation and real two-process HTTP validation. No production code or migration was changed.


### Snapshot-based unlocked race runner (2026-12-21)

The test-first runner `run-mfa-snapshot-two-servers-sqlite.mjs` defines 11 two-process HTTP scenarios; the original runner remains unchanged as the historical baseline. The separate `mfa-race-unlocked-oracle.mjs` validates committed transition traces for unlocked fixtures with a seeded counter row, including a failed attempt before a successful reset. Its five self-tests pass with 100% Node line/branch/function coverage (no separate statement metric). It does not cover active locks or rollover.

See detailed testcase specification section 3.5 for mapping, commands, the explicit test-mode gate protocol and partial coverage. The new runner requires the target generated Prisma Client, target schema and Next.js build, and creates its own disposable DB using db push. This is not migration validation. Syntax and scenario listing passed; startup stopped at the missing target build prerequisite. Actual HTTP, target schema, observer installation via Prisma and route integration remain unverified. The observer-free MFA-RACE-013 execution is a separate mode and does not establish the committed ordering. No production code or migration was changed.


### Final guards and lock ordering (2026-12-21)

The snapshot runner now lists 40 scenarios (11 prior + 25 guard + 4 lock). See detailed testcase specification section 3.6 for the exact mapping and partial scope. For guard tests compare all persisted state and committed witness rows after the independently committed fixture mutation. For lock order tests wait for all six independent admissions and inspect each release before continuing; verify the fifth failure's lock interval, successful reset, and unchanged active lock. A sequential test simulates an expired lock using an external fixture write. This is not a fixed-clock equality test, password-login test, real GC invocation or TOTP test. Syntax and listing passed; actual HTTP execution was blocked at the missing build prerequisite. No production code changed.


### Reissue generation race (2026-12-21)

Four additional scenarios bring the snapshot runner to 44. The old login admission is held on S1 while S2 calls the real reissue endpoint using a synthetic authenticated session and real TOTP. The target generation and exact replacement set are checked before releasing that admission. Both initially valid (same code reappears / disappears) and initially invalid (appears / remains absent) inputs are covered in the planned HTTP tests. The deterministic generation fixture is a test-only connection contract, not a production API or auth bypass; see detailed testcase specification section 3.7. Four independent fixture self-tests passed with Node line/branch/function coverage 100% (no separate statement metric). Runner syntax/listing passed; actual HTTP startup blocked at missing build. Real route behavior and test gating remain unverified. Production source/schema/migrations remain unchanged.


### Generation lifecycle and signed int64 limits (2026-12-22)

The snapshot runner now lists 56 scenarios (44 prior + 12). See detailed testcase specification section 3.8 for lifecycle, remaining-code disable, verify/reissue/disable near/MAX and MAX consumption tests. Operations use real HTTP with isolated synthetic authentication fixtures, except setup of the initial boundary values. Generation values are compared as BigInt; overflow cases compare complete before/after snapshots and witness rows. An independent oracle has three passing self-tests with 100% Node line/branch/function coverage (no separate statement metric). Actual HTTP remains blocked at missing target build; no claim of route, transaction rollback, or migration validation. Production code/schema/migrations remain unchanged.


### Transaction retry and expiration boundary (2026-12-22)

The snapshot runner lists 77 scenarios (56 prior + 21). Section 3.9 of the detailed testcase specification records the one-shot pre-commit fault, post-rollback barrier, per-request final-guard clock and the expected transitions. These are test-only connection contracts, not implemented runtime hooks. The controller verifies the independently read state and committed witness before resuming retry, and simulates an expired-row deletion only on its own disposable DB. Actual GC job/lease/batch behavior and exact runtime retry classification remain unverified. Three new independent oracle self-tests passed with 100% Node line/branch/function coverage (no separate statement metric). Syntax/list passed; HTTP startup stopped at missing build. Production code/schema/migrations/GC remain unchanged.


### Pre-admission ordering, real SQLite writer contention and process death (2026-12-22)

The snapshot runner lists 83 scenarios (77 prior + 6). Detailed testcase specification section 3.10 describes pre-read versus post-read barriers, real SQLite busy classification, pre-COMMIT process pause and owned-process kill/restart. Python's standard-library worker holds BEGIN IMMEDIATE on the isolated DB only; it does not modify application rows. Two independent real SQLite tests passed (DELETE/WAL lock exclusion and four killed-writer trials with synthetic authentication writes). These are not route tests. HTTP syntax/list passed; HTTP execution blocked by missing build. Runtime hooks, actual Prisma retry classification, and Next.js worker ownership still require validation. No production changes.


### TOTP guard paths and exact lock boundaries (2026-12-23)

The snapshot runner lists 133 scenarios (83 prior + 50). Detailed testcase specification section 3.11 covers TOTP guard cases, combined missing-challenge priority, old/dedicated lock at -1/0/+1 ms for R/TOTP/X, TOTP precedence/fallback and used-challenge TOTP rejection. The per-request final guard clock contract now includes lock checks and dedicated lock rollover; no global clock change. Login/totp response body keys are compared exactly. Syntax/list and existing independent tests passed; actual HTTP remains blocked by missing build. Route hooks, actual TOTP/lock behavior, unit-level early-exit and remaining safety/regression cases are unverified. Production code/schema/migrations remain unchanged.

### Safety gate and login response/device regression (2026-12-23)

The snapshot runner lists 145 scenarios (133 prior + 12). Section 3.12 of the detailed testcase specification adds ordinary startup with no gate variables or with secret/directory but no mode, wrong/missing secret, malformed authorized test IDs, five invalid request variants, and actual device binding failure through an isolated, fixture-scoped temporary SQLite trigger. Authorized malformed IDs use a fail-closed 500 expectation in the test contract; this does not change ordinary authentication errors. No new production injection hook is required for device binding. The login oracle checks exact JSON, exactly two correctly formed production cookies with existing options on success, and no cookie on failure. Two independent oracle tests plus all prior independent tests passed; Node line/branch/function coverage is 100% (no separate statement metric). Syntax/list passed, actual HTTP blocked by missing build. Non-loopback gate, logs, reissue fixture gating, migration and full runtime validation remain open; no production changes.

### Migration preservation oracle and Prisma deployment runner (2026-12-23)

Detailed specification 4.3 adds test-first preparation for MFA-MIG-001–003. The historical ten migration names and SQL SHA-256 checksums are pinned; synthetic old-schema fixture data covers all 22 business/auth/sync application tables including the two retired tables, with exact int64 values. The Node 24 SQLite oracle compares typed rows, schema/columns/indexes/FKs, sequence and ledger; it accepts only the approved generation addition and removal of the old artifacts plus one successful migration ledger entry. Strict SQL-definition comparison intentionally rejects unreviewed equivalent rewrites. Four independent oracle tests pass on actual historical SQL and simulated DDL/ledger, not actual Prisma deployment. The isolated runner stages the historical and target migration sets, deploys/status-checks fresh and populated DBs, generates the target client into a private staging directory and checks default and read BigInt values. Runner syntax/list passed; target prerequisites are not yet present, so no actual deploy or parent-case pass. No production changes; MFA-MIG-004–008 remain next.

### Rerun, interrupted migration and recovery rehearsal (2026-12-24)

Detailed specification 4.4 adds MFA-MIG-004–006 test-first coverage. The Prisma runner checks nonzero generation and complete state/ledger invariance on redeploy/status; it also backs up the populated historical DB and rehearses restore/status/redeploy in separate owned staging. Independent SQLite integration tests use historical SQL and synthetic transactional DDL/ledger: DELETE/WAL, deliberate SQL error or owned-child kill, four confirmed DDL/ledger boundaries (16 trials), consistent restore and synthetic reapply, WAL-only committed changes and synthetic assets, and preservation of post-publication authentication/business changes. These are not actual Prisma interruption or production release tests. No automatic rollback after publication is added. Node unit and independent integration results are recorded separately; actual target prerequisites are absent. No production changes. Next MFA-MIG-007/008 and remaining real migration/release verification.

### Migrated authentication and cutover evidence (2026-12-24)

Detailed specification 4.5 adds actual migrate deploy/status modes to the 145-scenario HTTP runner (fresh and historical ten + target upgrade), with checksum/ledger and preservation checks. Upgrade seeds real synthetic TOTP/session material before migration and exercises retained session, dedicated lock, remaining R, replay and previously consumed R, and reissue generation through ordinary HTTP before the selected race scenarios. Existing db push stays a development path, not MIG-007 evidence. The MIG-008 evidence oracle independently checks pre-migration, publication and GC gates, with missing or non-boolean evidence rejected and GC enablement separate from release publication. Three independent tests pass; this is not a production cutover mechanism or actual release event test. HTTP target build absent. All eight migration cases now have test-first assets or test specification; real target migration, actual process/operation cutover and remaining GC/security route conditions are not verified. No production changes.

### Implementation connection inventory (2026-12-25)

The approved API 7.1–7.6 / DB 19.8–19.8.1 / common GC 7.1 remain authoritative. The latest tree still has the legacy durable event schema and login route; generation-changing verify/reissue/disable are not yet migrated. The existing test plan already maps the legacy dependent files. The following is a finite connection sequence, not an expansion of the product scope:

| Stage | Production scope and test connection | Completion evidence |
|---|---|---|
| I1 | Target model + one atomic migration, coherent admission/final decision and generation-changing management operations, corresponding login/session/device/management mocks and target schema tests. Keep the old ten migrations immutable. | Target schema S01–S05, unit/coverage (including early exits, generation overflow/rollback, retry classification), fresh/upgrade deploy and ledger checks, build. Do not publish an incompatible intermediate schema. |
| I2 | Test-only gate and route boundary integration (pre/post read, final clock/fault, retry, controlled reissue, contention/kill), old event-based runner replacement and regression. | 145 race scenarios in the actual HTTP runner, retained numbered API/SQLite/device/session tests, observer/no-observer gate tests, fresh/upgrade authentication. Verify isolation and no secret log/response; request Host/forwarded values alone do not demonstrate network peer isolation. |
| I3 | Actual common GC job and LoginChallenge deletion integration, including effective ownership/lease, batch order and deadline race. Keep disabled until the independent gate passes. | 026 actual GC paths, common GC contract and relevant race tests; no deletion of MfaLoginAttempt/generation, no early removal of used unexpired Challenge. |
| I4 | Actual Prisma interruption/ledger recovery and isolated release rehearsal with independently measured cutover evidence. | MIG-001–008, actual recovery and stop/drain/publish verification. External audit, retention and operator approval are still required; actual service DB is not a testing target. |

The target schema Vitest contract now replaces the historical event-schema assertions (S01–S05). The old contract is retained in Git history. The exact assertions were exercised using temporary Node test registration because Vitest dependencies are absent: 2 expected pass, 3 expected target RED. Password MFA lock boundary test P01 was added to the existing numbered API suite, not executed. The source/route logic is unchanged. The remaining legacy tests and probes are not deleted/skipped; adapt them with the type/transaction changes in I1/I2. Actual Prisma retry codes and rollback certainty must be measured before admitting retries (never retry an ambiguous commit). No further general-purpose oracle expansion is necessary before the implementation connection work; existing scenarios supply the test-first contract. Actual release and GC remain gated.


### I1 source connection (2026-12-25)

The schema and all four MFA routes are changed together: generation defaults to zero, the two old event models are removed, and one SQL migration atomically alters User/drops the retired tables. A coherent admission read and final writer transaction retain the candidate and recheck the guards; verify/reissue/disable advance generation in that same writer-transaction mechanism. The SQLite zero-row UPDATE reserves a writer without changing a row (verified directly on isolated DELETE and WAL databases, not on Prisma). Automatic retries remain disconnected until engine-specific rollback certainty is established; the obsolete test barrier is no longer invoked by the login route. The new I2 test gate is not connected.

Evidence: S01–S05 PASS via temporary Node registration (not Vitest); independent policy U01–U03 and actual-SQL preservation O06 PASS; all 33 independent Node tests PASS, nine helper files each 100% line/branch/function (statement metric unavailable). O06 uses actual target SQL but a simulated ledger. Existing Python witness 5/5, SQLite contention 2/2 and synthetic interruption/recovery 19/19 PASS. Existing login/session/device/management mocks and SQLite race assertions are adapted but not executed. TypeScript syntax parsing passed; typechecking/build/client generation, Vitest/route full coverage, Prisma deploy/status/ledger, engine retry behavior, 145 HTTP scenarios and all old runner conversions remain unverified. I1 source connection is not I1 acceptance. Do not publish or migrate a service DB; I2–I4 and release/GC gates still apply.


### I1 residual API regressions (2026-12-25)

The retained device failure test now asserts the actual one-time MFA counter upsert and absence of challenge/user/session/device/cookie mutations, not the retired durable event. Unused retired event mocks are removed from device/session tests. Ten additional numbered Vitest cases cover same-hash different-generation conflict, ordinary recovery consumption at MAX, and MAX-1/MAX issuance/disable using both credential types (detailed specification 4.8). They check route behavior and write arguments, not actual database rollback or concurrency.

The environment still lacks installed Vitest/Prisma/Next and access to the npm registry. The checked develop head had no push workflow runs. Syntax checks for the six amended suites and independent Node 33/33 passed; the ten new cases and updated existing case are not executed. Next: in a dependency-equipped checkout, generate the local Prisma Client (no service DB migration), run the explicitly selected unit suites with coverage, then run the isolated SQLite API and real migration runners. Record failures/coverage before I1 acceptance; no I2, GC or publication gate is opened.


### I1-V01 Windows result (2026-12-26)

User-supplied PowerShell log: checkout 50ab2bd, Prisma Client v6.18.0 generated successfully; Vitest v2.1.9 Istanbul, eight files, 96/97 assertions passed (all 92 API/session/device tests and four of five schema assertions). MFA-MIG-003-S04 failed for the oldest migration: expected LF SHA-256 d2b8c2d2c3f2c2c7dde8ce5de31bb0719757144d80e1bae8eb9115c886664eb8, observed 47e3c6327e7b262c16c400d4960b75b12c9fe5b3ee4ba894f290767cc545f8a1. The current Git blob matches the historical manifest; converting only its LF line endings to CRLF reproduces the observed hash exactly. The repository already requires migration SQL text eol=lf in .gitattributes. This strongly identifies checkout line endings, not an altered migration definition. Actual Windows working-tree bytes and coverage report remain to be verified. Preserve the checksum gate and immutable SQL; do not normalize in the assertion or adjust the historical manifest.

A disposable Git reproduction confirmed checkout-index --force restores canonical LF under the existing attribute, including a previously CRLF worktree. Before rewriting on Windows, verify all staged migration files match HEAD and every on-disk SQL byte sequence equals its HEAD blob or that blob with LF converted to CRLF; back up changed files outside Windows Temp, refuse any other difference, then restore those files and compare exact bytes. Rerun the same eight Vitest suites with coverage. The pnpm wrapper's final command-not-found text follows an actually executed failed Vitest command; it does not establish a missing Vitest install. No real DB migration, I1 acceptance, I2, or GC activation.


### I1-V02/V03 Windows coverage baseline and targeted follow-up

V02 checkout-index did not change the CRLF bytes on the user's Windows checkout (96/97 again). V03 direct restoration of each verified HEAD blob, with backup and precheck, restored 8 of 11 SQL files, validated all 11 and passed S01–S05. Vitest 2.1.9 / Istanbul: 8 suites, 97/97 PASS. Coverage Stmts/Branch/Funcs/Lines: password 94.44/95.83/100/94.11; MFA login 89.88/93.15/70/95.89; verify 98.27/97.22/100/100; reissue 97.87/95/100/100; disable and mfa-write-transaction each 100/100/100/100; mfa-login-policy 100/95/100/100. All loaded files 76.42/79.54/70.31/80 is not the target-only coverage measure. Existing unrelated dependency suites are not replaced by this selection.

COV-001–013 extend four existing mocked suites: password invalid admission/inactive user, MFA malformed input, missing/inactive/disabled/secretless user, final identity/secret mismatch, full-width/cookie, invalid credential format, expired lock, failed final claim, final recovery membership/type changes, verify invalid generated sets and reissue collision/missing secret. No production logic or history alteration. Independent Node 33/33 and amended TS syntax passed; actual Vitest 110 expected cases and 100% target coverage not yet measured. I1 remains unaccepted; use lcov missed entries for subsequent focused coverage rather than infer aggregate coverage. No actual DB migration, publication, or GC activation.


### I1-V04 Windows unit coverage acceptance (2026-12-26)

User-supplied Vitest 2.1.9 Istanbul result on the COV-001–013 target: 8 suites, 110/110 PASS (password 8, MFA login 21, disable 20, reissue 16, verify 27, device 8, session 5, schema 5). Statements/Branches/Functions/Lines are all 100% for each of password login, MFA login, verify, reissue, disable, mfa-login-policy and mfa-write-transaction. The all-loaded-file report is 79.79/82.95/75/81.51 and includes existing dependencies or routes outside this targeted unit gate; this is not an all-repository coverage claim. MFA-MIG-003-S04 remains PASS. I1 targeted unit gate passes; I1 full acceptance remains pending isolated real Prisma migration/ledger/Client and SQLite API/rollback behavior, typecheck/build. Next run the existing run-mfa-migration-sqlite.mjs on its own disposable DBs (MIG-001–004, pre-publication DB-only MIG-006); never target the service DB. Keep I2/GC/publication closed.


### I1-V05 Windows migration result and V06 runner repair (2026-12-26)

User-supplied Node 24.15.0 Windows log: actual Prisma MIG-001, MIG-002 and MIG-003 PASS; MIG-004 FAIL (AssertionError, ERR_ASSERTION); MIG-006 DB-only not reached. Cleanup independently failed EBUSY while removing the runner-owned upgrade directory. The old runner imported the native generated Client into its long-lived parent, disconnected, then generated the Client again in the same directory at MIG-004. A retained native engine DLL is a plausible explanation for the Windows lock and generation failure; neither the exact assertion nor lock owner was exposed by the old log, so root cause remains unconfirmed.

Keep all migration, ledger and data equality assertions. Isolate each generated Client check in a synchronous short-lived child process (P01–P03), releasing native engine handles on exit before regeneration or cleanup. Add non-sensitive step labels and independent bounded cleanup retry/error reporting. No production code, historical SQL, live DB, or acceptance criteria change. P01–P03 passed against a synthetic Client fixture; independent Node tests 36/36 passed, probe parent wrapper line/branch/function coverage 100%; the child source string is not separately instrumented. Real Prisma/Windows behavior requires V06. Rerun the same isolated migration script, retaining log in the approved external backup directory. I1 remains unaccepted; I2/GC/publication remain closed.


### I1-V06 Windows isolated real Prisma migration acceptance (2026-12-26)

User-supplied PowerShell log: fast-forward e52c55e to f591cfb, then run-mfa-migration-sqlite.mjs returned MIG-001/002/003/004 and MIG-006(pre-publication DB) PASS, with no reported cleanup error. This validates the runner's fresh/upgrade, historical and target ledger/checksum, data preservation, fresh-versus-upgraded schema comparison, redeploy/status invariance including nonzero BigInt generation, and restored historical DB/redeploy checks on isolated DBs. The process-isolation change resolved the observed failure in this run; the exact V05 assertion and lock owner are still not proven. The result is not full MIG-006 release restoration, MIG-005/007/008, or a production DB acceptance.

Next I1-V07: run existing run-mfa-api-sqlite.mjs once (ten retained direct-route integration cases against real Prisma/SQLite, with TOTP/crypto/device mocks; no real HTTP server or I2 gates). Use only the runner-created disposable DB, and redirect this invocation's TEMP/TMP to an owned directory under the approved external backup root; preserve the log there and restore the original environment. Retained cases are mapped to V07-01–10 in detailed specification 4.11. Real engine rollback/retry classification and typecheck/build remain separate pending checks. I1 remains open; I2/GC/publication remain closed.


### I1-V07 Windows real SQLite API regression result (2026-12-26)

User-supplied Vitest 2.1.9 result: one suite, all ten retained direct-route integration cases PASS (I1-V07-01–10), 482 ms test execution. Prisma schema push created only the disposable DB under GC-R01-I1-V07/temp. Concurrent invalid requests returned [400,400,400,429,400], final failure count 5 and a lock; concurrent recovery consumption returned [200,400]. The device-failure stderr is the expected negative case, and the Prisma package.json configuration deprecation warning is not a failure. The run is a single non-controlled scheduling observation, not the I2 deterministic admission/retry gate. The user log does not independently state the checked-out commit SHA. No service DB access or real HTTP-server coverage is claimed.

Next I1-V08: execute the unchanged probe-mfa-sqlite-transactions.mjs with --repeat=20, redirecting per-invocation TEMP/TMP to the approved backup directory, preserving the log and restoring the environment. Require pass, rollbackPass, atomicRollbackPass, concurrencyPass, crashPass and atomicOrderingPass all true. The repeat count covers 20 pairs of separate-process writes (40 committed rows); the other checks run once. The probe uses isolated synthetic tables rather than the current MFA write helper or real auth rows. It establishes only engine-level rollback/ordering/process-crash baseline; real helper rollback and error/retry classification remain pending. mfaWriteTransaction deliberately has no retry until rollback certainty is established; never retry an ambiguous commit. I1 remains open; I2/GC/publication closed.


### I1-V08 Windows real engine baseline result (2026-12-26)

User-supplied JSON: pass=true, repeat=20 and all five individual checks true; rolledSeq=1, committedSeq=1, failures=1, persistedFailures=2. The baseline supports real engine rollback, atomic rollback, 20 pairs of committed concurrent writes, killed-worker recovery and committed ordering. The log excerpt has no checkout SHA or explicit exit status. It remains a synthetic table baseline, not the actual MFA helper and not retry classification.

I1-V09 adds four test-first cases to the isolated SQLite API suite (existing ten retained). Invoke the actual mfaWriteTransaction with an intentional callback exception and an actual duplicate-key constraint violation after updating real User/Challenge state; compare complete fixture snapshots, verify callback invoked once and observe P2002 only as a constraint error (not a retryable error). Trigger-induced failures on the final MFA counter update test real login success/failure routes: use a scoped SQLite AFTER UPDATE trigger abort on the fixture, assert HTTP 500/no Cookie and exact User/Challenge/Attempt/Session snapshots; drop the trigger in finally and submit a new request explicitly, confirming normal success or one failure increment. This is not automatic retry or an ambiguous commit test. No runtime code changes, no retry activation, no shared DB; use existing isolated launcher and Backup-root TEMP/TMP redirection. Real execution pending. Engine contention/timeout error classification and typecheck/build remain separate gates.


### I1-V09 Windows actual MFA rollback result (2026-12-26)

User-supplied Vitest 2.1.9 log: 14/14 PASS (ten retained and four V09), 759 ms test execution. Isolated DB under GC-R01-I1-V09/temp. Actual constraint error P2002, callback once and snapshot unchanged; both scoped route faults produced expected stderr and passed rollback plus explicit new-request recovery. Concurrent invalid requests returned 429 once/400 four times, count 5; concurrent recovery consumption 200/400. The supplied log does not independently print the checkout SHA. These tests establish the measured rollback cases, not ambiguous commit recovery or controlled I2 races.

I1-V10 adds two real-engine observations to the same isolated suite (16 cases total). First hold a SQLite BEGIN IMMEDIATE reservation via an independent native SQLite connection on the runner-owned file, invoke the unchanged Prisma MFA helper, require rejection before its operation callback, release the reservation in finally, compare the full auth snapshot and verify an explicit new helper call can write. Second execute actual User/Challenge writes inside the unchanged helper, deliberately wait beyond the current default transaction deadline, then issue another query; require engine rejection, callback once, pre-fault writes reached, exact snapshot restoration and explicit new helper call success. Log only validated Prisma error name/code and optional sanitized engine code, fault phase and callback count. Do not hardcode unknown contention codes or infer generic code retryability. Require a Prisma request error rather than accept missing fault or arbitrary JS error. No automatic retry, production edits, live DB, or ambiguous commit reproduction. V10 itself does not approve a retry whitelist; classify observed results before deciding implementation. Typecheck/build remain pending.


### I1-V10 Windows actual engine contention/expiry result (2026-12-26)

User-supplied Vitest 2.1.9 log: 16/16 PASS, 12930 ms test execution. The runner-created DB was under GC-R01-I1-V10/temp. V10-01 independent writer: PrismaClientKnownRequestError P1008, engineCode=null, before-operation, calls=0, 5553 ms; snapshot unchanged and new invocation succeeded. V10-02 expiry: PrismaClientKnownRequestError P2028, engineCode=null, post-deadline-query, calls=1, 6576 ms; snapshot unchanged and new invocation succeeded. V09-02 P2002 again observed with callback once and no partial writes. No checkout SHA is printed in the provided log. No generic Prisma code whitelist is established: the two observed errors occurred in different phases; commit-outcome ambiguity is not tested.

Decision proposal (not approved, not implemented): A, allow at most one additional invocation of the existing shared write transaction only for the observed P1008 before operation callback entry, with the failed transaction invocation fully settled and no auth updates attempted. Preserve the original admission evidence and repeat only the final transaction with fresh guards/current time. P2028, P2002, operation-entered P1008, unknown errors and uncertain commit outcomes must not be automatically retried under this initial policy. B, broaden post-operation retry only with a separately proven pre-commit rollback path and distinct fault classification; C, leave all retry disabled, which cannot satisfy the planned contention/retry gate by itself. A recommended; exact bounded wait/retry implementation and tests require approval. Current API specification 7.1–7.6 and postscript (blob 3a0d835a9cdacccb189dca4c757e6388005f4b30) retain original admission, latest final time and never retry ambiguous commits. No canonical API rule changed pending approval. I1 acceptance, I2 controlled rollback/retry tests and typecheck/build still pending; GC/publication closed.


### Approved bounded retry design A (2026-12-26)

User approved A. Canonical login/totp API section 7.7 defines the shared MFA writer contract: initial attempt plus at most one immediate new transaction, with no new wait setting or persistent state. Await the first full transaction rejection, require a genuine Prisma known request error P1008 and operation callback not yet entered. Set a request-local flag immediately before calling the operation, never retry any operation-entered or ambiguous commit, P2028/P2002 or unknown/structural impostor error. Preserve admission evidence, run fresh final guards/time, retain all existing API error mapping. Applies to the shared writer's login, verify, reissue and disable callers only.

Detailed specification 4.15 defines the test inventory before production changes. Earlier 025 test-first post-write retry scenarios are incompatible with A; retain scenario IDs but move retryable injection to before operation, preserve post-write faults as fatal rollback/no-retry and adapt the HTTP runner in I2. The old runner is not modified in this step. User approval settles the design; no new retry policy is enabled yet. Next prepare numbered unit and real integration test code, then wire the helper and rerun target coverage and existing real SQLite gates, typecheck/build. I1/I2/GC/publication gates remain closed.


### I1-V11 test-first implementation (2026-12-26)

The production writer is unchanged. Added thirteen unit cases in mfa-write-transaction.spec.ts (U01–07, including parameterized subcases), and six U08 API cases to the existing twenty-one login/totp unit cases. The actual generated Prisma error class is used with a mocked transaction boundary. Existing isolated SQLite suite expands from sixteen to seventeen: I01 extends V10-01 to observe two real P1008 rejections, I02 releases its own native writer only after the actual first Prisma rejection, compares the snapshot before the second attempt, and requires one operation/commit; I03 adds real transaction invocation counts to V09-01/02 and V10-02. Use a test-only proxy on the disposable Prisma client's interactive transaction method, with observation scoped to an awaited action and no production hook. No fixed timing guess for release.

All three TypeScript files passed Node 24 type-stripped syntax checking, not typechecking. Web dependencies are absent here; no actual Vitest or Prisma RED result is claimed. On the unchanged helper, predicted RED: U02/U03/U04/U07 and U08a–e (nine of forty selected unit cases); I01/I02 (two of seventeen isolated integration cases). Other tests should remain green (31/40 and 15/17 respectively). These counts are predictions, and missing dependencies, fixture errors, unexpected failures or exit codes are not RED evidence. Run both on the dependency-equipped Windows checkout and record exact failed IDs before implementation. Existing production code, SQL and service DB unchanged; all gates remain closed.

### I1-V11 observed RED / I1-V12 helper implementation (2026-12-26)

Windows user log identifies checkout dd15a3987567c290efb10afa203b6513a69f31cf and Vitest 2.1.9. Unit: nine expected failures (U02/U03/U04/U07, U08a–e), 31 passed of 40, exit 1. I01 observed actual P1008 and zero operation entries with one instead of two transactions; I02 propagated the first real P1008. Isolated SQLite: two expected failures, 15 passed of 17, exit 1. P2002 and P2028 no-retry cases passed. Failure identities and causes match the predicted RED. Both RED gates established.

Implement only mfa-write-transaction.ts following approved section 7.7: await the first full transaction, mark operation entry immediately after reservation, allow one additional transaction only for genuine P1008 before entry. The second invocation is outside the catch, preserving the final exception and bounding attempts. No route, test, schema, SQL migration or dependency changes. V12 requires all 129 selected unit cases and all four coverage metrics at 100% for the seven designated files, plus all 17 isolated SQLite cases. Actual GREEN, typecheck/build and I1 acceptance remain pending; I2/GC/publication closed.

### I1-V12 observed GREEN / V13 typecheck and build gate (2026-12-26)

Windows checkout ee418ce8b6a2a1789a567783ca5edce9bff2d1ba, Vitest 2.1.9, Prisma 6.18.0. Unit 9 suites, 129/129 tests passed, exit 0. All four coverage metrics are 100% in the seven designated files (five MFA/auth routes, mfa-login-policy.ts and mfa-write-transaction.ts); aggregate measured coverage is 80.20/83.27/75.38/81.89%, not global 100%. One isolated SQLite run passed 17/17, exit 0: I01 two genuine P1008 rejections, no operation, unchanged state; I02 actual P1008 then two attempts, one operation and one committed update; I03 no retry/rollback cases passed. Both uploaded logs are byte-identical and count as one run. Expected fault stderr and deprecation/update notices are not failures; do not update dependencies in this gate.

V13-01: run the complete web tsconfig typecheck (tsc --noEmit --incremental false), including tests, and require exit 0. V13-02: after V13-01 passes, initialize a fresh disposable SQLite database under the designated backup directory with explicit DATABASE_URL, then run the existing web build script and require exit 0. No service DB migration or dependency changes. V12 GREEN accepted within its stated scope; V13 results, I1 overall acceptance, I2 controlled HTTP, GC and publication remain pending.

### I1-V13 observed PASS and I1 stage acceptance (2026-12-27)

Windows log dated 2026-12-26, checkout 24ac41a371951361ec6954020e0014d250e6fe61: full web tsconfig typecheck exit 0, isolated SQLite schema push succeeded, Next.js 14.2.5 production build exit 0, compilation and generation 58/58 complete, route listing emitted. Remaining non-blocking log findings: Prisma config deprecation, seven lint warnings (one Hook dependency and six img warnings), three cookie-related DYNAMIC_SERVER_USAGE reports for theme/settings user/auth me; final manifest marks the routes dynamic. Build success does not establish HTTP runtime behavior; no warning suppression or dependency change.

I1 stage acceptance: target schema and immutable history checks; V06 five isolated migration checks (001–004 and pre-publication DB-only 006), V12 129/129 selected unit cases with all four metrics 100% on seven target files and 17/17 isolated SQLite cases, V08 synthetic rollback/concurrency/crash probe and V13 typecheck/build establish the defined I1 gate. Compared develop to f591cfb (no schema, migration SQL or migration runner changes), and ee418ce (documentation-only changes). Historical evidence remains limited to its recorded scope. I1 stage PASS is not acceptance of all parent IDs, actual HTTP, real release recovery, GC or service migration.

Next I2: inventory the existing 145-scenario HTTP runner and obsolete event-dependent gates against approved section 7.7, then connect the isolated observer/control clock/fault/reissue fixtures under the existing test-first safety requirements. Normal-start disabled behavior, non-loopback rejection, secret non-disclosure, observer/no-observer and fresh/upgrade HTTP remain required and unverified. I2 code/execution not begun; I3/I4, MIG-005/006 full/007/008, service migration, publication and GC remain closed; HLDocS validation not run.

### I2-01 inventory and isolation decision proposal (2026-12-27)

I2-01 inventory on develop 951fb5e: inspected API 7.7, detailed scenarios, current login/totp route and shared writer, reissue route, schema, obsolete barrier, snapshot and legacy runners, and control/reissue/retry oracles. Evaluated the snapshot runner's scenario definitions only: 145 unique names / 145 total (6 safety, 5 invalid inputs, 1 device failure, 54 guards, 18 lock boundaries, 3 TOTP, 11 race, 4 lock ordering, 4 generation, 1 lifecycle, 11 generation limits, 21 retry/expiry, 1 pre-admission, 2 contention, 2 crash, 1 restart). No HTTP execution. Reuse runner-owned disposable DB, independent processes, snapshots and witness oracles, HTTP response/cookie checks, migration modes and IDs. Two legacy HTTP runners still query retired mfaAuthEvent/mfaRecoveryRedemption; preserve evidence/IDs and map their replacements rather than count deletion/skip as passing. Synthetic old event-order probe is not evidence of current auth.

Unconnected boundaries: pre-admission, post-admission read completion, final-only controlled clock, observed first P1008 rejection before operation entry, fatal post-write rollback/no retry, owned process termination before commit, authorized reissue generation fixture. Existing runRetryScenario expects writes before a retryable fault; adapt it to 7.7 (pre-operation only). Observe actual P1008 and bounded attempts in real contention. Retain genuine session/TOTP checks, unchanged production authentication outcomes and schema/public API.

Safety gap: obsolete barrier lacks explicit mode and actual peer verification, and current route does not call it. Snapshot runner binds loopback but Request Host/forwarded values cannot establish peer identity; ignored stdout/stderr cannot prove absence of sensitive logs. Proposal A (recommended, pending approval): dedicated isolated test startup boundary verifies actual socket peer, explicit mode, secret, owned DB/control directory, independent IDs and bounded waits, preferring a normal build without active test-control implementation; validate normal uninstrumented startup separately. B: same build with a trusted actual-peer startup boundary and runtime-only gate (test control code remains in regular artifact). Neither accepts header-only peer proof. Establish concrete build/startup contract and numbered test-first RED after selection. No production/test code changes or HTTP execution, I2 remains unaccepted, GC/publication/migration closed.

### I2-02 approved isolation architecture A (2026-12-27)

User approved A. Detailed testcase specification 4.16 contains the concrete design and eleven numbered supplementary acceptance cases. A staged tracked-source checkout of the same commit/lockfile, outside the working repo under the approved backup root, substitutes only one typed no-op control adapter with a test implementation; use a frozen/offline dependency install, isolated generated Client and synthetic DB/credentials. Normal build does not import the test adapter/launcher and is proved separately by graph/trace/artifact and observer-free HTTP tests. Dedicated loopback Node listener verifies actual socket peer, mode, secret and runner ownership; strips caller-supplied internal header and uses a short-lived, single-use process-local capability to pass verified context to the test adapter, subject to a real Next 14.2.5 proof before use. No header-only peer or capability fallback. Private fixed fixture paths, IDs, bounded wait, non-disclosure and captured log checks remain mandatory. Real P1008 and injected P1008 evidence remain distinct; retry only before operation after settled rejection. Post-operation fatal/crash is rollback/no-retry. Preserve real auth checks and final-only clock/reissue boundaries.

I2-03 starts with numbered test code and RED for S01–S06 before integration. S07–S11 cover actual normal/test HTTP, writer/clock and reissue boundaries and existing 145 scenarios, retaining earlier IDs, 129 unit/17 isolated cases and migration modes. No test or production implementation has changed yet; design choices require runtime verification, I1 acceptance remains scoped, I2/I3/I4, service migration, publication and GC stay closed.

### I2-03 test-first contract RED preparation (2026-12-27)

Added mfa-i2-isolation-cases.mjs (shared numbered registration) and mfa-i2-isolation.selftest.mjs (Node runner), 15 S01–S06 contract cases plus two prerequisite cases. Synthetic tracked Git source and artifact traces, owned DB sentinels, actual no-app socket probes, fixed fixtures, junction/path and bounded barrier checks, and non-disclosing chunk-aware log controls. The five target modules do not yet exist on develop 75ebf4a; per-case TARGET_NOT_IMPLEMENTED reports their absence only, not nested missing dependencies. Node 24.24.0 syntax check passed, local result 1 prerequisite PASS, 15 expected target-absence FAIL, 1 S03-P prerequisite FAIL (OS interface enumeration denied: uv_interface_addresses); 17 cases, no skips, exit 1. Overall RED is not accepted until Windows reports 2 prerequisite PASS and exactly 15 target-absence FAIL. Use backup-root TEMP/TMP. No application code or dependency changes. Later register the same tests in Vitest/Istanbul for all four coverage metrics, adding focused cases as necessary; no Next artifact/HTTP acceptance inferred from synthetic fixtures. Existing 145/129/17 suites untouched.

### I2-04 first isolation primitives (2026-12-27)

User Windows RED log at 5e8dfe56c9906ce2fcb9bd38c9316fc964f30b74 confirms both prerequisites PASS and all fifteen target-absence failures, exit 1. Implemented five target modules: exact tracked blob staging and synthetic artifact oracle; inert normal adapter; actual-socket/owned-root/mode/secret and short-lived one-use capability primitives; bounded owned file/clock primitives; per-stream exact-byte known-secret scanner. Static Vitest wrapper reuses the same 17 assertions. Local Node 24.24.0 mjs syntax and type-stripped adapter load passed; 15/17 passed, S03-P/a fail solely at OS interface enumeration restriction. No actual Windows GREEN or Istanbul coverage yet. Next I2-04-V01 requires Node and Vitest 17/17 and all four metrics 100% for the five targets, with focused numbered coverage cases as needed.

Real tracked project staging awaits instrumented adapter template; actual dependency install/build, normal runtime/packaging graph, dedicated listener and Next capability bridge proof are separate. Existing snapshot runner needs explicit control flag for barrier requests; other fault/reissue fixtures and auth integration are not implemented here. Private control paths assume runner-only write access; log scanner detects configured exact strings, not unknown or transformed secrets. No route/schema/migration/lockfile or existing test assertion changes. I1 accepted, I2/GC/publication closed.


### I2-04-V03 coverage gap test design (2026-12-28)

Windows V02 LCOV identifies 32 uncovered branches, 13 lines and one function in the four helpers; the inert adapter is already at 100%. The detailed test specification §4.16.5 maps them to 15 numbered cases (S01-d–h, S02-c/d, S03-d/e, S04-c/d, S05-d–f, S06-c). Twelve shared Node/Vitest cases use actual synthetic fixtures, and three Vitest-only cases (S01-g/h, S05-f) inject a precisely scoped standard filesystem boundary failure or special-entry result to exercise otherwise OS-dependent cleanup and rejection. Require the injection to be observed, exact rejection and side-effect assertions, and mock restoration. No implementation-only test hook, skip or coverage exclusion. Expected totals: Node 29, Vitest 32; all pass, zero skips, five targets at 100% each in all four metrics. Design only; code and actual measurements pending. Existing 17 cases, production code and I1 acceptance unchanged; I2 build/HTTP and release gates remain closed.


### I2-04-V04 additional coverage tests (2026-12-28)

User approved the 15-case design. Added 12 shared cases to mfa-i2-isolation-cases.mjs without changing existing assertions, plus three filesystem-boundary cases (S01-g/h, S05-f) in mfa-i2-isolation-fault.spec.mjs. Only the designated filesystem path/operation is injected; all other operations delegate to the real API; assert error identity or special-entry rejection, observed injection, cleanup/side effects and restore mocks after each case. Local Node 24.24.0 syntax passed; 27/29 shared cases passed (all 12 new real cases), existing S03-P/a fail only at networkInterfaces uv_interface_addresses environment restriction, no skips. Vitest/Istanbul not installed here, fault cases and coverage unmeasured. Windows V04 runs Node 29 and both Vitest specs together for 32 cases, all pass/zero skips and all five coverage targets at 100% in each metric using V02 CLI scope; logs/temp/coverage in dedicated backup root. No production implementation or test thresholds changed; I2 real build/HTTP and release remain closed.


### I2-04-V05 final ownership branch coverage (2026-12-29)

Windows V04 at 17ee5bf: Node 29/29, Vitest 32/32, all 3 fault cases pass. Five-target aggregate Stmts 99.66/Branch 99.61/Funcs 100/Lines 100; gate alone 98.91/98.73/100/100, remaining line 75, likely nullish configured ownerId fallback (V04 LCOV branch ID not supplied). Detailed specification §4.16.7 and shared S04-e added: omitted/undefined/null owner ID and null/missing-ID marker rejected, DB/control unchanged, restored valid owner positive control with one-use capability. Local syntax and focused Node test 1/1 PASS; full Windows V05 Node 30/30, Vitest 33/33, skip 0, each of five targets 100% in all four metrics pending. Existing code/tests unchanged apart from added case. Actual Next build/HTTP remain gated.


### I2-04-V06 registered capability malformed context (2026-12-29)

Windows V05 at 7788012: Node 30/30, Vitest 33/33, each target Branches/Functions/Lines 100%; aggregate Statements 99.66%, gate 98.91% only. No uncovered line shown. Existing consume calls inspected: malformed context with a registered token never exercised the same-line catch at gate line 50. Candidate not verified by statementMap; detailed §4.16.8 and S03-f add null/invalid method/route/group/request ID with live registered token, rejection without throw/consumption and valid one-use positive control. Local syntax/focused Node 1/1 PASS; full Windows V06 31/31 Node, 34/34 Vitest, zero skips/all five targets 100% each pending. Preserve JSON coverage output for exact residual statementMap if needed. Existing tests and implementation unchanged. Actual Next build/HTTP and release remain gated.


### I2-04 acceptance and I2-05 real Next boundary proof design (2026-12-29)

Windows V06 a38c4f70c6b62c174c2524c8b73b04505cf433c5: Node 31/31 (zero failed/cancelled/skipped/todo), Vitest 34/34 (two files, three fault cases); all five targets and aggregate four metrics 100%. I2-04 unit gate accepted; no claim of real production bundle, real HTTP/MFA race or publication acceptance. Existing warnings did not fail tests.

Detailed §4.16.10 defines I2-05 proof cases S01-R1/S02-R1/S07-R1/S08-R1–R3. Use two exact-commit, isolated source/build/DB trees, frozen pnpm 9.15.9 lockfile, actual Next 14.2.5, standard loopback next start versus dedicated listener using actual IncomingMessage. A proposed same-process, test-only global bridge links verified one-use capability to instrumented adapter; no header-only fallback and no assumption of shared bundler module instance. Valid JSON with absent challenge should yield normal 404, with controlled request reaching only pre-admission ready/release; negative headers/ownership and independent request IDs, unchanged DB, no cookies/secrets and bounded cleanup. Build and HTTP evidence, test runner RED first before template/listener/hook implementation; S07/S08 full, S09/S10/145 scenario regression and deployment checks remain separate. Design only; no build/HTTP or new code yet.


### I2-05 test-first real Next boundary contracts (2026-12-29)

User approved design. Added mfa-i2-next-boundary.selftest.mjs with all six R cases. Explicit exact checkout/commit and non-overlapping backup root prerequisite, targeted source/tracked-status witness. Only absent harness in both selected commit and checkout is expected TARGET_NOT_IMPLEMENTED. GREEN imports harness from exact staged normal-source, uses separate owned DB and synthetic keys, and directly inspects actual build/package/artifact, SQLite logical state, loopback HTTP, ready/release, timeout, private capability count/cleanup, and captured exact-known log values. Future harness exports prepareBuild and startServer; no test implementation or route changes yet. Local Node 24.24.0 syntax PASS, synthetic repo expected RED 6/6 exit 1, zero skips; non-target untracked/overlap/nested import errors exit 1 with zero TARGET_NOT_IMPLEMENTED. Windows V01 real repo six expected target-absence failures, exit 1 and zero skips required before implementation; build and HTTP still unmeasured. Existing I2-04 accepted, I2 overall and release gates closed.


### I2-05 Windows RED accepted, initial implementation and real-repository blocker (2026-12-29)

Windows V01 at e6cd2b0: six expected target-absence failures, exit 1, zero skips/cancellations, expected RED PASS. Added staged instrumented adapter, private custom Next listener and isolated dependency/Prisma migration/build/child harness, plus a single pre-admission adapter call in login/totp. Ordinary adapter remains inert, no auth/DB/SQL/lockfile changes. Private bridge consumes real socket-authorized capability before ready/release. Added S03-g/h before implementation (local expected RED 2/2 then GREEN 2/2); shared Node 33 cases: 31 PASS, two existing socket cases blocked by OS interface enumeration, zero skips. Windows 33/36 and six unit targets all four metrics 100% (include instrumented template) plus I1 regression pending. Real Next build/HTTP and bridge unverified. Git tree metadata of actual commit shows tracked .env, apps/web/.env, prisma/dev.db; do not read content, copy, delete or bypass rejection. Staging prerequisite blocked until user decides tracked-file handling (recommended preserve local files, untrack and ignore without history rewrite). Actual build/HTTP gate remains closed. Detailed §4.16.12.


### I2-05-P01 tracked-input prerequisite resolved (2026-12-29)

User selected A. Windows log reports four SHA-256-verified backups (three affected files and .gitignore), three unchanged local files after untracking, ignore verification, exact four-file commit and push, P01 PASS. GitHub develop 6072049a5b99d175739a7927c0b0d2cbcdd121b2 non-truncated tree metadata confirms all three prohibited paths absent; .gitignore confirms exact paths and SQLite sidecars. No file contents inspected, no history rewrite, no staging-policy relaxation. Historical credential handling, if applicable, remains separate. P01 only resolves the identified tracked-input blocker; actual staging/build/HTTP not yet proven. Next Windows V02: Node 33/33, Vitest 36/36 (including three fault cases), no skips/cancellations/todo, six unit targets all four Istanbul metrics 100%. I1 regression and six real Next boundary cases follow separately. Detailed §4.16.13. Overall I2 and release gates remain closed.


### I2-05-V02 Windows unit GREEN accepted / V03 I1 regression (2026-12-29)

Windows checkout 1d3a29327d3155c8071769e897f1dbef8b1f6b61: Node 33/33 with zero failures/cancellations/skips/todo; Vitest 2 suites 36/36 (33 shared + 3 fault); all four Istanbul metrics 100% on each of the six designated files and aggregate. Unit GREEN PASS, existing warnings non-failing. Compared to I1-V12 acceptance ee418ce: login/totp route is the changed targeted auth source; schema, migration SQL, existing unit specs and SQLite runner unchanged (P01 removed tracked local root DB). V03 reruns nine selected suites 129/129, seven designated coverage targets all four 100%, one disposable SQLite run 17/17 and complete web tsconfig typecheck exit 0. Preserve previously accepted migration/synthetic probe evidence; real Next dual build and six HTTP boundary proof cases follow separately. No service DB access or release acceptance. Detailed §4.16.14.


### I2-05-V03 I1 regression PASS / V04 real Next boundary GREEN (2026-12-29)

Windows checkout 7a7cf1404208ce25745c5de041ac7a81d482e415: nine suites 129/129, seven coverage targets each and aggregate 100% all four metrics; one owned Backups SQLite run 17/17, concurrent failures 400×4/429×1 and count 5, concurrent recovery 400/200, P2002 no retry, P1008 before-operation calls=0, P2028 post-deadline calls=1, real P1008 retry attempts=2/operation=1. Full web typecheck produced no errors and final completion marker after exit checks. V03 PASS. Prior acceptance retained. V04 runs the unchanged six-case mfa-i2-next-boundary.selftest.mjs with explicit exact HEAD via MFA_I2_PROOF_COMMIT and disjoint canonical backup directory via MFA_I2_PROOF_ROOT, temp under Backups. Require actual normal/instrumented isolated frozen pnpm 9.15.9 and Next 14.2.5 builds with owned migrated SQLite, and S01-R1/S02-R1/S07-R1/S08-R1–R3 6/6, exit 0, zero fail/cancel/skip/todo. Preserve proof directory; no service DB/env or raw child output. Real boundary evidence pending; overall I2, 145 cases and release gates remain closed. Detailed §4.16.15.


### I2-05-V04 Windows real Next boundary GREEN accepted (2026-12-29)

User-provided Windows execution log, checkout 593c32c0f0f127080751269a3772cf330299b012, Node v24.15.0, pnpm 9.15.9: both independently staged normal and instrumented builds passed pnpm version, frozen dependencies, Prisma generate, migrate deploy on owned SQLite, and Next build. The existing runner requires actual Next 14.2.5, BUILD_ID and exact source staging. S01-R1/S02-R1/S07-R1/S08-R1–R3 all passed (6/6, fail/cancel/skip/todo 0, exit 0, duration 352993.607 ms). The runner assertions cover artifact/trace separation, normal-build non-interference, authorized pre-admission ready/release with unchanged 404, disabled/unauthenticated control, independent IDs, bad context, intentional bounded timeout, unchanged logical DB fingerprint, child/bridge cleanup and captured logs for configured known synthetic values. Evidence location: Backups/hakomokuroku/GC-R01-I2-05-V04 (boundary-test.log, temp).

V04 real boundary gate PASS based on the submitted log and the matching runner assertions; raw child output and retained artifacts were not independently re-inspected. This is an absent-challenge, pre-admission proof, not evidence of successful authentication, post-snapshot read release or simultaneous barriers, actual contention, final-only clock/retry/fatal/crash, authorized reissue fixture, or full fresh/upgrade regression. Keep I1/I2-04/I2-05 unit acceptance. Full S07/S08, S09–S11, the 145 scenarios, overall I2/I3/I4, service migration, GC and publication remain unaccepted. HLDocS validator not run. Detailed §4.16.16. Next: inventory remaining boundaries and design staged connection separately; documentation-only update.


### I2-06 remaining HTTP boundary inventory and staged design proposal (2026-12-29)

Inspected develop 415678fb2941c882ab6a5a4cd4a8c94e551fe608, approved API 7.7/reissue, current login/totp and reissue routes, writer, inert/instrumented adapters, gate/files, dedicated listener/harness and snapshot runner (blob dcfe96097eceaab74a5944fd600da94128beca30). Evaluated scenario definitions only: 145 unique names/145 total, no HTTP execution. The existing runner still uses standard Next start, inherited environment, ignored stdio and old barriers; the I2-05 harness uses separate owned build/DB roots and a dedicated listener. Current adapter supports only pre-admission wait. No new production API/DB/auth semantics. Keep exact staging, one-use capability consumed into request-local typed control, fixed phases, bounded waits and ownership; two independent instrumented children share only their owned DB, never a normal-build DB. Post-read wait is outside the committed read transaction; prove independent writer success. Final-only clock; synthetic typed P1008 before operation and real P1008 separately; wait only after first transaction rejection, no post-operation retry; fatal rollback/crash proof and owned process recovery. Reissue generation substitution after real Session/TOTP verification only. Legacy retry-after-write expectation must be corrected against API 7.7 while preserving IDs and final state assertions. Authorized malformed context uses dedicated-listener 403 with no side effects, not the obsolete runner's 500 assumption (proposal, not a public contract change).

Proposed sequence in detailed §4.16.17: A S07/S08 owned runner/2-process foundation and real valid/invalid HTTP without ordinary-build control; B S08 independent pre/post-admission phase and read-release proof; C S09 clock/retry/real contention/fatal/crash/restart; D S10 authenticated reissue and dependent C cases; E S11 all 145 named scenarios, old runner mapping, actual fresh/upgrade migration, retained authentication MIG-007, W/no-W and ordinary uninstrumented evidence. Each stage defines numbered tests, expected RED and then implementation/GREEN; default one repetition first, final 20-repeat matrix proposed for detailed approval. No skip/deletion or weakening of assertions; keep existing 129/17, 33/36, V04 six cases and 100% target unit coverage, full typecheck and dual build/artifact checks. Actual evidence remains pending. I1/I2-04/I2-05 scoped acceptance retained; I2 overall, I3/I4, service migration/GC/publication closed. HLDocS validator not run. Design proposal only; approval before A detailed test design.


### I2-06-A approved staged sequence / detailed test design (2026-12-29)

User approved A→B→C→D→E. On develop 2fe3d664a0be6c285bc815b816315d512a066b02, rechecked detailed §4.16.17, login/totp API 7.1–7.7, schema/auth/device implementation, I2-05 harness/listener/gate/staging/log guard and existing snapshot/HTTP/witness oracles. A connects only the foundation and S07/S08 safety/ordinary authentication. New test-only foundation and selftest paths do not exist on this commit. Reuse exact staged builds and migrate deploy once per variant; normal DB with no witness, two independent instrumented children sharing only their owned DB/source/key. Keep existing V04 contract. Fixed normal environment profiles (all control env absent, mode absent, mode=1); no arbitrary env override. Child ownership/IPC/readiness/stop/restart, no external PID/path. Explicit foundation path maps existing six safety scenarios without old-runner fallback, preserves all 145 names/IDs. Real synthetic Recovery Code failure then success checked against independently read state, cookie hashes, session/device/prefix and witness when present. Known-value stdout/stderr scanner plus bounded private runtime capture for later-generated values; no raw logs or silent truncation. 403 for authorized malformed context is dedicated listener rejection, not public API change.

Detailed §4.16.18 specifies 13 numbered foundation cases (S07-A01/A04–A06, S08-A02/A03/A07–A09/A10a/A10b/A11/A12) and U01–U05 unit-test responsibilities with four coverage metrics at 100%. A-V01 test-first expected RED (only absent target in commit and checkout, prerequisites valid); A-V02 implementation GREEN/coverage, existing 33/36 and 129/17 regressions and typecheck; A-V03 actual builds, V04 6/6 and A 13/13 one iteration with safe evidence and no skips. This phase proves only ordinary sequential Recovery Code and isolation/lifecycle; no post-admission or concurrent race/fault/reissue/upgrade acceptance. Detailed unit subcase IDs and expected RED counts fixed when test code is prepared. No code or test execution this step. Existing I1/I2-04/I2-05 acceptance maintained; B–E, overall I2/I3/I4, service migration/GC/publication closed; HLDocS validator not run.


### I2-06-A-V01 test-first code / expected RED (2026-12-29)

On approved develop adfc5ea0f4fb12844239ee7bce405eeb7fc11d1f, add test-only foundation acceptance and unit registration/support/entry points, plus immutable 145 scenario name/ID inventory. No foundation implementation or existing auth/schema/runner changes. Real acceptance suite has 13 approved A IDs; U01-01–06, U02-01–05, U03-01–08, U04-01–05, U05-01–07 total 31 numbered shared unit cases. Define fixed test-only API and CLI scope, independently inspect parent SQLite/Prisma state, actual HTTP/cookies, committed witness, device verifier, build isolation, control files and child lifecycle. Negative batch startup uses only an owned temporarily withheld normal BUILD_ID, restored in finally. Existing V04 remains unchanged.

Run each Node TAP entry separately with exact HEAD and canonical disjoint Backups root/temp: mfa-i2-http-foundation.unit.selftest.mjs (31 tests/fail), mfa-i2-http-foundation.selftest.mjs (13 tests/fail). Expected exit 1 each, pass/cancelled/skipped/todo 0, each error exactly TARGET_NOT_IMPLEMENTED for absent foundation in selected commit AND checkout; any other error invalidates RED. Local synthetic Git checkout on Node v24.24.0: five new mjs syntax checks passed, both expected RED counts/exit verified, untracked-target negative control rejected without expected-RED marker. Windows exact-repository RED, actual builds/HTTP, implementation/coverage, and HLDocS validator pending. No release or A acceptance. Detailed §4.16.19.


### I2-06-A-V01 Windows expected RED accepted (2026-12-30)

User-submitted PowerShell log on exact checkout c4cdb18783be50727fbd25a8d376151fcd08be82, Node v24.15.0, pnpm 9.15.9. UNIT 31 tests, 31 expected failures, exit 1, 4329.2746 ms; FOUNDATION 13 tests, 13 expected failures, exit 1, 888.399 ms. Both pass/cancelled/skipped/todo zero. All 44 unique numbered IDs match the approved cases; all error lines are the exact TARGET_NOT_IMPLEMENTED marker. Both Expected RED PASS and final GC-R01-I2-06-A-V01: PASS observed. Evidence root Backups/hakomokuroku/GC-R01-I2-06-A-V01/20261230-034443-039 (UNIT-red.log, FOUNDATION-red.log, temp). Retained files not separately inspected. Expected RED gate accepted, not actual build/HTTP, authentication, implementation GREEN or coverage. A-V02 implementation requires approval; preserve 31 unit cases and four metrics at 100%, existing 33/36 and 129/17 regression and typecheck, followed by A-V03 actual dual builds and 6+13 cases. No overall A/I2 or release acceptance. HLDocS validator not run. Detailed §4.16.20.


### I2-06-A-V02 implementation / limited local GREEN (2026-12-30)

Approved b47ba01479b480fe0c7989c1296e2832102d8e1f. Implement test-only foundation with fixed runtime profiles, canonical owner/database separation, one-time build and witness install, private child registry/partial rollback/restart, bounded per-child/stream exact-byte late scan, independent state/HTTP/witness oracle. Extend V04 harness compatibly with real PID/startId/close evidence and capture-failure cleanup. Existing six V04 acceptance assertions, 145 old scenario names/IDs, production code/schema/SQL/lockfile unchanged. Explicit --foundation selects only six mapped safety cases before any legacy startup; --list non-executing; unconnected names rejected with FOUNDATION_SCENARIO_NOT_CONNECTED. Selected selftest registers exactly requested cases; default 13 unchanged; safe summary persisted under owned root. Additional numbered unit branches U01-07, U02-06–10, U03-09–11, U04-06–08, U05-08–10 (15 additions; total 46; original 31 assertions preserved).
Synthetic Linux Node v24.24.0: 46/46 unit PASS, no fail/cancel/skip/todo, V8 line/branch/function 100% for new foundation with threshold 100 exit 0; not equivalent to four Istanbul metrics. Existing isolation Node 31/33, two known host uv_interface_addresses prerequisite errors (S03-P/S03-a), exit 1; Windows recheck needed. CLI lists 145 and six exact IDs; disconnected name rejected, selected direct path with missing proof commit/root rejects before build (one registered case). Syntax checks PASS. Vitest/Istanbul, 129/17, typecheck not available locally (dependencies absent). Windows A-V02 gate: Node 46, Vitest 46, new target four metrics 100%; existing Node33/Vitest36 six targets 100%, I1 129/17 seven targets 100%, tsc. Keep separate logs and coverage under owned Backups root/temp with exact HEAD. A-V03 actual build/HTTP 6+13 remains pending. No A/I2 or release acceptance. Detailed §4.16.21. HLDocS validator not run.


### I2-06-A-V02 Windows collection failure / compatibility fix (2026-12-30)

Windows log at d30b648ecc835c0dbe801153c38b626447c73ffd, Node v24.15.0, pnpm 9.15.9: A-V02-01 46/46 pass, zero fail/cancel/skip/todo, 8031.8139 ms, exit 0. A-V02-02 Vitest 2.1.9 / Vite 5.4.21: both suites fail at collection with Failed to load url sqlite (resolved id: sqlite), 0 tests, exit 1. A-V02-03–07 not run; Windows Istanbul coverage unmeasured. Retained evidence files not separately inspected.

Use native Node createRequire(import.meta.url) for node:sqlite in foundation and extra-cases only. Preserve static target import for Istanbul, fixed dependencies, all 46 contracts and four 100% thresholds. No production/schema/migration/lockfile changes. Synthetic Linux Node v24.24.0: syntax checks, 46/46 pass, zero fail/cancel/skip/todo, 885.280127 ms, V8 lines/branches/functions 100%, exit 0. Vitest unavailable locally; collection fix and four Istanbul metrics require Windows rerun. Repeat all seven A-V02 steps with exact new HEAD and fresh owned Backups root/temp. A-V02 remains unaccepted, A-V03 not run; other gates remain closed. HLDocS validator not run. Detailed §4.16.22.


### I2-06-A-V02-D01–D06 Windows hang diagnosis / initialization-order change (2026-12-31)

User logs at 11c8a17f3f247818f132003c5f83c918ba16f349: Node 46/46 pass, 7301.1988 ms, exit 0; Vitest with Istanbul stalls after RUN, interrupted. D01 without coverage also stalls (90 s, interrupted); D02 existing schema suite 5/5 pass, 501 ms, exit 0; D03 collection-only shows RUN but no result/exit; D04 native SQLite load passes, then async fixture read stalls; D05 same fixture sync/async before SQLite, SQLite load, sync/async after SQLite all five checkpoints pass (1/1 test, 437 ms, exit 0). Evidence under Backups/hakomokuroku/GC-R01-I2-06-A-V02-D01–D05, individual timestamp roots; retained files not separately inspected. Initialization order is a hypothesis, not a confirmed root cause.

Approved A: D06 moves the existing async fixture read before native SQLite load in foundation and extra-cases only. Static target import, all 46 assertions/IDs, fixed dependencies and four 100% thresholds preserved. Synthetic Linux Node v24.24.0: syntax checks, 46/46 pass, zero fail/cancel/skip/todo, 645.465039 ms, V8 lines/branches/functions 100%, exit 0. Windows D06 exact new HEAD, fresh dedicated Backups root/temp, two specs without coverage, require 46/46 and exit 0; interrupt if no progress for 90 s. Formal seven-step A-V02 gate including four Istanbul metrics still required; V03 not entered, HLDocS validator not run. Detailed §4.16.23.


### I2-06-A-V02-D06–D09 collection hang / synchronous inventory and deferred SQLite (2026-12-31)

User logs at 642a79118b0454919efd6c39f62fa9c93dad896d: D06 no-coverage new suites stall despite initialization order change; D07 one worker and no file parallelism also stalls; D08 diagnostic stops after top-level async fixture read START before SQLite or actual module imports. No test results/exit reported; trace contents not presented, retained files not separately inspected. D05 callback-mode read passed; module initialization async I/O is a suspect, not a proven internal root cause.

Approved D09: replace only the fixed inventory top-level read with readFileSync in foundation, basic cases and extra cases; defer native SQLite createRequire until installWitness (after async SQL read) and makeDb (after owned fixture preparation). Keep all other async operations, 46 IDs/assertions, static Istanbul target import, dependencies and four 100% thresholds unchanged. Synthetic Linux Node v24.24.0: syntax/diff check, 46/46 pass, zero fail/cancel/skip/todo, 632.141016 ms, V8 lines/branches/functions 100%, exit 0. Windows D09 exact new HEAD and fresh dedicated Backups root/temp: two specs without coverage, require 46/46 and exit 0; stop with no progress after 90 s. Formal seven-step A-V02 and four Istanbul metrics still pending; V03 not entered; HLDocS validator not run. Detailed §4.16.24.


### I2-06-A-V02-D09–D13 live Vite code-frame loop diagnosis / fixed dynamic import (2026-12-31)

User logs at b787a84233b84df8283cc38b1b25a81f1aeb5715: D09 stalled after RUN; D10 threads with one worker and no file parallelism also stalled. D11 process sampling PID 56540 showed ~10.52 s user CPU in ~10.59 s wall time, unchanged read/write counters, idle pnpm/esbuild, one running thread. D12 inspector pause/backtrace identified Vite 5.4.21 generateCodeFrame at dep-BK3b2jBa.js:17011, called by import analysis transform (64520/64367). count=2743, end=2791; source tail matches computed import in test-support. Vite's out-of-range continue leaves count unchanged while end>count; upstream v5.4.21 importAnalysis.ts confirms code-frame generation for unanalyzable dynamic import warnings (known report https://github.com/vitejs/vite/issues/15076). Exact source offset/EOL cause unverified. Debugger source/j unavailable, cont returned ECONNRESET; no normal D10 exit established. Earlier SQLite/async-I/O hypotheses superseded as primary cause.

Approved D13 changes only test-support's computed dynamic import to fixed sibling literal dynamic import after existing identity checks; remove unused pathToFileURL. Preserve expected RED, 46 assertions/IDs, static target import for Istanbul, fixed dependencies and four 100% thresholds. Retain D06/D09 changes pending reevaluation. Synthetic Linux Node v24.24.0: syntax/diff check, 46/46 PASS, 521.639914 ms, V8 three metrics 100%, exit0. Separate absent-target synthetic checkout preserves original 31/13 expected RED (exit1 each, only TARGET_NOT_IMPLEMENTED, zero pass/cancel/skip/todo). Windows D13 exact new HEAD, dedicated Backups root/temp, two specs without coverage using default pool, require 46/46 and exit0. Formal A-V02 seven-step gate remains pending, V03 not entered, HLDocS validator not run. Detailed §4.16.25.


### I2-06-A-V02-D13 PASS / D14 remove provisional changes (2026-12-31)

User Windows log at 8048e9fdabcd8ade53d19dbe55ce77f665a2e863: Vitest 2.1.9, default pool, no coverage, 2/2 suites and 46/46 tests PASS, 7.21 s (tests 9.14 s, collect 131 ms), exit 0; evidence Backups/hakomokuroku/GC-R01-I2-06-A-V02-D13/20261231-094822-399/vitest.log. D13 passes, fixed import resolves observed hang; no independent inspection of retained files. Approved D14 restores only the three foundation/basic cases/extra cases blobs from 11c8a17f3f247818f132003c5f83c918ba16f349, preserving native SQLite require, D13 fixed literal import, static instrumentation, exact-source checks, all 46 contracts, dependencies and four 100% thresholds. Synthetic Linux Node v24.24.0: syntax/diff check, 46/46 PASS, zero fail/cancel/skip/todo, 661.157881 ms, V8 three metrics 100%, exit0. Windows D14 exact new HEAD, dedicated Backups root/temp, unchanged two specs/default pool/no coverage, require 46/46 and exit0. PASS confirms provisional D06/D09 changes unnecessary for this gate; NG prompts evaluation of restoring D13. Formal A-V02 seven-step gate remains unaccepted; V03 not entered; HLDocS validator not run. Detailed §4.16.26.


### I2-06-A-V02-D14 PASS / resume formal A-V02 (2027-01-01)

User Windows log at 1f498af89116ca4ac4a85d8a03f13eb3dd1d7ff5: Vitest 2.1.9, default pool, no coverage, 2/2 suites and 46/46 tests PASS, 8.22 s (transform 75 ms, collect 147 ms, tests 10.08 s), exit 0. Evidence root: Backups/hakomokuroku/GC-R01-I2-06-A-V02-D14/20270101-073220-733; retained files not independently inspected. D14 passes; D06/D09 provisional initialization changes are unnecessary for this gate, keep restored state with native SQLite createRequire and D13 fixed literal dynamic import, identity preflight and static instrumentation. No further code, dependency or assertion changes.

Resume formal A-V02-01 through 07 at exact HEAD in a fresh dedicated Backups root/temp: Node 46/46, Vitest 46/46 and four Istanbul metrics 100% for foundation, existing Node 33/33, Vitest 36/36 and six existing targets 100%, I1 regression 129/129 and seven existing targets 100%, owned SQLite 17/17 (one repeat), type check exit0. D14 did not measure coverage; A-V02 remains unaccepted, V03 not entered, prior acceptances unchanged, HLDocS validator not run. Detailed §4.16.27.


### I2-06-A-V02 Windows formal verification accepted (2027-01-01)

User Windows evidence at exact commit 7253f0d126b05a74d697045ed48cf9fbc32ddd13, Node v24.15.0, pnpm 9.15.9, Vitest 2.1.9, Istanbul. Initial A-V02-01 (root 20270101-073746-009) failed all 46 with Checkout identity mismatch (exit1) because command omitted proof environment setup; no implementation change. Corrected command sets/restores MFA_I2_PROOF_ROOT/COMMIT. Formal evidence root Backups/hakomokuroku/GC-R01-I2-06-A-V02/20270101-074011-611; retained files not independently inspected. 01: 46/46 PASS, no fail/cancel/skip/todo, 8063.1835 ms, exit0. Initial 02: 2 suites/46 PASS, 9.50 s, exit0 but empty coverage (0% display), NG. Vitest v2.1.9 default test?(s)/** excludes target under tests. Explicit CLI --coverage.exclude=**/node_modules/** with unchanged exact includes, all=true, perFile=true and four 100% thresholds; require exact file set in coverage-final.json (empty/missing/extra targets fail regardless of exit0). No shared config or dependency change. 02-R1: 2 suites/46 PASS, 10.44 s, 1/1 target, four metrics 100%, CoverageTargetCheck PASS, exit0.

03: Node isolation 33/33, zero fail/cancel/skip/todo, 8671.8547 ms, exit0. 04: 2 suites/36 PASS, 10.31 s, 6/6 exact targets each four metrics 100%, exit0. 05: I1 9 suites/129 PASS, 7/7 exact targets each four metrics 100%, exit0. 06: owned isolated.db under dedicated root/temp, schema sync, 17/17 one iteration, 24.87 s, exit0. 07: tsc --noEmit --incremental false, exit0. All seven steps accepted, 307/307 executions including duplicate Node/Vitest contracts, 14 exact coverage targets each four metrics 100%. Baseline data, module type and Prisma deprecation warnings do not alter acceptance; no dependency changes. Hang did not recur. A-V03 real normal/instrumented builds, existing V04 6 and A 13 real HTTP cases not run; overall A/B–E/I2/I3/I4, production migration/GC/publication remain unaccepted. HLDocS validator not run. Detailed §4.16.28.


### I2-06-A-V03-01 D01–D09 diagnosis / short physical root retry (2027-01-02)

User Windows evidence at 8b93f6caeed5230c8164f4c2ad5845308937e1c9, Node v24.15.0/pnpm 9.15.9. Initial tracked status listed eight historical migrations modified despite empty unstaged/staged diffs. D01 all 11 HEAD/index/raw/filtered identities match; D02 refresh exit1; approved D03 backed up index, registered only eight matching paths, pre/post 11/11 identities, unchanged index entries, empty staged diff, zero tracked changes. Exact Git status anomaly cause unconfirmed. Evidence Backups/hakomokuroku/GC-R01-I2-06-A-V03-01-D03/20270101-193532-055/verification.log.

Initial A-V03-01 evidence Backups/hakomokuroku/GC-R01-I2-06-A-V03/20270101-193707-380: normal dependencies/generate/migrate PASS; Next build FAIL, shared prerequisite failed all six (0 PASS, zero cancelled/skipped/todo, 241966.942 ms, exit1); instrumented build and real HTTP not reached. D04 fresh isolated normal stage/dependencies/Prisma PASS, Next FAIL STATIC_GENERATION_ERROR (4449 bytes, secret scan PASS). D05 same owned root Next 14.2.5 build exit1, no timeout/launch failure, 10965 bytes, secret scan PASS, failed page data collection /api/user/icon. D06 compiled module load only exit1, 412 bytes, secret scan PASS, generated Prisma 6.18.0 default.js #main-entry-point ERR_PACKAGE_IMPORT_NOT_DEFINED. D07 PowerShell reports isolated generated files missing; D08 Node reads both normal/extended paths successfully, matching manifest/default/schema SHA256, imports map present; index.js difference not established as causal. Development vs isolated physical default.js lengths 185/268 and package.json 187/270: development resolves, isolated fails with both path forms. D09 same isolated files: physical 268 fails, mapped direct Q: 146 resolves, mapped application resolves back to physical 268 and fails. D08/D09 diagnostic exit0, not build acceptance. Strong evidence of physical-path-dependent import resolution failure; other build issues not excluded. Retained files not independently inspected.

Approved: allocate a new short physical root directly under Backups/hakomokuroku (A3-001, A3-002, etc.; never reuse), proof-manifest.json records formal verification ID/step/exact commit/root/time; set and restore TEMP/TMP/TMPDIR to owned root/temp and MFA_I2_PROOF_ROOT/COMMIT to owned root/exact HEAD. No SUBST, extended path workaround, source/dependency/schema/migration/lockfile/contract changes, or deletion of old evidence/untracked files. Check free space first (last 4,594,855,936 bytes; provisional 4 GiB minimum is an operational guard, not a capacity guarantee); stop for user review if insufficient. Rerun A-V03-01 on exact new HEAD, require all six PASS, zero fail/cancel/skip/todo, exit0 before A-V03-02 (13 cases). Prior I1/I2-04/I2-05/A-V02 acceptance retained; overall A-V03/A/B–E/I2/I3/I4, production migration/GC/publication unaccepted. HLDocS validator not run. Detailed §4.16.29.


### I2-06-A-V03-01-R1 Windows PASS / proceed to A-V03-02 (2027-01-02)

User Windows log at 2ce5bb5e41a9417fae85b4d5d6f5ecf5a701c79c, Node v24.15.0/pnpm 9.15.9, evidence Backups/hakomokuroku/A3-001 (manifest, A-V03-01.log, owned temp and isolated outputs; retained files not independently inspected). Free bytes before 14,960,615,424, after 13,250,170,880 (difference 1,710,444,544). Both normal/instrumented pinned pnpm, dependencies, Prisma generate/migrate deploy and Next build PASS; S01-R1, S02-R1, S07-R1, S08-R1/R2/R3 6/6 PASS, zero fail/cancel/skip/todo, 333828.655 ms, exit0, TestCountCheck PASS. A-V03-01-R1 accepted; short physical root workaround empirically effective for both builds and six existing cases. No source/dependency/schema/migration/lockfile/contract changes.

Next approved A-V03-02: node --test --test-reporter=tap apps/web/tests/mfa-i2-http-foundation.selftest.mjs, no selection arguments, one iteration, 13/13. Exact new HEAD, fresh short physical root A3-002 or later, owned temp, provisional 4 GiB free-space guard, restore environment, retain previous evidence. Require independent dual builds/DBs, real HTTP, owned child closure and safe capture; foundation-summary.json pass, activeChildren=0, closedStreams=runtimeChildren*2, retainedBytes=0; zero fail/cancel/skip/todo, exit0. Overall V03/A/B–E/I2/I3/I4, production migration/GC/publication unaccepted. Prior I1/I2-04/I2-05/A-V02/A-V03-01 acceptance retained. HLDocS validator not run. Detailed §4.16.30.


### I2-06-A-V03-02 PASS / phase A acceptance (2027-01-02)

User Windows log at 9ff230817992e7bf24668ea4f93e66dc3fb9d236, Node v24.15.0/pnpm 9.15.9. Evidence Backups/hakomokuroku/A3-002 (manifest, A-V03-02.log, owned temp, i2-next-proof-CHDPSJ/foundation-summary.json and isolated outputs; retained files not independently inspected). Free bytes before 13,447,282,688, after 11,486,511,104, difference 1,960,771,584. Both normal/instrumented pinned pnpm, frozen dependencies, Prisma generate/migrate deploy and Next build PASS. 13/13 one iteration (S07-A01/A04–A06, S08-A02/A03/A07–A09/A10a/A10b/A11/A12), zero fail/cancel/skip/todo, 318374.7613 ms, exit0, TestCountCheck PASS. SummaryCommit matches, SummaryPass=True, ActiveChildren=0, RuntimeChildren=15, ClosedStreams=30, RetainedBytes=0, LifecycleCheck and FoundationSummaryCheck PASS. Module type warning does not invalidate acceptance; no dependency/package configuration change.

A-V03 and I2-06-A accepted against §4.16.18/28/30: A-V01 expected RED 31+13, A-V02 seven steps (307 executions including duplicates, 14 exact Istanbul targets each four metrics 100%, typecheck), A-V03-01-R1 existing 6/6 and A-V03-02 new 13/13 (reported separately). GitHub comparison from A-V02 commit 7253f0d126b05a74d697045ed48cf9fbc32ddd13 to 9ff2308 confirms only three documentation files changed; implementation/dependencies/schema/migrations/lockfile/test contracts unchanged.

Scope: isolated normal/instrumented builds and DBs, independent children sharing instrumented DB for sequential Recovery Code authentication, HTTP/Cookie/DB/W invariants, owned stop/restart, 145-item inventory preserved and six safety selections connected, known synthetic exact-byte and retrospective log scanning. Not proof of unknown/transformed secret non-exposure, all 145 executions, post-admission wait, concurrent races, final clock/retry/fatal/crash/reissue, full TOTP or actual upgrade. Prior I1/I2-04/I2-05 retained; B–E/overall I2/I3/I4/production migration/GC/publication unaccepted. HLDocS validator not run. Next: confirm I2-06-B admission-boundary detailed requirements/design and numbered tests per approved §4.16.17 order; await user confirmation before B work. Preserve short physical evidence roots/manifests and all prior evidence. Detailed §4.16.31.


### I2-06-B admission boundary / concurrency detailed design proposal (2027-01-02)

Reviewed develop c3d47f58ea5310b817657b80a4aa302dbc4076de: login/totp API 7.1–7.7, current route/policy/writer, inert/instrumented adapter, gate/files/listener/harness, A foundation and legacy snapshot runner/145 inventory/oracles. Add the test-only post-admission wait after coherent read transaction resolution and candidate classification, before the writer helper; preserve public API, database schema/migrations and existing auth decisions. Recommended: one-use capability grants request-local non-transferable context, fixed owned phase fixture pre/post/both (absent preserves V04 pre contract), atomic claim and separate phase markers, finite wait/cancellation/cleanup, independent writer and immutable candidate proof, A ownership and exact-byte log guard. No production control state or candidate information in markers. Detailed §4.16.32 B-REQ-01–08; 12 new boundary cases, 70 existing cases (11 races, 54 guards, 4 lock order, 1 pre-admission), B-U01–05, B-V01 test-first RED / V02 GREEN + four 100% coverage metrics and regressions / V03 actual dual builds, existing V04 six and A thirteen, new B12 and existing B70 separately. Preserve 145 IDs; explicit B selection only, no fallback; fixed-clock/retry/fault C, reissue D, final regression E. Use fresh short physical Backups roots, manifests, owned temp. Proposed phase/marker/CLI designs and counts await approval; no code/tests executed or changed, HLDocS validator not run. Prior A/I1/I2-04/I2-05 accepted; B–E/overall I2/I3/I4/production migration/GC/publication unaccepted.
