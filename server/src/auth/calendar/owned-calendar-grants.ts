// Enterprise grant storage boundary, deliberately not wired into runtime.
// Owners are server-verified authority leases, never caller-provided identity.
import { randomBytes } from "node:crypto";
import { isCompanyId, isIssuer } from "../company/identity";
import { authorityRevision, officeLoginId } from "../authority/office-authority-claims";
import { authorityClock } from "../authority/authority-clock";
import type { OfficeAuthorityLease } from "../authority/office-authority.service";
import type { AuthorityPool, AuthorityClient, AuthorityQueries } from "../authority/office-authority.repository";
import { CalendarGrantUnavailable, EncryptedCalendarGrantCodec, type CalendarGrantSecret } from "./owned-calendar-grant-codec";

const opaque = () => randomBytes(32).toString("base64url");
const MAX_CONSENT_MS = 180_000;
const MAX_PAGE = 250;

export interface CalendarGrantStatus { readonly version: string | null; readonly connected: boolean }
export type CalendarGrantMutation =
  | { readonly kind: "ok"; readonly status: CalendarGrantStatus }
  | { readonly kind: "conflict"; readonly status: CalendarGrantStatus }
  | { readonly kind: "denied" };
export type CalendarGrantOwner = Pick<OfficeAuthorityLease, "subject" | "officeRevision" | "officeLoginId" | "expiresAt" | "current">;
export interface OwnedCalendarGrant extends CalendarGrantSecret {
  readonly subject: string;
  readonly revision: string;
  readonly version: string;
}
export interface CalendarGrantIndexPage { readonly subjects: readonly string[]; readonly next: string | null }
export interface CalendarConsentIntent {
  readonly id: string;
  /** Absolute wall expiry, no later than the initiating signed session. */
  readonly expiresAt: number;
}
export interface RetiringCalendarIntent {
  readonly subject: string;
  readonly revision: string;
  readonly loginId: string;
  readonly id: string;
}

/** Trusted synchronous no-data fence executed only after a real mutation
 * matches the locked current authority and CAS/intent. False means do not write. */
export type CalendarGrantChangeFence = () => boolean;
export interface OwnedCalendarGrants {
  status(owner: CalendarGrantOwner): Promise<CalendarGrantMutation>;
  begin(owner: CalendarGrantOwner, expectedVersion: string | null, intent: CalendarConsentIntent, beforeChange?: CalendarGrantChangeFence): Promise<CalendarGrantMutation>;
  intentCurrent(owner: CalendarGrantOwner, intentId: string): Promise<boolean>;
  install(owner: CalendarGrantOwner, intentId: string, secret: Pick<CalendarGrantSecret, "refreshToken" | "scope">, beforeChange?: CalendarGrantChangeFence): Promise<CalendarGrantMutation>;
  disconnect(owner: CalendarGrantOwner, expectedVersion: string | null, beforeChange?: CalendarGrantChangeFence): Promise<CalendarGrantMutation>;
  /** Trusted server retirement of *only* the exact pending owner/intent. */
  cancelIntent(intent: RetiringCalendarIntent): Promise<boolean>;
  /** Private adapter-only access, never serialize a bearer grant to clients. */
  readGrant(subject: string): Promise<OwnedCalendarGrant | null>;
  retireGrant(subject: string, version: string): Promise<boolean>;
  connectedSubjects(after: string | null, limit: number): Promise<CalendarGrantIndexPage>;
}

class CalendarOwnerRetired extends Error {}
export interface CalendarGrantTransactions {
  transaction<T>(operation: (db: AuthorityQueries) => Promise<T>, beforeCommit?: () => boolean): Promise<T>;
}

/** Same bounded PG transaction policy as office authority; an owner can
 * disappear during a held SQL statement. Recheck immediately before COMMIT
 * dispatch. A network failure after dispatch has unknown outcome. */
export class PostgresCalendarGrantTransactions implements CalendarGrantTransactions {
  constructor(private readonly pool: AuthorityPool) {}
  async transaction<T>(operation: (db: AuthorityQueries) => Promise<T>, beforeCommit?: () => boolean): Promise<T> {
    let client: AuthorityClient;
    try { client = await this.pool.connect(); } catch { throw new CalendarGrantUnavailable(); }
    let discard = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL statement_timeout = '5000ms'");
      await client.query("SET LOCAL lock_timeout = '2000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '10000ms'");
      const result = await operation(client);
      if (beforeCommit && !beforeCommit()) throw new CalendarOwnerRetired();
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      if (err instanceof CalendarOwnerRetired && !discard) throw err;
      throw new CalendarGrantUnavailable();
    } finally { client.release(discard); }
  }
}

interface GrantRow {
  subject: string;
  revision: string;
  stateVersion: string;
  intentId: string | null;
  intentOwner: string | null;
  intentExpiresAt: number | null;
  grantVersion: string | null;
  ciphertext: string | null;
}
const INTERNAL_COLUMNS = `subject, authority_revision::text AS revision, state_version,
  intent_id, intent_owner, intent_expires_ms::text AS intent_expires_ms, grant_version, grant_ciphertext`;
const noGrant = (): CalendarGrantStatus => ({ version: null, connected: false });

function cleanRow(value: unknown, subject: string): GrantRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CalendarGrantUnavailable();
  const r = value as Record<string, unknown>;
  const versionOrNull = (x: unknown): x is string | null => x === null || officeLoginId(x);
  if (r.subject !== subject || !authorityRevision(r.revision) || !officeLoginId(r.state_version) ||
      !versionOrNull(r.intent_id) || !versionOrNull(r.intent_owner) || !versionOrNull(r.grant_version) ||
      !(r.grant_ciphertext === null || (typeof r.grant_ciphertext === "string" && r.grant_ciphertext.length <= 32768)) ||
      (r.grant_version === null) !== (r.grant_ciphertext === null)) throw new CalendarGrantUnavailable();
  let intentExpiresAt: number | null = null;
  if (r.intent_id === null) {
    if (r.intent_owner !== null || r.intent_expires_ms !== null) throw new CalendarGrantUnavailable();
  } else {
    if (r.intent_owner === null || typeof r.intent_expires_ms !== "string" || !/^[1-9][0-9]{0,15}$/.test(r.intent_expires_ms)) throw new CalendarGrantUnavailable();
    intentExpiresAt = Number(r.intent_expires_ms);
    if (!Number.isSafeInteger(intentExpiresAt)) throw new CalendarGrantUnavailable();
  }
  return { subject, revision: r.revision, stateVersion: r.state_version, intentId: r.intent_id,
    intentOwner: r.intent_owner, intentExpiresAt, grantVersion: r.grant_version, ciphertext: r.grant_ciphertext };
}

export interface OwnedCalendarGrantOptions {
  /** Verified persistent office schema (also owns office_subject_authority). */
  schema: string;
  issuer: string;
  /** Stable deployment namespace; never derived from a client request. */
  officeNamespace: string;
  encryptionSecret: string;
  now?: () => number;
  monotonicNow?: () => number;
}

/** Lock the durable authority subject first for every mutation. An offboard
 * UPDATE must serialize with this lock; it invalidates all old-revision
 * grants, even if local service retirement is delayed. No Redis/set split. */
export class PostgresOwnedCalendarGrants implements OwnedCalendarGrants {
  private readonly prefix: string;
  private readonly table: string;
  private readonly authorityTable: string;
  private readonly codec: EncryptedCalendarGrantCodec;
  private readonly now: () => number;

  constructor(private readonly tx: CalendarGrantTransactions, options: OwnedCalendarGrantOptions) {
    if (!isIssuer(options.issuer) || !/^[a-z_][a-z0-9_]{0,62}$/.test(options.schema) ||
        ["public", "information_schema"].includes(options.schema) || options.schema.startsWith("pg_")) throw new CalendarGrantUnavailable();
    this.prefix = "oidc:" + Buffer.from(options.issuer).toString("base64url") + ".";
    this.table = '"' + options.schema + '".office_calendar_grants';
    this.authorityTable = '"' + options.schema + '".office_subject_authority';
    this.codec = new EncryptedCalendarGrantCodec(options.encryptionSecret, options.officeNamespace);
    const clock = authorityClock(options.now, options.monotonicNow);
    this.now = () => clock().wall;
  }

  private assertSubject(subject: string): void {
    if (typeof subject !== "string" || !subject.startsWith(this.prefix) || !isCompanyId(subject)) throw new CalendarGrantUnavailable();
  }
  private clock(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now <= 0) throw new CalendarGrantUnavailable();
    return now;
  }
  private assertVersion(version: string | null): void {
    if (version !== null && !officeLoginId(version)) throw new CalendarGrantUnavailable();
  }
  private async authority(db: AuthorityQueries, subject: string): Promise<string | null> {
    const { rows } = await db.query(`SELECT subject, enabled, revision::text AS revision
      FROM ${this.authorityTable} WHERE subject = $1 FOR UPDATE`, [subject]);
    if (!Array.isArray(rows) || rows.length > 1) throw new CalendarGrantUnavailable();
    if (!rows.length) return null;
    const r = rows[0];
    if (!r || r.subject !== subject || typeof r.enabled !== "boolean" || !authorityRevision(r.revision)) throw new CalendarGrantUnavailable();
    return r.enabled ? r.revision : null;
  }
  private async row(db: AuthorityQueries, subject: string): Promise<GrantRow | null> {
    const { rows } = await db.query(`SELECT ${INTERNAL_COLUMNS} FROM ${this.table} WHERE subject = $1 FOR UPDATE`, [subject]);
    if (!Array.isArray(rows) || rows.length > 1) throw new CalendarGrantUnavailable();
    return rows.length ? cleanRow(rows[0], subject) : null;
  }
  private privateGrant(row: GrantRow): OwnedCalendarGrant | null {
    if (!row.grantVersion) return null;
    const binding = { subject: row.subject, revision: row.revision, version: row.grantVersion };
    return { ...this.codec.decode(binding, row.ciphertext), ...binding };
  }
  private statusOf(row: GrantRow | null): CalendarGrantStatus {
    return row ? { version: row.stateVersion, connected: !!this.privateGrant(row) } : noGrant();
  }
  private empty(subject: string, revision: string): GrantRow {
    return { subject, revision, stateVersion: opaque(), intentId: null, intentOwner: null,
      intentExpiresAt: null, grantVersion: null, ciphertext: null };
  }
  private async write(db: AuthorityQueries, old: GrantRow | null, next: GrantRow): Promise<GrantRow> {
    const values = [next.subject, next.revision, next.stateVersion, next.intentId, next.intentOwner,
      next.intentExpiresAt, next.grantVersion, next.ciphertext];
    const { rows } = old
      ? await db.query(`UPDATE ${this.table}
        SET authority_revision=$2::bigint,state_version=$3,intent_id=$4,intent_owner=$5,
            intent_expires_ms=$6::bigint,grant_version=$7,grant_ciphertext=$8
        WHERE subject=$1 AND state_version=$9 RETURNING ${INTERNAL_COLUMNS}`, [...values, old.stateVersion])
      : await db.query(`INSERT INTO ${this.table} (subject,authority_revision,state_version,intent_id,intent_owner,
        intent_expires_ms,grant_version,grant_ciphertext) VALUES ($1,$2::bigint,$3,$4,$5,$6::bigint,$7,$8)
        RETURNING ${INTERNAL_COLUMNS}`, values);
    if (!Array.isArray(rows) || rows.length !== 1) throw new CalendarGrantUnavailable();
    const written = cleanRow(rows[0], next.subject);
    if (Object.keys(next).some(key => next[key as keyof GrantRow] !== written[key as keyof GrantRow])) throw new CalendarGrantUnavailable();
    return written;
  }
  private async owned(owner: CalendarGrantOwner, operate: (db: AuthorityQueries, old: GrantRow | null,
      row: GrantRow | null, guard: () => void, revision: string, login: string, subject: string) => Promise<CalendarGrantMutation>,
      extraCurrent?: () => boolean): Promise<CalendarGrantMutation> {
    const { subject, officeRevision: revision, officeLoginId: login, expiresAt } = owner;
    this.assertSubject(subject);
    if (!authorityRevision(revision) || !officeLoginId(login) || !Number.isSafeInteger(expiresAt)) return { kind: "denied" };
    const isOwnerCurrent = owner.current.bind(owner);
    const current = () => {
      try { return isOwnerCurrent() && this.clock() < expiresAt && (!extraCurrent || extraCurrent()); } catch { return false; }
    };
    const guard = () => { if (!current()) throw new CalendarOwnerRetired(); };
    try {
      guard();
      return await this.tx.transaction(async db => {
        guard();
        const authorizedRevision = await this.authority(db, subject);
        guard();
        if (authorizedRevision !== revision) return { kind: "denied" } as const;
        const old = await this.row(db, subject);
        guard();
        return operate(db, old, old?.revision === revision ? old : null, guard, revision, login, subject);
      }, current);
    } catch (error) {
      if (error instanceof CalendarOwnerRetired) return { kind: "denied" };
      throw error;
    }
  }

  status(owner: CalendarGrantOwner): Promise<CalendarGrantMutation> {
    return this.owned(owner, async (_db, _old, row) => ({ kind: "ok", status: this.statusOf(row) }));
  }
  begin(owner: CalendarGrantOwner, expectedVersion: string | null, intent: CalendarConsentIntent, beforeChange?: CalendarGrantChangeFence): Promise<CalendarGrantMutation> {
    this.assertVersion(expectedVersion);
    const { id, expiresAt } = intent;
    if (!officeLoginId(id) || !Number.isSafeInteger(expiresAt) || expiresAt > owner.expiresAt ||
        expiresAt <= this.clock() || expiresAt - this.clock() > MAX_CONSENT_MS) return Promise.resolve({ kind: "denied" });
    return this.owned(owner, async (db, old, row, guard, revision, login, subject) => {
      const status = this.statusOf(row);
      if (status.version !== expectedVersion || row?.intentId === id) return { kind: "conflict", status };
      const next = { ...(row ?? this.empty(subject, revision)), stateVersion: opaque(), intentId: id,
        intentOwner: login, intentExpiresAt: expiresAt };
      guard();
      if (beforeChange && !beforeChange()) throw new CalendarOwnerRetired();
      guard();
      return { kind: "ok", status: this.statusOf(await this.write(db, old, next)) };
    }, () => this.clock() < expiresAt);
  }
  /** Private, read-only exact intent proof before provider exchange and
   * after its response. No grant material or identity leaves this boundary. */
  async intentCurrent(owner: CalendarGrantOwner, intentId: string): Promise<boolean> {
    if (!officeLoginId(intentId)) return false;
    let deadline=Infinity;
    const result=await this.owned(owner,async (_db,_old,row,guard,_revision,login)=>{
      if(!row||row.intentId!==intentId||row.intentOwner!==login||row.intentExpiresAt===null)return {kind:"denied"};
      deadline=row.intentExpiresAt;guard();
      return {kind:"ok",status:noGrant()};
    },()=>this.clock()<deadline);
    return result.kind==="ok";
  }
  install(owner: CalendarGrantOwner, intentId: string, secret: Pick<CalendarGrantSecret, "refreshToken" | "scope">, beforeChange?: CalendarGrantChangeFence): Promise<CalendarGrantMutation> {
    if (!officeLoginId(intentId)) return Promise.resolve({ kind: "denied" });
    const { refreshToken, scope } = secret;
    let intentDeadline = Infinity;
    return this.owned(owner, async (db, old, row, guard, revision, login, subject) => {
      if (!row || row.intentId !== intentId || row.intentOwner !== login || row.intentExpiresAt === null) {
        return { kind: "conflict", status: this.statusOf(row) };
      }
      intentDeadline = row.intentExpiresAt;
      guard();
      const version = opaque(), ciphertext = this.codec.encode({ subject, revision, version },
        { refreshToken, scope, connectedAtMs: this.clock() });
      const next = { ...row, stateVersion: opaque(), intentId: null, intentOwner: null, intentExpiresAt: null,
        grantVersion: version, ciphertext };
      guard();
      if (beforeChange && !beforeChange()) throw new CalendarOwnerRetired();
      guard();
      return { kind: "ok", status: this.statusOf(await this.write(db, old, next)) };
    }, () => this.clock() < intentDeadline);
  }
  disconnect(owner: CalendarGrantOwner, expectedVersion: string | null, beforeChange?: CalendarGrantChangeFence): Promise<CalendarGrantMutation> {
    this.assertVersion(expectedVersion);
    return this.owned(owner, async (db, old, row, guard) => {
      const status = this.statusOf(row);
      if (status.version !== expectedVersion) return { kind: "conflict", status };
      if (!row || (!row.grantVersion && !row.intentId)) return { kind: "ok", status };
      guard();
      const next = { ...row, stateVersion: opaque(), intentId: null, intentOwner: null, intentExpiresAt: null,
        grantVersion: null, ciphertext: null };
      guard();
      if (beforeChange && !beforeChange()) throw new CalendarOwnerRetired();
      guard();
      return { kind: "ok", status: this.statusOf(await this.write(db, old, next)) };
    });
  }

  async cancelIntent(intent: RetiringCalendarIntent): Promise<boolean> {
    const { subject, revision, loginId, id } = intent;
    this.assertSubject(subject);
    if (!authorityRevision(revision) || !officeLoginId(loginId) || !officeLoginId(id)) return false;
    return this.tx.transaction(async db => {
      if (await this.authority(db, subject) !== revision) return false;
      const row = await this.row(db, subject);
      if (!row || row.revision !== revision || row.intentId !== id || row.intentOwner !== loginId) return false;
      await this.write(db, row, { ...row, stateVersion: opaque(), intentId: null, intentOwner: null, intentExpiresAt: null });
      return true;
    });
  }
  async readGrant(subject: string): Promise<OwnedCalendarGrant | null> {
    this.assertSubject(subject);
    return this.tx.transaction(async db => {
      const revision = await this.authority(db, subject);
      if (!revision) return null;
      const row = await this.row(db, subject);
      return row?.revision === revision ? this.privateGrant(row) : null;
    });
  }
  async retireGrant(subject: string, version: string): Promise<boolean> {
    this.assertSubject(subject);
    if (!officeLoginId(version)) return false;
    return this.tx.transaction(async db => {
      const revision = await this.authority(db, subject);
      if (!revision) return false;
      const row = await this.row(db, subject);
      if (row?.revision !== revision || row.grantVersion !== version) return false;
      // A provider rejection for the currently accepted grant does not cancel
      // a later pending enrollment, and can never delete its accepted result.
      await this.write(db, row, { ...row, stateVersion: opaque(), grantVersion: null, ciphertext: null });
      return true;
    });
  }
  async connectedSubjects(after: string | null, limit: number): Promise<CalendarGrantIndexPage> {
    if (after !== null) this.assertSubject(after);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new CalendarGrantUnavailable();
    return this.tx.transaction(async db => {
      // Bound the candidate page before checking authority. Stale/offboarded
      // or orphaned encrypted rows never need an unbounded seek for active
      // identities; an empty usable page may still have a continuation.
      // Canonical issuer prefix ends in "."; "/" is its exclusive C-order
      // upper bound. The partial grant index supports this range/order.
      const upper = this.prefix.slice(0, -1) + "/";
      const { rows } = await db.query(`WITH candidates AS MATERIALIZED (
        SELECT g.subject, g.authority_revision FROM ${this.table} g
        WHERE g.grant_version IS NOT NULL
          AND g.subject COLLATE "C" >= $1::text COLLATE "C"
          AND g.subject COLLATE "C" < $2::text COLLATE "C"
          AND ($3::text IS NULL OR g.subject COLLATE "C" > $3::text COLLATE "C")
        ORDER BY g.subject COLLATE "C" LIMIT $4
      ) SELECT c.subject, (a.subject IS NOT NULL) AS connected FROM candidates c
        LEFT JOIN ${this.authorityTable} a
          ON a.subject=c.subject AND a.revision=c.authority_revision AND a.enabled
        ORDER BY c.subject COLLATE "C"`, [this.prefix, upper, after, limit + 1]);
      if (!Array.isArray(rows) || rows.length > limit + 1) throw new CalendarGrantUnavailable();
      let previous = after;
      const subjects: string[] = [];
      let cursor: string | null = null;
      for (const [i, row] of rows.entries()) {
        if (!row || typeof row.subject !== "string" || typeof row.connected !== "boolean" ||
            (previous !== null && row.subject <= previous)) throw new CalendarGrantUnavailable();
        this.assertSubject(row.subject);
        previous = row.subject;
        if (i < limit) {
          cursor = row.subject;
          if (row.connected) subjects.push(row.subject);
        }
      }
      return { subjects, next: rows.length > limit ? cursor : null };
    });
  }
}
