import type { Server } from "node:http";

type Listener = Pick<Server, "listen" | "prependOnceListener" | "once" | "removeListener">;

/** Observe the actual Node listen outcome. The current `server.listening`
 * flag cannot prove that a process never listened, or that a pending bind
 * was cancelled before it could accept traffic. Never retry a failed bind. */
export class StartupBind {
  private attempted = false;
  private outcome: "pending" | "listening" | "failed" | "cancelled" = "pending";
  private listened = false;

  get settled(): boolean { return this.outcome !== "pending"; }
  get everListened(): boolean { return this.listened; }

  /** Positively retire a listener that has never been attempted. This is
   * permitted only before listen() and permanently prevents a future attempt.
   * An attempted but pending bind must still await a real terminal event. */
  cancelBeforeListen(): void {
    if (this.attempted) throw new Error("Office listener already attempted");
    this.outcome = "cancelled";
  }

  listen(server: Listener, port: number, failed: () => void): Promise<boolean> {
    if (this.attempted) throw new Error("Office listener already attempted");
    if (this.outcome === "cancelled") throw new Error("Office listener cancelled before bind");
    this.attempted = true;
    return new Promise<boolean>(resolve => {
      const detach = () => {
        server.removeListener("listening", onListening);
        server.removeListener("error", onError);
        server.removeListener("close", onClose);
      };
      const onListening = () => {
        this.listened = true;
        // A late listening event cannot turn a failed attempt into success.
        // Keep observing it until actual close if the bind already failed.
        if (this.outcome === "pending") {
          this.outcome = "listening";
          detach();
          resolve(true);
        }
      };
      const onError = () => {
        if (this.outcome !== "pending") return;
        this.outcome = "failed";
        server.removeListener("error", onError);
        // Signal the shared drain owner synchronously, before any other
        // listener or awaited cleanup could report an exit for this failure.
        try { failed(); } finally { resolve(false); }
      };
      const onClose = () => {
        // Closing an unresolved bind is not evidence of its outcome.
        if (this.settled) detach();
      };
      // The Colyseus transport also observes these events. Latch listening
      // before those handlers, and consume a startup error before it can be
      // silently handled by the transport. No change to matchmaking setup.
      server.prependOnceListener("listening", onListening);
      server.prependOnceListener("error", onError);
      server.once("close", onClose);
      try { server.listen(port); }
      catch { onError(); }
    });
  }
}
