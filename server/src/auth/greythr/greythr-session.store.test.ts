import { describe, expect, it } from "vitest";
import { InMemoryGreytHrSessionStore, type GreytHrOwner } from "./greythr-session.store";

const owner = (loginId: string, expiresAt = 100): GreytHrOwner => ({ userId: "greythr:member", tenant: "example", loginId, expiresAt });
const install = (store: InMemoryGreytHrSessionStore, who: GreytHrOwner, grant: string) => {
  const permit = store.reserveLogin()!;
  expect(permit).toBeTruthy();
  expect(store.installLogin(who, permit, grant)).toBe(true);
};

describe("per-login connection store", () => {
  it("orders reconnects and fences late replies, logout, expiry and identical provider handles", () => {
    let time = 0;
    const store = new InMemoryGreytHrSessionStore(() => time);
    const a = owner("a"), b = owner("b");
    install(store, a, "shared"); install(store, b, "shared");
    const old = store.get(a)!, sibling = store.get(b)!;
    const one = store.beginReconnect(a)!, two = store.beginReconnect(a)!;
    expect(store.completeReconnect(a, two, "shared")).toBe(true);
    store.finish(two);
    expect(store.completeReconnect(a, one, "outdated")).toBe(false);
    store.finish(one);
    store.deleteIfCurrent(a, old);
    expect(store.get(a)?.sessionId).toBe("shared");
    expect(store.get(a)).not.toBe(old);
    expect(store.get(b)).toBe(sibling);
    const pending = store.beginReconnect(a)!;
    store.retire(a);
    expect(store.completeReconnect(a, pending, "late")).toBe(false);
    store.finish(pending);
    expect(store.beginReconnect(a)).toBeUndefined();
    expect(store.get(b)).toBe(sibling);
    const expiring = store.beginReconnect(b)!;
    time = 100;
    expect(store.get(b)).toBeNull();
    expect(store.completeReconnect(b, expiring, "late")).toBe(false);
    store.finish(expiring);
    install(store, owner("fresh", 200), "new");
  });

  it("keeps tombstones until expiry, bounds in-flight work, and handles unknown logout at capacity", () => {
    let time = 0;
    const store = new InMemoryGreytHrSessionStore(() => time, 1, 1);
    const a = owner("a", 10), b = owner("b", 20);
    const reserve = store.reserveLogin()!;
    expect(store.reserveLogin()).toBeUndefined();
    expect(store.installLogin(a, reserve, "first")).toBe(true);
    store.retire(b);
    expect(store.beginReconnect(b)).toBeUndefined();
    store.retire(a);
    expect(store.reserveLogin()).toBeUndefined();
    time = 10;
    // Unknown-owner logout was not dropped when the capacity was full.
    expect(store.beginReconnect(b)).toBeUndefined();
    install(store, owner("new", 50), "latest");
    expect(store.get(owner("new", 50))?.sessionId).toBe("latest");
  });

  it("allows a valid owner to explicitly reconnect after restart but never borrows a sibling", () => {
    const a = owner("a"), b = owner("b");
    const store = new InMemoryGreytHrSessionStore(() => 0);
    install(store, a, "only-a");
    expect(store.get(b)).toBeNull();
    const pending = store.beginReconnect(b)!;
    expect(store.completeReconnect(b, pending, "only-b")).toBe(true);
    store.finish(pending);
    expect(store.get(b)?.sessionId).toBe("only-b");
    expect(store.get(a)?.sessionId).toBe("only-a");
    expect(store.get({ ...a, tenant: "other" })).toBeNull();
    expect(store.get({ ...a, userId: "greythr:another" })).toBeNull();
  });
});
