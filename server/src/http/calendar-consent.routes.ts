import { randomBytes } from "node:crypto";
import { raw, Router, type ErrorRequestHandler, type Request, type Response } from "express";
import { officeLoginId, officeSessionStamp } from "../auth/authority/office-authority-claims";
import {
  CALENDAR_CONSENT_MS, type CalendarConsentResult, type CalendarConsentService, type CalendarRequestContext,
} from "../auth/calendar/calendar-consent.service";
import type { JwtService } from "../auth/jwt.service";
import { bearerToken } from "../auth/middleware";

/** Isolated form-post contract. A future provider must separately prove its
 * registered redirect, response mode and authorization parameters. */
interface CalendarRouterOptions {
  origin: string;
  path: string;
  authorizationEndpoint: string;
  clientId: string;
  jwt: Pick<JwtService, "tryVerify">;
  service: Pick<CalendarConsentService, "status" | "start" | "callback" | "finish" | "cancel" | "disconnect">;
}

const prefix = "__Host-pixeloffice-calendar-";
const cookie = { secure: true, httpOnly: true, sameSite: "none", path: "/" } as const;
const maxCookies = 4;
const handles = (req: Request) => (req.get("cookie") ?? "").split(";").map(entry => entry.trim());

function proof(req: Request, state: string): string | undefined {
  const key = prefix + state + "=";
  const found = handles(req).filter(entry => entry.startsWith(key));
  if (found.length !== 1) return;
  const value = found[0].slice(key.length);
  return officeLoginId(value) ? value : undefined;
}

function sendError(res: Response, status = 400) {
  if (!canWrite(res)) return;
  res.removeHeader("Set-Cookie");
  res.status(status).json({ error: "calendar_consent_unavailable" });
}

function canWrite(res: Response) {
  return !res.destroyed && !res.writableEnded && !res.headersSent && !!res.socket && !res.socket.destroyed;
}

/** Keep the final lease check and the actual cookie/body writes in the
 * same synchronous operation. A closed connection must release its proof. */
function respond<T>(res: Response, result: CalendarConsentResult<T>, serialize: (value: T) => void) {
  if (result.kind !== "ready") {
    sendError(res, result.kind === "conflict" ? 409 : result.kind === "denied" ? 403 : 503);
    return;
  }
  if (!canWrite(res)) {
    result.deliver();
    return;
  }
  const delivered = result.deliver(value => {
    if (!canWrite(res)) throw new Error("Calendar response closed");
    serialize(value);
  });
  if (!delivered) sendError(res, 503);
}

// The only JSON values on these routes are opaque handles and null. Such
// values cannot contain a colon. Count separators before JSON.parse can
// collapse duplicate keys, including differently escaped spellings.
function fields(req: Request, names: readonly string[]): Record<string, unknown> | undefined {
  if (!Buffer.isBuffer(req.body)) return;
  const source = req.body.toString("utf8");
  if ((source.match(/:/g)?.length ?? 0) !== names.length) return;
  const value: unknown = JSON.parse(source);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== names.length || !names.every(name => Object.hasOwn(value, name))) return;
  return value as Record<string, unknown>;
}

function receipt(res: Response, state: string, ticket: string) {
  const nonce = randomBytes(16).toString("base64");
  const message = JSON.stringify({ state, ticket }).replace(/</g, "\\u003c");
  res.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-" + nonce + "'");
  res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Return to PixelOffice</title><p>Return to your office tab to finish connecting Calendar.</p>
<script nonce="${nonce}">const message=${message};
const channel=new BroadcastChannel("pixeloffice.calendar."+message.state);
channel.postMessage(message);channel.close();window.close();</script></html>`);
}

function authorize(options: CalendarRouterOptions, url: string, state: string): boolean {
  const actual = new URL(url);
  const params = actual.searchParams;
  const required = {
    client_id: options.clientId, response_type: "code", response_mode: "form_post",
    redirect_uri: options.origin + options.path + "/callback", state,
  };
  return actual.origin + actual.pathname === options.authorizationEndpoint &&
    params.size === Object.keys(required).length &&
    Object.entries(required).every(([name, value]) => params.get(name) === value);
}

async function callback(req: Request, res: Response, service: CalendarRouterOptions["service"]) {
  if (!Buffer.isBuffer(req.body)) return sendError(res);
  const form = new URLSearchParams(req.body.toString("utf8"));
  const state = form.get("state"), code = form.get("code"), denied = form.get("error") === "access_denied";
  if (!officeLoginId(state) || form.size !== 2 || (!denied && (!code || !/^[!-~]{1,4096}$/.test(code)))) {
    return sendError(res);
  }
  const browser = proof(req, state);
  if (!browser) return sendError(res, 403);
  const result = await service.callback(state, browser, denied ? "denied" : { code: code! });
  if (denied && result.kind === "denied" && canWrite(res)) {
    res.clearCookie(prefix + state, cookie);
    res.status(403).json({ error: "calendar_consent_denied" });
    return;
  }
  respond(res, result, value => receipt(res, value.state, value.ticket));
}

async function operation(req: Request, res: Response, options: CalendarRouterOptions) {
  const { service, jwt } = options;
  const token = bearerToken(req);
  const session = token && jwt.tryVerify(token);
  if (!session || !officeSessionStamp(session.sub, session.officeRevision, session.officeLoginId)) {
    return sendError(res, 401);
  }
  const { sub, role, exp, officeRevision, officeLoginId: login } = session;
  const ctx: CalendarRequestContext = {
    origin: req.get("origin")!, verified: { sub, role, exp, officeRevision, officeLoginId: login },
  };
  if (req.path === "/status") {
    if (!fields(req, [])) return sendError(res);
    return respond(res, await service.status(ctx), value => res.json(value));
  }
  if (req.path === "/start" || req.path === "/disconnect") {
    const data = fields(req, ["expectedVersion"]);
    const version = data?.expectedVersion;
    if (version !== null && !officeLoginId(version)) return sendError(res);
    if (req.path === "/disconnect") {
      return respond(res, await service.disconnect(ctx, version), value => res.json(value));
    }
    if (handles(req).filter(entry => entry.startsWith(prefix)).length >= maxCookies) return sendError(res, 429);
    return respond(res, await service.start(ctx, version), ({ state, tabProof, browserProof, authorizationUrl }) => {
      if (!authorize(options, authorizationUrl, state)) throw Error("Unexpected authorization URL");
      res.cookie(prefix + state, browserProof, { ...cookie, maxAge: CALENDAR_CONSENT_MS });
      res.json({ state, tabProof, authorizationUrl });
    });
  }
  const finish = req.path === "/finish";
  const data = fields(req, finish ? ["state", "tabProof", "ticket"] : ["state", "tabProof"]);
  if (!data || !officeLoginId(data.state) || !officeLoginId(data.tabProof) || (finish && !officeLoginId(data.ticket))) {
    return sendError(res);
  }
  const { state, tabProof, ticket } = data;
  const browser = proof(req, state);
  if (!browser || !canWrite(res)) return sendError(res, 403);
  if (!finish) {
    if (!service.cancel(ctx, state, browser, tabProof)) return sendError(res, 403);
    res.clearCookie(prefix + state, cookie);
    res.status(204).end();
    return;
  }
  respond(res, await service.finish(ctx, state, browser, tabProof, ticket), value => {
    res.clearCookie(prefix + state, cookie);
    res.json(value);
  });
}

/** Deliberately unmounted. Only the registered provider origin may submit
 * the callback, and only a verified office tab may complete the grant. */
export function createCalendarConsentRouter(options: CalendarRouterOptions): Router {
  const office = new URL(options.origin), endpoint = new URL(options.authorizationEndpoint);
  if (office.protocol !== "https:" || office.origin !== options.origin || endpoint.protocol !== "https:" ||
      endpoint.origin + endpoint.pathname !== options.authorizationEndpoint || endpoint.origin === office.origin ||
      !/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(options.path) || !/^[a-zA-Z0-9._-]{1,128}$/.test(options.clientId)) {
    throw new Error("Invalid Calendar consent registration");
  }
  const router = Router({ caseSensitive: true, strict: true });
  const json = raw({ type: "application/json", limit: "1kb", inflate: false });
  const form = raw({ type: "application/x-www-form-urlencoded", limit: "12kb", inflate: false });
  router.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    });
    if (req.method !== "POST" || req.originalUrl !== options.path + req.path ||
        !["/start", "/status", "/callback", "/finish", "/cancel", "/disconnect"].includes(req.path)) {
      return sendError(res);
    }
    const headers = req.headersDistinct;
    if (!req.secure || req.get("host") !== office.host || headers.host?.length !== 1 ||
        headers.origin?.length !== 1 || (headers.authorization?.length ?? 0) > 1 || headers["content-type"]?.length !== 1) {
      return sendError(res, 403);
    }
    const provider = req.path === "/callback";
    const site = req.get("sec-fetch-site");
    if (provider ? req.get("origin") !== endpoint.origin || !!req.get("authorization") :
        req.get("origin") !== office.origin || (site && site !== "same-origin") || req.get("x-pixeloffice-calendar") !== "1") {
      return sendError(res, 403);
    }
    const type = provider ? "application/x-www-form-urlencoded" : "application/json";
    if (!req.is(type)) return sendError(res, 415);
    (provider ? form : json)(req, res, next);
  });
  router.use((req, res, next) => {
    if (!canWrite(res)) return;
    const work = req.path === "/callback" ? callback(req, res, options.service) : operation(req, res, options);
    work.catch(next);
  });
  const failure: ErrorRequestHandler = (_error, _req, res, _next) => sendError(res);
  router.use(failure);
  return router;
}
