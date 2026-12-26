// Vitest intentionally skips live suites in the normal zero-config unit job.
// This separate job is only green when every promised PostgreSQL suite really
// ran, including no-CREATE, durability and contention cases.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// These contracts also execute in memory. Require each exact PostgreSQL
// assertion name once; a similarly named memory case or duplicate cannot
// substitute for a missing durable-compatibility regression.
const layoutCompatibilityCases = [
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
].map(name => "layout repository on a disposable PostgreSQL database " + name);

const layoutOwnershipCases = [
  "rejects real T layout checkout before read or transaction SQL and discards only that socket",
  "rejects real E layout checkout before read or transaction SQL and discards only that socket",
  "rejects real in-flight I layout checkout before read or transaction SQL and discards only that socket",
];

const required = new Map([
  ["src/repositories/postgres-user.live.test.ts", ["no database CREATE privilege", "concurrent contracts"]],
  ["src/repositories/user-repository.contract.test.ts", ["PostgresUserRepository"]],
  ["src/maps/layout-repository.contract.test.ts", ["disposable PostgreSQL database", "concurrent COMMIT"]],
  ["src/maps/layout-processes.test.ts", ["connection loss in postgres"]],
  ["src/persistence/maintain-users.live.test.ts", ["isolated user schema maintenance", "restores uniqueness"]],
  ["src/auth/authority/office-authority.postgres.test.ts", ["disposable local PostgreSQL office authority contract"]],
  ["src/auth/authority/office-authority-schema.postgres.test.ts", [
    "accepts the exact reviewed migration and preserves fresh and allocated sequence state",
    "orders actual bigint revisions numerically across digit boundaries and refuses a colliding sequence rewind",
  ]],
  ["src/auth/authority/office-authority-contention.postgres.test.ts", ["real concurrent owner changes", "rolled-back authority write"]],
  ["src/auth/authority/bound-office-authority-storage.postgres.test.ts", [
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
  ]],
  ["src/auth/calendar/owned-calendar-grants.postgres.test.ts", [
    "installs both reviewed migrations while preserving the unchanged exact authority schema attestation",
    "skips orphan candidates with a bounded cursor and never reattaches an old grant after fresh admission",
    "proves exact unexpired owner intent without mutating the real durable grant row",
    "invokes the real mutation fence only for matched changes and refuses a retired owner before any write",
    "atomically binds accepted grants to stable subject and latest owner-specific intent, denies stale disconnect",
    "atomically excludes disabled and superseded authority revisions from grants and paged index",
    "rolls back a real grant write when the initiating owner retires before commit dispatch",
    "serializes actual concurrent grant intent CAS through the durable authority subject lock",
    "fails closed when encrypted storage is corrupted, never accepting plaintext as a legacy migration",
  ]],
  ["src/auth/calendar/owned-calendar-grant-schema.postgres.test.ts", [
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
  ]],
  ["src/deployment/admission-gate.test.ts", ["blocks actual HTTP, matchmaking and raw websocket upgrades", "lingering open permit"]],
  ["src/deployment/startup-durable.postgres.test.ts", ["held migration startup", "held identity startup", "held layout startup",
    "company-only durable startup with disabled Calendar never connects to Redis",
    "refuses an occupied port, retires its own registration and successfully retries with sole authority",
    "preserves an unrelated confirmed process token on occupied-port startup failure",
    "retires its own registration after a synchronous invalid listener port exception",
    "refuses a static entry removed during held migration, retires only its own registration before any bind",
    "serves the exact readable static entry and preserves API routing and explicit API-only startup"]],
  ["src/deployment/runtime-readiness.postgres.test.ts", ["drops and stalls already-open PostgreSQL streams, closes ready admission and recovers only on a fresh real probe"]],
]);
export function verifyPostgresReport(report) {
  if (report?.success !== true || !Array.isArray(report.testResults) || report.numTotalTests < 1 ||
      report.numPendingTests !== 0 || report.numTodoTests !== 0 || report.numFailedTests !== 0) {
    throw Error("Disposable PostgreSQL run failed or skipped at least one expected test");
  }
  const counts = [];
  for (const [path, markers] of required) {
    const file = report.testResults.find(entry => String(entry.name).replaceAll("\\", "/").endsWith("/" + path));
    const cases = file?.assertionResults;
    const minimum = path.endsWith("/office-authority-schema.postgres.test.ts") ? 20 :
      path.endsWith("/owned-calendar-grants.postgres.test.ts") ? 9 :
      path.endsWith("/owned-calendar-grant-schema.postgres.test.ts") ? 20 :
      path.endsWith("/bound-office-authority-storage.postgres.test.ts") ? 59 : 1;
    const exact = path.endsWith("/owned-calendar-grant-schema.postgres.test.ts") || path.endsWith("/owned-calendar-grants.postgres.test.ts") ||
      path.endsWith("/bound-office-authority-storage.postgres.test.ts") || path === "src/deployment/runtime-readiness.postgres.test.ts";
    if (!Array.isArray(cases) || cases.length < minimum || cases.some(result => result.status !== "passed") ||
        (exact && (cases.length !== markers.length || new Set(cases.map(result=>String(result.fullName))).size!==cases.length)) ||
        markers.some(marker => exact ? cases.filter(result=>String(result.fullName).includes(marker)).length!==1 :
          !cases.some(result => String(result.fullName).includes(marker))) ||
        (path === "src/maps/layout-repository.contract.test.ts" &&
          [...layoutCompatibilityCases, ...layoutOwnershipCases].some(name => cases.filter(result => result.fullName === name).length !== 1))) {
      throw Error("Missing executed PostgreSQL coverage: " + path);
    }
    counts.push({ path, executed: cases.length });
  }
  return counts;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = verifyPostgresReport(JSON.parse(readFileSync(process.argv[2], "utf8")));
    for (const { path, executed } of result) console.log(`${path}: ${executed} passed (zero skipped)`);
  } catch (error) {
    console.error("Disposable PostgreSQL verification failed:", error instanceof Error ? error.message : "invalid report");
    process.exitCode = 1;
  }
}
