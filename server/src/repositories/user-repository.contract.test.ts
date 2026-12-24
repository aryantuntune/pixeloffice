// ---------------------------------------------------------------------------
// UserRepository contract test suite.
//
// `runUserRepositoryContract` asserts the behaviour EVERY UserRepository impl
// must satisfy (save/upsert, findById, all). It is exported as a function so
// the Postgres impl can reuse the exact same assertions against a real DB when
// one is available — guarded by TEST_DATABASE_URL so CI (no DB) skips it.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import type { StoredUser, UserRepository } from "./user.repository";
import { InMemoryUserRepository } from "./user.repository";

const userA: StoredUser = {
  id: "u-alice",
  name: "Alice",
  department: "Engineering",
  avatarId: "ruby",
};
const userB: StoredUser = {
  id: "u-bob",
  name: "Bob",
  department: "Design",
  avatarId: "sapphire",
};

type Exercise = (repo: UserRepository) => Promise<void>;

// The harness owns setup and cleanup around the entire test, including assertions.
export function runUserRepositoryContract(
  label: string,
  run: (exercise: Exercise) => Promise<void>,
): void {
  describe(`UserRepository contract: ${label}`, () => {
    const contract = (name: string, exercise: Exercise) => it(name, () => run(exercise), 20_000);

    contract("returns null for an unknown id", async repo => {
      expect(await repo.findById("nope")).toBeNull();
    });

    contract("saves and reads a user back by id", async repo => {
      const saved = await repo.save(userA);
      expect(saved).toEqual(userA);
      expect(await repo.findById(userA.id)).toEqual(userA);
    });

    contract("save returns a copy, not the caller's object (no aliasing)", async repo => {
      const input = { ...userA };
      const saved = await repo.save(input);
      input.name = "MUTATED";
      const reread = await repo.findById(userA.id);
      expect(saved.name).toBe("Alice");
      expect(reread?.name).toBe("Alice");
    });

    contract("upserts: saving the same id updates fields instead of duplicating", async repo => {
      await repo.save(userA);
      const updated: StoredUser = { ...userA, name: "Alice II", department: "Product" };
      await repo.save(updated);
      expect(await repo.findById(userA.id)).toEqual(updated);
      expect(await repo.all()).toHaveLength(1);
    });

    contract("all() returns every saved user", async repo => {
      await repo.save(userA);
      await repo.save(userB);
      const all = await repo.all();
      expect(all).toHaveLength(2);
      const ids = all.map((u) => u.id).sort();
      expect(ids).toEqual(["u-alice", "u-bob"]);
    });

    contract("all() is empty on a fresh repository", async repo => {
      expect(await repo.all()).toEqual([]);
    });
  });
}

runUserRepositoryContract("InMemoryUserRepository", exercise => exercise(new InMemoryUserRepository()));

const testUrl = process.env.TEST_DATABASE_URL;
if (testUrl) {
  runUserRepositoryContract("PostgresUserRepository", async exercise => {
    // Even with a configured URL, filtered tests do not load a driver or issue DDL.
    const { runPostgresCase } = await import("./postgres-user.fixture");
    await runPostgresCase(testUrl, exercise);
  });
} else {
  it.skip("PostgresUserRepository contract requires a disposable TEST_DATABASE_URL", () => {});
}
