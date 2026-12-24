// Optional failure cases for a disposable database only. All probes run on
// the same client *after* BEGIN and remain subject to the fixture rollback.
import { describe, expect, it } from "vitest";
import type { PoolConfig, QueryResultRow } from "pg";
import { postgresFixture, runPostgresCase, type FixtureClient } from "./postgres-user.fixture";

const url = process.env.TEST_DATABASE_URL;
const denied = process.env.TEST_DATABASE_NO_CREATE_URL;
const example = { id: "u-alice", name: "Fixture", avatarId: "ruby", department: "Design" } as const;

function observe(before: (client: FixtureClient, text: string) => Promise<void>) {
  return {
    sql: postgresFixture.sql,
    async pool(config: PoolConfig) {
      const pool = await postgresFixture.pool(config);
      return {
        async connect(): Promise<FixtureClient> {
          const client = await pool.connect();
          return {
            on: (_, handler) => client.on("error", handler),
            release: destroy => client.release(destroy),
            async query<R extends QueryResultRow>(text: string, values?: unknown[]) {
              if (text !== "BEGIN" && text !== "ROLLBACK") await before(client, text);
              return client.query<R>(text, values);
            },
          };
        },
        end: () => pool.end(),
      };
    },
  };
}

describe.skipIf(!url)("disposable PostgreSQL fixture", () => {
  it("places the verified table before a same-name temp table", async () => {
    let probed = false;
    let untouched = false;
    await runPostgresCase(url!, async repo => {
      await repo.save(example);
      expect(await repo.findById(example.id)).toEqual(example);
    }, observe(async (client, text) => {
      if (text.startsWith("CREATE SCHEMA")) {
        await client.query("CREATE TEMP TABLE users (id text PRIMARY KEY) ON COMMIT DROP");
        await client.query("INSERT INTO pg_temp.users VALUES ('existing')");
        probed = true;
      } else if (text.startsWith("SELECT id,")) {
        const { rows } = await client.query("SELECT id FROM pg_temp.users");
        untouched = rows.length === 1 && rows[0].id === "existing";
      }
    }));
    expect(probed && untouched).toBe(true);
  }, 20000);

  it("refuses a schema collision without adopting the previous namespace", async () => {
    let reached = false;
    let created = false;
    await expect(runPostgresCase(url!, async () => { reached = true; }, observe(async (client, text) => {
      if (text.startsWith("CREATE SCHEMA")) {
        await client.query(text);
        created = true;
      }
    }))).rejects.toThrow("private schema creation failed");
    expect(created).toBe(true);
    expect(reached).toBe(false);
  }, 20000);

  it("recovers from both an assertion failure and an aborted transaction after insert", async () => {
    await expect(runPostgresCase(url!, async repo => {
      await repo.save(example);
      throw new Error("deliberate assertion failure");
    })).rejects.toThrow("repository assertion failed");
    await expect(runPostgresCase(url!, async repo => {
      await repo.save({ ...example, email: "same@example.invalid" });
      await repo.save({ ...example, id: "two", email: "same@example.invalid" });
    })).rejects.toThrow("repository query failed");
    await runPostgresCase(url!, async repo => { expect(await repo.all()).toEqual([]); });
  }, 45000);

  it("keeps concurrent contracts with the same user ID independent", async () => {
    const names = new Set<string>();
    const io = observe(async (_, text) => {
      if (text.startsWith("CREATE SCHEMA")) names.add(text);
    });
    const results = await Promise.allSettled(["first", "second"].map(name =>
      runPostgresCase(url!, async repo => {
        const value = { ...example, name };
        await repo.save(value);
        expect(await repo.all()).toEqual([value]);
      }, io),
    ));
    expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(names.size).toBe(2);
  }, 20000);

  it.skipIf(!denied)("refuses a role with no database CREATE privilege", async () => {
    let reached = false;
    await expect(runPostgresCase(denied!, async () => { reached = true; }))
      .rejects.toThrow("private schema creation failed");
    expect(reached).toBe(false);
  }, 20000);
});
