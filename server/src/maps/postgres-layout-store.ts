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
}
interface Source { connect(): Promise<LayoutConnection> }
type Bound = <R>(task: Promise<R>) => Promise<R>;
type Query = <R extends QueryResultRow = QueryResultRow>(
  text: string, values?: unknown[],
) => Promise<QueryResult<R>>;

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

/** Share the user database pool without changing its connection defaults.
 * Time limits apply to checkout and the whole sequence of layout queries.
 * A checked-out client with an incomplete query is never recycled. */
async function useConnection<T>(source: Source, work: (query: Query, within: Bound) => Promise<T>): Promise<T> {
  const end = performance.now() + IO_BUDGET_MS;
  let broken = false;
  async function bounded<R>(task: Promise<R>): Promise<R> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([task, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          broken = true;
          reject(new LayoutStorageError(false, "timeout"));
        }, Math.max(0, end - performance.now()));
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  let client: LayoutConnection;
  const pending = Promise.resolve().then(() => source.connect());
  try {
    client = await bounded(pending);
  } catch (error) {
    // A pool slot may become available after our local checkout deadline.
    void pending.then(late => late.release(true)).catch(() => {});
    throw failure(error, "checkout");
  }
  let released = false;
  const disconnect = () => { broken = true; };
  client.on("error", disconnect);
  const query: Query = async <R extends QueryResultRow>(text: string, values?: unknown[]) => {
    if (broken || released || performance.now() >= end) {
      const reason = broken || released ? "disconnect" : "timeout";
      broken = true;
      throw new LayoutStorageError(false, reason);
    }
    try {
      return await bounded(client.query<R>(text, values));
    } catch (error) {
      broken = true;
      throw failure(error, "query");
    }
  };
  try {
    return await work(query, bounded);
  } finally {
    released = true;
    client.off("error", disconnect);
    try { client.release(broken); }
    catch { throw new LayoutStorageError(true, "release"); }
  }
}

async function transact<T>(source: Source, work: (query: Query) => Promise<T>, readOnly = false): Promise<T> {
  return useConnection(source, async (query, within) => {
    await query(readOnly ? "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY" : "BEGIN ISOLATION LEVEL READ COMMITTED");
    let result: T;
    try {
      await query("SET LOCAL statement_timeout = '3s'; SET LOCAL lock_timeout = '1500ms'; " +
        "SET LOCAL idle_in_transaction_session_timeout = '5s'");
      await query("SELECT pg_advisory_xact_lock($1)", [LAYOUT_TRANSACTION_LOCK]);
      result = await within(work(query));
    } catch (error) {
      // A broken socket is destroyed by useConnection. No COMMIT was sent.
      await query("ROLLBACK").catch(() => {});
      throw error;
    }
    try {
      if ((await query("COMMIT")).command !== "COMMIT") throw new LayoutStorageError();
    } catch (error) {
      throw new LayoutStorageError(true, failure(error, "query").reason);
    }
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
