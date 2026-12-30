import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runBrowsers } from "../client/browser/execute.mjs";
import { countIdentities, verifyBrowsers, verifyTests } from "./ci-coverage.mjs";
import { summarize } from "./ci-summary.mjs";
import { contractCases, contracts, repositoryFile } from "./postgres-cases.mjs";
import { postgresFiles } from "./verify-postgres-ci.mjs";

function result(title, status = "passed", ancestorTitles = []) {
  return { title, ancestorTitles, fullName: [...ancestorTitles, title].join(" "), status };
}

function report(kind) {
  const live = kind === "postgres";
  const side = live ? "server" : kind;
  const file = (path, cases) => ({ name: "/checkout/" + side + "/" + path, status: "passed", assertionResults: cases });
  const files = side === "client" ? [] : postgresFiles.map(path =>
    file(path, contractCases(path, live).map(({ title, ancestorTitles }) =>
      result(title, live ? "passed" : "skipped", [...ancestorTitles]))));
  // Only one of these cases is skipped in the default mixed file.
  files.find(f => f.name.endsWith(repositoryFile))?.assertionResults.push(result("memory repository"));
  if (!live) files.push(file("src/ordinary.test.ts", [result("repeated"), result("repeated")]));
  const cases = files.flatMap(f => f.assertionResults);
  const pending = cases.filter(c => c.status === "skipped").length;
  return {
    success: true, testResults: files, numTotalTests: cases.length,
    numPassedTests: cases.length - pending, numPendingTests: pending, numTodoTests: 0, numFailedTests: 0,
    numTotalTestSuites: files.length, numPassedTestSuites: files.length, numFailedTestSuites: 0, numPendingTestSuites: 0,
  };
}

const check = (report, kind = "server") => verifyTests(report, kind, "/checkout");
const repo = r => r.testResults.find(f => f.name.endsWith(repositoryFile)).assertionResults;

test("all database suites and the live replacement match the reviewed inventory", () => {
  assert.deepEqual(Object.keys(contracts).sort(), [...postgresFiles].sort());
  const normal = report("server");
  const live = report("postgres");
  const summary = check(normal);
  assert.deepEqual(summary.files.get(repositoryFile), { passed: 1, skipped: 1 });
  assert.equal(summary.skipped, normal.numPendingTests);
  assert.equal(check(live, "postgres").skipped, 0);
  assert.equal(check(report("client"), "client").passed, 2);
  const placeholder = repo(normal)[0];
  assert.equal(placeholder.title, "PostgresUserRepository contract requires a disposable TEST_DATABASE_URL");
  repo(live)[0] = result(placeholder.title);
  assert.throws(() => check(live, "postgres"), /substitution/);
});

test("Vitest includes at least one suite per file, plus nested suites", () => {
  const r = report("client");
  const [file] = r.testResults;
  file.assertionResults[0] = result("first", "passed", ["outer", "inner"]);
  r.testResults.push({ ...file, name: "/checkout/client/second.test.ts", assertionResults: [result("last")] });
  r.numTotalTests = r.numPassedTests = 3;
  // One reported suite cannot cover two files, even if both counters agree.
  assert.equal(r.numTotalTestSuites, 1);
  assert.throws(() => check(r, "client"), /Inconsistent/);
  r.numTotalTestSuites = r.numPassedTestSuites = 4;
  assert.equal(check(r, "client").passed, 3);
});

test("suite and title boundaries stay distinct even when Vitest prints the same full name", () => {
  for (const side of ["server", "postgres"]) {
    const r = report(side);
    const file = r.testResults.find(f => f.name.endsWith("/bound-office-authority-storage.postgres.test.ts"));
    const i = file.assertionResults.findIndex(t => t.ancestorTitles.length === 3);
    const original = file.assertionResults[i];
    const [outer, middle, inner] = original.ancestorTitles;
    for (const replacement of [
      result(original.title, original.status, [outer, middle + " " + inner]),
      result(inner + " " + original.title, original.status, [outer, middle]),
      result(original.fullName, original.status),
    ]) {
      assert.equal(replacement.fullName, original.fullName);
      file.assertionResults[i] = replacement;
      assert.throws(() => check(r, side), /Unexpected skip|Missing conditional/);
    }
  }
});

test("repeated identical identities retain multiplicity separately from matching display names", () => {
  const a = result("two words", "skipped", ["one"]);
  const b = result("words", "skipped", ["one", "two"]);
  assert.equal(a.fullName, b.fullName);
  const counts = countIdentities([a, b, structuredClone(a)]);
  assert.deepEqual([...counts.values()], [2, 1]);
});

test("a skipped memory case cannot replace a skip in the same file", () => {
  const r = report("server");
  const [placeholder, memory] = repo(r);
  placeholder.status = "passed";
  memory.status = "skipped";
  assert.throws(() => check(r), /misclassified/);
  placeholder.status = "skipped";
  r.numPendingTests++;
  r.numPassedTests--;
  assert.throws(() => check(r), /Unexpected skip/);
});

test("renamed, repeated, removed and duplicated conditional identities fail on both sides", () => {
  for (const side of ["server", "postgres"]) {
    const r = report(side);
    const file = r.testResults.find(f => f.name.endsWith("/maps/layout-repository.contract.test.ts"));
    const [first, second] = file.assertionResults;
    file.assertionResults[1] = { ...first };
    assert.throws(() => check(r, side), /Duplicate/);
    file.assertionResults[1] = result("different suite " + second.title, second.status);
    assert.throws(() => check(r, side), /Unexpected skip|Missing conditional/);
    file.assertionResults[1] = second;
    r.testResults.push(file);
    assert.throws(() => check(r, side), /duplicate test file/);
    r.testResults = r.testResults.filter(f => f !== file);
    assert.throws(() => check(r, side), /Missing database/);
  }
});

test("new client skips, partial output and false counters are failures", () => {
  for (const status of ["skipped", "pending", "todo", "failed", undefined]) {
    const r = report("client");
    r.testResults[0].assertionResults[0].status = status;
    assert.throws(() => check(r, "client"), /Unexpected/);
  }
  const good = report("client");
  for (const patch of [{ success: false }, { testResults: [] }, { numTodoTests: 1 }, { numPendingTests: 1 },
    { numTotalTests: null }, { numPassedTests: 1 }, { numFailedTestSuites: 1 }]) {
    assert.throws(() => check({ ...good, ...patch }, "client"));
  }
  good.testResults[0].assertionResults[0].fullName = "not the reported title";
  assert.throws(() => check(good, "client"), /Malformed/);
});

test("the browser runner reports both engines and fails on an incomplete or failed result", async () => {
  const run = async broken => {
    const rows = [];
    const engine = { launch: async () => ({ version: () => "1", close: async () => {} }) };
    const engines = new Map([["chromium", broken ?? engine], ["webkit", engine]]);
    const ok = await runBrowsers(engines, [...engines.keys()], {
      groups: [[() => {}, "example", [[1280, 720]]]],
      run: async () => "ok", record: row => rows.push(row),
    }, { log() {}, error() {} });
    return { ok, rows };
  };
  const good = await run();
  assert.equal(good.ok, true);
  const [a, b] = verifyBrowsers(good.rows);
  const broken = await run({ launch() { throw Error("unavailable"); } });
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.rows.map(r => r.status), ["INCOMPLETE", "PASS"]);
  for (const rows of [broken.rows, [a], [a, a], [a, { ...b, executed: 0 }], [a, { ...b, status: "FAIL" }],
    [a, { ...b, failed: 1 }], [a, { ...b, planned: 2, executed: 2, passed: 2 }]]) {
    assert.throws(() => verifyBrowsers(rows));
  }
});

test("summaries preserve earlier failures, explain expected skips and omit raw input", () => {
  const job = "build-test-smoke";
  const run = (status, load = report) => summarize(job, status, load, "/checkout");
  const ok = run("success");
  assert.equal(ok.outcome, "complete");
  assert.match(ok.lines.join("\n"), /placeholder/);
  assert.equal(run("failure").outcome, "failed");
  assert.equal(run("cancelled").outcome, "cancelled");
  assert.equal(run("skipped").outcome, "skipped");
  const missing = run("success", kind => {
    if (kind === "server") throw Error("private fixture details");
    return report(kind);
  });
  assert.equal(missing.outcome, "incomplete");
  assert.deepEqual(missing.errors, ["server"]);
  assert.doesNotMatch(missing.lines.join("\n"), /private fixture details/);
  assert.match(missing.lines.join("\n"), /client passed/);
});

test("only an integration push or a marked same-repo PR selects the browser job", () => {
  const yaml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8").replaceAll("\r", "");
  const condition = yaml.match(/\n  browser-checks:\n    if: >-\n([\s\S]*?)\n    runs-on:/)?.[1];
  assert.ok(condition);
  // Interpret only the terms in the checked-in two-clause expression.
  // Never execute arbitrary workflow text or a PR description.
  const groups = condition.trim().replace(/\s+/g, " ").split(" || ").map(group => {
    assert(group.startsWith("(") && group.endsWith(")"));
    return group.slice(1, -1).split(" && ");
  });
  const target = "nabh/improvements", ref = "refs/heads/" + target;
  const marker = "<!-- pixeloffice-browser-checks -->";
  function selected(event, branch, pr = {}) {
    const values = new Map([
      ["github.event_name == 'push'", event === "push"],
      ["github.ref == 'refs/heads/nabh/improvements'", branch === ref],
      ["github.event_name == 'pull_request'", event === "pull_request"],
      ["github.event.pull_request.base.ref == 'nabh/improvements'", pr.target === target],
      ["github.event.pull_request.head.repo.full_name == github.repository", pr.repo === "owner/office"],
      ["contains(github.event.pull_request.body, '" + marker + "')", pr.body?.toLowerCase().includes(marker)],
    ]);
    return groups.some(terms => terms.every(term => {
      assert.ok(values.has(term), "unknown workflow term: " + term);
      return values.get(term);
    }));
  }
  const marked = { target, repo: "owner/office", body: "Details\n" + marker.toUpperCase() };
  const merge = "refs/pull/22/merge";
  assert(selected("push", ref));
  assert(!selected("push", "refs/heads/topic", marked));
  assert(!selected("push", "refs/heads/main", marked));
  assert(!selected("push", "refs/tags/" + target, marked));
  assert(!selected("pull_request_target", ref, marked));
  assert(selected("pull_request", merge, marked));
  for (const change of [{ body: "" }, { body: null }, { target: "main" }, { repo: "fork/office" }]) {
    assert(!selected("pull_request", merge, { ...marked, ...change }));
  }
  assert.match(yaml, /\n  push:\n    branches: \["\*\*"\]\n  pull_request:/);
  assert.equal(yaml.match(/if: always\(\)/g)?.length, 3);
  assert.equal(yaml.match(/run: node scripts\/ci-summary\.mjs/g)?.length, 3);
  assert.match(yaml, /npm run test:browser -- chromium webkit/);
  const live = [...yaml.matchAll(/^\s+(src\/\S+\.test\.ts) \\$/gm)].map(m => m[1]);
  assert.deepEqual(live.sort(), [...postgresFiles].sort());
});
