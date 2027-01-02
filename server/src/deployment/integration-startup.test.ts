import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForIntegrationServer } from "./integration-startup.fixture";

const marker = "[PixelOffice] Server could not bind its listener; check the configured port.";
const secret = "synthetic-private-output";

function watch() {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const result = waitForIntegrationServer(child, "calendar only");
  const checkReleased = () => {
    expect(child.eventNames()).toEqual([]);
    expect(child.stdout.listenerCount("data")).toBe(0);
    expect(child.stderr.listenerCount("data")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  };
  async function failed(reason: string) {
    await expect(result).rejects.toEqual(new Error(
      `Synthetic integration server (calendar only) before readiness: ${reason}`,
    ));
    checkReleased();
  }
  return { child, result, failed, checkReleased };
}

describe("synthetic integration startup evidence", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("accepts a split readiness marker from a running child and stops observing", async () => {
    const { child, result, checkReleased } = watch();
    child.stdout.write(secret + " listening on all ");
    child.stdout.write("interfaces, port 1");
    await result;
    checkReleased();
  });

  it("waits for a final split bind message after exit without echoing any raw output", async () => {
    const { child, failed } = watch();
    child.stderr.write(secret + marker.slice(0, 31));
    child.emit("exit", 1, null);
    child.stdout.write("listening on all interfaces");
    child.stderr.write(marker.slice(31) + secret);
    child.emit("close", 1, null);
    await failed("exit 1; listener failure reported");
  });

  it("keeps an unexplained exit distinct from a signal, even if a pipe stays open", async () => {
    const first = watch();
    first.child.stderr.write(secret + " EADDRINUSE");
    first.child.emit("exit", 2, null);
    first.child.emit("close", 2, null);
    await first.failed("exit 2; cause unknown");

    const second = watch();
    second.child.emit("exit", null, "SIGTERM");
    vi.advanceTimersByTime(8_000);
    await second.failed("signal SIGTERM; cause unknown");
  });

  it("reports a failed spawn without printing the child error", async () => {
    const { child, failed } = watch();
    child.emit("error", new Error(secret));
    await failed("spawn failure; cause unknown");
  });

  it("reports a known listener failure if the child never closes", async () => {
    const { child, failed } = watch();
    child.stderr.write(marker);
    vi.advanceTimersByTime(8_000);
    await failed("timeout after 8000 ms; listener failure reported");
  });

  it("does not combine unrelated streams or let arbitrary output extend the deadline", async () => {
    const { child, failed } = watch();
    child.stdout.write(secret.repeat(10_000) + "listening on all ");
    child.stderr.write("interfaces");
    child.stdout.write(marker.slice(0, 15));
    child.stderr.write(marker.slice(15));
    vi.advanceTimersByTime(7_999);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await failed("timeout after 8000 ms; cause unknown");
  });
});
