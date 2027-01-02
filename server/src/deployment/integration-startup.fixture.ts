import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";

const ready = "listening on all interfaces";
const bindFailure = "[PixelOffice] Server could not bind its listener; check the configured port.";
const windowMs = 8_000;

type StartupChild = EventEmitter & { stdout: Readable | null; stderr: Readable | null };

/** Keep just enough of each stream to recognize a split marker. Never join
 * fragments from different pipes or include child output in a test failure. */
function markers(onReady: () => void, onBindFailure: () => void) {
  let suffix = "";
  return (chunk: Buffer) => {
    const text = suffix + chunk.toString();
    if (text.includes(bindFailure)) onBindFailure();
    if (text.includes(ready)) onReady();
    suffix = text.slice(1 - bindFailure.length);
  };
}

export function waitForIntegrationServer(child: StartupChild, profile: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let exited: string | undefined;
    let failedToBind = false;
    const finish = (failure?: string) => {
      clearTimeout(timer);
      child.off("error", onError);
      child.off("exit", onExit);
      child.off("close", onClose);
      child.stdout?.off("data", stdout);
      child.stderr?.off("data", stderr);
      // Keep draining both pipes while the fixture exercises the server.
      child.stdout?.resume();
      child.stderr?.resume();
      if (failure) {
        const cause = failedToBind ? "listener failure reported" : "cause unknown";
        reject(new Error(`Synthetic integration server (${profile}) before readiness: ${failure}; ${cause}`));
      } else resolve();
    };
    const onError = () => finish("spawn failure");
    // Exit may precede the final stderr chunk. Wait for close within the
    // original budget, and never accept a readiness marker after exit.
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      exited = signal ? `signal ${signal}` : code === null ? "exited" : `exit ${code}`;
    };
    const onClose = () => finish(exited ?? "closed");
    const onReady = () => { if (!exited) finish(); };
    const onBindFailure = () => { failedToBind = true; };
    const stdout = markers(onReady, onBindFailure);
    const stderr = markers(onReady, onBindFailure);
    const timer = setTimeout(() => finish(exited ?? `timeout after ${windowMs} ms`), windowMs);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
    child.stdout?.on("data", stdout);
    child.stderr?.on("data", stderr);
  });
}
