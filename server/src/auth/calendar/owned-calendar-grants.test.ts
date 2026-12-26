import { describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type { QueryResultRow } from "pg";
import { companyId } from "../company/identity";
import type { AuthorityClient } from "../authority/office-authority.repository";
import { CalendarGrantUnavailable, EncryptedCalendarGrantCodec } from "./owned-calendar-grant-codec";
import { PostgresCalendarGrantTransactions, PostgresOwnedCalendarGrants } from "./owned-calendar-grants";

const issuer = "https://fixture.example.test", subject = companyId(issuer, "fixture-member");
const secret = "synthetic-calendar-storage-key-not-for-deployment";
const binding = { subject, revision: "3", version: randomBytes(32).toString("base64url") };
const grant = { refreshToken: "synthetic-fake-refresh", scope: "calendar.readonly", connectedAtMs: 200 };

describe("strict owned Calendar encryption", () => {
  it("uses authenticated randomized ciphertext bound to office, subject, revision and grant version", () => {
    const codec = new EncryptedCalendarGrantCodec(secret, "office-a");
    const a = codec.encode(binding, grant), b = codec.encode(binding, grant);
    expect(a.startsWith("v2:")).toBe(true);
    expect(a).not.toContain(grant.refreshToken);
    expect(a).not.toBe(b);
    expect(codec.decode(binding, a)).toEqual(grant);
    for (const changed of [{ ...binding, subject: companyId(issuer, "another") },
      { ...binding, revision: "4" }, { ...binding, version: randomBytes(32).toString("base64url") }]) {
      expect(() => codec.decode(changed, a)).toThrow(CalendarGrantUnavailable);
    }
    expect(() => new EncryptedCalendarGrantCodec(secret, "office-b").decode(binding, a)).toThrow(CalendarGrantUnavailable);
    expect(() => new EncryptedCalendarGrantCodec(secret + "-rotated", "office-a").decode(binding, a)).toThrow(CalendarGrantUnavailable);
  });
  it.each(["", "short", " " + secret])("refuses absent, weak-length or silently normalized key", key => {
    expect(() => new EncryptedCalendarGrantCodec(key, "office-a")).toThrow(CalendarGrantUnavailable);
  });
  it("refuses plaintext, legacy envelopes, corrupt tags and malformed secret records", () => {
    const codec = new EncryptedCalendarGrantCodec(secret, "office-a");
    const raw = codec.encode(binding, grant);
    const bytes = Buffer.from(raw.slice(3), "base64");
    bytes[14] ^= 1;
    for (const invalid of [JSON.stringify(grant), "v1:" + raw.slice(3), "v2:" + bytes.toString("base64"), raw + "!", null]) {
      expect(() => codec.decode(binding, invalid)).toThrow(CalendarGrantUnavailable);
    }
    expect(() => codec.encode(binding, { ...grant, refreshToken: "" })).toThrow(CalendarGrantUnavailable);
    expect(() => codec.encode(binding, { ...grant, refreshToken: "x".repeat(8193) })).toThrow(CalendarGrantUnavailable);
    expect(() => codec.encode(binding, { ...grant, scope: "scope\nsecond" })).toThrow(CalendarGrantUnavailable);
    expect(() => codec.encode(binding, { ...grant, connectedAtMs: Infinity })).toThrow(CalendarGrantUnavailable);
  });
});

describe("owned Calendar transaction dispatch", () => {
  function pool(onQuery: (statement: string) => void = () => {}) {
    const statements: string[] = [], release = vi.fn();
    const client: AuthorityClient = {
      query: async <R extends QueryResultRow>(statement: string) => {
        statements.push(statement); onQuery(statement); return { rows: [] as R[] };
      }, release,
    };
    return { statements, release, tx: new PostgresCalendarGrantTransactions({ connect: async () => client }) };
  }
  it("rechecks owner retirement after a held statement and rolls back instead of dispatching COMMIT", async () => {
    let current = true;
    const { tx, statements, release } = pool(statement => { if (statement === "synthetic write") current = false; });
    await expect(tx.transaction(async db => { await db.query("synthetic write"); return "updated"; }, () => current)).rejects.toThrow();
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(release).toHaveBeenCalledWith(false);
  });
  it("does not leak DB errors or assume a failed COMMIT definitely rolled back", async () => {
    const { tx, statements } = pool(statement => { if (statement === "COMMIT") throw Error("synthetic credential detail"); });
    await expect(tx.transaction(async () => "updated")).rejects.toThrow("Office Calendar grant storage is unavailable.");
    expect(statements).toContain("COMMIT");
    expect(statements).toContain("ROLLBACK");
  });
  it("uses explicit persistent schema and fails closed before any transaction for invalid owner or issuer", async () => {
    const transaction = vi.fn();
    const options = { schema: "office_fixture", issuer, officeNamespace: "office-a", encryptionSecret: secret };
    const store = new PostgresOwnedCalendarGrants({ transaction }, options);
    expect(() => new PostgresOwnedCalendarGrants({ transaction }, { ...options, schema: "public" })).toThrow();
    expect(() => new PostgresOwnedCalendarGrants({ transaction }, { ...options, schema: 'nested";DROP' })).toThrow();
    const owner = { subject, officeRevision: "3", officeLoginId: binding.version, expiresAt: Date.now()+60_000, current: () => false };
    expect(await store.status(owner)).toEqual({ kind: "denied" });
    await expect(store.readGrant(companyId("https://other.example.test", "fixture-member"))).rejects.toThrow(CalendarGrantUnavailable);
    await expect(store.connectedSubjects(null, 251)).rejects.toThrow(CalendarGrantUnavailable);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("owned Calendar repository state transitions (scripted DB boundary)", () => {
  // Exercise the repository and real transaction dispatcher against a tiny
  // scripted query seam; PostgreSQL acceptance is a separate mandatory suite.
  function fixture() {
    const state = { revision: "3", enabled: true, row: null as Record<string, unknown> | null };
    let rollback: typeof state.row = null, current = true, now = 1_700_000_000_000, mono = 10;
    const writes: unknown[][] = [];
    const hook = { afterAuthority: () => {}, afterWrite: () => {} };
    const client: AuthorityClient = {
      query: async <R extends QueryResultRow>(statement: string, params?: readonly unknown[]) => {
        let rows: unknown[] = [];
        if (statement.startsWith("BEGIN")) rollback = state.row ? { ...state.row } : null;
        if (statement === "ROLLBACK") state.row = rollback;
        if (statement.includes("office_subject_authority") && statement.includes("FOR UPDATE")) {
          rows = [{ subject, enabled: state.enabled, revision: state.revision }]; hook.afterAuthority();
        } else if (statement.trimStart().startsWith("SELECT") && statement.includes("office_calendar_grants") && statement.includes("FOR UPDATE")) {
          rows = state.row ? [{ ...state.row }] : [];
        } else if (/^\s*(INSERT|UPDATE)/.test(statement)) {
          const p = [...params!]; writes.push(p);
          if (statement.trimStart().startsWith("UPDATE") && state.row?.state_version !== p[8]) throw Error("Unexpected CAS");
          state.row = { subject: p[0], revision: p[1], state_version: p[2], intent_id: p[3],
            intent_owner: p[4], intent_expires_ms: p[5] === null ? null : String(p[5]), grant_version: p[6], grant_ciphertext: p[7] };
          rows=[{ ...state.row }]; hook.afterWrite();
        }
        return { rows: rows as R[] };
      }, release: () => {},
    };
    const tx = new PostgresCalendarGrantTransactions({ connect: async () => client });
    const store = new PostgresOwnedCalendarGrants(tx, { schema: "office_fixture", issuer, officeNamespace: "office-a",
      encryptionSecret: secret, now: () => now, monotonicNow: () => mono });
    const owner = { subject, officeRevision: "3", officeLoginId: binding.version, expiresAt: now+60_000, current: () => current };
    const makeIntent = () => ({ id: randomBytes(32).toString("base64url"), expiresAt: now+5000 });
    return { store, owner, makeIntent, state, writes, hook, retire: () => { current=false; },
      advanceMono: (ms: number) => { mono+=ms; }, setWall: (time: number) => { now=time; }};
  }
  it("fences newer intent, replay and exact grant retirement without inferring disconnect from a discarded update", async () => {
    const { store, owner, makeIntent } = fixture();
    const first = makeIntent(), start = await store.begin(owner,null,first);
    if (start.kind !== "ok") throw Error();
    expect((await store.begin(owner,start.status.version,first)).kind).toBe("conflict");
    expect(await store.intentCurrent(owner,first.id)).toBe(true);
    const second = makeIntent(), next = await store.begin(owner,start.status.version,second);
    if (next.kind !== "ok") throw Error();
    expect(await store.intentCurrent(owner,first.id)).toBe(false);
    expect(await store.intentCurrent(owner,second.id)).toBe(true);
    expect((await store.install(owner,first.id,grant)).kind).toBe("conflict");
    const accepted = await store.install(owner,second.id,grant);
    if (accepted.kind !== "ok") throw Error();
    expect(accepted.status.connected).toBe(true);
    expect((await store.install(owner,second.id,grant)).kind).toBe("conflict");
    const old = await store.readGrant(subject);
    const third = makeIntent();
    expect((await store.begin(owner,accepted.status.version,third)).kind).toBe("ok");
    expect(await store.retireGrant(subject,old!.version)).toBe(true);
    expect((await store.install(owner,third.id,grant)).kind).toBe("ok");
    expect(await store.retireGrant(subject,old!.version)).toBe(false);
    expect((await store.disconnect(owner,accepted.status.version)).kind).toBe("conflict");
  });
  it("expires a pending intent even when the wall clock stalls while the monotonic clock advances", async () => {
    const { store, owner, makeIntent, writes, advanceMono } = fixture();
    const start=makeIntent();
    expect((await store.begin(owner,null,start)).kind).toBe("ok");
    advanceMono(5000);
    expect(await store.intentCurrent(owner,start.id)).toBe(false);
    expect(await store.install(owner,start.id,grant)).toEqual({ kind:"denied" });
    expect(writes).toHaveLength(1);
    expect(await store.readGrant(subject)).toBeNull();
  });
  it("denies a retired owner after the authority row wait, before a grant write", async () => {
    const { store, owner, makeIntent, writes, hook, retire } = fixture();
    hook.afterAuthority = retire;
    expect(await store.begin(owner,null,makeIntent())).toEqual({kind:"denied"});
    expect(writes).toHaveLength(0);
  });
  it("hides old revision records and fails closed on malformed current row evidence", async () => {
    const { store, owner, makeIntent, state } = fixture();
    const start=makeIntent();
    expect((await store.begin(owner,null,start)).kind).toBe("ok");
    expect((await store.install(owner,start.id,grant)).kind).toBe("ok");
    state.enabled=false;state.revision="4";
    expect(await store.readGrant(subject)).toBeNull();
    expect(await store.status(owner)).toEqual({kind:"denied"});
    state.enabled=true;state.revision="5";
    expect(await store.readGrant(subject)).toBeNull();
    const fresh={...owner,officeRevision:"5"};
    expect(await store.status(fresh)).toEqual({kind:"ok",status:{version:null,connected:false}});
    state.row!.intent_expires_ms="bad";
    await expect(store.status(fresh)).rejects.toThrow(CalendarGrantUnavailable);
  });
});

describe("bounded connected-grant candidate paging", () => {
  it("advances a private cursor over an orphan even when the usable page is empty", async () => {
    const other = companyId(issuer, "another"), [orphan, active] = [subject,other].sort();
    let statement = "", params: readonly unknown[] | undefined;
    const store = new PostgresOwnedCalendarGrants({ transaction: async operate => operate({
      query: async <R extends QueryResultRow>(sql: string, p?: readonly unknown[]) => {
        statement=sql;params=p;
        return {rows:[{subject:orphan,connected:false},{subject:active,connected:true}] as unknown as R[]};
      },
    }) }, { schema:"office_fixture",issuer,officeNamespace:"office-a",encryptionSecret:secret });
    expect(await store.connectedSubjects(null,1)).toEqual({subjects:[],next:orphan});
    expect(statement).toMatch(/WITH candidates AS MATERIALIZED[\s\S]*LIMIT \$4[\s\S]*LEFT JOIN/);
    expect(params?.slice(2)).toEqual([null,2]);
  });
});
