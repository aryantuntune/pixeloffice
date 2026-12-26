import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import type { QueryResult, QueryResultRow } from "pg";
import { enterpriseAuthorityCheckout, type Database } from "../persistence/database";
import type {
  BuildingJSON, LayoutDraft, LayoutPlanInfo, LayoutPublication, PublicationReceipt, PublishedLayout,
} from "@pixeloffice/shared";
import {
  LayoutStorageError, RETAIN_PUBLICATIONS, type LayoutStore, type LayoutTransaction,
} from "./layout-store";

/** The existing user database pool implements this narrow checkout contract. */
export interface LayoutConnection {
  query: Query;
  on(event: "error", listener: () => void): unknown;
  off(event: "error", listener: () => void): unknown;
  release(discard?: boolean): void;
  // The pinned JS pg driver exposes both pieces of ReadyForQuery evidence;
  // the current @types/pg does not. Missing evidence never passes.
  getTransactionStatus?: () => unknown;
  readonly readyForQuery?: unknown;
}
interface Source { connect(): Promise<LayoutConnection> }
type Bound = <R>(task: () => Promise<R>) => Promise<R>;
type TransactionStatus = "I" | "T";
type TransactionCommand = "BEGIN" | "COMMIT" | "ROLLBACK";
type Control = (command: TransactionCommand, readOnly?: boolean) => Promise<void>;
type Query = <R extends QueryResultRow = QueryResultRow>(
  text: string, values?: unknown[],
) => Promise<Pick<QueryResult<R>, "command" | "rows" | "rowCount">>;

// Transactions take this same lock even for seeding and reconciliation.
// A new connection cannot decide an interrupted COMMIT failed by reading an
// older snapshot while the original backend is still committing.
export const LAYOUT_TRANSACTION_LOCK = 0x504f4c59;
const IO_BUDGET_MS = 4500;

function number(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new LayoutStorageError();
  return n;
}

function metadata(row: QueryResultRow): LayoutPublication {
  return { id: row.id, name: row.name, revision: number(row.revision), draftRevision: number(row.draft_revision) };
}

function document(row?: QueryResultRow): PublishedLayout | null {
  return row ? { ...metadata(row), building: row.document as BuildingJSON } : null;
}

class Reader {
  constructor(protected readonly query: Query) {}

  async plans(): Promise<LayoutPlanInfo[]> {
    const { rows } = await this.query(`
      SELECT d.id, d.name, d.draft_revision,
        (SELECT MAX(p.revision) FROM office_layout_publications p WHERE p.id = d.id) AS published
      FROM office_layout_drafts d`);
    return rows.map(r => ({
      id: r.id, name: r.name, draftRevision: number(r.draft_revision),
      publishedRevision: r.published == null ? null : number(r.published),
    }));
  }

  async draft(id: string): Promise<LayoutDraft | null> {
    const { rows: [row] } = await this.query(
      "SELECT draft_revision, document FROM office_layout_drafts WHERE id = $1", [id],
    );
    if (!row) return null;
    if (row.document?.id !== id) throw new LayoutStorageError();
    return { building: row.document, draftRevision: number(row.draft_revision) };
  }

  async active() {
    const { rows } = await this.query(`
      SELECT p.* FROM office_layout_active a
      JOIN office_layout_publications p ON p.revision = a.revision WHERE a.singleton`);
    return document(rows[0]);
  }

  async publication(id: string, revision: number) {
    const { rows } = await this.query(
      "SELECT * FROM office_layout_publications WHERE id = $1 AND revision = $2", [id, revision],
    );
    return document(rows[0]);
  }

  async history(id: string) {
    const { rows } = await this.query(`
      SELECT p.id, p.name, p.revision, p.draft_revision
      FROM office_layout_drafts d LEFT JOIN office_layout_publications p ON p.id = d.id
      WHERE d.id = $1 ORDER BY p.revision DESC LIMIT $2`, [id, RETAIN_PUBLICATIONS]);
    if (!rows.length) return null;
    return rows[0].revision === null ? [] : rows.map(metadata);
  }
}

class Transaction extends Reader implements LayoutTransaction {
  async registerProcess(token: string) {
    const result = await this.query("INSERT INTO office_layout_processes (token) VALUES ($1)", [token]);
    if (result.rowCount !== 1) throw new LayoutStorageError();
  }

  async processAuthority(token: string) {
    const { rows: [row] } = await this.query(
      "SELECT bool_or(token = $1) AS present, count(*) = 1 AS alone FROM office_layout_processes", [token],
    );
    if (row?.present !== true) return "missing" as const;
    return row.alone === true ? "sole" as const : "shared" as const;
  }

  async removeProcess(token: string) {
    const result = await this.query("DELETE FROM office_layout_processes WHERE token = $1", [token]);
    return result.rowCount === 1;
  }

  async registeredProcesses() {
    const { rows } = await this.query<{ token: string }>("SELECT token FROM office_layout_processes ORDER BY token");
    return rows.map(row => row.token);
  }

  async empty() {
    const { rows } = await this.query(`
      SELECT NOT (
        EXISTS (SELECT FROM office_layout_active) OR EXISTS (SELECT FROM office_layout_drafts)
        OR EXISTS (SELECT FROM office_layout_publications) OR EXISTS (SELECT FROM office_layout_receipts)
        OR EXISTS (SELECT FROM office_layout_processes)
      ) AS empty`);
    return rows[0]?.empty === true;
  }

  async activeRevision() {
    const { rows } = await this.query("SELECT revision FROM office_layout_active WHERE singleton FOR UPDATE");
    return rows.length ? number(rows[0].revision) : 0;
  }

  async draftForUpdate(id: string): Promise<LayoutDraft | null> {
    const { rows: [row] } = await this.query(
      "SELECT draft_revision, document FROM office_layout_drafts WHERE id = $1 FOR UPDATE", [id],
    );
    // The repository compares the revision first, then validates the
    // exact locked document, including its identity, before replacing it.
    return row ? { draftRevision: number(row.draft_revision), building: row.document } : null;
  }

  async receipt(operationId: string): Promise<PublicationReceipt | null> {
    const { rows: [row] } = await this.query(
      "SELECT * FROM office_layout_receipts WHERE operation_id = $1", [operationId],
    );
    return row ? {
      operationId, id: row.id, expectedDraftRevision: number(row.draft_revision),
      expectedActiveRevision: number(row.base_revision), revision: number(row.revision),
    } : null;
  }

  async putDraft({ building, draftRevision }: LayoutDraft) {
    const values = [building.id, building.name, draftRevision, JSON.stringify(building)];
    const result = draftRevision === 1
      ? await this.query(`INSERT INTO office_layout_drafts (id, name, draft_revision, document)
          VALUES ($1, $2, $3, $4)`, values)
      : await this.query(`UPDATE office_layout_drafts SET name = $2, draft_revision = $3, document = $4
          WHERE id = $1 AND draft_revision = $5`, [...values, draftRevision - 1]);
    if (result.rowCount !== 1) throw new LayoutStorageError();
  }

  async append(next: PublishedLayout, receipt?: PublicationReceipt) {
    const { revision, id, name, draftRevision, building } = next;
    await this.query(`INSERT INTO office_layout_publications (revision, id, name, draft_revision, document)
      VALUES ($1, $2, $3, $4, $5)`, [revision, id, name, draftRevision, JSON.stringify(building)]);
    if (!receipt) {
      await this.query("INSERT INTO office_layout_active (revision) VALUES ($1)", [revision]);
      return;
    }
    const switched = await this.query(`UPDATE office_layout_active SET revision = $1
      WHERE singleton AND revision = $2`, [revision, receipt.expectedActiveRevision]);
    if (switched.rowCount !== 1) throw new LayoutStorageError();
    await this.query(`INSERT INTO office_layout_receipts
      (operation_id, id, draft_revision, base_revision, revision) VALUES ($1, $2, $3, $4, $5)`,
      [receipt.operationId, id, draftRevision, receipt.expectedActiveRevision, revision]);
    await this.query(`DELETE FROM office_layout_publications WHERE id = $1 AND revision IN (
      SELECT revision FROM office_layout_publications WHERE id = $1 ORDER BY revision DESC OFFSET $2
    )`, [id, RETAIN_PUBLICATIONS]);
  }
}

function failure(error: unknown, fallback: "checkout" | "query"): LayoutStorageError {
  if (error instanceof LayoutStorageError) return error;
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  // Never retain raw driver errors, which may contain query values or addresses.
  if (code === "57014" || code === "55P03" || code === "ETIMEDOUT") return new LayoutStorageError(false, "timeout");
  if (code === "42P01" || code === "42703" || code === "3F000") return new LayoutStorageError(false, "schema");
  return new LayoutStorageError(false, fallback);
}

/** The status describes the last ReadyForQuery, not an in-flight query.
 * Require both observations on the actual client, never a reset/probe of an
 * unowned transaction. This is the same pinned pg evidence used by authority. */
function ready(client: LayoutConnection, status: TransactionStatus): boolean {
  try {
    return typeof client.getTransactionStatus === "function" &&
      client.getTransactionStatus() === status && client.readyForQuery === true;
  } catch { return false; }
}

/** Share the user database pool without changing its connection defaults.
 * The one monotonic deadline covers checkout, every SQL response and work.
 * Never execute on or recycle a dirty/unfinished client. */
async function useConnection<T>(
  source: Source, work: (query: Query, within: Bound, control: Control) => Promise<T>,
): Promise<T> {
  const end = performance.now() + IO_BUDGET_MS;
  let broken = false, released = false, inFlight = false;
  let phase: TransactionStatus = "I";
  // Invoking COMMIT is the earliest point at which a lost answer can be an
  // uncertain commit. A failed pre-dispatch fence is a definite rejection.
  let commitSent = false;
  const fault = (reason: LayoutStorageError["reason"]) => {
    broken = true;
    return new LayoutStorageError(false, reason);
  };
  function guard() {
    if (performance.now() >= end) throw fault("timeout");
    if (broken || released) throw fault("disconnect");
  }
  function requireReady(client: LayoutConnection, status: TransactionStatus, reason: "checkout" | "query") {
    guard();
    if (!ready(client, status)) throw fault(reason);
    guard();
  }
  async function bounded<R>(start: () => Promise<R>): Promise<R> {
    guard();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(fault("timeout")), Math.max(0, end - performance.now()));
    });
    const task = Promise.resolve().then(() => {
      guard();
      return start();
    });
    try {
      const result = await Promise.race([task, timeout]);
      // The timer can be delayed behind a synchronous callback. Never use a
      // response (including a checkout or COMMIT receipt) after the deadline.
      guard();
      return result;
    } finally { clearTimeout(timer); }
  }

  let client: LayoutConnection;
  let pending: Promise<LayoutConnection> | undefined;
  try {
    client = await bounded(() => pending = source.connect());
  } catch (error) {
    // A late checkout belongs to this attempt, not a future borrower. Never
    // send SQL on it; destroy the exact socket once even if its timer lost.
    void pending?.then(late => late.release(true)).catch(() => {});
    throw failure(error, "checkout");
  }

  const disconnect = () => { broken = true; };
  let listening = false, completed = false;
  async function run<R extends QueryResultRow>(
    text: string, values?: unknown[], command?: TransactionCommand,
  ): Promise<Pick<QueryResult<R>, "command" | "rows" | "rowCount">> {
    guard();
    if (inFlight || (command === "BEGIN" && phase !== "I") ||
        (command !== undefined && command !== "BEGIN" && phase !== "T")) throw fault("query");
    const before = phase;
    const after = command === "BEGIN" ? "T" : command ? "I" : before;
    inFlight = true;
    try {
      const result = await bounded(() => {
        requireReady(client, before, "query");
        // Same synchronous continuation as the last state/deadline check.
        if (command === "COMMIT") commitSent = true;
        return client.query<R>(text, values);
      });
      requireReady(client, after, "query");
      // SET LOCAL and the reviewed migration intentionally use several SQL
      // statements. Only the transaction control commands must be singular.
      if (command && (Array.isArray(result) || result?.command !== command)) throw fault("query");
      phase = after;
      return result;
    } catch (error) {
      broken = true;
      throw failure(error, "query");
    } finally { inFlight = false; }
  }
  const query: Query = (text, values) => run(text, values);
  const control: Control = async (command, readOnly) => {
    await run(command === "BEGIN"
      ? (readOnly ? "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY" : "BEGIN ISOLATION LEVEL READ COMMITTED")
      : command, undefined, command);
  };
  try {
    try { client.on("error", disconnect); listening = true; }
    catch { throw fault("checkout"); }
    requireReady(client, "I", "checkout");
    const result = await work(query, bounded, control);
    if (inFlight || phase !== "I") throw fault("query");
    requireReady(client, "I", "query");
    completed = true;
    return result;
  } catch (error) {
    // Once dispatched, no lost/wrong/late receipt permits a rollback or an
    // automatic replay. Preserve the caller's existing reconciliation path.
    if (commitSent) throw new LayoutStorageError(true, failure(error, "query").reason);
    throw error;
  } finally {
    released = true;
    let detachFailed = false;
    try { if (listening) client.off("error", disconnect); }
    catch { detachFailed = true; }
    const reusable = !detachFailed && !broken && !inFlight && phase === "I" &&
      ready(client, "I") && performance.now() < end;
    try { client.release(!reusable); }
    catch { throw new LayoutStorageError(commitSent, "release"); }
    if (detachFailed) throw new LayoutStorageError(commitSent, "release");
    if (completed && !reusable) {
      throw new LayoutStorageError(commitSent, performance.now() >= end ? "timeout" : "query");
    }
  }
}

async function transact<T>(source: Source, work: (query: Query) => Promise<T>, readOnly = false): Promise<T> {
  return useConnection(source, async (query, within, control) => {
    await control("BEGIN", readOnly);
    let result: T;
    // Do not let a retained Transaction or a timed-out callback issue SQL
    // during the commit or on a later borrower of this exact connection.
    let open = true;
    const ownedQuery: Query = (text, values) => open
      ? query(text, values) : Promise.reject(new LayoutStorageError(false, "disconnect"));
    try {
      await query("SET LOCAL statement_timeout = '3s'; SET LOCAL lock_timeout = '1500ms'; " +
        "SET LOCAL idle_in_transaction_session_timeout = '5s'");
      await query("SELECT pg_advisory_xact_lock($1)", [LAYOUT_TRANSACTION_LOCK]);
      result = await within(() => work(ownedQuery));
    } catch (error) {
      open = false;
      // Only our confirmed, healthy T/ready transaction can roll back. The
      // control fence refuses dirty, failed, busy or timed-out sockets before
      // dispatch; those are destroyed. No COMMIT was sent along this path.
      await control("ROLLBACK").catch(() => {});
      throw error;
    } finally { open = false; }
    await control("COMMIT");
    return result;
  });
}

// An observed registration may only use the genuine original strict
// Database object, not a structural store, a second pool or matching DSN.
const strictLayoutSources = new WeakMap<PostgresLayoutStore, Database>();
export function sameStrictLayoutDatabase(store: LayoutStore, database: Database): boolean {
  const original = strictLayoutSources.get(store as PostgresLayoutStore);
  return original !== undefined && original === database;
}

/** Fixed-query startup bridge on the already owned bounded transaction.
 * Never opens a nested checkout. Require actual typed driver receipts. */
export interface StrictLayoutQueries {
  query<R extends QueryResultRow = QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<{
    command: string; rows: R[]; rowCount?: number | null;
  }>;
}
export type InitialLayoutTransaction = Pick<LayoutTransaction, "active" | "empty" | "putDraft" | "append" | "draft">;
const strictRevision = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
export function strictInitialLayoutTransaction(store: LayoutStore, database: Database, db: StrictLayoutQueries, guard: () => void): InitialLayoutTransaction {
  if (!sameStrictLayoutDatabase(store, database)) throw new LayoutStorageError();
  const query: Query = async <R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) => {
    const command = /^\s*(SELECT|INSERT)\b/.exec(sql)?.[1];
    if (!command) throw new LayoutStorageError();
    guard(); const result = await db.query<R>(sql, values); guard();
    if (!result || result.command !== command || !Array.isArray(result.rows) ||
        typeof result.rowCount !== "number" || !Number.isSafeInteger(result.rowCount)) throw new LayoutStorageError();
    if (command === "INSERT") {
      if (result.rowCount !== 1 || result.rows.length !== 0) throw new LayoutStorageError();
    } else {
      if (result.rowCount !== result.rows.length || result.rows.length > 1 ||
          result.rows.some(row => !row || typeof row !== "object" || Array.isArray(row))) throw new LayoutStorageError();
      if (sql.includes("AS empty") && (result.rows.length !== 1 || typeof result.rows[0].empty !== "boolean")) throw new LayoutStorageError();
      // pg's bigint text must be canonical on the strict receipt path.
      if (sql.includes("SELECT p.* FROM office_layout_active") && result.rows.length === 1) {
        const row = result.rows[0];
        if (typeof row.id !== "string" || typeof row.name !== "string" ||
            !strictRevision(row.revision) || !strictRevision(row.draft_revision)) throw new LayoutStorageError();
      }
    }
    return { command: result.command, rows: result.rows, rowCount: result.rowCount };
  };
  const tx = new Transaction(query);
  return { active: () => tx.active(), empty: () => tx.empty(), putDraft: draft => tx.putDraft(draft),
    append: publication => tx.append(publication),
    async draft(id) {
      // The ordinary draft reader intentionally exposes only JSON + revision.
      // Strict seed verification must also attest the actual relational
      // metadata, which may diverge from the JSON (e.g. a trigger).
      const { rows: [row] } = await query("SELECT id, name, draft_revision, document FROM office_layout_drafts WHERE id = $1", [id]);
      if (!row) return null;
      const doc: unknown = row.document;
      if (row.id !== id || typeof row.name !== "string" || !strictRevision(row.draft_revision) ||
          !doc || typeof doc !== "object" || Array.isArray(doc) ||
          !("id" in doc) || doc.id !== row.id || !("name" in doc) || doc.name !== row.name) throw new LayoutStorageError();
      return { building: row.document, draftRevision: number(row.draft_revision) };
    },
  };
}

export class PostgresLayoutStore extends Reader implements LayoutStore {
  readonly kind = "postgres";

  constructor(private readonly source: Source) {
    super((sql, params) => useConnection(source, query => query(sql, params)));
    const database = source as Database;
    if (enterpriseAuthorityCheckout(database)) strictLayoutSources.set(this, database);
  }

  async migrate() {
    const sql = await readFile(new URL("../../db/layouts.sql", import.meta.url), "utf8");
    await transact(this.source, query => query(sql));
  }

  transaction<T>(work: (tx: LayoutTransaction) => Promise<T>, options?: { readOnly: boolean }): Promise<T> {
    return transact(this.source, query => work(new Transaction(query)), options?.readOnly);
  }
}
