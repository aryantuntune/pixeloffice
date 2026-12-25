import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const loader = createRequire(import.meta.url).resolve("tsx/cjs");

describe("actual server admission preflight", () => {
  it.each([
    [{ OFFICE_DEPLOYMENT_PROFILE: "enterprise" }, "Enterprise mode requires authenticated entry"],
    [{ OFFICE_DEPLOYMENT_PROFILE: "fixture-private-profile" }, "OFFICE_DEPLOYMENT_PROFILE must be demo or enterprise"],
  ])("refuses invalid profiles before binding a listener", (env, diagnostic) => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-preflight-"));
    const cwd = join(root, "cwd");
    mkdirSync(cwd);
    try {
      // Don't inherit database/provider URLs or load the project's real .env.
      // Both directories the environment loader checks are fixture-owned.
      const child = spawnSync(process.execPath, ["--require", loader, entry], {
        cwd, encoding: "utf8", timeout: 18_000,
        env: { ...env, NPC_COUNT: "0", SystemRoot: process.env.SystemRoot },
      });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(1);
      expect(child.stderr).toContain(diagnostic);
      expect(child.stderr).not.toContain("fixture-private-profile");
      expect(child.stdout).not.toContain("listening on all interfaces");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
