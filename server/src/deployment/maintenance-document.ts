import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";

// Only known SPA document routes, with the explicitly recognized single-slash
// aliases. The admitted SPA can normalize more paths; the closed gate must not.
// Both keys and retry destinations are static, never decoded from the request.
const destinations = new Map([
  ["/", "/"], ["/app", "/app"], ["/app/", "/app"],
  ["/studio", "/studio"], ["/studio/", "/studio"],
  ["/privacy", "/privacy"], ["/privacy/", "/privacy"],
  ["/terms", "/terms"], ["/terms/", "/terms"],
]);

const token = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
const quality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/** Deliberately conservative response negotiation. The absence of an explicit
 * unambiguous positive HTML range is still JSON. Browser Accept lists commonly
 * contain non-HTML extensions (e.g. signed-exchange;v=b3); retain those valid
 * ranges without inferring HTML permission from any wildcard or unsupported
 * media constraint. A request that explicitly prefers JSON still gets JSON. */
function acceptsDocument(accept: string | undefined): boolean {
  if (!accept || accept.length > 4096 || /[^\x20-\x7e\t]/.test(accept)) return false;
  const weights = new Map<string, number>();
  for (const entry of accept.split(",")) {
    const [rawMedia, ...params] = entry.split(";");
    const media = rawMedia.trim().toLowerCase();
    const parts = media.split("/");
    if (parts.length !== 2 || !parts.every(part => token.test(part) && (!part.includes("*") || part === "*")) ||
        (parts[0] === "*" && parts[1] !== "*") || weights.has(media)) return false;
    let weight = 1;
    const seen = new Set<string>();
    for (const rawParameter of params) {
      // Accept actual browser token-valued extensions. Quoted or malformed
      // ranges are not interpreted into a more permissive response.
      // Whitespace may surround a parameter, but never its equals sign.
      const parameter = rawParameter.trim();
      const index = parameter.indexOf("=");
      if (index < 1) return false;
      const name = parameter.slice(0, index).toLowerCase();
      const value = parameter.slice(index + 1);
      if (!token.test(name) || !token.test(value) || seen.has(name)) return false;
      seen.add(name);
      if (name === "q") {
        if (!quality.test(value)) return false;
        weight = Number(value);
      } else if (media === "text/html") {
        // Do not claim to satisfy an arbitrary HTML media-type parameter.
        return false;
      }
    }
    weights.set(media, weight);
  }
  const html = weights.get("text/html") ?? 0;
  const json = weights.get("application/json");
  return html > 0 && (json === undefined || json < html);
}

// No runtime UI dependency, external fonts, images, scripts or animation. The
// quiet warm neutral surfaces and restrained sage accent remain readable even
// on a narrow screen; the fixed stylesheet is allowed by its literal hash.
const stylesheet = `
:root{color-scheme:dark;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#1b1e1b;color:#f4f0e7}
*{box-sizing:border-box}
body{min-height:100vh;margin:0;padding:24px;display:grid;place-items:center;background:radial-gradient(ellipse at 50% 12%,#31342d 0%,#1b1e1b 64%)}
main{max-width:480px;width:100%;padding:clamp(24px,6vw,44px);border:1px solid #494a3f;border-radius:20px;background:#2a2c27;box-shadow:0 16px 54px #11140f66}
.brand{margin:0 0 32px;color:#d0dfa9;font-size:1.05rem;font-weight:700;letter-spacing:.02em}
.label{margin:0 0 10px;color:#d9c39b;font-size:.8rem;font-weight:700;letter-spacing:.09em;text-transform:uppercase}
h1{font-size:clamp(1.65rem,5.6vw,2.1rem);font-weight:650;line-height:1.15;letter-spacing:-.025em;margin:0 0 16px;overflow-wrap:anywhere}
.description{color:#d2d0c5;line-height:1.65;margin:0 0 30px;font-size:1rem}
a{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:12px 24px;color:#242a1e;background:#d0dfa9;border-radius:10px;font-weight:700;text-decoration:none}
a:hover{background:#e2eacb}
a:focus-visible{outline:3px solid #f7f0db;outline-offset:4px}
@media(max-width:420px){body{padding:16px}.brand{margin-bottom:24px}a{width:100%}}
`;
const styleHash = createHash("sha256").update(stylesheet, "utf8").digest("base64");
const csp = `default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function renderDocument(destination: string): string {
  // Called only for the fixed allowlisted destinations at module initialization.
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Office temporarily unavailable | PixelOffice</title><style>${stylesheet}</style></head><body><main><p class="brand">PixelOffice</p><p class="label">Office availability</p><h1>Office temporarily unavailable.</h1><p class="description">We can’t open the office right now. Give it a moment, then try again.</p><a href="${destination}">Try again</a></main></body></html>`;
}
const documents = new Map([...destinations].map(([raw, destination]) => [raw, renderDocument(destination)]));

export const maintenanceDocumentHeaders = Object.freeze({
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Retry-After": "5",
  Connection: "close",
  "Content-Security-Policy": csp,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  Vary: "Accept, Sec-Fetch-Dest, Sec-Fetch-Mode",
});

/** Called only after admission has already been denied. Choosing HTML never
 * grants access, invokes an app handler, or exposes the operator's permit. */
export function maintenanceDocument(req: Pick<IncomingMessage, "method" | "url" | "headers">): string | undefined {
  if (req.method !== "GET" || req.url === undefined) return;
  const document = documents.get(req.url);
  if (!document) return;
  const dest = req.headers["sec-fetch-dest"], mode = req.headers["sec-fetch-mode"];
  if ((dest !== undefined && dest !== "document") || (mode !== undefined && mode !== "navigate")) return;
  if (typeof req.headers.accept !== "string" || !acceptsDocument(req.headers.accept)) return;
  return document;
}
