import { describe, expect, it, vi } from "vitest";
import { providerFetch } from "./provider-fetch";

const url = "https://company.example.test/keys";
const allowed = new Map([[url, "GET" as const]]);
const request = { method: "GET", body: undefined, headers: {}, redirect: "manual" as const };

describe("identity transport", () => {
  it("checks the pinned URL and method before sending and refuses redirects", async () => {
    const http = vi.fn(async () => Response.redirect("https://example.test", 302));
    const send = providerFetch(allowed, http, 1000);
    await expect(send(url + "/more", request)).rejects.toThrow();
    await expect(send(url, { ...request, method: "POST" })).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
    await expect(send(url, request)).rejects.toThrow();
    expect(http).toHaveBeenCalledOnce();
  });

  it("bounds a hung connection and a stalled body independently of provider cooperation", async () => {
    const cancel = vi.fn();
    const stalled = new ReadableStream({ cancel });
    await expect(providerFetch(allowed, () => new Promise(() => {}), 15)(url, request)).rejects.toThrow("expired");
    await expect(providerFetch(allowed, async () => new Response(stalled), 15)(url, request)).rejects.toThrow("expired");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("enforces the byte limit with and without a content length", async () => {
    for (const response of [
      new Response("{}", { headers: { "Content-Length": "9999999" } }),
      new Response(new Uint8Array(262145)),
    ]) await expect(providerFetch(allowed, async () => response, 1000)(url, request)).rejects.toThrow();
  });
});
