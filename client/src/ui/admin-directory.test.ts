// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, PresenceState } from "@pixeloffice/shared";
import { AdminPanel } from "../admin-session";
import { createAdmin } from "./admin";
import { createMeetingPicker } from "./meeting-picker";
import { Store } from "./state";

const colleague = { userId: "peer", name: "Taylor", department: "Design" } as const;
const organizer = { ...colleague, name: "Sam", userId: "self", sessionId: "session",
  avatarId: "ruby", x: 1, y: 1, dir: "up", presence: PresenceState.AVAILABLE, source: "SYSTEM" } as const;
const cleanup: (() => void)[] = [];

afterEach(() => {
  cleanup.splice(0).forEach(fn => fn());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function directory() {
  const store = new Store(organizer.sessionId);
  store.upsertPlayer(organizer);
  const reads: { signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  const send = vi.fn((url: string, init: RequestInit) => {
    if (url !== "https://office.example.invalid/api/users" || init.method !== "GET") {
      throw new Error("Expected only a directory read");
    }
    return new Promise<Response>(resolve => reads.push({ signal: init.signal!, resolve }));
  });
  vi.stubGlobal("fetch", send);
  let current = true;
  const session = { base: "https://office.example.invalid", token: null, isCurrent: () => current };
  const reply = (index: number, users: unknown = [colleague], status = 200) =>
    reads[index].resolve(new Response(JSON.stringify({ users }), { status }));
  return { store, session, reads, send, reply, retire: () => { current = false; } };
}

function setup(view: "Users" | "Invite") {
  const requests = directory();
  const { session, store } = requests;
  const parent = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("button"));
  const scope = new AdminPanel(session);
  const picker = view === "Invite" ? createMeetingPicker(scope, store, true) : undefined;
  const tab = (text: string) =>
    Array.from(parent.querySelectorAll<HTMLButtonElement>(".admin-tab")).find(el => el.textContent === text)!;
  if (picker) {
    parent.append(picker.root);
    cleanup.push(() => scope.dispose());
  } else {
    const admin = createAdmin(parent, {
      ...session, manage: true, store, onOpenChange() {}, onInterrupted() {},
    });
    cleanup.push(() => admin.destroy());
    const modal = parent.querySelector("dialog")!;
    modal.showModal = () => { modal.open = true; };
    modal.close = () => { modal.open = false; };
    parent.querySelector<HTMLButtonElement>(".admin-trigger")!.click();
    tab("Users").click();
  }
  const button = parent.querySelector<HTMLButtonElement>(".admin-refresh")!;
  const region = parent.querySelector<HTMLElement>(".admin-users-table, .admin-participants-list")!;
  const status = parent.querySelector<HTMLElement>('[role="status"]')!;
  const done = () => vi.waitFor(() => expect(region.getAttribute("aria-busy")).toBe("false"));
  return { ...requests, picker, scope, button, region, status, outside, parent, tab, done };
}

describe.each(["Users", "Invite"] as const)("%s directory refresh", view => {
  it("keeps a stable focusable Refresh, reports busy outside status and accepts a deliberate retry", async () => {
    const { button, region, status, send, reply, done, outside } = setup(view);
    expect(status.closest('[aria-busy="true"]')).toBeNull();
    expect(status.textContent).toMatch(/Loading|Checking/);
    expect(region.getAttribute("aria-busy")).toBe("true");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    button.click();
    expect(send).toHaveBeenCalledOnce();
    reply(0);
    await done();
    expect(region.textContent).toContain("Taylor");

    button.focus();
    button.click();
    button.click();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(send).toHaveBeenCalledTimes(2);
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    expect(region.getAttribute("aria-busy")).toBe("true");
    reply(1, null, 503);
    await done();
    expect(status.textContent).toContain("Could not load");
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).not.toBe("true");
    for (const key of ["Enter", " "]) {
      const press = (repeat: boolean) => button.dispatchEvent(new KeyboardEvent("keydown",
        { bubbles: true, cancelable: true, key, repeat }));
      expect(press(true)).toBe(false);
      expect(press(false)).toBe(true);
    }
    button.click();
    outside.focus();
    reply(2, []);
    await done();
    expect((region.textContent || "") + status.textContent).toMatch(/No active users|No other colleagues/);
    expect(document.activeElement).toBe(outside);
    expect(send).toHaveBeenCalledTimes(3);
    button.focus();
    button.click();
    reply(3);
    await done();
    expect(region.textContent).toContain("Taylor");
    expect(document.activeElement).toBe(button);
    if (view === "Users") expect(region.querySelectorAll('th[scope="col"]')).toHaveLength(4);
  });

  it("drops a press begun while busy even if the read settles before release", async () => {
    const { button, reply, done, reads } = setup(view);
    button.focus();
    const press = () => button.dispatchEvent(new MouseEvent("pointerdown", { cancelable: true }));
    const release = () => button.dispatchEvent(new MouseEvent("click", { detail: 1 }));
    expect(press()).toBe(false);
    expect(button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", cancelable: true }))).toBe(false);
    reply(0);
    await done();
    release();
    expect(reads).toHaveLength(1);
    expect(document.activeElement).toBe(button);
    // A keyboard or AT click has no pointer press to inherit.
    button.click();
    expect(reads).toHaveLength(2);
    reply(1);
    await done();
    expect(press()).toBe(true);
    release();
    expect(reads).toHaveLength(3);
    reply(2);
    await done();
  });

  it("ignores a completed read from a retired session, including late activation", async () => {
    const { retire, button, reply, send, status, outside, region } = setup(view);
    const before = status.textContent;
    outside.focus();
    retire();
    reply(0);
    await new Promise(resolve => setTimeout(resolve, 0));
    button.click();
    expect(send).toHaveBeenCalledOnce();
    expect(region.textContent).not.toContain("Taylor");
    expect(status.textContent).toBe(before);
    expect(document.activeElement).toBe(outside);
  });
});

describe("directory ownership", () => {
  it("explains blocked choices without private data and keeps an ambiguous selection removable", async () => {
    const { picker, reply, region, done, parent, status, send } = setup("Invite");
    const a = { ...colleague, userId: "opaque-a", sessionId: "private-tab", area: "Studio", email: "private@example.invalid" };
    const b = { ...a, userId: "opaque-b", area: "Library" };
    reply(0, [a, a, b]);
    await done();
    const choices = region.querySelectorAll<HTMLInputElement>("input");
    expect(choices).toHaveLength(2);
    const [first, second] = Array.from(choices);
    expect(first.labels![0].textContent).toContain("Studio");
    expect(second.labels![0].textContent).toContain("Library");
    expect(region.outerHTML).not.toMatch(/opaque|private|example\.invalid/);
    first.click();
    second.focus();
    const check = picker!.recheck();
    reply(1, [a, { ...b, area: a.area }]);
    await check;
    expect(document.activeElement).toBe(parent.querySelector("select"));
    expect(first.checked && !first.disabled).toBe(true);
    expect(second.disabled).toBe(true);
    expect(second.labels![0].textContent).toContain("Can’t tell");
    expect(status.textContent).toMatch(/select again/);
    second.checked = true;
    second.dispatchEvent(new Event("change"));
    expect(second.checked).toBe(false);
    expect(picker!.invitation()).toMatchObject({ ok: false });
    first.focus();
    first.click();
    expect(first.disabled).toBe(true);
    expect(document.activeElement).toBe(parent.querySelector("select"));
    expect(picker!.invitation()).toMatchObject({ ok: false });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("rechecks member areas before scheduling even before the next animation frame", async () => {
    const { session, store, send } = directory();
    const [floor, above] = buildDefaultBuilding().floors;
    const [here, there] = floor.areas;
    store.upsertPlayer({ ...organizer, floorId: floor.id });
    store.acceptFloor(floor);
    const peer = { ...organizer, ...colleague, sessionId: "peer", floorId: floor.id, x: here.x, y: here.y };
    const other = { ...peer, userId: "other", sessionId: "other", x: there.x, y: there.y };
    store.upsertPlayer(peer);
    store.upsertPlayer(other);
    store.upsertPlayer({ ...peer, sessionId: "upstairs", userId: "upstairs", floorId: above.id });
    const scope = new AdminPanel(session);
    const picker = createMeetingPicker(scope, store, false);
    cleanup.push(() => scope.dispose());
    document.body.append(picker.root);
    const choices = picker.root.querySelectorAll("input");
    expect(choices).toHaveLength(2);
    expect(choices[1].labels![0].textContent).toContain(there.name);
    choices[1].click();
    expect(picker.invitation()).toEqual({
      ok: true, recipients: { recipientMode: "selected", participantIds: ["self", "other"] },
    });
    store.upsertPlayer({ ...other, x: here.x, y: here.y });
    await picker.recheck();
    expect(picker.invitation()).toMatchObject({ ok: false });
    expect(choices[1].checked).toBe(true);
    expect(choices[0].disabled).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
  it("keeps member refresh floor-local with no directory requests", async () => {
    const { session, store, send } = directory();
    const [floor, above] = buildDefaultBuilding().floors;
    store.upsertPlayer({ ...organizer, floorId: floor.id });
    store.acceptFloor(floor);
    store.upsertPlayer({ ...organizer, ...colleague, sessionId: "peer", floorId: floor.id });
    store.upsertPlayer({ ...organizer, userId: "remote", sessionId: "remote", name: "Other", floorId: above.id });
    const scope = new AdminPanel(session);
    const picker = createMeetingPicker(scope, store, false);
    cleanup.push(() => scope.dispose());
    document.body.append(picker.root);
    const button = picker.root.querySelector<HTMLButtonElement>(".admin-refresh")!;
    button.focus();
    button.click();
    const selected = picker.root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(selected).toHaveLength(1);
    selected[0].click();
    await picker.recheck();
    expect(picker.invitation()).toEqual({
      ok: true, recipients: { recipientMode: "selected", participantIds: ["self", "peer"] },
    });
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["tab", "close"])("aborts a Users request on %s and ignores its late result", async action => {
    const { button, parent, reply, reads, send, tab, region, outside } = setup("Users");
    if (action === "tab") tab("Events").click();
    else parent.querySelector<HTMLButtonElement>(".admin-close")!.click();
    expect(reads[0].signal.aborted).toBe(true);
    expect(button.isConnected).toBe(false);
    outside.focus();
    button.click();
    reply(0);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(send).toHaveBeenCalledOnce();
    expect(region.textContent).not.toContain("Taylor");
    expect(document.activeElement).toBe(outside);
  });

  it("rechecks fresh recipients even while manual Refresh is pending, ignoring superseded reads", async () => {
    const { button, picker, region, reply, reads, done, parent } = setup("Invite");
    reply(0, [organizer, colleague, colleague]);
    await done();
    expect(region.querySelectorAll("input")).toHaveLength(1);
    const selected = region.querySelector("input")!;
    selected.click();
    const original = { ok: true, recipients: { recipientMode: "selected", participantIds: ["self", "peer"] } };
    expect(picker!.invitation()).toEqual(original);
    button.focus();
    button.click();
    expect(picker!.invitation()).toMatchObject({ ok: false });
    const check = picker!.recheck();
    button.click();
    expect(reads).toHaveLength(3);
    reply(1, []);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(region.getAttribute("aria-busy")).toBe("true");
    expect(selected.checked).toBe(true);
    reply(2);
    await check;
    expect(picker!.invitation()).toEqual(original);
    expect(region.querySelector("input")).toBe(selected);

    button.click();
    const mode = parent.querySelector("select")!;
    const change = (value: string) => { mode.value = value; mode.dispatchEvent(new Event("change")); };
    change("everyone");
    expect(picker!.invitation()).toEqual({ ok: true, recipients: { recipientMode: "everyone", participantIds: [] } });
    change("people");
    expect(reads).toHaveLength(5);
    reply(4, []);
    await done();
    reply(3);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(region.textContent).toContain("Unavailable");
    expect(selected.checked).toBe(true);
    expect(picker!.invitation()).toMatchObject({ ok: false });
    selected.focus();
    selected.click();
    expect(document.activeElement).toBe(mode);
    expect(selected.isConnected).toBe(false);
  });
});
