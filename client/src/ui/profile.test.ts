// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleName } from "dom-accessibility-api";
import { OfficeInputLocks } from "../input-locks";
import { stubDialogs } from "./dialog-fixture";
import { ProfileEditor, type ProfileModalOptions } from "./profile";

function fixture() {
  const parent = document.createElement("div");
  const opener = document.createElement("button");
  const fallback = document.createElement("canvas");
  fallback.tabIndex = -1;
  parent.append(opener, fallback);
  document.body.append(parent);
  const append = parent.appendChild.bind(parent);
  parent.appendChild = node => {
    const child = append(node);
    stubDialogs(parent);
    return child;
  };
  const onSave = vi.fn(), onLogout = vi.fn(), discard = vi.fn(), lock = vi.fn();
  const locks = new OfficeInputLocks();
  locks.attach({ setInputLocked: lock });
  const editor = new ProfileEditor(open => locks.set("profile", open), discard);
  const open = (options: Partial<ProfileModalOptions> = {}) => editor.open({
    parent, opener, fallbackFocus: () => fallback,
    current: { name: "Sam", department: "Design", avatarId: "ruby" },
    onSave, onLogout, ...options,
  });
  const get = <T extends HTMLElement>(selector: string) => parent.querySelector<T>(selector)!;
  return { parent, opener, fallback, open, end: () => editor.endSession(), onSave, onLogout, discard, locks, lock,
    get dialog() { return get<HTMLDialogElement>("dialog"); },
    get name() { return get<HTMLInputElement>(".login-input"); },
    get logout() { return get<HTMLButtonElement>(".profile-logout"); }, get };
}

function press(target: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  return target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
}

function cancel(dialog: HTMLDialogElement) {
  dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
}

afterEach(() => {
  document.querySelectorAll("dialog").forEach(dialog => dialog.close());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("self profile editor", () => {
  it("names the modal, selects the current name and wraps only the two keyboard edges", () => {
    const f = fixture();
    f.open();
    expect(f.dialog.open).toBe(true);
    expect(computeAccessibleName(f.dialog)).toBe("Edit profile");
    expect(document.activeElement).toBe(f.name);
    expect([f.name.selectionStart, f.name.selectionEnd]).toEqual([0, 3]);
    expect(press(f.name, "Tab")).toBe(true);
    expect(press(f.name, "Tab", { shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(f.logout);
    expect(press(f.logout, "Tab")).toBe(false);
    expect(document.activeElement).toBe(f.name);
    expect(press(f.name, "Enter", { repeat: true })).toBe(false);
    expect(press(f.name, " ")).toBe(true);
    const avatar = f.get<HTMLButtonElement>(".login-swatch:not(.selected)");
    avatar.focus();
    expect(press(avatar, "Tab", { shiftKey: true })).toBe(true);
    expect(press(avatar, " ", { repeat: true })).toBe(false);
    avatar.click();
    expect(avatar.getAttribute("aria-pressed")).toBe("true");
    expect(f.onSave).not.toHaveBeenCalled();
    f.get<HTMLButtonElement>(".profile-cancel").click();
    expect(document.activeElement).toBe(f.opener);
    expect(f.discard).not.toHaveBeenCalled();
  });

  it("leaves another dialog and Studio's lock alone and handles only its own cancellation", () => {
    const f = fixture();
    f.locks.set("studio", true);
    f.open();
    const overlay = f.dialog;
    const nested = document.createElement("dialog");
    const action = document.createElement("button");
    nested.append(action);
    overlay.append(nested);
    nested.open = true;
    action.focus();
    expect(press(action, "Escape")).toBe(true);
    expect(press(action, "Tab")).toBe(true);
    nested.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(action);
    expect(f.dialog).toBe(overlay);
    nested.remove();
    f.name.focus();
    expect(press(f.name, "Escape", { repeat: true })).toBe(false);
    cancel(overlay);
    expect(f.dialog).toBeNull();
    expect(document.activeElement).toBe(f.opener);
    expect(f.lock.mock.calls).toEqual([[false], [true]]);
    f.locks.set("studio", false);
    expect(f.lock.mock.calls).toEqual([[false], [true], [false]]);
    expect(f.onSave).not.toHaveBeenCalled();
  });

  it.each(["scene", "removed", "hidden", "disabled", "inert"])("uses the neutral fallback for a %s opener", state => {
    const f = fixture();
    f.open(state === "scene" ? { opener: undefined } : {});
    if (state === "removed") f.opener.remove();
    if (state === "hidden") f.opener.hidden = true;
    if (state === "disabled") f.opener.disabled = true;
    if (state === "inert") f.opener.setAttribute("inert", "");
    cancel(f.dialog);
    expect(document.activeElement).toBe(f.fallback);
    expect(f.onSave).not.toHaveBeenCalled();
  });

  it("keeps the draft on declined logout, then releases it without restoring stale office focus", () => {
    const f = fixture(), confirmLogout = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    f.open({ confirmLogout });
    f.name.value = "Draft";
    const logout = f.logout;
    logout.click();
    expect(document.activeElement).toBe(logout);
    expect(f.name.value).toBe("Draft");
    expect(f.locks.locked).toBe(true);
    expect(f.onLogout).not.toHaveBeenCalled();
    logout.click();
    logout.click();
    expect(f.onLogout).toHaveBeenCalledOnce();
    expect(f.locks.locked).toBe(false);
    expect(document.activeElement).toBe(document.body);
    expect(f.discard).not.toHaveBeenCalled();
    expect(f.onSave).not.toHaveBeenCalled();
  });

  it("copies the signed ID only on request and never includes it in profile updates", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const f = fixture();
    f.open({ account: { eligible: true, id: "google:AbC" } });
    const details = f.get<HTMLDetailsElement>("details");
    const copy = f.get<HTMLButtonElement>("details button");
    const id = f.get<HTMLInputElement>("details input");
    expect(id).toMatchObject({ value: "google:AbC", readOnly: true });
    expect(copy).toMatchObject({ textContent: "Copy ID", type: "button" });
    copy.click();
    expect(writeText).not.toHaveBeenCalled();
    details.open = true;
    copy.focus();
    copy.click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("google:AbC");
    expect(f.get("[role=status]").textContent).toContain("copied");
    writeText.mockRejectedValueOnce(new Error("Clipboard unavailable"));
    copy.click();
    await Promise.resolve();
    expect(document.activeElement).toBe(id);
    expect([id.selectionStart, id.selectionEnd]).toEqual([0, id.value.length]);
    expect(press(id, "Enter")).toBe(false);
    id.value = "untrusted input";
    expect(f.onSave).not.toHaveBeenCalled();
    f.get<HTMLButtonElement>("button[type=submit]").click();
    expect(f.onSave).toHaveBeenCalledWith({ name: "Sam", department: "Design", avatarId: "ruby" });
    expect(document.activeElement).toBe(f.opener);
    expect(f.discard).not.toHaveBeenCalled();
  });

  it("does not redirect a late copy failure after the user leaves the control", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard unavailable"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const f = fixture();
    f.open({ account: { eligible: true, id: "google:AbC" } });
    f.get<HTMLDetailsElement>("details").open = true;
    const copy = f.get<HTMLButtonElement>("details button");
    copy.focus();
    copy.click();
    f.logout.focus();
    await Promise.resolve();
    expect(document.activeElement).toBe(f.logout);
    expect(f.get("[role=status]").textContent).toContain("Select the account ID");
    copy.click();
    f.end();
    f.open();
    await Promise.resolve();
    expect(document.activeElement).toBe(f.name);
  });

  it("explains an ineligible sign-in without offering an identifier to copy", () => {
    const f = fixture();
    f.open({ account: { eligible: false, id: "microsoft:legacy" } });
    expect(f.get("details").textContent).toContain("cannot be used");
    expect(f.get("details input, details button")).toBeNull();
    expect(f.name.value).toBe("Sam");
    f.end();
  });

  it("discards dirty state once on disconnect, ignores detached actions and edits a fresh session", () => {
    const f = fixture();
    f.open();
    f.open();
    expect(f.parent.querySelectorAll("dialog")).toHaveLength(1);
    const overlay = f.dialog, oldForm = f.get("form"), logout = f.logout;
    f.name.value = "Unsaved";
    f.locks.detach();
    f.end();
    f.end();
    expect(f.discard).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(document.body);
    expect(overlay.isConnected).toBe(false);

    f.locks.attach({ setInputLocked: f.lock });
    f.open({ current: { name: "Rowan", avatarId: "ruby", department: "Design" } });
    oldForm.dispatchEvent(new Event("submit"));
    logout.click();
    cancel(overlay);
    expect(f.onSave).not.toHaveBeenCalled();
    expect(f.onLogout).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(f.name);
    expect(f.name.value).toBe("Rowan");
    f.name.value = "Quinn";
    f.get<HTMLButtonElement>("button[type=submit]").click();
    f.end();
    expect(f.onSave).toHaveBeenCalledOnce();
    expect(f.onSave).toHaveBeenCalledWith({ name: "Quinn", department: "Design", avatarId: "ruby" });
    expect(f.lock.mock.calls).toEqual([[false], [true], [false], [true], [false]]);
    expect(f.discard).toHaveBeenCalledOnce();
  });

  it("distinguishes session loss with a changed selection from pristine or intentional dismissal", () => {
    const f = fixture();
    f.open();
    f.end();
    f.open();
    f.get<HTMLSelectElement>("select").value = "Engineering";
    cancel(f.dialog);
    f.end();
    expect(f.discard).not.toHaveBeenCalled();
    f.open();
    f.get<HTMLSelectElement>("select").value = "Engineering";
    f.end();
    expect(f.discard).toHaveBeenCalledOnce();
    expect(f.onSave).not.toHaveBeenCalled();
  });
});
