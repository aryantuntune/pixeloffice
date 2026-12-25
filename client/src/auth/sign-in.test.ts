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
    join: vi.fn(), avatar: () => "ruby" as const, authorize: vi.fn(),
    show: vi.fn((s: SignInScreen) => { screen = s; }),
  };
  const source = {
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
});
