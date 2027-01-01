import { describe, expect, it, vi } from "vitest";
import { runBrowsers } from "./execute.mjs";

const cases = [[() => {}, "Example", [[320, 180], [640, 360]]]];

function fixture() {
  const browser = { version: () => "1.2", close: vi.fn() };
  const launch = vi.fn(async () => browser);
  const engines = new Map([["chromium", { launch }], ["webkit", { launch }]]);
  const check = vi.fn(async () => "verified");
  const output = { log: vi.fn(), error: vi.fn() };
  const run = (names = ["chromium", "webkit"], inventory = cases) =>
    runBrowsers(engines, names, { groups: inventory, run: check }, output);
  return { launch, check, close: browser.close, run, output };
}

describe("browser evidence", () => {
  it("counts each named viewport once per requested engine", async () => {
    const { run, launch, check, close, output } = fixture();
    expect(await run(["webkit", "webkit"])).toBe(true);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(output.log).toHaveBeenCalledWith("Plan", "Example", "320x180, 640x360");
    expect(output.log).toHaveBeenCalledWith("PASS", "webkit 640x360 Example", "verified");
    expect(output.log).toHaveBeenCalledWith("SUMMARY PASS webkit planned=2 executed=2 passed=2 failed=0");
  });

  it("reports the second engine even if the first cannot launch", async () => {
    const { run, launch, check, close, output } = fixture();
    launch.mockRejectedValueOnce(new Error("missing browser"));
    expect(await run()).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(output.log).toHaveBeenCalledWith("SUMMARY INCOMPLETE chromium planned=2 executed=0 passed=0 failed=0");
    expect(output.log).toHaveBeenCalledWith("SUMMARY PASS webkit planned=2 executed=2 passed=2 failed=0");
  });

  it("keeps a failure even if the last case and next engine pass", async () => {
    const { run, check, close, output } = fixture();
    check.mockRejectedValueOnce(new Error("unexpected bounds"));
    expect(await run()).toBe(false);
    expect(check).toHaveBeenCalledTimes(4);
    expect(close).toHaveBeenCalledTimes(2);
    expect(output.log).toHaveBeenCalledWith("SUMMARY FAIL chromium planned=2 executed=2 passed=1 failed=1");
    expect(output.log).toHaveBeenCalledWith("SUMMARY PASS webkit planned=2 executed=2 passed=2 failed=0");
  });

  it("rejects empty coverage, an empty group and a missing case result", async () => {
    const { run, check } = fixture();
    expect(await run([])).toBe(false);
    expect(await run(["chromium"], [])).toBe(false);
    expect(await run(["chromium"], [...cases, [() => {}, "Other", []]])).toBe(false);
    check.mockResolvedValueOnce(undefined);
    expect(await run()).toBe(false);
  });

  it("fails if a browser cannot close and still runs the next engine", async () => {
    const { run, close, output } = fixture();
    close.mockRejectedValueOnce(new Error("did not close"));
    expect(await run()).toBe(false);
    expect(close).toHaveBeenCalledTimes(2);
    expect(output.log).toHaveBeenCalledWith("SUMMARY INCOMPLETE chromium planned=2 executed=2 passed=2 failed=0");
  });
});
