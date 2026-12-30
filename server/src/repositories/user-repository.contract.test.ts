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
import { companyId } from "../auth/company/identity";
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

    contract("initializes once and reads the winning profile without replacing saved edits or contact", async repo => {
      const first = await repo.getOrInitialize(userA);
      expect(first).toEqual(userA);
      first.name = "Local mutation";
      const email = "current@example.invalid";
      await repo.saveIdentity(userA, { revision: await repo.beginSignIn(), email });
      const saved = await repo.save({ ...userA, name: "Edited", department: "HR", avatarId: "slate" });
      const stale = { ...userA, email: "old@example.invalid" };
      expect(await repo.getOrInitialize(stale)).toEqual({ ...saved, email });
      expect(await repo.all()).toEqual([{ ...saved, email }]);
    });

    contract("updates only supplied fields when one tab has stale display defaults", async repo => {
      await repo.getOrInitialize(userA);
      await repo.save({ ...userA, name: "New name" }, { name: "New name" });
      const edited = await repo.save({ ...userA, department: "Design" }, { department: "Design" });
      expect(edited).toEqual({ ...userA, name: "New name", department: "Design" });
      expect(await repo.findById(userA.id)).toEqual(edited);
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

    contract("never lets a profile edit inject a destination and returns the stored profile", async repo => {
      const old = { ...userA, email: "stale@example.invalid" };
      expect(await repo.save(old)).toEqual(userA);
      const revision = await repo.beginSignIn();
      const email = "new@example.invalid";
      expect(await repo.saveIdentity(userA, { revision, email })).toEqual({ ...userA, email });
      const edit = { ...old, name: "Renamed", department: "Design" as const };
      const saved = await repo.save(edit);
      expect(saved).toEqual({ ...edit, email });
      saved.email = "changed@example.invalid";
      const [listed] = await repo.all();
      expect(listed).toEqual({ ...edit, email });
      listed.name = "Mutated";
      expect(await repo.findById(userA.id)).toEqual({ ...edit, email });
    });

    contract("keeps identical subjects in separate namespaces with the same delivery address", async repo => {
      const identities = [
        "google:Case", "microsoft:Case", "google:case", companyId("https://one.test", "Case"),
        companyId("https://two.test", "Case"), companyId("https://one.test/".padEnd(255, "a"), "b".repeat(255)),
      ];
      const users = identities.map((id, i) => ({ ...(i % 2 ? userB : userA), id }));
      for (const user of users.slice().reverse()) {
        const email = user === users[1] ? "Mail@example.invalid" : "mail@example.invalid";
        expect(await repo.saveIdentity(user, { revision: await repo.beginSignIn(), email }))
          .toEqual({ ...user, email });
      }
      expect(await repo.all()).toHaveLength(identities.length);
      for (const user of users.slice(0, 2)) {
        expect(await repo.saveIdentity(user, { revision: await repo.beginSignIn(), email: null })).toEqual(user);
      }
      expect(await repo.findById(identities[2])).toEqual({ ...users[2], email: "mail@example.invalid" });
    });

    contract("rejects earlier or replayed completions even after a clear", async repo => {
      const a = await repo.beginSignIn();
      const b = await repo.beginSignIn();
      const email = "latest@example.invalid";
      const old = "first@example.invalid";
      expect(await repo.saveIdentity(userA, { revision: b, email })).toEqual({ ...userA, email });
      expect(await repo.saveIdentity({ ...userA, name: "Late" }, { revision: a, email: old })).toBeNull();
      expect(await repo.saveIdentity(userA, { revision: b, email: null })).toBeNull();
      expect(await repo.findById(userA.id)).toEqual({ ...userA, email });
      expect(await repo.saveIdentity(userA, { revision: await repo.beginSignIn(), email: old }))
        .toEqual({ ...userA, email: old });
      expect(await repo.saveIdentity(userA, { revision: await repo.beginSignIn(), email: null })).toEqual(userA);
      expect(await repo.saveIdentity(userA, { revision: b, email })).toBeNull();
      expect(await repo.save({ ...userA })).toEqual(userA);
    });

    contract("preserves profile changes in either order and isolates identities", async repo => {
      const a = { ...userA, name: "Chosen", avatarId: "sapphire" as const };
      const email = "kept@example.invalid";
      for (const first of [true, false]) {
        const revA = await repo.beginSignIn();
        const revB = await repo.beginSignIn();
        const writes = [
          () => repo.saveIdentity(userA, { revision: revA, email }),
          () => repo.save(a),
          () => repo.saveIdentity(userB, { revision: revB, email }),
        ];
        for (const write of first ? writes : writes.reverse()) await write();
        expect(await repo.findById(a.id)).toEqual({ ...a, email });
        expect(await repo.findById(userB.id)).toEqual({ ...userB, email });
      }
    });

    contract("rejects malformed versions and destinations without a partial save", async repo => {
      for (const revision of [0n, -1n, null, 9223372036854775808n]) {
        await expect(repo.saveIdentity(userA, { revision, email: null })).rejects.toThrow();
      }
      const revision = await repo.beginSignIn();
      for (const email of ["", "a@", "bad", "x@@example.invalid", "x@y.net,other@y.net",
        "x@y.net\r\n", "x@y..net", "x@-y.net", "x@x.y ", "a".repeat(65) + "@x.org"]) {
        await expect(repo.saveIdentity(userA, { revision, email })).rejects.toThrow();
      }
      expect(await repo.all()).toEqual([]);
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
