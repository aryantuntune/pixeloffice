// Test-only relocated copy of the actual production source and migrations.
// Static serving resolves client/dist relative to the source module, so never
// change the repository's real build (or another concurrently running test).
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { get } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const loader = createRequire(import.meta.url).resolve("tsx/cjs");

// Use the actual navigation headers. Node fetch supplies its own Fetch Mode.
export function getBrowserEntry(base: string): Promise<{ status?: number; type?: string; body: string }> {
  return new Promise((resolve, reject) => {
    get(base + "/app", {
      headers: { Accept: "text/html", "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" },
      signal: AbortSignal.timeout(3000),
    }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("error", reject);
      response.once("end", () => resolve({ status: response.statusCode, type: response.headers["content-type"], body }));
    }).on("error", reject);
  });
}

export function relocatedStaticFixture() {
  const root = mkdtempSync(join(tmpdir(), "pixeloffice-static-client-"));
  const cwd = join(root, "cwd"), distDir = join(root, "client", "dist");
  const index = join(distDir, "index.html");
  try {
    mkdirSync(cwd);
    mkdirSync(distDir, { recursive: true });
    cpSync(join(repo, "server", "src"), join(root, "server", "src"), { recursive: true });
    cpSync(join(repo, "server", "db"), join(root, "server", "db"), { recursive: true });
    cpSync(join(repo, "server", "package.json"), join(root, "server", "package.json"));
    cpSync(join(repo, "server", "tsconfig.json"), join(root, "server", "tsconfig.json"));
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "junction");
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }

  return {
    root, distDir, index,
    start(kind: "app" | "preflight", env: NodeJS.ProcessEnv) {
      const entry = kind === "app" ? join(root, "server", "src", "index.ts")
        : join(root, "server", "src", "scripts", "deployment-preflight.ts");
      const child = spawn(process.execPath, ["--require", loader, entry], {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        env: { ...env, NPC_COUNT: "0", SystemRoot: process.env.SystemRoot,
          TMPDIR: root, TEMP: root, TMP: root },
      });
      let stdout = "", stderr = "";
      child.stdout?.on("data", bytes => { stdout += String(bytes); });
      child.stderr?.on("data", bytes => { stderr += String(bytes); });
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      void closed.catch(() => {});
      async function wait(ms: number) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([closed, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Error("Relocated static client fixture did not terminate")), ms);
          })]);
        } finally { clearTimeout(timer); }
      }

      return {
        child, wait, logs: () => ({ stdout, stderr }),
        async cleanup() {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          try { await wait(11000); }
          catch {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await wait(3000);
          }
        },
      };
    },
    remove() { rmSync(root, { recursive: true, force: true }); },
  };
}

export type RelocatedStaticChild = ReturnType<ReturnType<typeof relocatedStaticFixture>["start"]>;
