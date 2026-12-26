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
      const register = strict.use.bind(strict);
      const use = vi.spyOn(strict, "use");
      // Registration of the second middleware fails after the first was
      // installed. Capture the real method before replacing it with a spy.
      // The actual integrator must therefore never bind this app.
      let calls = 0, installed = 0;
      use.mockImplementation((...args: Parameters<typeof strict.use>) => {
        if (++calls === 2) throw failure;
        const result = register(...args);
        installed++;
        return result;
      });
      expect(mountStaticClient(strict, { distDir: root, requireReadableEntry: true, logger })).toBe(false);
      expect(use).toHaveBeenCalledTimes(2);
      expect(installed).toBe(1);
      const stack = (strict as unknown as { _router?: { stack: Array<{ handle: unknown }> } })._router?.stack;
      // Confirm Express actually retained the first middleware, not merely
      // that the spy was invoked; the second middleware was never installed.
      expect(stack?.some(layer => layer.handle === use.mock.calls[0]?.[0])).toBe(true);
      expect(stack?.some(layer => layer.handle === use.mock.calls[1]?.[0])).toBe(false);
      expect(logger.log).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();

      const legacy = express();
      vi.spyOn(legacy, "use").mockImplementationOnce(() => { throw failure; });
      expect(() => mountStaticClient(legacy, { distDir: root, logger })).toThrow(failure);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
