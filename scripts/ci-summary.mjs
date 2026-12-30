// This runs as the final, always-attempted step in each job. Only publish
// validated counts and known file paths, never fixture contents or diagnostics.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CoverageError, verifyBrowsers, verifyTests } from "./ci-coverage.mjs";

const jobs = {
  "build-test-smoke": ["server", "client"],
  "postgres-contract": ["postgres"],
  "browser-checks": ["browser"],
};

export function summarize(job, status, load, root) {
  if (!Object.hasOwn(jobs, job)) throw Error("Unknown CI job");
  const lines = [];
  const errors = [];
  for (const kind of jobs[job]) {
    try {
      const report = load(kind);
      if (kind === "browser") {
        for (const row of verifyBrowsers(report)) {
          lines.push(`- ${row.engine} passed ${row.passed} of ${row.planned} planned checks. ${row.executed} executed, ${row.failed} failed.`);
        }
        continue;
      }
      const { passed, skipped, files } = verifyTests(report, kind, root);
      lines.push(`- ${kind} passed ${passed} tests and skipped ${skipped}.`);
      if (files.size) {
        lines.push("", "| Database contract file | Passed | Skipped |", "| --- | ---: | ---: |");
        for (const [path, counts] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
          lines.push(`| \`${path}\` | ${counts.passed} | ${counts.skipped} |`);
        }
        lines.push("", kind === "server"
          ? "These reviewed skips require disposable PostgreSQL. One repository placeholder expands into the live contract."
          : "All required PostgreSQL cases ran. Mixed files repeat some default checks. Totals overlap.", "");
      }
    } catch (error) {
      // A parser error can include arbitrary fragments of the raw test output.
      errors.push(kind);
      const reason = error instanceof CoverageError ? error.message : "Missing or unreadable report";
      lines.push(`- ${kind} coverage incomplete. ${reason}. See the original step output.`);
    }
  }
  const outcome = status === "failure" ? "failed"
    : status === "cancelled" ? "cancelled"
    : status === "skipped" ? "skipped"
    : status === "success" && !errors.length ? "complete" : "incomplete";
  return { lines, outcome, errors };
}

function main() {
  const { GITHUB_JOB: job, GITHUB_SHA: sha, GITHUB_STEP_SUMMARY: summary,
    GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, RUNNER_TEMP: dir, CI_JOB_STATUS: status } = process.env;
  const [commit, tree] = execFileSync("git", ["log", "-1", "--format=%H %T"], { encoding: "utf8" }).trim().split(" ");
  const verified = commit === sha && /^[a-f0-9]{40}$/.test(commit) && /^[a-f0-9]{40}$/.test(tree);
  const result = summarize(job, status, kind =>
    JSON.parse(readFileSync(join(dir, "pixeloffice-" + kind + ".json"), "utf8")));
  const outcome = verified ? result.outcome : "revision mismatch";
  const lines = [
    `### ${job} · ${outcome}`, "",
    `Commit \`${commit}\` · tree \`${tree}\``, "", ...result.lines, "",
    `[See each job's own result](${server}/${repo}/actions/runs/${run}).`,
    "Browser checks run for integration branch pushes and marked same-repository PRs into nabh/improvements.",
    "A skipped job supplies no browser evidence.", "",
  ];
  appendFileSync(summary, lines.join("\n"));
  console.log(lines.join("\n"));
  if (outcome !== "complete") process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
