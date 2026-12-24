import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const companion = fileURLToPath(new URL("../../../companion/floor-sync.mjs", import.meta.url));
const code = "ABCD2345EF";
const token = "Q".repeat(43);

async function run(server: string, extra: Record<string, string> = {}) {
  const child = spawn(process.execPath, [companion], {
    timeout: 7000,
    windowsHide: true,
    env: {
      FLOOR_SYNC_SERVER: server,
      FLOOR_SYNC_FAKE_SSID: "synthetic-network",
      FLOOR_SYNC_INTERVAL: "1000",
      FLOOR_SYNC_SECRET: "synthetic-secret",
      ...extra,
    },
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  child.stdin.on("error", () => { /* preflight can exit without reading stdin */ });
  child.stdin.end(code + "\n");
  const exit = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  expect(exit).toBe(1); // clean refusal, never the process timeout
  for (const marker of ["synthetic-", server, "127.0.0.1", code, token]) expect(log).not.toContain(marker);
  return log;
}

interface Request {
  path?: string;
  auth?: string;
  body: Record<string, unknown>;
}

async function session(reply: (request: Request, index: number) => [number, unknown], extra?: Record<string, string>) {
  const requests: Request[] = [];
  const local = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => {
      const request = { path: req.url, auth: req.headers.authorization, body: JSON.parse(data) };
      requests.push(request);
      const [status, result] = reply(request, requests.length - 1);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    });
  });
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  const server = "http://127.0.0.1:" + (local.address() as AddressInfo).port;
  try {
    return { log: await run(server, extra), requests };
  } finally {
    local.close();
  }
}

it("exchanges one code before reading, survives two scheduled polls and stops when revoked", async () => {
  const { log, requests } = await session((_, index) => {
    if (!index) return [200, { token }];
    if (index === 1) return [200, { ok: true }];
    return [index === 2 ? 503 : 401, { error: "synthetic-response" }];
  });
  expect(requests).toEqual([
    { path: "/api/location/pair", body: { code, secret: "synthetic-secret" } },
    ...[1, 2, 3].map((sequence) => ({
      path: "/api/location/floor-report",
      auth: "Bearer " + token,
      body: { sequence, ssid: "synthetic-network", secret: "synthetic-secret" },
    })),
  ]);
  expect(log).toContain("Floor sync started");
  expect(log).toContain("Retrying");
  expect(log).toContain("Authorization ended");
}, 10000);

it("starts a new sequence on re-pair and marks unreadable Wi-Fi unavailable", async () => {
  const { requests } = await session((_, index) => index === 0 ? [200, { token }] : [403, {}],
    { FLOOR_SYNC_FAKE_SSID: "", FLOOR_SYNC_PAIR_CODE: code.toLowerCase() });
  expect(requests).toHaveLength(2);
  expect(requests[1].body).toEqual({ sequence: 1, unavailable: true, secret: "synthetic-secret" });
});

it.each([200, 301, 401, 403])("never reports or leaks data after an invalid exchange (%i)", async (status) => {
  const { log, requests } = await session(() => [status, { error: "synthetic-response" }]);
  expect(log).toContain("Pairing failed");
  expect(requests).toHaveLength(1);
});

it.each<[string, Record<string, string>]>([
  ["http://synthetic-site.invalid", {}],
  ["https://synthetic-user:synthetic-password@example.invalid", {}],
  ["https://example.invalid", { FLOOR_SYNC_INSECURE: "true" }],
  ["https://example.invalid", { NODE_TLS_REJECT_UNAUTHORIZED: "0" }],
  ["https://example.invalid", { FLOOR_SYNC_CA: "missing-synthetic-path.pem" }],
])("refuses unsafe transport before sending anything (%#)", async (url, extra) => {
  expect(await run(url, extra)).toContain("Verified HTTPS");
});
