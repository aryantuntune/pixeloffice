// Vitest intentionally skips live suites in the normal zero-config unit job.
// This separate job is only green when every promised PostgreSQL suite really
// ran, including no-CREATE, durability and contention cases.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { titleMarkers } from "./postgres-cases.mjs";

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
  titleMarkers("src/auth/authority/bound-office-authority-storage.postgres.test.ts"),
  titleMarkers("src/auth/calendar/owned-calendar-grants.postgres.test.ts"),
  titleMarkers("src/auth/calendar/owned-calendar-grant-schema.postgres.test.ts"),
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
export const postgresFiles = [...required.keys()];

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
      path.endsWith("/bound-office-authority-storage.postgres.test.ts") ? 49 : 1;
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
