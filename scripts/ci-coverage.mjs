// Check the actual Vitest assertions. Suite counters alone don't identify a
// skipped memory test in a file shared with the database job.
import { contractCases, repositoryFile } from "./postgres-cases.mjs";
import { postgresFiles, verifyPostgresReport } from "./verify-postgres-ci.mjs";

export class CoverageError extends Error {}

function requireResult(ok, message) {
  if (!ok) throw new CoverageError(message);
}

// A flattened name can hide which words belong to each suite and the title.
// The file is checked independently, before any of its assertions.
const identity = ({ ancestorTitles, title }) => JSON.stringify([ancestorTitles, title]);

export function countIdentities(cases) {
  const counts = new Map();
  for (const test of cases) {
    const key = identity(test);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function verifyTests(report, kind, root = process.cwd()) {
  const live = kind === "postgres";
  const workspace = live ? "server" : kind;
  requireResult(workspace === "server" || workspace === "client", "Unknown test workspace");
  requireResult(report?.success === true && Array.isArray(report.testResults) &&
    report.testResults.length > 0, "Missing or unsuccessful test results");
  const prefix = root.replaceAll("\\", "/") + "/" + workspace + "/";
  const seen = new Set();
  const files = new Map();
  let passed = 0, skipped = 0;
  for (const file of report.testResults) {
    const absolute = typeof file?.name === "string" ? file.name.replaceAll("\\", "/") : "";
    const path = absolute.slice(prefix.length);
    requireResult(absolute.startsWith(prefix) && path && !path.split("/").some(p => !p || p === "." || p === "..") &&
      !seen.has(path), "Invalid or duplicate test file");
    seen.add(path);
    requireResult(file.status === "passed" && Array.isArray(file.assertionResults) &&
      file.assertionResults.length > 0, "Missing or unsuccessful test file");
    const contract = workspace === "server" && postgresFiles.includes(path);
    if (live) requireResult(contract, "Unexpected PostgreSQL test file");
    const expected = contract ? countIdentities(contractCases(path, live)) : new Map();
    const counts = { passed: 0, skipped: 0 };
    for (const test of file.assertionResults) {
      requireResult(typeof test?.title === "string" && test.title.trim() &&
        Array.isArray(test.ancestorTitles) && test.ancestorTitles.every(t => typeof t === "string") &&
        test.fullName === [...test.ancestorTitles, test.title].join(" "), "Malformed test identity");
      const key = identity(test);
      const remaining = expected.get(key);
      if (remaining !== undefined) {
        requireResult(remaining > 0 && test.status === (live ? "passed" : "skipped"),
          "Duplicate or misclassified conditional test in " + path);
        expected.set(key, remaining - 1);
      } else {
        requireResult(test.status === "passed", "Unexpected skip, failure or pending test in " + workspace);
        // The opt-in repository suite replaces a single placeholder. Other
        // always-on memory tests in that file can grow independently.
        if (contract && path === repositoryFile) {
          requireResult(test.ancestorTitles[0] !== "UserRepository contract: PostgresUserRepository" &&
            !contractCases(path, false).some(c => identity(c) === key), "Unexpected repository contract substitution");
        }
      }
      counts[test.status]++;
    }
    if (contract) {
      requireResult([...expected.values()].every(n => n === 0), "Missing conditional coverage in " + path);
      files.set(path, counts);
    }
    passed += counts.passed;
    skipped += counts.skipped;
  }
  requireResult(workspace !== "server" || files.size === postgresFiles.length, "Missing database contract file");
  // Vitest counts every file plus nested suites. The JSON has no complete
  // suite tree, so only the file lower bound and reported totals are checkable.
  requireResult(passed > 0 && report.numTotalTests === passed + skipped && report.numPassedTests === passed &&
    report.numPendingTests === skipped && report.numTodoTests === 0 && report.numFailedTests === 0 &&
    report.numFailedTestSuites === 0 && report.numPendingTestSuites === 0 &&
    Number.isSafeInteger(report.numTotalTestSuites) && report.numTotalTestSuites >= report.testResults.length &&
    report.numPassedTestSuites === report.numTotalTestSuites, "Inconsistent Vitest report totals");
  if (live) verifyPostgresReport(report);
  return { passed, skipped, files };
}

export function verifyBrowsers(results) {
  requireResult(Array.isArray(results) && results.length === 2, "Missing browser results");
  return ["chromium", "webkit"].map(engine => {
    const row = results.find(r => r?.engine === engine);
    requireResult(row?.status === "PASS" && Number.isSafeInteger(row.planned) && row.planned > 0 &&
      row.planned === results[0].planned && row.passed === row.planned && row.executed === row.planned &&
      row.failed === 0, "Incomplete or failed " + engine + " coverage");
    return row;
  });
}
