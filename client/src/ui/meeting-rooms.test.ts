// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createAdmin } from "./admin";
import { Store } from "./state";

const room = { roomName: "Nook", floorName: "Ground", roomFloorId: "ground", floorIndex: 0, seats: 3 };

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function setup(manage = false) {
  const pending: Array<(response: Response) => void> = [];
  const send = vi.fn<typeof fetch>((url, options) => {
    if (String(url).endsWith("/api/users")) {
      return Promise.resolve(Response.json({ users: [{ name: "Ada", userId: "ada" }] }));
    }
    if (!String(url).endsWith("/api/meetings/rooms") || options?.method !== "GET") throw Error("Unexpected request");
    return new Promise(resolve => pending.push(resolve));
  });
  vi.stubGlobal("fetch", send);
  const parent = document.createElement("div");
  document.body.append(parent);
  const admin = createAdmin(parent, {
    manage, store: new Store("me"), base: "https://office.example.invalid", token: null,
    isCurrent: () => true, onOpenChange() {}, onInterrupted() {},
  });
  const dialog = parent.querySelector("dialog")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const button = (label: string) => Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === label)!;
  const open = () => {
    parent.querySelector<HTMLButtonElement>(".admin-trigger")!.click();
    if (manage) button("Meetings").click();
    const form = dialog.querySelector("form")!;
    return {
      form, title: form.querySelector<HTMLInputElement>('[placeholder="Meeting title"]')!,
      rooms: form.querySelector("select")!, submit: button("Schedule meeting"),
    };
  };
  async function respond(body: object, status = 200, outstanding = 1) {
    expect(pending).toHaveLength(outstanding);
    pending.shift()!(Response.json(body, { status }));
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  const failure = () => respond({}, 503);
  return { admin, dialog, button, send, pending, open, failure, respond };
}

it("keeps the room error and existing edits during a single explicit retry", async () => {
  const { admin, open, button, pending, send, failure, respond } = setup(true);
  const { form, title, rooms, submit } = open();
  expect(rooms.disabled && submit.disabled).toBe(true);
  button("Tomorrow").click();
  const date = form.querySelector<HTMLInputElement>('[type="date"]')!;
  const time = form.querySelector<HTMLInputElement>('[type="time"]')!;
  const duration = form.querySelector<HTMLInputElement>('[type="number"]')!;
  const tomorrow = date.value;
  time.value = "10:15";
  duration.value = "47";
  await failure();
  const chosen = form.querySelector<HTMLInputElement>('[type="checkbox"]')!;
  chosen.click();
  title.value = "  Review α  ";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  expect(form.textContent).toContain("Could not load this list");
  const retry = button("Retry rooms");
  expect(retry.type).toBe("button");
  expect(retry.hidden).toBe(false);
  retry.focus();
  retry.click();
  retry.click();
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(retry.getAttribute("aria-disabled")).toBe("true");
  expect(rooms.disabled && submit.disabled).toBe(true);
  expect(document.activeElement).toBe(retry);
  expect(pending).toHaveLength(1);
  await respond({ rooms: [room] });
  expect(rooms.options[1].text).toContain("Nook · Ground (0) · 3 seats");
  expect(rooms.disabled || submit.disabled).toBe(false);
  expect(retry.hidden).toBe(true);
  expect(document.activeElement).toBe(rooms);
  expect([title.value, date.value, time.value, duration.value]).toEqual(["  Review α  ", tomorrow, "10:15", "47"]);
  expect(chosen.isConnected && chosen.checked).toBe(true);
  retry.click();
  expect(send.mock.calls.map(([url, opts]) => [String(url).split("/").pop(), opts?.method]))
    .toEqual([["users", "GET"], ["rooms", "GET"], ["rooms", "GET"]]);
  admin.destroy();
});

it("distinguishes repeated failure from a successful empty list and keeps retry focus safe", async () => {
  const { admin, open, button, failure, respond, send } = setup();
  const { form, rooms, submit } = open();
  await failure();
  const retry = button("Retry rooms");
  retry.focus();
  const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
  retry.dispatchEvent(held);
  expect(held.defaultPrevented).toBe(true);
  retry.click();
  await respond({ rooms: {} });
  expect(rooms.options[0].text).toBe("Rooms unavailable");
  expect(rooms.disabled && submit.disabled).toBe(true);
  expect(document.activeElement).toBe(retry);
  expect(retry.getAttribute("aria-disabled")).not.toBe("true");
  retry.click();
  await respond({ rooms: [] });
  expect(rooms.disabled).toBe(true);
  expect(rooms.options[0].text).toContain("Calendar only");
  expect(submit.disabled).toBe(false);
  const hint = form.querySelector("#" + rooms.getAttribute("aria-describedby"));
  expect(hint?.getAttribute("role")).toBe("status");
  expect(hint?.textContent).toContain("No room is needed");
  expect(document.activeElement).toBe(hint);
  expect(send).toHaveBeenCalledTimes(3);
  admin.destroy();
});

it("leaves focus with someone typing and ignores retired actions and late results", async () => {
  const { admin, open, dialog, button, failure, respond, send } = setup();
  open();
  await failure();
  const retired = button("Retry rooms");
  retired.click();
  dialog.querySelector<HTMLButtonElement>(".admin-close")!.click();
  const next = open();
  retired.click();
  await respond({ rooms: [room] }, 200, 2);
  expect(next.rooms.options[0].text).toBe("Loading rooms…");
  await failure();
  button("Retry rooms").click();
  next.title.focus();
  await respond({ rooms: [room] });
  expect(document.activeElement).toBe(next.title);
  expect(next.submit.disabled).toBe(false);
  expect(send).toHaveBeenCalledTimes(4);
  admin.destroy();
});
