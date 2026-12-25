// Enterprise-only durable subject authority storage. Not a login or
// authorization route: the caller must independently verify the IdP's
// admission/assignment and, for changes, an eligible configured owner.
import type { QueryResultRow } from "pg";
import { isCompanyId, isIssuer } from "../company/identity";
import { authorityClock, type AuthorityTime } from "./authority-clock";

export interface OfficeAccess {
  readonly subject: string;
  readonly enabled: boolean;
  /** Canonical decimal bigint string, safe across JSON/JWT and pg decoders. */
  readonly revision: string;
}

export interface AuthorityActor {
  readonly subject: string;
  readonly revision: string;
  readonly expiresAt: number;
  /** Captured from the same process-local monotonic clock at operation entry. */
  readonly expiresMono: number;
}
export interface AuthorityChange {
  readonly actor: AuthorityActor;
  readonly target: string;
  /** null means the target does not yet exist in this office's authority table. */
  readonly expectedRevision: string | null;
  readonly enabled: boolean;
}
export type AuthorityChangeResult =
  | { kind: "changed" | "unchanged"; access: OfficeAccess }
  | { kind: "conflict"; current: OfficeAccess | null }
  | { kind: "forbidden" };

export interface OfficeAuthorityRepository {
  read(subject: string): Promise<OfficeAccess | null>;
  readMany(subjects: readonly string[]): Promise<ReadonlyMap<string, OfficeAccess>>;
  /** Only after a fresh verified company admission. Never re-enables a row. */
  recordVerifiedAdmission(subject: string): Promise<OfficeAccess>;
  change(input: AuthorityChange): Promise<AuthorityChangeResult>;
}

export interface AuthorityQueries {
  query<R extends QueryResultRow = QueryResultRow>(statement: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
}
export interface AuthorityTransactions {
  transaction<T>(operation: (db: AuthorityQueries) => Promise<T>): Promise<T>;
}
export interface AuthorityClient extends AuthorityQueries {
  release(destroy?: boolean): void;
}
export interface AuthorityPool {
  connect(): Promise<AuthorityClient>;
}

/** All admission and authority changes are short single-office transactions.
 * Provide a pool with bounded checkout time and concurrency; do not wire the
 * optional in-memory user repository as this enterprise authority. */
export class PostgresAuthorityTransactions implements AuthorityTransactions {
  constructor(private readonly pool: AuthorityPool) {}
  async transaction<T>(operation: (db: AuthorityQueries) => Promise<T>): Promise<T> {
    let client: AuthorityClient;
    try { client = await this.pool.connect(); } catch { throw new OfficeAuthorityUnavailable(); }
    let discard = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL statement_timeout = '5000ms'");
      await client.query("SET LOCAL lock_timeout = '2000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '10000ms'");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      // A failed commit is an unknown outcome: caller must read current state,
      // never assume that an offboarding was or was not applied and retry blindly.
      throw new OfficeAuthorityUnavailable();
    } finally {
      client.release(discard);
    }
  }
}

export class OfficeAuthorityUnavailable extends Error {
  constructor() { super("Office authorization storage is unavailable."); this.name = "OfficeAuthorityUnavailable"; }
}

const MAX = 9223372036854775807n;
export const authorityRevision = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= MAX;
const columns = "subject, enabled, revision::text AS revision";

// A separate lock from schema/user/meeting locks. Serialize the small number
// of initial company admissions and owner access changes in this office DB.
// Use READ COMMITTED (default pg transaction isolation) with a new statement
// after lock acquisition, never a single pre-lock snapshot.
const OFFICE_AUTHORITY_LOCK_KEY = 0x504f_4155;

function record(row: unknown, expected: string): OfficeAccess {
  if (!row || typeof row !== "object" || !("subject" in row) || row.subject !== expected ||
      !("enabled" in row) || typeof row.enabled !== "boolean" ||
      !("revision" in row) || !authorityRevision(row.revision)) throw new OfficeAuthorityUnavailable();
  return Object.freeze({ subject: expected, enabled: row.enabled, revision: row.revision });
}

export class PostgresOfficeAuthorityRepository implements OfficeAuthorityRepository {
  private readonly prefix: string;
  private readonly owners: ReadonlySet<string>;
  private readonly clock: () => AuthorityTime;

  /** Use the current verified issuer and deployment-configured company owner
   * IDs, never a request body list or a mutable profile role. No bootstrap grant. */
  constructor(private readonly tx: AuthorityTransactions, issuer: string, configuredOwners: readonly string[], now = Date.now, monotonicNow?: () => number) {
    if (!isIssuer(issuer)) throw new Error("Invalid office authority issuer");
    this.prefix = "oidc:" + Buffer.from(issuer).toString("base64url") + ".";
    if (!configuredOwners.length || !configuredOwners.every(id => this.validSubject(id))) {
      throw new Error("Office authority requires configured company owners");
    }
    this.owners = new Set(configuredOwners);
    this.clock = authorityClock(now, monotonicNow);
  }

  private validSubject(subject: string): boolean {
    return typeof subject === "string" && subject.startsWith(this.prefix) && isCompanyId(subject);
  }
  private assertSubject(subject: string): void {
    if (!this.validSubject(subject)) throw new Error("Invalid office authority identity");
  }

  private async select(query: AuthorityQueries, subject: string): Promise<OfficeAccess | null> {
    const { rows } = await query.query(
      `SELECT ${columns} FROM office_subject_authority WHERE subject = $1`, [subject],
    );
    if (rows.length > 1) throw new OfficeAuthorityUnavailable();
    return rows.length ? record(rows[0], subject) : null;
  }
  private async lock(query: AuthorityQueries): Promise<void> {
    await query.query("SELECT pg_catalog.pg_advisory_xact_lock($1)", [OFFICE_AUTHORITY_LOCK_KEY]);
  }
  private async insert(query: AuthorityQueries, subject: string, enabled: boolean): Promise<OfficeAccess> {
    const { rows } = await query.query(
      `INSERT INTO office_subject_authority (subject, enabled, revision)
       VALUES ($1, $2, pg_catalog.nextval('office_authority_revision_seq'::pg_catalog.regclass))
       RETURNING ${columns}`, [subject, enabled],
    );
    if (rows.length !== 1) throw new OfficeAuthorityUnavailable();
    const saved = record(rows[0], subject);
    if (saved.enabled !== enabled) throw new OfficeAuthorityUnavailable();
    return saved;
  }

  async read(subject: string): Promise<OfficeAccess | null> {
    this.assertSubject(subject);
    return this.tx.transaction(db => this.select(db, subject));
  }

  async readMany(subjects: readonly string[]): Promise<ReadonlyMap<string, OfficeAccess>> {
    if (subjects.length > 4096) throw new Error("Office authority batch is too large");
    const requested = new Set(subjects);
    for (const subject of requested) this.assertSubject(subject);
    return this.tx.transaction(async db => {
      const { rows } = await db.query(
        `SELECT ${columns} FROM office_subject_authority WHERE subject = ANY($1::text[])`, [[...requested]],
      );
      const records = new Map<string, OfficeAccess>();
      for (const row of rows) {
        if (typeof row.subject !== "string" || !requested.has(row.subject) || records.has(row.subject)) {
          throw new OfficeAuthorityUnavailable();
        }
        records.set(row.subject, record(row, row.subject));
      }
      return records;
    });
  }

  async recordVerifiedAdmission(subject: string): Promise<OfficeAccess> {
    this.assertSubject(subject);
    return this.tx.transaction(async db => {
      await this.lock(db);
      return await this.select(db, subject) ?? await this.insert(db, subject, true);
    });
  }

  async change(input: AuthorityChange): Promise<AuthorityChangeResult> {
    const { target, expectedRevision, enabled } = input;
    const actorSubject = input.actor.subject, actorRevision = input.actor.revision, actorExpiresAt = input.actor.expiresAt;
    const actorExpiresMono = input.actor.expiresMono;
    this.assertSubject(actorSubject);
    this.assertSubject(target);
    if (!authorityRevision(actorRevision) || (expectedRevision !== null && !authorityRevision(expectedRevision)) ||
        typeof enabled !== "boolean" || !Number.isSafeInteger(actorExpiresAt) || actorExpiresAt <= 0 ||
        !Number.isSafeInteger(actorExpiresMono) || actorExpiresMono <= 0) {
      throw new Error("Invalid office authority change");
    }
    const expired = () => {
      const observed = this.clock();
      return observed.wall >= actorExpiresAt || observed.mono >= actorExpiresMono;
    };
    // An owner cannot disable or otherwise mutate their own access. At least
    // the initiating configured owner must survive every authorized change.
    if (!this.owners.has(actorSubject) || actorSubject === target || expired()) return { kind: "forbidden" };
    return this.tx.transaction(async db => {
      await this.lock(db);
      if (expired()) return { kind: "forbidden" };
      const acting = await this.select(db, actorSubject);
      if (!acting?.enabled || acting.revision !== actorRevision || expired()) return { kind: "forbidden" };

      const old = await this.select(db, target);
      if (expired()) return { kind: "forbidden" };
      if ((old?.revision ?? null) !== expectedRevision) return { kind: "conflict", current: old };
      if (!old) {
        // Owners may proactively block a known verified identity. Never create
        // an enabled account by a management action; first login must be IdP-admitted.
        if (enabled) return { kind: "conflict", current: null };
        return { kind: "changed", access: await this.insert(db, target, false) };
      }
      if (old.enabled === enabled) return { kind: "unchanged", access: old };

      const { rows } = await db.query(
        `UPDATE office_subject_authority
         SET enabled = $2, revision = pg_catalog.nextval('office_authority_revision_seq'::pg_catalog.regclass)
         WHERE subject = $1 AND revision = $3::bigint
         RETURNING ${columns}`, [target, enabled, old.revision],
      );
      if (rows.length !== 1) throw new OfficeAuthorityUnavailable();
      const saved = record(rows[0], target);
      if (saved.enabled !== enabled || BigInt(saved.revision) <= BigInt(old.revision)) throw new OfficeAuthorityUnavailable();
      return { kind: "changed", access: saved };
    });
  }
}
