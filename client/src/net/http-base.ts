import { DEFAULT_SERVER_PORT } from "@pixeloffice/shared";

// The Vite dev server port (client/vite.config.ts server.port). When the page
// is served from here the API/ws lives on a SEPARATE port (DEFAULT_SERVER_PORT).
// In any other topology (SERVE_CLIENT single-container behind an https proxy on
// 443, a LAN preview, etc.) the client is served from the SAME origin as the
// server, so we must dial that same host:port — NOT a hardcoded :2567.
// 5173 = vite dev, 4173 = vite preview — both serve ONLY the client, so the
// API/ws lives on DEFAULT_SERVER_PORT. Anything else is same-origin.
const SEPARATE_API_PORTS = new Set(["5173", "4173"]);

/** True when this page is served by Vite (dev or preview) — separate API. */
function isViteDev(): boolean {
  return SEPARATE_API_PORTS.has(location.port);
}

/** host[:port] to dial. In dev the API runs on DEFAULT_SERVER_PORT; otherwise
 *  the client is same-origin with the server so we reuse the page's host. */
export function serverAuthority(): string {
  const hostname = location.hostname || "localhost";
  if (isViteDev()) return `${hostname}:${DEFAULT_SERVER_PORT}`;
  // Same-origin: location.host already includes the port (or none for 80/443).
  return location.host || `${hostname}:${DEFAULT_SERVER_PORT}`;
}

/** Derive the server HTTP base from the page location so the same build works
 *  in dev (Vite on :5173 -> API on :2567), over a LAN IP, and in the
 *  single-container same-origin (SERVE_CLIENT behind https) deployment. */
export function serverHttpBase(): string {
  const proto = location.protocol === "https:" ? "https" : "http";
  return `${proto}://${serverAuthority()}`;
}
