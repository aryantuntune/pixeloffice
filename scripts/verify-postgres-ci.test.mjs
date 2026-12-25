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
  assert.equal(verifyPostgresReport(fixture()).length, 10);
  const skipped = fixture(); skipped.numPendingTests = 1;
  assert.throws(() => verifyPostgresReport(skipped), /skipped/);
  const misleading = fixture(); misleading.testResults[2].assertionResults[1].status = "pending";
  assert.throws(() => verifyPostgresReport(misleading), /Missing executed/);
  const memoryOnly = fixture(); memoryOnly.testResults[1].assertionResults[0].fullName = "InMemoryUserRepository";
  assert.throws(() => verifyPostgresReport(memoryOnly), /Missing executed/);
  const incompleteSchema = fixture();
  incompleteSchema.testResults.find(file => file.name.endsWith("office-authority-schema.postgres.test.ts")).assertionResults.pop();
  assert.throws(() => verifyPostgresReport(incompleteSchema), /Missing executed/);
  const omitted = fixture(); omitted.testResults.pop();
  assert.throws(() => verifyPostgresReport(omitted), /Missing executed/);
});
