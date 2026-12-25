import type { LayoutStore } from "./layout-store";

type Command = { action: "list" } | { action: "release"; token: string };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function processCommand(args: string[]): Command | null {
  if (args.length === 1 && args[0] === "list") return { action: "list" };
  if (args.length === 3 && args[0] === "release" && args[1] === "--confirm-stopped" && uuid.test(args[2])) {
    return { action: "release", token: args[2] };
  }
  return null;
}

/** Offline operator commands only. Never initialize a layout, migrate tables,
 * join the registry, infer liveness or sweep other tokens. */
export function runProcessCommand(store: LayoutStore, command: Command) {
  if (command.action === "list") return store.transaction(tx => tx.registeredProcesses(), { readOnly: true });
  return store.transaction(async tx => {
    if (!await tx.removeProcess(command.token)) throw new Error("Unknown registration");
    return ["Released one registration."];
  });
}
