import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignIn, type SignInScreen } from "./sign-in";
import type { SessionProfile, SignInMethods, SignInSource } from "./sign-in-source";
import type { TabSession } from "./tab-session";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, promise };
}

const google = { id: "google", label: "Google" } as const;
const required: SignInMethods = { type: "office", guest: false, providers: [google] };
const dev: SignInMethods = { type: "office", guest: true, providers: [] };
const profile: SessionProfile = { name: "Sam", department: "Design" };
const guest = { ...profile, avatarId: "ruby" } as const;

function setup(initial: string | null = null) {
  let token = initial;
  const session: TabSession = {
    read: () => token,
    replace: vi.fn((expected, value) => {
      if (token !== expected) return "changed" as const;
      token = value;
      return "saved" as const;
    }),
  };
  let screen!: SignInScreen;
  const events = {
    join: vi.fn(), resetGuest: vi.fn(), avatar: () => "ruby" as const, authorize: vi.fn(),
    show: vi.fn((s: SignInScreen) => { screen = s; }),
  };
  const source = {
    company: vi.fn<NonNullable<SignInSource["company"]>>(),
    account: vi.fn<SignInSource["account"]>().mockResolvedValue(profile),
    methods: vi.fn<SignInSource["methods"]>().mockResolvedValue(required),
    logoutHr: vi.fn<SignInSource["logoutHr"]>().mockResolvedValue(undefined),
  };
  const flow = new SignIn(source, session, events);
  return { flow, events, session, source, view: () => screen, change: (next: string) => { token = next; } };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("sign-in attempts", () => {
  it.each([null, "signed"])("preserves the %s session until explicit refresh after an incompatible join", async token => {
    const f = setup(token);
    f.flow.recover("incompatible", token ?? undefined, true);
    const first = f.view();
    expect(first.kind).toBe("incompatible");
    f.flow.retry(first);
    f.flow.switchAccount(first);
    f.flow.suspend();
    expect(f.flow.canRefresh(first)).toBe(false);
    f.flow.restore();
    const next = f.view();
    expect(next.kind).toBe("incompatible");
    expect(f.flow.canRefresh(first)).toBe(false);
    expect(f.flow.canRefresh(next)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.session.read()).toBe(token);
    expect(f.session.replace).not.toHaveBeenCalled();
    expect(f.events.resetGuest).not.toHaveBeenCalled();
    expect(f.events.join).not.toHaveBeenCalled();
    for (const method of Object.values(f.source)) expect(method).not.toHaveBeenCalled();
    f.flow.hide();
    expect(f.flow.canRefresh(next)).toBe(false);
  });

  it.each(["refusal", "refresh", "restore"])("protects a replacement sign-in during %s", async phase => {
    const f = setup("old");
    if (phase === "refusal") f.change("new");
    f.flow.recover("incompatible", "old");
    const original = f.view();
    if (phase === "restore") f.flow.suspend();
    f.change("new");
    if (phase === "restore") f.flow.restore();
    expect(f.flow.canRefresh(original)).toBe(false);
    await flush();
    expect(f.view()).toMatchObject({ kind: "problem", message: expect.stringContaining("changed") });
    expect(f.session.read()).toBe("new");
    expect(f.session.replace).not.toHaveBeenCalled();
    expect(f.events.join).not.toHaveBeenCalled();
    for (const method of Object.values(f.source)) expect(method).not.toHaveBeenCalled();
  });

  it.each(["success", "cancel", "suspend", "changed", "denied"])(
    "binds a company popup to the explicit login attempt on %s", async result => {
      const f = setup();
      f.source.methods.mockResolvedValue({ type: "office", guest: false, providers: [], company: "email" });
      const returned = deferred<{ token: string } & SessionProfile | "denied">();
      f.source.company.mockReturnValueOnce(returned.promise);
      f.flow.open();
      await flush();
      expect(f.source.company).not.toHaveBeenCalled();
      const original = f.view();
      const pending = f.flow.company(original);
      await f.flow.company(original);
      expect(f.view().kind).toBe("company");
      expect(f.source.company).toHaveBeenCalledOnce();
      if (result === "cancel") f.flow.cancelCompany(f.view());
      if (result === "suspend") { f.flow.suspend(); f.flow.restore(); }
      if (result === "changed") f.change("other");
      returned.resolve(result === "denied" ? "denied" : { ...profile, token: "office" });
      await pending;
      await flush();
      expect(f.session.read()).toBe(result === "success" ? "office" : result === "changed" ? "other" : null);
      expect(f.events.join.mock.calls).toEqual(result === "success" ? [[{ ...guest, token: "office" }]] : []);
      if (result === "cancel" || result === "suspend") expect(f.source.company.mock.calls[0][0].aborted).toBe(true);
      if (result === "denied") expect(f.view()).toMatchObject({ kind: "methods", note: expect.stringContaining("declined") });
    },
  );

  it("joins once from a verified session without querying methods", async () => {
    const f = setup("prior");
    f.flow.open({ token: "new" });
    expect(f.view().kind).toBe("checking");
    expect(f.session.read()).toBe("new");
    f.flow.guest(f.view(), guest);
    await flush();
    expect(f.events.join.mock.calls).toEqual([[{ ...guest, token: "new" }]]);
    expect(f.source.methods).not.toHaveBeenCalled();
    expect(f.view().kind).toBe("joining");
  });

  it("carries verified restored HR cleanup separately from join options", async () => {
    const f = setup("restored-hr-token");
    f.source.account.mockResolvedValueOnce({ ...profile, verifiedHrSession: true });
    f.flow.open();
    await flush();
    expect(f.events.join.mock.calls).toEqual([[{ ...guest, token: "restored-hr-token" }, true]]);
    expect(f.events.join.mock.calls[0][0]).not.toHaveProperty("verifiedHrSession");
    const late = setup("old");
    let finish!: (value: SessionProfile) => void;
    late.source.account.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    late.flow.open();
    late.change("new-account");
    finish({ ...profile, verifiedHrSession: true });
    await flush();
    expect(late.events.join).not.toHaveBeenCalled();
  });

  it("preserves the session through temporary failure and permits just one explicit retry", async () => {
    const f = setup("session");
    f.source.account.mockRejectedValueOnce(new Error("untrusted error"));
    f.flow.open();
    await flush();
    const error = f.view();
    expect(error).toMatchObject({ kind: "problem", canSwitch: true });
    expect(JSON.stringify(error)).not.toContain("untrusted");
    expect(f.session.replace).not.toHaveBeenCalled();
    f.flow.retry(error);
    f.flow.retry(error);
    f.flow.switchAccount(error);
    await flush();
    expect(f.events.join).toHaveBeenCalledOnce();
    expect(f.source.account).toHaveBeenCalledTimes(2);
    expect(f.session.read()).toBe("session");
  });

  it("offers another account without auto-joining a rejected session", async () => {
    const f = setup("old");
    f.source.account.mockResolvedValueOnce("expired");
    f.flow.open();
    await flush();
    expect(f.session.replace).toHaveBeenCalledWith("old", null);
    expect(f.view()).toMatchObject({ kind: "methods", methods: required });
    f.flow.guest(f.view(), guest);
    expect(f.events.join).not.toHaveBeenCalled();
    f.flow.authorize(f.view(), { ...google });
    expect(f.events.authorize).not.toHaveBeenCalled();
    const screen = f.view();
    f.flow.authorize(screen, google);
    f.flow.authorize(screen, google);
    expect(f.events.authorize).toHaveBeenCalledOnce();
  });

  it.each(["expired", "success", "failure"])("cannot act on another tab session after %s", async outcome => {
    const f = setup("old");
    const slow = deferred<SessionProfile | "expired">();
    f.source.account.mockReturnValueOnce(slow.promise);
    f.flow.open();
    f.change("newer");
    if (outcome === "failure") slow.reject(new Error("late"));
    else slow.resolve(outcome === "expired" ? "expired" : profile);
    await flush();
    expect(f.session.replace).not.toHaveBeenCalled();
    expect(f.session.read()).toBe("newer");
    expect(f.events.join).not.toHaveBeenCalled();
    expect(f.view().kind).toBe("problem");
  });

  it("choosing another account clears exactly the interrupted session", async () => {
    const f = setup("old");
    f.flow.recover("interrupted", "old");
    expect(f.view()).toMatchObject({ kind: "problem", canSwitch: true });
    f.flow.switchAccount(f.view());
    await flush();
    expect(f.session.read()).toBeNull();
    expect(f.source.account).not.toHaveBeenCalled();
    expect(f.view()).toMatchObject({ kind: "methods", methods: required });
  });

  it.each([true, false])("allows only the latest discovery to expose guest controls (older finishes first %s)", async first => {
    const f = setup();
    const next = deferred<SignInMethods>(), old = deferred<SignInMethods>();
    f.source.methods.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    f.flow.open();
    const pending = f.view();
    f.flow.guest(pending, guest);
    f.flow.recover("logout");
    expect(f.source.methods.mock.calls[0][0].aborted).toBe(true);
    if (first) { old.resolve(dev); await flush(); }
    expect(f.view().kind).toBe("checking");
    next.resolve(required);
    await flush();
    if (!first) { old.resolve(dev); await flush(); }
    expect(f.view()).toMatchObject({ kind: "methods", methods: required });
    f.flow.guest(f.view(), guest);
    expect(f.events.join).not.toHaveBeenCalled();
  });

  it("never treats a policy failure or missing provider as permission to enter", async () => {
    const f = setup();
    f.source.methods.mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce({ type: "office", guest: false, providers: [] })
      .mockResolvedValueOnce(dev);
    f.flow.open();
    await flush();
    expect(f.view()).toMatchObject({ kind: "problem", canSwitch: false });
    f.flow.retry(f.view());
    await flush();
    expect(f.view()).toMatchObject({ kind: "problem", message: expect.stringContaining("administrator") });
    f.flow.guest(f.view(), guest);
    f.flow.retry(f.view());
    await flush();
    const active = f.view();
    f.flow.guest(active, guest);
    f.flow.guest(active, guest);
    expect(f.events.join.mock.calls).toEqual([[guest]]);
  });

  it("bounds a silent lookup even if cancellation is ignored, then ignores a late success", async () => {
    const f = setup("first");
    const slow = deferred<SessionProfile>();
    f.source.account.mockReturnValueOnce(slow.promise);
    f.flow.open();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.source.account.mock.calls[0][1].aborted).toBe(true);
    expect(f.session.read()).toBe("first");
    f.flow.switchAccount(f.view());
    await flush();
    slow.resolve(profile);
    await flush();
    expect(f.view()).toMatchObject({ kind: "methods", methods: required });
    expect(f.session.read()).toBeNull();
    expect(f.events.join).not.toHaveBeenCalled();
  });

  it("starts logout synchronously, limits cleanup to the original HR login and never acts on its completion", async () => {
    const f = setup("first");
    const slow = deferred<void>();
    f.source.logoutHr.mockReturnValueOnce(slow.promise);
    f.source.methods.mockResolvedValueOnce({ type: "hr" });
    f.flow.recover("logout", "first", true);
    expect(f.session.read()).toBeNull();
    expect(f.source.logoutHr).toHaveBeenCalledWith("first", expect.any(AbortSignal));
    await flush();
    const hr = f.view();
    f.flow.guest(hr, guest);
    f.flow.hr(hr, { token: "second", ...profile });
    f.flow.hr(hr, { token: "duplicate", ...profile });
    expect(f.events.join).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.source.logoutHr.mock.calls[0][1].aborted).toBe(true);
    slow.reject(new Error("late"));
    await flush();
    expect(f.view().kind).toBe("joining");
    expect(f.session.read()).toBe("second");
    expect(f.source.methods).toHaveBeenCalledOnce();
    expect(f.source.account).not.toHaveBeenCalled();
  });

  it("clears the exact expired office token, explains fresh sign-in, and never retries or revokes the provider", async () => {
    const f = setup("expired-fixture");
    f.flow.recover("expired", "expired-fixture", true);
    await flush();
    expect(f.session.read()).toBeNull();
    expect(f.view()).toMatchObject({ kind: "methods", note: "Your office session expired. Please sign in again." });
    expect(f.events.join).not.toHaveBeenCalled();
    expect(f.source.account).not.toHaveBeenCalled();
    expect(f.source.logoutHr).not.toHaveBeenCalled();
  });

  it("does not sign out another account, clean up a non-HR account or re-enter after logout", async () => {
    const f = setup("next");
    f.flow.recover("logout", "prior", true);
    await flush();
    expect(f.session.read()).toBe("next");
    expect(f.source.logoutHr).not.toHaveBeenCalled();
    f.flow.recover("logout", "next");
    await flush();
    expect(f.session.read()).toBeNull();
    expect(f.source.logoutHr).not.toHaveBeenCalled();
    expect(f.events.join).not.toHaveBeenCalled();
    expect(f.source.account).not.toHaveBeenCalled();
  });

  it("releases the timer on hide even when the request never resolves", () => {
    const f = setup();
    f.source.methods.mockReturnValueOnce(new Promise(() => {}));
    f.flow.open();
    expect(vi.getTimerCount()).toBe(1);
    f.flow.hide();
    expect(vi.getTimerCount()).toBe(0);
    expect(f.source.methods.mock.calls[0][0].aborted).toBe(true);
  });
  it("resumes only the current account check once and ignores the obsolete response", async () => {
    const f = setup("current");
    const old = deferred<"expired">();
    f.source.account.mockReturnValueOnce(old.promise);
    f.source.methods.mockResolvedValue(dev);
    f.flow.open();
    f.flow.suspend();
    expect(f.source.account.mock.calls[0][1].aborted).toBe(true);
    f.flow.restore();
    f.flow.restore();
    await flush();
    old.resolve("expired");
    await flush();
    expect(f.source.methods).not.toHaveBeenCalled();
    expect(f.source.account).toHaveBeenCalledTimes(2);
    expect(f.session.read()).toBe("current");
    expect(f.events.join.mock.calls).toEqual([[{ ...guest, token: "current" }]]);
    expect(f.events.resetGuest).not.toHaveBeenCalled();
  });

  it.each(["restore", "deadline", "policy deadline", "submission"])(
    "requires a choice when a saved session appears or changes before %s", async step => {
      const f = setup(step === "restore" || step === "deadline" ? "old" : null);
      f.source.account.mockReturnValueOnce(new Promise(() => {}));
      if (step === "policy deadline") f.source.methods.mockReturnValueOnce(new Promise(() => {}));
      f.source.methods.mockResolvedValue(dev);
      f.flow.open();
      await flush();
      const view = f.view();
      if (step === "restore") f.flow.suspend();
      f.change("next");
      if (step === "restore") f.flow.restore();
      if (step === "submission") f.flow.guest(view, guest);
      await vi.advanceTimersByTimeAsync(12_001);
      expect(f.view()).toMatchObject({ kind: "problem", canSwitch: true, message: expect.stringContaining("changed") });
      expect(f.session.read()).toBe("next");
      expect(f.session.replace).not.toHaveBeenCalled();
      f.flow.guest(view, guest);
      f.flow.switchAccount(f.view());
      await flush();
      expect(vi.mocked(f.session.replace).mock.calls).toEqual([["next", null]]);
      expect(f.view()).toMatchObject({ kind: "methods", methods: dev });
      expect(f.events.join).not.toHaveBeenCalled();
    },
  );

  it.each(["provider error", "transient", "room interruption"])(
    "does not auto-restore, discard the token or show guests on a cached %s page", async cause => {
      const f = setup("saved");
      f.source.methods.mockResolvedValue(dev);
      if (cause === "provider error") f.flow.open({ error: "Sign-in stopped." });
      if (cause === "room interruption") f.flow.recover("interrupted", "saved");
      if (cause === "transient") {
        f.source.account.mockRejectedValueOnce(new Error("temporary"));
        f.flow.open();
      }
      await flush();
      const old = f.view();
      f.flow.suspend();
      f.flow.restore();
      await flush();
      expect(f.source.account).toHaveBeenCalledTimes(cause === "transient" ? 1 : 0);
      expect(f.source.methods).not.toHaveBeenCalled();
      expect(f.view()).toMatchObject({ kind: "problem", canSwitch: true });
      f.flow.switchAccount(old);
      expect(f.session.read()).toBe("saved");
      f.flow.switchAccount(f.view());
      await flush();
      expect(f.events.resetGuest).toHaveBeenCalledOnce();
      expect(f.session.read()).toBeNull();
      f.flow.guest(f.view(), guest);
      expect(f.events.join.mock.calls).toEqual([[guest]]);
      f.flow.recover("logout");
      f.flow.suspend();
      f.flow.restore();
      await flush();
      expect(f.view()).toMatchObject({ kind: "methods", methods: dev });
      expect(f.events.join).toHaveBeenCalledOnce();
    },
  );

  it("clears the guest form on an internal 401 and rejects a late guest choice", async () => {
    const f = setup("old");
    f.source.account.mockResolvedValueOnce("expired");
    f.source.methods.mockResolvedValue(dev);
    f.flow.open();
    await flush();
    expect(f.events.resetGuest).toHaveBeenCalledOnce();
    const stale = f.view();
    f.flow.suspend();
    f.change("replacement");
    f.flow.restore();
    await flush();
    f.flow.guest(stale, guest);
    expect(f.events.join).not.toHaveBeenCalled();
    expect(f.session.read()).toBe("replacement");
    expect(f.view().kind).toBe("problem");
  });
});
