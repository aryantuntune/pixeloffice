import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const companion = fileURLToPath(new URL("../../../companion/floor-sync.mjs", import.meta.url));

it.each([200, 401])("keeps helper inputs and response details out of stdout and stderr (%i)", async (status) => {
  let received = false;
  const local = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => {
      received = data.includes("synthetic-network") && data.includes("synthetic-code");
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ matched: 1, floorId: "synthetic-floor", error: "synthetic-response" }));
    });
  });
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  const server = "http://127.0.0.1:" + (local.address() as AddressInfo).port;
  try {
    const child = spawn(process.execPath, [companion], {
      timeout: 4000,
      windowsHide: true,
      env: {
        FLOOR_SYNC_SERVER: server,
        FLOOR_SYNC_FAKE_SSID: "synthetic-network",
        FLOOR_SYNC_PAIR_CODE: "synthetic-code",
        FLOOR_SYNC_SECRET: "synthetic-secret",
      },
    });
    // Observe a complete request, then explicitly stop the child. The test
    // must not rely on the current helper's unreferenced poll timer.
    let stdout = "", stderr = "";
    const stopWhenReady = () => {
      if (stdout.includes("server responded") || stderr.includes("authorization failed")) child.kill();
    };
    child.stdout.on("data", (chunk) => { stdout += chunk; stopWhenReady(); });
    child.stderr.on("data", (chunk) => { stderr += chunk; stopWhenReady(); });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    expect(received).toBe(true);
    expect(stdout).toContain("floor sync started");
    if (status === 401) expect(stderr).toContain("authorization failed");
    else expect(stdout).toContain("server responded");
    expect(stdout + stderr).not.toContain("synthetic-");
    expect(stdout + stderr).not.toContain("127.0.0.1");
  } finally {
    local.close();
  }
});
