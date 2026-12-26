import { describe, expect, it } from "vitest";
import { runWithoutRedis } from "./disabled-calendar-redis.fixture";

describe("actual demo startup without a Calendar consumer", () => {
  it.each([
    { label: "unprofiled absent", profile: undefined, id: undefined, secret: undefined },
    { label: "demo absent", profile: "demo", id: undefined, secret: undefined },
    { label: "demo empty", profile: "demo", id: "", secret: "" },
    { label: "demo partial ID", profile: "demo", id: "fixture-id", secret: undefined },
    { label: "demo partial secret", profile: "demo", id: undefined, secret: "fixture-secret" },
    { label: "demo whitespace ID", profile: "demo", id: " \t", secret: "fixture-secret" },
    { label: "demo whitespace secret", profile: "demo", id: "fixture-id", secret: " \t" },
  ])("is ready and shuts down without dialing silent Redis ($label)", async ({ profile, id, secret }) => {
    const receipt = await runWithoutRedis({
      OFFICE_DEPLOYMENT_PROFILE: profile, GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret,
    });
    expect(receipt.ready).toBe(200);
    expect(receipt.exit).toEqual({ code: 0, signal: null });
    expect(receipt.accepted).toBe(0);
    expect(receipt.bytes).toBe(0);
    expect(receipt.stdout).toContain("clean shutdown complete");
    expect(receipt.stderr).not.toContain("redis.grants_fallback");
  }, 45000);
});
