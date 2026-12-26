import assert from "node:assert/strict";
import test from "node:test";
import { verifyPostgresReport } from "./verify-postgres-ci.mjs";

const liveLayoutCases = [
  "round-trips valid own prototype-like anchor groups through draft and publication",
  "rejects unsupported submitted layout fields before replacing any draft",
  "refuses to read or replace incompatible stored drafts and preserves CAS precedence",
  "does not replace or expose an explicitly unsupported stored schema version",
  "refuses incompatible historical restore without projecting or overwriting its document",
  "refuses incompatible active startup without registering a process",
  "refuses a null active document as unreadable rather than serving a replacement seed",
  "checks current stored active before new publication and reconciliation while keeping receipt replay metadata-only",
  "refuses a corrupt published envelope without admitting or adding a process registration",
  "checks canonical legacy defaults against metadata rather than discarding legacy document data",
];
const exactLayoutCases = liveLayoutCases
  .map(name => "layout repository on a disposable PostgreSQL database " + name);
const layoutOwnershipCases = [
  "rejects real T layout checkout before read or transaction SQL and discards only that socket",
  "rejects real E layout checkout before read or transaction SQL and discards only that socket",
  "rejects real in-flight I layout checkout before read or transaction SQL and discards only that socket",
];

const expectations = {
  "src/repositories/postgres-user.live.test.ts": ["no database CREATE privilege", "concurrent contracts"],
  "src/repositories/user-repository.contract.test.ts": ["PostgresUserRepository"],
  "src/maps/layout-repository.contract.test.ts": ["disposable PostgreSQL database", "concurrent COMMIT", ...exactLayoutCases, ...layoutOwnershipCases],
  "src/maps/layout-processes.test.ts": ["connection loss in postgres"],
  "src/persistence/maintain-users.live.test.ts": ["isolated user schema maintenance", "restores uniqueness"],
  "src/auth/authority/office-authority.postgres.test.ts": ["disposable local PostgreSQL office authority contract"],
  "src/auth/authority/office-authority-schema.postgres.test.ts": [
    "accepts the exact reviewed migration and preserves fresh and allocated sequence state",
    "orders actual bigint revisions numerically across digit boundaries and refuses a colliding sequence rewind",
    ...Array.from({ length: 18 }, (_, i) => "other verified schema case " + i),
  ],
  "src/auth/authority/office-authority-contention.postgres.test.ts": ["real concurrent owner changes", "rolled-back authority write"],
  "src/auth/authority/bound-office-authority-storage.postgres.test.ts": [
    "attests both actual schemas on the strict enterprise pool without allocating a revision",
    "rejects the wrong actual database or login role despite a valid separate restricted role",
    "rejects a real session_user and current_user mismatch before private queries",
    "rejects an actual alternate base search path or expected schema without repinning the checkout",
    "rejects a real temporary relation shadow even when the pinned base path is unchanged",
    "rejects an already-open or failed actual prior transaction before startup SQL and never commits its sentinel",
    "rejects an already-open or failed actual prior transaction before runtime SQL and destroys only that socket",
    "rejects a released actual in-flight query even while its last transaction status byte is idle",
    "rejects a replaced actual authority relation and sequence even with the reviewed catalog shape",
    "rejects a replaced actual users relation and invitation sequence rather than accepting a stale identity receipt",
    "does not acknowledge or replay a real committed authority write whose driver receipt crosses the deadline",
    "retains a real late checkout reservation until exact client destruction and permits a later fresh checkout",
    "observes one actual current own registration on the same strict Database without changing it",
    "denies a different genuine Database object with the same DSN and memory/legacy layouts before observation",
    "retires on a confirmed actual not-sole registry and never revives after the other process drains",
    "returns actual advisory try-lock busy without registry queries and re-observes only after release",
    "admits a same-shape copied token before first proof but terminally refuses replacement after the first pin",
    "pins actual primary-key identity independently of the same registry table",
    "refuses actual concurrent in-place index DDL after the locked catalog receipt before membership can confirm sole",
    "refuses actual registry catalog mutation without a data SELECT: extra column",
    "refuses actual registry catalog mutation without a data SELECT: dropped column",
    "refuses actual registry catalog mutation without a data SELECT: extra index",
    "refuses actual registry catalog mutation without a data SELECT: row security",
    "refuses actual registry catalog mutation without a data SELECT: policy without RLS",
    "refuses actual registry catalog mutation without a data SELECT: same-name view",
    "rejects a genuine temporary namespace shadow before any registry observation",
    "rejects a genuine wrong base search path before any registry observation",
    "rejects a genuine wrong current role before any registry observation",
    "fails terminally on an actual NOWAIT relation lock conflict instead of waiting or reading data",
    "local drain during a held actual COMMIT receipt refuses sole and still releases the exact own registration",
    "does not report sole from a real committed read whose receipt crosses its bounded deadline",
    "strictly seeds exact canonical active and draft in the same real original registration transaction",
    "allows only one cooperating actual strict initializer and a fresh owner after exact release",
    "denies structural and cross-database strict claims synchronously and consumes exact binding and owner once",
    "refuses existing actual ordinary registration before seed or mutation and never removes it",
    "refuses actual strict advisory lock contention without registered or seeded mutation",
    "refuses actual strict relation lock contention without registered or seeded mutation",
    "refuses actual strict registry write privilege loss before reading membership or mutating",
    "rolls back actual strict seed whose canonical readback was altered by a fixture-only trigger",
    "rolls back actual strict seed when only the relational draft name diverges",
    "refuses actual incompatible active geometry without registering or projecting it",
    "rejects actual strict dirty T checkout before any SQL or prior-borrower commit",
    "rejects actual strict dirty E checkout before any SQL or prior-borrower commit",
    "refuses actual strict original registry replacement before first observation and never deletes the copied token",
    "cancels strict startup before actual COMMIT dispatch and rolls back registration",
    "retains only stopping exact ownership after local cancellation during a held actual committed receipt",
    "does not adopt or automatically remove a real strict committed registration whose receipt is late",
    "strict exact never-exposed release preserves unrelated actual registration and refuses missing own token",
    "never repeats a real exact strict removal after its committed receipt crosses the deadline",
    "claims one genuine committed owner, fences retained repository references and bootstraps an actual empty subject read",
    "refuses managed ownership after actual ordinary subject use both in flight and settled",
    "refuses initial managed observation under a real layout lock and preserves the exact cleanup capability",
    "retires the managed lifetime after a second real process registers and preserves that unrelated token",
    "requires a stopped owner and a quiescent real subject checkout before exact never-exposed removal",
    "preserves registration when a real committed access change loses acknowledgement during synchronous retirement",
    "does not dispatch a managed INSERT after the actual locked admission read crosses ownership expiry",
    "does not dispatch a managed UPDATE after the actual target read crosses ownership expiry",
    "does not dispatch a managed COMMIT after an actual insert crosses ownership expiry",
    "never adopts or replays a late real managed mutation COMMIT and keeps exact removal ineligible",
  ],
  "src/auth/calendar/owned-calendar-grants.postgres.test.ts": [
    "installs both reviewed migrations while preserving the unchanged exact authority schema attestation",
    "skips orphan candidates with a bounded cursor and never reattaches an old grant after fresh admission",
    "proves exact unexpired owner intent without mutating the real durable grant row",
    "invokes the real mutation fence only for matched changes and refuses a retired owner before any write",
    "atomically binds accepted grants to stable subject and latest owner-specific intent, denies stale disconnect",
    "atomically excludes disabled and superseded authority revisions from grants and paged index",
    "rolls back a real grant write when the initiating owner retires before commit dispatch",
    "serializes actual concurrent grant intent CAS through the durable authority subject lock",
    "fails closed when encrypted storage is corrupted, never accepting plaintext as a legacy migration",
  ],
  "src/auth/calendar/owned-calendar-grant-schema.postgres.test.ts": [
    "pins the actual running PostgreSQL 16 version in both catalog receipts",
    "accepts the exact grant schema and unmodified authority schema without reading or changing private synthetic rows",
    "rejects malformed grant catalog: missing grant relation",
    "rejects malformed grant catalog: extra dropped column",
    "rejects malformed grant catalog: wrong column type",
    "rejects malformed grant catalog: nullable authority revision",
    "rejects malformed grant catalog: unexpected column default",
    "rejects malformed grant catalog: missing subject PK",
    "rejects malformed grant catalog: weakened subject bound",
    "rejects malformed grant catalog: unvalidated ciphertext bound",
    "rejects malformed grant catalog: unexpected cross-table FK",
    "rejects malformed grant catalog: missing connected index",
    "rejects malformed grant catalog: broadened partial predicate",
    "rejects malformed grant catalog: wrong index collation",
    "rejects malformed grant catalog: extra index",
    "rejects malformed grant catalog: row security",
    "rejects malformed grant catalog: policy without current RLS",
    "rejects malformed grant catalog: custom trigger",
    "rejects malformed grant catalog: missing grant update privilege",
    "rejects noncanonical search path and temporary shadows without reading the temporary relation",
  ],
  "src/deployment/admission-gate.test.ts": ["blocks actual HTTP, matchmaking and raw websocket upgrades", "lingering open permit"],
  "src/deployment/startup-durable.postgres.test.ts": ["held migration startup", "held identity startup", "held layout startup",
    "company-only durable startup with disabled Calendar never connects to Redis",
    "refuses an occupied port, retires its own registration and successfully retries with sole authority",
    "preserves an unrelated confirmed process token on occupied-port startup failure",
    "retires its own registration after a synchronous invalid listener port exception",
    "refuses a static entry removed during held migration, retires only its own registration before any bind",
    "serves the exact readable static entry and preserves API routing and explicit API-only startup"],
  "src/deployment/runtime-readiness.postgres.test.ts": ["drops and stalls already-open PostgreSQL streams, closes ready admission and recovers only on a fresh real probe"],
};
const fixture = () => ({
  success: true, numTotalTests: Object.values(expectations).flat().length, numPendingTests: 0, numTodoTests: 0, numFailedTests: 0,
  testResults: Object.entries(expectations).map(([path, names]) => ({
    name: "/fixture/server/" + path, assertionResults: names.map(fullName => ({ status: "passed", fullName })),
  })),
});
test("accepts only a report which includes all named real PostgreSQL cases", () => {
  assert.equal(verifyPostgresReport(fixture()).length, 14);
  const skipped = fixture(); skipped.numPendingTests = 1;
  assert.throws(() => verifyPostgresReport(skipped), /skipped/);
  const misleading = fixture(); misleading.testResults[2].assertionResults[1].status = "pending";
  assert.throws(() => verifyPostgresReport(misleading), /Missing executed/);
  const memoryOnly = fixture(); memoryOnly.testResults[1].assertionResults[0].fullName = "InMemoryUserRepository";
  assert.throws(() => verifyPostgresReport(memoryOnly), /Missing executed/);
  const incompleteSchema = fixture();
  incompleteSchema.testResults.find(file => file.name.endsWith("office-authority-schema.postgres.test.ts")).assertionResults.pop();
  assert.throws(() => verifyPostgresReport(incompleteSchema), /Missing executed/);
  const incompleteGrants = fixture();
  incompleteGrants.testResults.find(file => file.name.endsWith("owned-calendar-grants.postgres.test.ts")).assertionResults.pop();
  assert.throws(() => verifyPostgresReport(incompleteGrants), /Missing executed/);
  const incompleteGrantSchema = fixture();
  incompleteGrantSchema.testResults.find(file => file.name.endsWith("owned-calendar-grant-schema.postgres.test.ts")).assertionResults.pop();
  assert.throws(() => verifyPostgresReport(incompleteGrantSchema), /Missing executed/);
  const replacedGrantSchema = fixture();
  const grantCases=replacedGrantSchema.testResults.find(file=>file.name.endsWith("owned-calendar-grant-schema.postgres.test.ts")).assertionResults;
  grantCases[1]={...grantCases[0]};
  assert.throws(()=>verifyPostgresReport(replacedGrantSchema),/Missing executed/);
  const substitutedRuntime = fixture();
  substitutedRuntime.testResults.find(file => file.name.endsWith("runtime-readiness.postgres.test.ts")).assertionResults[0].fullName = "synthetic reachability only";
  assert.throws(() => verifyPostgresReport(substitutedRuntime), /Missing executed/);
  const missingBind = fixture();
  const bindCases = missingBind.testResults.find(file => file.name.endsWith("startup-durable.postgres.test.ts")).assertionResults;
  bindCases.splice(bindCases.findIndex(result => result.fullName.includes("synchronous invalid listener port exception")), 1);
  assert.throws(() => verifyPostgresReport(missingBind), /Missing executed/);
  for (const marker of [
    "refuses a static entry removed during held migration, retires only its own registration before any bind",
    "serves the exact readable static entry and preserves API routing and explicit API-only startup",
  ]) {
    const missingStatic = fixture();
    const cases = missingStatic.testResults.find(file => file.name.endsWith("startup-durable.postgres.test.ts")).assertionResults;
    cases.splice(cases.findIndex(result => result.fullName === marker), 1);
    assert.throws(() => verifyPostgresReport(missingStatic), /Missing executed/);
  }
  const incompleteBound = fixture();
  incompleteBound.testResults.find(file => file.name.endsWith("bound-office-authority-storage.postgres.test.ts")).assertionResults.pop();
  assert.throws(() => verifyPostgresReport(incompleteBound), /Missing executed/);
  const replacedBound = fixture();
  const boundCases = replacedBound.testResults.find(file => file.name.endsWith("bound-office-authority-storage.postgres.test.ts")).assertionResults;
  boundCases[1] = { ...boundCases[0] };
  assert.throws(() => verifyPostgresReport(replacedBound), /Missing executed/);
  const disabledRedisMissing = fixture();
  const startupCases = disabledRedisMissing.testResults.find(file => file.name.endsWith("startup-durable.postgres.test.ts")).assertionResults;
  startupCases.splice(startupCases.findIndex(result => result.fullName.includes("disabled Calendar never connects to Redis")), 1);
  assert.throws(() => verifyPostgresReport(disabledRedisMissing), /Missing executed/);
  const omitted = fixture(); omitted.testResults.pop();
  assert.throws(() => verifyPostgresReport(omitted), /Missing executed/);
});

const layoutCases = report => report.testResults.find(file => file.name.endsWith("layout-repository.contract.test.ts")).assertionResults;
const layoutCoverageError = /Missing executed PostgreSQL coverage: src\/maps\/layout-repository\.contract\.test\.ts/;

test("requires each exact live layout compatibility case, not its in-memory twin", () => {
  for (const name of exactLayoutCases) {
    const omitted = fixture();
    const cases = layoutCases(omitted);
    const index = cases.findIndex(result => result.fullName === name);
    assert.notEqual(index, -1);
    cases.splice(index, 1);
    assert.throws(() => verifyPostgresReport(omitted), layoutCoverageError, "missing " + name);

    const memoryOnly = fixture();
    layoutCases(memoryOnly)[index].fullName = name.replace("on a disposable PostgreSQL database", "in memory");
    assert.throws(() => verifyPostgresReport(memoryOnly), layoutCoverageError, "memory replacement " + name);

    const renamed = fixture();
    layoutCases(renamed)[index].fullName = name + " (not the reviewed contract)";
    assert.throws(() => verifyPostgresReport(renamed), layoutCoverageError, "prefix-only match " + name);

    const repeated = fixture();
    layoutCases(repeated).push({ ...layoutCases(repeated)[index] });
    assert.throws(() => verifyPostgresReport(repeated), layoutCoverageError, "duplicate " + name);
  }
  const expanded = fixture();
  layoutCases(expanded).push({ status: "passed", fullName: "another independent layout repository case" });
  assert.equal(verifyPostgresReport(expanded).find(file => file.path.endsWith("layout-repository.contract.test.ts")).executed,
    exactLayoutCases.length + layoutOwnershipCases.length + 3);
});

test("requires each exact live layout transaction ownership regression", () => {
  for (const name of layoutOwnershipCases) {
    const missing = fixture();
    const index = layoutCases(missing).findIndex(result => result.fullName === name);
    assert.notEqual(index, -1);
    layoutCases(missing).splice(index, 1);
    assert.throws(() => verifyPostgresReport(missing), layoutCoverageError, "missing " + name);
    const renamed = fixture();
    layoutCases(renamed)[index].fullName = name + " (different contract)";
    assert.throws(() => verifyPostgresReport(renamed), layoutCoverageError, "renamed " + name);
    const duplicate = fixture();
    layoutCases(duplicate).push({ ...layoutCases(duplicate)[index] });
    assert.throws(() => verifyPostgresReport(duplicate), layoutCoverageError, "duplicate " + name);
  }
});
