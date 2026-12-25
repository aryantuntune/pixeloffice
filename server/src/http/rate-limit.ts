// ---------------------------------------------------------------------------
// Bounded process-local token budgets for source, verified subject and
// route-specific admission lanes. Not a distributed/multi-replica quota.
// GET/HEAD /api/health and /api/ready never consume these budgets.
//
// Framework note: this is the one place HTTP-shaped logic lives; the limiting
// algorithm itself (TokenBucket) is framework-free and unit-tested directly.
// ---------------------------------------------------------------------------

import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { NextFunction, Request, Response } from "express";
import { bearerToken } from "../auth/middleware";

export interface RateLimitOptions {
  /** Bucket capacity = max burst. Also the steady-state budget per window. */
  capacity?: number;
  /** Length of the refill window in ms (capacity tokens refill over this). */
  windowMs?: number;
  /** Predicate: return true to skip limiting for a request (default: GET/HEAD probes). */
  skip?: (req: Request) => boolean;
  /** Identify the caller. Default: best-effort client IP. */
  keyFor?: (req: Request) => string;
  /**
   * Whether the server sits behind a vetted reverse proxy. Only when true is the
   * client-supplied X-Forwarded-For header honored (via Express's parsed
   * req.ip). Defaults to false so the limiter cannot be bypassed by XFF
   * spoofing on a directly-exposed server. Set TRUST_PROXY (and Express
   * `trust proxy`) to enable it behind a real proxy.
   */
  trustProxy?: boolean;
  /** Injectable clock for tests. Default: Date.now. */
  now?: () => number;
  /** Periodically evict idle buckets so memory does not grow unbounded. */
  sweepIntervalMs?: number;
  /** Hard bound on each process-local key table. */
  maxBuckets?: number;
  /** Aggregate budget for an individual targeted limiter. */
  globalCapacity?: number;
}

const DEFAULT_CAPACITY = 60;
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_SWEEP_MS = 30_000;

/**
 * A single continuous-refill token bucket. `capacity` tokens refill linearly
 * over `windowMs`. Framework-free + deterministic via an injected clock.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly capacity: number,
    private readonly windowMs: number,
    now: number,
  ) {
    this.tokens = capacity;
    this.lastRefill = now;
  }

  /** Refill rate in tokens per millisecond. */
  private get ratePerMs(): number {
    return this.capacity / this.windowMs;
  }

  /** Attempt to spend one token. Returns true if allowed. */
  tryRemove(now: number): boolean {
    this.refill(now);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  /** Tokens currently available (after refilling to `now`). */
  available(now: number): number {
    this.refill(now);
    return Math.floor(this.tokens);
  }

  /** Whole ms until at least one token is available (0 if some now). */
  retryAfterMs(now: number): number {
    this.refill(now);
    if (this.tokens >= 1) return 0;
    const needed = 1 - this.tokens;
    return Math.ceil(needed / this.ratePerMs);
  }

  /** True if the bucket is full (used by the sweeper to evict idle entries). */
  isFull(now: number): boolean {
    this.refill(now);
    return this.tokens >= this.capacity;
  }

  private refill(now: number): void {
    if (now <= this.lastRefill) return;
    const elapsed = now - this.lastRefill;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.ratePerMs);
    this.lastRefill = now;
  }
}

/** Express may consume an extra slash at a router mount, hiding a second
 * separator from req.path while the nested router still dispatches. Inspect
 * the original path only (not query values, which can legitimately contain
 * URLs). Reject ambiguous path separators before any probe or special lane. */
function duplicatedSeparator(req: Request): boolean {
  return (req.originalUrl ?? req.path).split("?", 1)[0].includes("//");
}

/** Health and readiness probes must not share the normal API budget. */
export function isHealthCheck(req: Request): boolean {
  if (duplicatedSeparator(req) || (req.method !== "GET" && req.method !== "HEAD")) return false;
  // Match the default Express admin router: case-insensitive literal route,
  // at most one trailing slash, GET's automatic HEAD fallback. Never decode
  // static route segments; an encoded or doubled prefix is not a probe.
  const path = req.path.toLowerCase().replace(/\/$/, "");
  const relative = path === "/health" || path === "/ready";
  if (req.baseUrl) return req.baseUrl.toLowerCase() === "/api" && relative;
  // Also support unmounted fixtures; the production limiter is mounted.
  return relative || path === "/api/health" || path === "/api/ready";
}

/**
 * Best-effort client IP used as the rate-limit key.
 *
 * SECURITY: `X-Forwarded-For` is attacker-controlled and is only meaningful when
 * the server actually sits behind a vetted proxy. Honoring it unconditionally
 * lets an attacker mint a fresh bucket per request (random XFF) and defeat the
 * limiter entirely. We therefore ONLY trust XFF when `trustProxy` is true (set
 * via the TRUST_PROXY env / Express `trust proxy`). When trusted, we defer to
 * `req.ip`, which Express resolves from the forwarded chain according to its own
 * `trust proxy` setting rather than blindly taking the first hop. When NOT
 * trusted, we key off the real socket peer address and ignore XFF completely.
 */
export function clientIp(req: Request, trustProxy = false): string {
  if (trustProxy) {
    // Express has already parsed the forwarded chain into req.ip per its
    // `trust proxy` config; fall back to the socket peer if unavailable.
    return req.ip ?? req.socket?.remoteAddress ?? "unknown";
  }
  // Not behind a trusted proxy: never honor client-supplied XFF.
  return req.socket?.remoteAddress ?? req.ip ?? "unknown";
}

/** Restrict a configured value to a finite, meaningful range; a typo must
 * neither remove protection nor permanently block all callers. */
function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  return Number.isSafeInteger(value) && value! >= min && value! <= max ? value! : fallback;
}

interface BudgetOptions {
  capacities: readonly number[];
  globalCapacity: number;
  windowMs: number;
  maxBuckets: number;
  sweepMs: number;
  now: () => number;
}
type Verdict =
  | { allowed: true; capacity: number; remaining: number }
  | { allowed: false; retryMs: number };

/** Each table is independently bounded, so a public caller cannot occupy the
 * verified-subject table. Keys are instance-private HMACs and no raw identity
 * or source address is retained. A saturated table refuses new keys rather
 * than evicting a live, rate-limited bucket. */
function budget(options: BudgetOptions) {
  const secret = randomBytes(32);
  const tables = options.capacities.map(() => new Map<string, TokenBucket>());
  const global = new TokenBucket(options.globalCapacity, options.windowMs, options.now());
  let timer: NodeJS.Timeout | undefined;
  function scheduleSweep(): void {
    if (timer || !tables.some(table => table.size)) return;
    timer = setTimeout(() => {
      timer = undefined;
      const at = options.now();
      for (const table of tables) {
        for (const [key, bucket] of table) {
          if (bucket.isFull(at)) table.delete(key);
        }
      }
      scheduleSweep();
    }, options.sweepMs);
    timer.unref();
  }
  function take(keys: readonly string[]): Verdict {
    const at = options.now();
    const globalWait = global.retryAfterMs(at);
    if (globalWait > 0) return { allowed: false, retryMs: globalWait };
    const entries = keys.map((raw, i) => {
      // Include the table index so a source address and subject cannot alias.
      const key = createHmac("sha256", secret).update(String(i)).update("\0").update(raw).digest("base64url");
      const table = tables[i];
      const existing = table.get(key);
      return { table, key, existing, capacity: options.capacities[i] };
    });
    // Do not admit even an empty new bucket when another table is saturated.
    if (entries.some(entry => !entry.existing && entry.table.size >= options.maxBuckets)) {
      return { allowed: false, retryMs: options.sweepMs };
    }
    const selected = entries.map(entry => entry.existing ??
      new TokenBucket(entry.capacity, options.windowMs, at));
    const wait = Math.max(0, ...selected.map(bucket => bucket.retryAfterMs(at)));
    if (wait > 0) return { allowed: false, retryMs: wait };
    // All budgets have one token and no asynchronous boundary lies here.
    // A local denial never charges the global budget or another caller's
    // shared IP. Likewise an aggregate denial never charges the individual.
    for (const [i, entry] of entries.entries()) {
      if (!entry.existing) entry.table.set(entry.key, selected[i]);
      selected[i].tryRemove(at);
    }
    global.tryRemove(at);
    scheduleSweep();
    return {
      allowed: true,
      capacity: options.capacities[0],
      remaining: Math.min(global.available(at), ...selected.map(bucket => bucket.available(at))),
    };
  }
  return { take, tables };
}

function report(verdict: Verdict, res: Response, next: NextFunction): void {
  if (verdict.allowed) {
    res.setHeader("X-RateLimit-Limit", String(verdict.capacity));
    res.setHeader("X-RateLimit-Remaining", String(verdict.remaining));
    next();
    return;
  }
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(verdict.retryMs / 1000))));
  res.setHeader("Cache-Control", "no-store");
  // Fixed category: this request never entered a route handler. Do not treat
  // other 429s or an ambiguous transport failure as proof a write is unconsumed.
  res.status(429).json({
    error: "Too many requests, slow down.", code: "rate_limited_before_dispatch",
  });
}

function common(options: RateLimitOptions) {
  const capacity = bounded(options.capacity, DEFAULT_CAPACITY, 1, 10_000);
  const windowMs = bounded(options.windowMs, DEFAULT_WINDOW_MS, 1_000, 3_600_000);
  const sweepMs = bounded(options.sweepIntervalMs, DEFAULT_SWEEP_MS, 1, 3_600_000);
  return {
    capacity, windowMs, sweepMs,
    maxBuckets: bounded(options.maxBuckets, 4096, 1, 16_384),
    now: options.now ?? (() => performance.now()),
  };
}

/** Canonicalize the effective source, not unchecked XFF text. Malformed or
 * missing addresses share one fallback bucket rather than minting new keys. */
export function canonicalSource(value: string): string {
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6 || value.includes("%")) return "unknown";
  // URL canonicalization makes equivalent expanded/compressed spellings equal.
  try {
    const host = new URL("http://[" + value + "]").hostname.slice(1, -1);
    const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
      return [high >> 8, high & 255, low >> 8, low & 255].join(".");
    }
    return host;
  } catch { return "unknown"; }
}

/** Backward-compatible targeted limiter (including companion exchange). Its
 * independent aggregate budget also prevents rotating-address floods. */
export function createRateLimiter(options: RateLimitOptions = {}) {
  const shared = common(options);
  const group = budget({
    ...shared,
    capacities: [shared.capacity],
    globalCapacity: bounded(options.globalCapacity, shared.capacity * 50, 1, 10_000_000),
  });
  const skip = options.skip ?? isHealthCheck;
  const keyFor = options.keyFor ?? ((req: Request) => canonicalSource(clientIp(req, options.trustProxy)));
  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    if (skip(req)) return next();
    const raw = keyFor(req);
    const key = raw.length <= 4096 ? raw : "unknown";
    report(group.take([key]), res, next);
  };
  // Existing test seam; production callers must not inspect rate-budget keys.
  return Object.assign(middleware, { buckets: group.tables[0] });
}

export interface OfficeRateLimitOptions extends Omit<RateLimitOptions, "keyFor" | "globalCapacity"> {
  /** Identify a successfully verified office token. This is a rate category,
   * not an authorization decision; route guards must still verify access. */
  verifySubject(token: string): string | null;
}

type SpecialLane = "metadata" | "enrollment" | "handoff" | "credential" | "anonymous";

/** Match the auth router's actual URL semantics, including HEAD's GET fallback
 * and Express decoding a dynamic provider parameter. Unknown/invalid auth
 * spellings remain on the strict anonymous budget rather than gaining the
 * larger authenticated member budget merely by presenting a bearer. */
function specialLane(req: Request): SpecialLane | null {
  const method = req.method === "HEAD" ? "GET" : req.method;
  const raw = req.path;
  const trailing = raw.endsWith("/");
  const parts = (trailing ? raw.slice(0, -1) : raw).split("/");
  if (parts.shift() !== "") return "anonymous";
  if (parts[0]?.toLowerCase() === "api") {
    if (req.baseUrl) return "anonymous"; // /api/api/... is not an enrollment route
    parts.shift();
  }
  let decoded: string[];
  try { decoded = parts.map(part => decodeURIComponent(part)); }
  catch { return "anonymous"; }
  if (!decoded.length || decoded.some(part => !part || part === "." || part === ".." ||
    part.includes("/") || part.includes(String.fromCharCode(92)) ||
    [...part].some(char => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127))) {
    return "anonymous";
  }
  // Static route segments are literal, case-insensitive in the legacy
  // router; decoding a static spelling must not create a special lane.
  const lower = parts.map(part => part.toLowerCase());
  if (decoded[0]?.toLowerCase() !== "auth") return null;
  if (lower[0] !== "auth") return "anonymous";

  // The company router's inner paths are strict/case-sensitive and reject a
  // query entirely. The Express mount prefix itself is case-insensitive.
  if (lower[1] === "company") {
    if (parts.length !== 3 || trailing || req.originalUrl?.includes("?") || method !== "POST") return "anonymous";
    if (parts[2] === "start") return "enrollment";
    if (parts[2] === "callback" || parts[2] === "finish" || parts[2] === "cancel") return "handoff";
    return "anonymous";
  }
  if (parts.length === 2) {
    if (method === "GET" && lower[1] === "config") return "metadata";
    if (method === "GET" && lower[1] === "me") return null;
    return "anonymous";
  }
  if (parts.length === 3) {
    if (lower[1] === "greythr" && method === "POST") {
      if (lower[2] === "login" || lower[2] === "reconnect") return "credential";
      if (lower[2] === "logout") return null;
      return "anonymous";
    }
    // Only the legacy dynamic parameter is decoded, and its actual value is
    // case-sensitive when the configured provider map is consulted.
    if (method === "GET" && (decoded[1] === "google" || decoded[1] === "microsoft")) {
      if (lower[2] === "login") return "enrollment";
      if (lower[2] === "callback") return "handoff";
    }
    return "anonymous";
  }
  if (parts.length === 4 && lower[1] === "google" && lower[2] === "calendar") {
    if (method === "GET" && lower[3] === "callback") return "handoff";
    if (method === "GET" && (lower[3] === "connect" || lower[3] === "status")) return null;
    if (method === "POST" && lower[3] === "disconnect") return null;
  }
  return "anonymous";
}

function candidateToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string" || header.length > 8192) return null;
  const token = bearerToken(req);
  return token && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) ? token : null;
}

function verifiedSubject(token: string, verify: OfficeRateLimitOptions["verifySubject"]): string | null {
  try {
    const subject = verify(token);
    return typeof subject === "string" && subject.length > 0 && subject.length <= 1024 ? subject : null;
  } catch { return null; }
}

/** Single-process office budgets. Per-lane aggregates bound total admitted
 * requests by their sum and reserve normal member and existing handoff
 * capacity even if unauthenticated traffic exhausts another lane. */
export function createOfficeRateLimiter(options: OfficeRateLimitOptions) {
  const shared = common(options);
  const c = shared.capacity;
  const lane = (capacities: number[], globalFactor: number) => budget({
    ...shared, capacities, globalCapacity: c * globalFactor,
  });
  const groups = {
    member: lane([c, c * 100], 200),  // stable subject + high shared source budget
    verification: lane([c * 200], 400), // bound even invalid JWT signature work
    anonymous: lane([c], 30),
    credential: lane([c], 20),       // do not increase password-guessing burst
    metadata: lane([c * 10], 50),    // inexpensive public config
    enrollment: lane([c * 4], 40),   // IdP redirect / new attempt
    handoff: lane([c * 8], 80),      // preserve completion/cancellation headroom
  };
  const skip = options.skip ?? isHealthCheck;
  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    if (duplicatedSeparator(req)) {
      // Never let an alias dispatch via another lane after the intended
      // enrollment, handoff, credential or ordinary member lane is exhausted.
      const source = canonicalSource(clientIp(req, options.trustProxy));
      return report(groups.anonymous.take([source]), res, () => {
        res.setHeader("Cache-Control", "no-store");
        res.status(400).json({ error: "Invalid API route.", code: "invalid_api_route" });
      });
    }
    if (skip(req)) return next();
    const source = canonicalSource(clientIp(req, options.trustProxy));
    const special = specialLane(req);
    if (special) return report(groups[special].take([source]), res, next);
    const token = candidateToken(req);
    // An attempted signature check itself uses processor time. Account for
    // that separate resource before verification, not as an application debit.
    if (token !== null) {
      const attempt = groups.verification.take([source]);
      if (!attempt.allowed) return report(attempt, res, next);
    }
    const subject = token === null ? null : verifiedSubject(token, options.verifySubject);
    report(subject === null ? groups.anonymous.take([source]) : groups.member.take([subject, source]), res, next);
  };
  // Aggregate counts only; test seam never exposes raw source or subject.
  return Object.assign(middleware, {
    bucketCounts: () => Object.fromEntries(
      Object.entries(groups).map(([kind, group]) => [kind, group.tables.map(table => table.size)]),
    ),
  });
}
