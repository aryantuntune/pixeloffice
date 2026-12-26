// Test-only actual application entrypoint, with an owned silent loopback
// Redis socket. No external credentials, provider calls or shared Redis.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const loader = createRequire(import.meta.url).resolve("tsx/cjs");
const entry = fileURLToPath(new URL("../index.ts", import.meta.url));

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise(resolve => { server.close(() => resolve()); });
}

/** Only call with fixture-owned extra env, never inherit application settings.
 * A disabled grant store must not dial even a reachable but silent TCP peer. */
export async function runWithoutRedis(extraEnv: NodeJS.ProcessEnv, onReady?: () => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "pixeloffice-disabled-redis-"));
  const cwd = join(root, "cwd"); mkdirSync(cwd);
  let accepted = 0, bytes = 0;
  const sockets = new Set<Socket>();
  const stub = createServer(socket => {
    accepted++;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", chunk => { bytes += chunk.length; });
    // Deliberately never reply. Any accepted connection is a failed assertion.
  });
  let cleanupChild: (() => Promise<void>) | undefined;
  try {
    await new Promise<void>((resolve, reject) => stub.listen(0, "127.0.0.1", resolve).once("error", reject));
    const redisPort = (stub.address() as AddressInfo).port;
    const guard = createServer();
    await new Promise<void>((resolve, reject) => guard.listen(0, "127.0.0.1", resolve).once("error", reject));
    const appPort = (guard.address() as AddressInfo).port;
    await closeServer(guard);
    const child = spawn(process.execPath, ["--require", loader, entry], {
      cwd, stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...extraEnv, PORT: String(appPort), REDIS_URL: `redis://127.0.0.1:${redisPort}`,
        NPC_COUNT: "0", SystemRoot: process.env.SystemRoot,
      },
    });
    let stdout = "", stderr = "";
    child.stdout?.on("data", chunk => { stdout = (stdout + String(chunk)).slice(-32768); });
    child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-32768); });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    // Observe early spawn errors even if readiness polling is in flight.
    void closed.catch(() => {});
    async function waitExit(ms: number) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([closed, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error("Disposable app did not terminate")), ms);
        })]);
      } finally { clearTimeout(timer); }
    }
    cleanupChild = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      try { await waitExit(11000); }
      catch {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await waitExit(3000);
      }
    };
    let ready: number | undefined;
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (accepted) throw Error("Disabled Calendar dialed the synthetic Redis stub");
      if (child.exitCode !== null || child.signalCode !== null) throw Error("Disposable app exited before ready");
      // Verify only the app whose own listening receipt is observed, not an
      // unidentified process that might have claimed an ephemeral port.
      if (stdout.includes(`listening on all interfaces, port ${appPort} `)) {
        const response = await fetch(`http://127.0.0.1:${appPort}/api/ready`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
        if (response?.status === 200) { ready = response.status; break; }
      }
      if (Date.now() >= deadline) throw Error("Disabled Calendar app did not become ready");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await onReady?.();
    // Catch a dial scheduled immediately after a successful startup as well.
    await new Promise(resolve => setTimeout(resolve, 200));
    if (accepted) throw Error("Disabled Calendar dialed Redis after ready");
    child.kill("SIGTERM");
    const exit = await waitExit(12000);
    return { ready, exit, accepted, bytes, stdout, stderr };
  } finally {
    try { await cleanupChild?.(); }
    finally {
      sockets.forEach(socket => socket.destroy());
      await closeServer(stub);
      rmSync(root, { recursive: true, force: true });
    }
  }
}
