// Internal binding implementation; the production-facing entry point admits
// only the genuinely enterprise Database checkout capability. Structural
// source/limit injection is used in disposable tests, never from a request.
import { performance } from "node:perf_hooks";
import type { QueryResultRow } from "pg";
import { inspectUserSchema } from "../../persistence/user-schema";
import { enterpriseAuthorityCheckout, type Database } from "../../persistence/database";
import { claimLayoutRegistration, reserveStrictLayoutRegistration, type VersionedLayouts } from "../../maps/layout-repository";
import type { BuildingJSON } from "@pixeloffice/shared";
import { createRegistrationObservation, type ObservedOwnRegistration } from "./office-registration-observation.internal";
import { initializeStrictRegistration, type StrictOfficeRegistration } from "./strict-office-registration.internal";
import { createProcessOwnership, type OfficeProcessOwnership, type ProcessPolicy } from "./office-process-ownership.internal";
import { isCompanyId, isIssuer } from "../company/identity";
import type { RolePolicy } from "../rbac";
import { guardedAuthorityClock } from "./authority-clock";
import { OfficeAuthorityUnavailable, PostgresOfficeAuthorityRepository, type OfficeAuthorityRepository, type AuthorityQueries, type AuthorityTransactions } from "./office-authority.repository";
import { inspectOfficeAuthoritySchemaOnConnection, type AuthoritySchemaIdentity } from "./office-authority-schema";

const MAX_BUDGET_MS = 8_000, MAX_PENDING = 64;
interface Result<R extends QueryResultRow> { rows: R[]; command: string; rowCount?: number | null }
export interface BoundedAuthorityQueries {
  query<R extends QueryResultRow = QueryResultRow>(statement: string, params?: readonly unknown[]): Promise<Result<R>>;
}
export interface AuthorityBoundClient {
  query<R extends QueryResultRow = QueryResultRow>(statement: string, params?: unknown[]): Promise<Result<R>>;
  on(event: "error", listener: () => void): unknown;
  off(event: "error", listener: () => void): unknown;
  release(destroy?: boolean): void;
  // pg8.21's JS ReadyForQuery status byte and readiness property are not
  // declared by the current @types/pg. Missing evidence never passes.
  getTransactionStatus?: () => unknown;
  readonly readyForQuery?: unknown;
}
export type AuthorityCheckout = () => Promise<AuthorityBoundClient>;

export interface AuthorityBindingOptions {
  /** Trusted deployment identity from the intended strict database settings. */
  readonly database: string;
  readonly role: string;
  readonly schema: string;
  readonly issuer: string;
  /** Exact owner IDs taken from the same verified role configuration. */
  readonly owners: readonly string[];
  readonly roles: Pick<RolePolicy, "company">;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
}
export interface BoundOfficeAuthorityStorage {
  readonly repository: OfficeAuthorityRepository;
  /** Abort local outstanding work; does not own or close the shared pool. */
  close(): void;
}
interface Limits { budgetMs?: number; maxPending?: number }
type ManagedOwnership = ReturnType<typeof createProcessOwnership>;

// Return only the resolved object identities and the original connection's
// precise role, database, schema, path and PostgreSQL version. Do not SET a
// different search_path to make an otherwise wrong original connection pass.
const IDENTITY = `
SELECT d.datname::text AS database_name, r.rolname::text AS role_name,
       session_user::text AS session_role, d.oid::text AS database_oid, r.oid::text AS role_oid,
       n.nspname::text AS schema_name, n.oid::text AS schema_oid,
       a.oid::text AS authority_oid, s.oid::text AS sequence_oid,
       u.oid::text AS users_oid, q.oid::text AS users_sequence_oid,
       pg_catalog.current_setting('server_version_num') AS version_num,
       (pg_catalog.current_schema() = $1
        AND pg_catalog.current_setting('search_path') IN (pg_catalog.quote_ident($1) || ', pg_temp', pg_catalog.quote_ident($1) || ',pg_temp')
        AND pg_catalog.current_schemas(false) = ARRAY[$1::pg_catalog.name]
        AND pg_catalog.pg_my_temp_schema() = 0
        AND a.relkind = 'r' AND a.relpersistence = 'p' AND s.relkind = 'S' AND s.relpersistence = 'p'
        AND u.relkind = 'r' AND u.relpersistence = 'p' AND q.relkind = 'S' AND q.relpersistence = 'p'
        AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
        AND pg_catalog.has_table_privilege(a.oid, 'SELECT')
        AND pg_catalog.has_table_privilege(a.oid, 'INSERT')
        AND pg_catalog.has_table_privilege(a.oid, 'UPDATE')
        AND pg_catalog.has_sequence_privilege(s.oid, 'USAGE')
        AND pg_catalog.has_sequence_privilege(s.oid, 'SELECT')
        AND pg_catalog.has_table_privilege(u.oid, 'SELECT')
        AND pg_catalog.has_table_privilege(u.oid, 'INSERT')
        AND pg_catalog.has_table_privilege(u.oid, 'UPDATE')
        AND pg_catalog.has_sequence_privilege(q.oid, 'USAGE')
        AND pg_catalog.has_sequence_privilege(q.oid, 'SELECT')) AS compatible
  FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname = current_user
  JOIN pg_catalog.pg_namespace n ON n.nspname = $1
  JOIN pg_catalog.pg_class a ON a.oid = pg_catalog.to_regclass('office_subject_authority') AND a.relnamespace = n.oid
  JOIN pg_catalog.pg_class s ON s.oid = pg_catalog.to_regclass('office_authority_revision_seq') AND s.relnamespace = n.oid
  JOIN pg_catalog.pg_class u ON u.oid = pg_catalog.to_regclass('users') AND u.relnamespace = n.oid
  JOIN pg_catalog.pg_class q ON q.oid = pg_catalog.to_regclass('users_invitation_revision_seq') AND q.relnamespace = n.oid
 WHERE d.datname = pg_catalog.current_database()
`;
const names = ["database_name", "role_name", "session_role", "schema_name", "version_num"] as const;
const ids = ["database_oid", "role_oid", "schema_oid", "authority_oid", "sequence_oid", "users_oid", "users_sequence_oid"] as const;
type Identity = Readonly<Record<typeof names[number] | typeof ids[number], string>> & AuthoritySchemaIdentity;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const oid = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,9}$/.test(v) && BigInt(v) <= 4294967295n;
const pg16 = (v: unknown): v is string => typeof v === "string" && /^16[0-9]{4}$/.test(v);
const identifier = (v: unknown): v is string => typeof v === "string" && !!v.trim() && Buffer.byteLength(v) <= 63 && !/[\x00-\x1f\x7f]/.test(v);
const schemaName = (v: unknown): v is string => typeof v === "string" && /^[a-z_][a-z0-9_]{0,62}$/.test(v) &&
  !v.startsWith("pg_") && v !== "public" && v !== "information_schema";
const unavailable = () => new OfficeAuthorityUnavailable();

async function identity(db: AuthorityQueries, expected: Pick<AuthorityBindingOptions, "database" | "role" | "schema">): Promise<Identity> {
  const evidence: unknown = await db.query(IDENTITY, [expected.schema]);
  const rows = isRecord(evidence) ? evidence.rows : undefined;
  if (!Array.isArray(rows) || rows.length !== 1 || !isRecord(rows[0])) throw unavailable();
  const r = rows[0];
  if (r.compatible !== true || r.database_name !== expected.database || r.role_name !== expected.role ||
      r.session_role !== expected.role || r.schema_name !== expected.schema || !pg16(r.version_num) || !ids.every(key => oid(r[key]))) throw unavailable();
  return Object.freeze(Object.fromEntries([...names, ...ids].map(key => [key, r[key]]))) as Identity;
}
const same = (a: Identity, b: Identity) => [...names, ...ids].every(key => a[key] === b[key]);

/** One bounded reservation includes the hidden driver/operation work even
 * after its visible deadline. A never-settling checkout/query cannot create
 * an unbounded number of new attempts. */
export class BoundedTransactions {
  private readonly pending = new Set<() => void>();
  private readonly clock: () => number;
  private closed = false;
  private readonly budget: number;
  private readonly capacity: number;

  constructor(private readonly checkout: AuthorityCheckout, monotonicNow?: () => number, limits: Limits = {}) {
    this.clock = guardedAuthorityClock(monotonicNow ?? (() => Math.floor(performance.now())));
    this.budget = limits.budgetMs ?? MAX_BUDGET_MS;
    this.capacity = limits.maxPending ?? MAX_PENDING;
    if (!Number.isSafeInteger(this.budget) || this.budget < 1 || this.budget > MAX_BUDGET_MS ||
        !Number.isSafeInteger(this.capacity) || this.capacity < 1 || this.capacity > MAX_PENDING) throw unavailable();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.pending) stop();
  }

  get quiescent(): boolean { return this.pending.size === 0; }

  async run<T>(readOnly: boolean, work: (db: BoundedAuthorityQueries) => Promise<T>, beforeCommit?: () => void,
    managed?: ManagedOwnership["transaction"]): Promise<T> {
    const deadline = this.clock() + this.budget;
    if (this.closed || this.pending.size >= this.capacity || !Number.isSafeInteger(deadline)) throw unavailable();
    let pendingTasks = 0, finished = false, failed = false, successful = false;
    let commitDispatched = false;
    let client: AuthorityBoundClient | undefined, adopted = false, listening = false, queryRunning = false;
    let rejectStop!: (reason: unknown) => void;
    const stopped = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
    void stopped.catch(() => {}); // also safe if close arrives before the first race
    const settle = () => { if (finished && pendingTasks === 0) this.pending.delete(stop); };
    const stop = () => {
      if (failed || finished) return;
      failed = true; rejectStop(unavailable());
    };
    this.pending.add(stop);
    const timer = setTimeout(stop, this.budget);
    const valid = () => {
      // Sample BOTH injected clocks before the final local checks. The last
      // callback can synchronously retire the executor or its process. No
      // further application callback may intervene before driver dispatch.
      const observed = this.clock();
      const proof = managed ? managed.sample().mono : observed;
      return observed < deadline && proof < deadline && !failed && !this.closed;
    };
    const guard = () => {
      if (finished || !valid()) { stop(); throw unavailable(); }
    };
    const tracked = <R>(task: Promise<R>): Promise<R> => {
      pendingTasks++;
      const done = () => { pendingTasks--; settle(); };
      void task.then(done, done);
      return task;
    };
    const invoke = <R>(task: () => Promise<R>): Promise<R> => tracked(Promise.resolve().then(() => { guard(); return task(); }));
    const within = async <R>(task: () => Promise<R>): Promise<R> => {
      guard();
      const result = await Promise.race([invoke(task), stopped]);
      guard(); return result;
    };
    // An idle status byte alone is insufficient: it describes the LAST
    // ReadyForQuery, not an in-flight borrower's query. Both pieces of the
    // pinned JS driver's evidence must agree before adopting/reusing a socket.
    type Status = "I" | "T";
    const guardStatus = (exact: AuthorityBoundClient, expected: Status) => {
      guard();
      if (typeof exact.getTransactionStatus !== "function" || exact.getTransactionStatus() !== expected ||
          exact.readyForQuery !== true) { stop(); throw unavailable(); }
      guard();
    };
    const lateRelease = (late: AuthorityBoundClient) => { try { late.release(true); } catch { /* never recycle/retry */ } };
    const query = async <R extends QueryResultRow = QueryResultRow>(
      statement: string, params: readonly unknown[] = [], before: Status = "T", after: Status = "T",
      dispatchGuard?: () => void,
    ): Promise<Result<R>> => {
      guard();
      if (!client || queryRunning) { stop(); throw unavailable(); }
      const exact = client;
      queryRunning = true;
      try {
        const result = await within(() => {
          // Resolve the driver method and copy parameters before the last
          // checkpoint, including for the separately guarded COMMIT.
          const send = exact.query.bind(exact), values = [...params];
          guardStatus(exact, before);
          if (dispatchGuard) { dispatchGuard(); guardStatus(exact, before); }
          if (statement === "COMMIT") commitDispatched = true;
          return send<R>(statement, values);
        });
        guardStatus(exact, after);
        if (!isRecord(result) || !Array.isArray(result.rows) || typeof result.command !== "string") throw unavailable();
        return result;
      } catch {
        stop(); throw unavailable();
      } finally { queryRunning = false; }
    };
    const command = async (statement: string, expected: string, before: Status = "T", after: Status = "T", dispatchGuard?: () => void) => {
      if ((await query(statement, [], before, after, dispatchGuard)).command !== expected) { stop(); throw unavailable(); }
      guard();
    };
    try {
      guard();
      const opening = invoke(this.checkout);
      try {
        // Adopt before checking the post-await deadline so either path owns
        // and destroys this exact client, even when a delayed timer lost.
        client = await Promise.race([opening, stopped]); adopted = true;
      } catch {
        // Keep the reservation until the actual late checkout is released;
        // never issue SQL on that client or release it a second time.
        void tracked(opening.then(late => { if (!adopted) lateRelease(late); }, () => {}));
        throw unavailable();
      }
      client.on("error", stop); listening = true;
      guardStatus(client, "I");
      await command(readOnly ? "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY" : "BEGIN ISOLATION LEVEL READ COMMITTED", "BEGIN", "I", "T");
      await command("SET LOCAL statement_timeout = '5000ms'", "SET");
      await command("SET LOCAL lock_timeout = '2000ms'", "SET");
      await command("SET LOCAL idle_in_transaction_session_timeout = '10000ms'", "SET");
      const bounded = Object.freeze({ query: <R extends QueryResultRow = QueryResultRow>(sql: string, args?: readonly unknown[]) => query<R>(sql, args) });
      const result = await within(() => work(bounded));
      // A driver can answer COMMIT with ROLLBACK; an unknown COMMIT response
      // is also never confirmation. Any failure destroys rather than queues
      // ROLLBACK or releases a potentially unfinished transaction to the pool.
      await command("COMMIT", "COMMIT", "T", "I", beforeCommit);
      guardStatus(client, "I"); successful = true;
      return result;
    } catch {
      stop(); throw unavailable();
    } finally {
      finished = true;
      clearTimeout(timer);
      let confirmed = false;
      try {
        if (client) {
          try { if (listening) client.off("error", stop); }
          finally { client.release(!successful || failed); }
        }
        // A release callback can retire even a previously confirmed result.
        if (successful && managed && !valid()) throw unavailable();
        confirmed = successful;
      } catch { throw unavailable(); }
      finally {
        if (managed && !confirmed) managed.failed(commitDispatched);
        settle();
      }
    }
  }
}

interface OriginalBinding {
  readonly database: Database;
  readonly expected: Pick<AuthorityBindingOptions, "database" | "role" | "schema">;
  readonly identity: Identity;
  readonly executor: BoundedTransactions;
  readonly policy: ProcessPolicy;
  registration?: StrictOfficeRegistration;
  ordinaryUsed: boolean;
  managed?: ManagedOwnership;
  claimed: boolean;
  closed: boolean;
}
// Only a binding minted from the actual original strict Database gets this
// capability. The normal injectable unit binding cannot become a witness.
const originalBindings = new WeakMap<BoundOfficeAuthorityStorage, OriginalBinding>();

/** Unwired observation of a current exact local registration on the same
 * original bound DB. Claim synchronously against both identities, never
 * selecting another pool or treating a caller's DSN/schema/token as proof. */
export function claimObservedRegistration(
  binding: BoundOfficeAuthorityStorage, layouts: VersionedLayouts,
): ObservedOwnRegistration {
  const original = originalBindings.get(binding);
  if (!original || original.closed || original.claimed) throw unavailable();
  const local = claimLayoutRegistration(layouts, original.database, original.expected.schema);
  if (!local) throw unavailable();
  original.claimed = true;
  return createRegistrationObservation({
    schema: original.expected.schema, namespace: original.identity.schema_oid,
    current: () => !original.closed,
    readOnly: work => original.executor.run(true, async db => {
      const guard = () => { if (original.closed || !local.locallyOwned()) throw unavailable(); };
      guard();
      if (!same(await identity(db, original.expected), original.identity)) throw unavailable();
      guard();
      const result = await work(db);
      guard();
      // Recheck the exact original binding after the current registry
      // observation while its relation/advisory locks are still held.
      if (!same(await identity(db, original.expected), original.identity)) throw unavailable();
      guard();
      return result;
    }),
  }, local);
}

/** Reserve the genuine binding and never-started concrete layout before
 * parsing a seed, checkout or any asynchronous callback. Unwired. */
export function claimStrictRegistration(binding: BoundOfficeAuthorityStorage, layouts: VersionedLayouts,
  seed: BuildingJSON): Promise<StrictOfficeRegistration> {
  const original = originalBindings.get(binding);
  if (!original || original.closed || original.claimed) return Promise.reject(unavailable());
  const local = reserveStrictLayoutRegistration(layouts, original.database, original.expected.schema);
  if (!local) return Promise.reject(unavailable());
  original.claimed = true;
  return initializeStrictRegistration({
    schema: original.expected.schema, namespace: original.identity.schema_oid,
    current: () => !original.closed,
    retire: () => original.managed?.lifecycle.close(),
    canRelease: () => !original.managed || (!original.closed && original.executor.quiescent && original.managed.canRelease()),
    run: (readOnly, current, work) => {
      const guard = () => { if (original.closed || !current()) throw unavailable(); };
      return original.executor.run(readOnly, async db => {
        guard();
        if (!same(await identity(db, original.expected), original.identity)) throw unavailable();
        guard(); const result = await work(db); guard();
        if (!same(await identity(db, original.expected), original.identity)) throw unavailable();
        guard(); return result;
      }, guard);
    },
  }, local, seed).then(registration => {
    // Only the exact confirmed receipt from this initialization can claim
    // the private repository. Neither a witness nor a structural copy can.
    original.registration = registration;
    return registration;
  });
}

export function claimProcessOwnership(binding: BoundOfficeAuthorityStorage, registration: StrictOfficeRegistration): OfficeProcessOwnership {
  const original = originalBindings.get(binding);
  if (!original || original.closed || original.managed || original.ordinaryUsed ||
      !original.registration || original.registration !== registration ||
      registration.state !== "owned" || !registration.witness.locallyOwned()) throw unavailable();
  // No user callbacks, clock samples, checkout or asynchronous work until
  // explicit start. Even references retained before this claim are fenced.
  original.managed = createProcessOwnership(original.policy, registration);
  return original.managed.lifecycle;
}

/** Internal/test seam; callers of the actual binding use the strict Database
 * capability, never a pool chosen from an HTTP/JWT/environment hint. */
export async function bindAuthorityStorage(checkout: AuthorityCheckout, options: AuthorityBindingOptions,
  limits: Limits = {}, originalDatabase?: Database,
): Promise<BoundOfficeAuthorityStorage> {
  let driver: BoundedTransactions | undefined;
  try {
    if (originalDatabase !== undefined && enterpriseAuthorityCheckout(originalDatabase) !== checkout) throw unavailable();
    const { database, role, schema, issuer, roles, now, monotonicNow } = options;
    const fixedRoles = Object.freeze({ company: roles.company.bind(roles) });
    // Retain the clocks, including faults seen by either the actor check or
    // the managed service. The original executor has its own independent
    // deadline guard, also used by observation and exact removal.
    const monotonic = guardedAuthorityClock(monotonicNow ?? (() => Math.floor(performance.now())));
    const wall = guardedAuthorityClock(now);
    if (!Array.isArray(options.owners) || options.owners.length < 1 || options.owners.length > 2048) throw unavailable();
    const owners = Object.freeze([...options.owners]);
    if (!identifier(database) || !identifier(role) || !schemaName(schema) || !isIssuer(issuer) ||
        !owners.length || owners.length > 2048 || new Set(owners).size !== owners.length ||
        !owners.every(id => typeof id === "string" && isCompanyId(id) && id.startsWith("oidc:" + Buffer.from(issuer).toString("base64url") + ".") && fixedRoles.company(id) === "superadmin")) throw unavailable();
    const expected = Object.freeze({ database, role, schema });
    const executor = driver = new BoundedTransactions(checkout, monotonicNow, limits);
    const receipt = await executor.run(true, async db => {
      const before = await identity(db, expected);
      const users = await inspectUserSchema(db);
      if (!users || users.state !== "ready" || users.database !== expected.database || users.role !== expected.role ||
          users.schema !== expected.schema || users.namespace !== before.schema_oid || users.relation !== before.users_oid ||
          users.sequence !== before.users_sequence_oid) throw unavailable();
      const authority = await inspectOfficeAuthoritySchemaOnConnection(db, schema);
      if (!authority.ready || !authority.receipt.matches(before)) throw unavailable();
      const after = await identity(db, expected);
      if (!same(before, after)) throw unavailable();
      return before;
    });
    let original: OriginalBinding | undefined;
    const transactions: AuthorityTransactions = {
      transaction: work => executor.run(false, async db => {
        if (!same(await identity(db, expected), receipt)) throw unavailable();
        return work(db);
      }, undefined, original?.managed?.transaction),
    };
    const repository = new PostgresOfficeAuthorityRepository(transactions, issuer, owners, wall, monotonic);
    if (originalDatabase) {
      const policy = Object.freeze({ repository, roles: fixedRoles, issuer, now: wall, monotonicNow: monotonic });
      original = { database: originalDatabase, expected, identity: receipt, executor, policy,
        claimed: false, closed: false, ordinaryUsed: false };
    }
    function ordinary() {
      if (original) {
        if (original.managed || original.closed) throw unavailable();
        original.ordinaryUsed = true;
      }
      return repository;
    }
    // Keep the concrete repository private. Reserve before even validating
    // inputs (e.g. an actor clock can synchronously request a managed claim).
    const facade = Object.freeze<OfficeAuthorityRepository>({
      async read(subject) { return ordinary().read(subject); },
      async readMany(subjects) { return ordinary().readMany(subjects); },
      async recordVerifiedAdmission(subject) { return ordinary().recordVerifiedAdmission(subject); },
      async change(input) { return ordinary().change(input); },
    });
    const binding = Object.freeze({ repository: facade, close: () => {
      if (original) {
        original.closed = true;
        original.managed?.lifecycle.close();
      }
      executor.close();
    } });
    if (original) originalBindings.set(binding, original);
    return binding;
  } catch {
    driver?.close(); throw unavailable();
  }
}
