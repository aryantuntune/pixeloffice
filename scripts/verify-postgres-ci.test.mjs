import assert from "node:assert/strict";
import test from "node:test";
import { verifyPostgresReport } from "./verify-postgres-ci.mjs";

const expectations = {
  "src/repositories/postgres-user.live.test.ts": ["no database CREATE privilege", "concurrent contracts"],
  "src/repositories/user-repository.contract.test.ts": ["PostgresUserRepository"],
  "src/maps/layout-repository.contract.test.ts": ["disposable PostgreSQL database", "concurrent COMMIT"],
  "src/maps/layout-processes.test.ts": ["connection loss in postgres"],
  "src/persistence/maintain-users.live.test.ts": ["isolated user schema maintenance", "restores uniqueness"],
  "src/auth/authority/office-authority.postgres.test.ts": ["disposable local PostgreSQL office authority contract"],
  "src/auth/authority/office-authority-schema.postgres.test.ts": [
    "accepts the exact reviewed migration and preserves fresh and allocated sequence state",
    "orders actual bigint revisions numerically across digit boundaries and refuses a colliding sequence rewind",
    ...Array.from({ length: 18 }, (_, i) => "other verified schema case " + i),
  ],
  "src/auth/authority/office-authority-contention.postgres.test.ts": ["real concurrent owner changes", "rolled-back authority write"],
  "src/auth/calendar/owned-calendar-grants.postgres.test.ts": [
    "installs both reviewed migrations while preserving the unchanged exact authority schema attestation",
    "skips orphan candidates with a bounded cursor and never reattaches an old grant after fresh admission",
    "atomically binds accepted grants to stable subject and latest owner-specific intent, denies stale disconnect",
    "atomically excludes disabled and superseded authority revisions from grants and paged index",
    "rolls back a real grant write when the initiating owner retires before commit dispatch",
    "serializes actual concurrent grant intent CAS through the durable authority subject lock",
    "fails closed when encrypted storage is corrupted, never accepting plaintext as a legacy migration",
  ],
  "src/auth/calendar/owned-calendar-grant-schema.postgres.test.ts": [
    "accepts the exact grant schema and unmodified authority schema without reading or changing private synthetic rows",
    "rejects malformed grant catalog: unexpected cross-table FK",
    "rejects malformed grant catalog: broadened partial predicate",
    "rejects malformed grant catalog: extra dropped column",
    "rejects noncanonical search path and temporary shadows without reading the temporary relation",
    ...Array.from({length:14},(_,i)=>"other grant catalog case "+i),
  ],
  "src/deployment/admission-gate.test.ts": ["blocks actual HTTP, matchmaking and raw websocket upgrades", "lingering open permit"],
  "src/deployment/startup-durable.postgres.test.ts": ["held migration startup", "held identity startup", "held layout startup"],
};
const fixture = () => ({
  success: true, numTotalTests: 12, numPendingTests: 0, numTodoTests: 0, numFailedTests: 0,
  testResults: Object.entries(expectations).map(([path, names]) => ({
    name: "/fixture/server/" + path, assertionResults: names.map(fullName => ({ status: "passed", fullName })),
  })),
});
test("accepts only a report which includes all named real PostgreSQL cases", () => {
  assert.equal(verifyPostgresReport(fixture()).length, 12);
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
  const omitted = fixture(); omitted.testResults.pop();
  assert.throws(() => verifyPostgresReport(omitted), /Missing executed/);
});
