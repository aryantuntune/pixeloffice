import { randomBytes } from "node:crypto";
import { json, raw, Router, type ErrorRequestHandler, type Request, type Response } from "express";
import { companyLifetime, validHandle, type CompanyResult, type CompanySignIn } from "../auth/company/sign-in.service";

const prefix = "__Host-po-";
const attributes = { secure: true, httpOnly: true, sameSite: "none", path: "/" } as const;
const cookies = (req: Request) => (req.get("cookie") ?? "").split(";").map(c => c.trim());
function browser(req: Request, state: string): string {
  const name = prefix + state + "=";
  const entries = cookies(req).filter(entry => entry.startsWith(name));
  if (entries.length !== 1) return "";
  const value = entries[0].slice(name.length);
  return validHandle(value) ? value : "";
}

function unavailable(res: Response, status = 400): void {
  res.status(status).json({ error: "company_sign_in_unavailable" });
}

/** Only a checked, fixed-alphabet state and a single-use receipt (or a
 * fixed error code) reach the opener's origin. No provider text is echoed. */
function receipt(res: Response, state: string, result: CompanyResult): void {
  const nonce = randomBytes(16).toString("base64");
  if ("error" in result) res.clearCookie(prefix + state, attributes);
  const message = JSON.stringify({ state, ...result }).replace(/</g, "\\u003c");
  res.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-" + nonce + "'");
  res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Return to PixelOffice</title><p>Return to the PixelOffice tab to continue. You may close this window.</p>
<script nonce="${nonce}">const message=${message};
const channel=new BroadcastChannel("pixeloffice.company."+message.state);
channel.postMessage(message);channel.close();window.close();</script></html>`);
}

/** Mount before the generic JSON parser. Only the registered form callback
 * accepts a cross-site POST. All browser operations require the office origin. */
export function createCompanyRouter(service: CompanySignIn): Router {
  const router = Router({ strict: true, caseSensitive: true });
  router.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    });
    if (req.method !== "POST" || req.originalUrl.includes("?")) return unavailable(res);
    const origin = service.origin;
    if (!origin || !service.status().enabled) return unavailable(res, 503);
    if (!req.secure || req.get("host") !== new URL(origin).host) return unavailable(res, 403);
    if (req.path === "/callback") {
      if (!req.is("application/x-www-form-urlencoded")) return unavailable(res, 415);
      return next();
    }
    const site = req.get("sec-fetch-site");
    if (req.get("origin") !== origin || (site && site !== "same-origin") ||
        req.get("x-pixeloffice-company") !== "1") return unavailable(res, 403);
    if (!req.is("application/json")) return unavailable(res, 415);
    next();
  });

  router.post("/callback", raw({ type: "application/x-www-form-urlencoded", limit: "12kb", inflate: false }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) return unavailable(res);
    const data = new URLSearchParams(req.body.toString("utf8"));
    const state = data.get("state");
    if (!validHandle(state) || data.getAll("state").length !== 1) return unavailable(res);
    const code = data.get("code"), issuer = data.get("iss") ?? undefined;
    const valid = code && /^[!-~]{1,4096}$/.test(code) && data.getAll("code").length === 1 &&
      data.getAll("iss").length <= 1 && !data.has("id_token") && !data.has("access_token");
    const result = await service.callback(state, browser(req, state), data.has("error") ? "denied" :
      valid ? { code, issuer } : "invalid");
    if (!result) {
      res.status(400).type("text").send("This sign-in is no longer available. Close this window and return to PixelOffice.");
      return;
    }
    receipt(res, state, result);
  });

  router.use(json({ limit: "1kb", inflate: false }));
  router.post("/start", async (req, res) => {
    if (!req.body || Array.isArray(req.body) || Object.keys(req.body).length) return unavailable(res);
    if (cookies(req).filter(c => c.startsWith(prefix)).length >= 4) return unavailable(res, 429);
    const attempt = await service.start();
    if (!attempt) return unavailable(res, 503);
    const { state, proof, authorizationUrl } = attempt;
    res.cookie(prefix + state, attempt.browser, { ...attributes, maxAge: companyLifetime });
    res.json({ state, proof, authorizationUrl });
  });

  router.post("/finish", async (req, res) => {
    const { state, proof, ticket } = req.body ?? {};
    if (!validHandle(state) || !validHandle(proof) || !validHandle(ticket)) return unavailable(res);
    const result = await service.finish(state, browser(req, state), proof, ticket);
    if (!result.consumed) return unavailable(res);
    if (res.destroyed || res.writableEnded) {
      if ("deliver" in result) result.deliver();
      return;
    }
    res.clearCookie(prefix + state, attributes);
    if ("deliver" in result) {
      // Synchronous final authority guard. No promise/microtask boundary may
      // occur between this check and the actual token serialization.
      if (!result.deliver(session => { res.json(session); })) return unavailable(res);
      return;
    }
    if (!result.session) return unavailable(res);
    res.json(result.session);
  });

  router.post("/cancel", (req, res) => {
    const { state, proof } = req.body ?? {};
    if (!validHandle(state) || !validHandle(proof)) return unavailable(res);
    const outcome = service.cancel(state, browser(req, state), proof);
    if (outcome === "unavailable") return unavailable(res);
    res.clearCookie(prefix + state, attributes);
    if (outcome === "finalizing") {
      res.status(409).json({ error: "company_sign_in_finalizing" });
      return;
    }
    res.sendStatus(204);
  });
  router.use((_req, res) => unavailable(res, 404));
  const parseFailure: ErrorRequestHandler = (_error, _req, res, _next) => unavailable(res);
  router.use(parseFailure);
  return router;
}
