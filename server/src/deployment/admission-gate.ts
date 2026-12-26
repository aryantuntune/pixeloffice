import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Server } from "node:http";
import { maintenanceDocument, maintenanceDocumentHeaders } from "./maintenance-document";

/** The launcher maintains a read-only mounted marker. Read bounded bytes from
 * a regular file, refusing missing, malformed, inaccessible or symlink paths.
 * No request can create or modify this operator-owned permit. */
function markerOpen(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return false;
    const bytes = Buffer.alloc(6);
    return readSync(fd, bytes, 0, bytes.length, 0) === 5 &&
      bytes.subarray(0, 5).equals(Buffer.from("open\n"));
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function createAdmissionGate(env: NodeJS.ProcessEnv, ready: () => boolean): () => boolean {
  const path = env.OFFICE_ADMISSION_GATE_FILE;
  // Existing unprofiled and demo development servers never need this marker.
  if (path === undefined) return () => true;
  if (!isAbsolute(path) || env.OFFICE_DEPLOYMENT_PROFILE !== "enterprise") return () => false;
  return () => {
    try { return markerOpen(path) && ready(); }
    catch { return false; }
  };
}

/** Wrap both actual Node HTTP entry points after the game server has attached.
 * Colyseus handles its matchmaking request outside Express, so Express-only
 * middleware would leave a bypass. Refuse an unexpected listener topology
 * before binding instead of allowing a partially installed maintenance gate. */
export function installAdmissionServerGate(server: Server, allowed: () => boolean, staticClientMounted = false): void {
  const requests = server.listeners("request");
  const upgrades = server.listeners("upgrade");
  if (requests.length !== 1 || upgrades.length !== 1) {
    throw new Error("Cannot install the office maintenance admission gate.");
  }
  server.removeAllListeners("request");
  server.removeAllListeners("upgrade");
  server.on("request", (req, res) => {
    // Match exact probe URLs. Colyseus's underlying matchmaker dispatch also
    // examines the raw URL; do not allow an arbitrary query to change handlers.
    const probe = req.method === "GET" && (req.url === "/api/health" || req.url === "/api/ready");
    if (probe || allowed()) return requests[0].call(server, req, res);
    // Already denied. A mounted browser client may receive a static, local
    // maintenance document, but no request is delegated on this branch.
    const document = staticClientMounted ? maintenanceDocument(req) : undefined;
    if (document !== undefined) {
      res.writeHead(503, maintenanceDocumentHeaders);
      res.end(document);
      return;
    }
    res.writeHead(503, {
      "Content-Type": "application/json", "Cache-Control": "no-store",
      "Retry-After": "5", Connection: "close",
    });
    res.end(JSON.stringify({ error: "Office temporarily unavailable.", code: "office_maintenance" }));
  });
  server.on("upgrade", (req, socket, head) => {
    if (allowed()) return upgrades[0].call(server, req, socket, head);
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 5\r\nContent-Length: 0\r\n\r\n");
  });
}
