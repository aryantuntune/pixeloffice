// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestMapDownload } from "./map-download";

const allocate = vi.fn(() => "blob:local-copy");
const release = vi.fn();
const click = vi.fn();
const fail = () => { throw new Error("local error"); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("URL", { createObjectURL: allocate, revokeObjectURL: release });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    click(this.getAttribute("href"), this.download);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each(["serialization", "allocation", "attributes"])("recognizes failure before activation (%s)", where => {
  if (where === "allocation") allocate.mockImplementationOnce(fail);
  if (where === "attributes") vi.spyOn(HTMLAnchorElement.prototype, "download", "set").mockImplementation(fail);
  expect(requestMapDownload(where === "serialization" ? fail : () => "{}")).toBe("preparation-failed");
  expect(click).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1500);
  expect(release).toHaveBeenCalledTimes(where === "attributes" ? 1 : 0);
});

it.each([true, false])("keeps the URL alive through the grace period even on an uncertain click (%s)", uncertain => {
  if (uncertain) click.mockImplementationOnce(fail);
  expect(requestMapDownload(() => "{}")).toBe(uncertain ? "activation-uncertain" : "requested");
  expect(allocate).toHaveBeenCalledWith(expect.objectContaining({ type: "application/json", size: 2 }));
  expect(click.mock.calls).toEqual([["blob:local-copy", "office-layout.json"]]);
  vi.advanceTimersByTime(1499);
  expect(release).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(release.mock.calls).toEqual([["blob:local-copy"]]);
});
