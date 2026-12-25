import express from "express";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { enterpriseStaticClientError, ENTERPRISE_STATIC_CLIENT_ERROR, mountStaticClient } from "./static-client";

describe("requested static mounting", () => {
  it("requires the exact readable entry again at mount, rather than a prior preflight receipt", () => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-static-mount-"));
    const index = join(root, "index.html");
    const env = { OFFICE_DEPLOYMENT_PROFILE: "enterprise", SERVE_CLIENT: "true" };
    const app = express(), logger = { log: vi.fn(), warn: vi.fn() };
    const use = vi.spyOn(app, "use");
    try {
      writeFileSync(index, "<!doctype html><title>Fixture entry</title>");
      expect(enterpriseStaticClientError(env, root)).toBeUndefined();
      rmSync(index);
      mkdirSync(index);
      expect(enterpriseStaticClientError(env, root)).toBe(ENTERPRISE_STATIC_CLIENT_ERROR);
      expect(mountStaticClient(app, { distDir: root, requireReadableEntry: true, logger })).toBe(false);
      expect(use).not.toHaveBeenCalled();
      expect(logger.log).not.toHaveBeenCalled();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports middleware construction failures as a strict mount failure without swallowing legacy errors", () => {
    const root = mkdtempSync(join(tmpdir(), "pixeloffice-static-mount-"));
    const logger = { log: vi.fn(), warn: vi.fn() };
    const failure = Error("private synthetic middleware construction error");
    try {
      writeFileSync(join(root, "index.html"), "Fixture entry");
      const strict = express();
      const use = vi.spyOn(strict, "use");
      // Registration of the second middleware fails after the first was
      // installed. The actual integrator must therefore never bind this app.
      const register = strict.use.bind(strict);
      let calls = 0;
      use.mockImplementation((...args: Parameters<typeof strict.use>) => {
        if (++calls === 2) throw failure;
        return register(...args);
      });
      expect(mountStaticClient(strict, { distDir: root, requireReadableEntry: true, logger })).toBe(false);
      expect(use).toHaveBeenCalledTimes(2);
      expect(logger.log).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();

      const legacy = express();
      vi.spyOn(legacy, "use").mockImplementationOnce(() => { throw failure; });
      expect(() => mountStaticClient(legacy, { distDir: root, logger })).toThrow(failure);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
