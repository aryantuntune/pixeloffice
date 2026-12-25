import { afterEach, describe, expect, it, vi } from "vitest";
import { ProfileEditor } from "./profile";

class NodeStub extends EventTarget {
  value = "";
  textContent = "";
  style = {};
  classList = { toggle: vi.fn() };
  appendChild = vi.fn();
  append = vi.fn();
  remove = vi.fn();
  setAttribute = vi.fn();
  focus = vi.fn();
  select = vi.fn();
}

function fixture() {
  const elements = new Map<string, NodeStub[]>();
  const doc = Object.assign(new EventTarget(), {
    createElement(tag: string) {
      const node = new NodeStub();
      if (!elements.has(tag)) elements.set(tag, []);
      elements.get(tag)!.push(node);
      return node;
    },
  });
  vi.stubGlobal("document", doc);
  const removed = vi.spyOn(doc, "removeEventListener");
  const parent = new NodeStub();
  const onSave = vi.fn(), onLogout = vi.fn(), discard = vi.fn(), lock = vi.fn();
  const editor = new ProfileEditor(lock, discard);
  const open = (name: string, account?: { id: string; eligible: boolean }) => editor.open({
    account,
    parent: parent as unknown as HTMLElement,
    current: { name, department: "Design", avatarId: "ruby" },
    onSave, onLogout,
  });
  const last = (tag: string) => elements.get(tag)!.at(-1)!;
  return { open, end: () => editor.endSession(), last, onSave, onLogout, discard, lock, removed, parent, doc };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("self profile editor", () => {
  it("copies the signed ID only on request and never includes it in profile updates", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const f = fixture();
    f.open("Sam", { eligible: true, id: "google:AbC" });
    const details = f.last("details");
    const copy = f.last("button");
    const id = f.last("input");
    expect(id).toMatchObject({ value: "google:AbC", readOnly: true });
    expect(copy).toMatchObject({ textContent: "Copy ID", type: "button" });
    Object.assign(details, { isConnected: true, open: false });
    copy.dispatchEvent(new Event("click"));
    expect(writeText).not.toHaveBeenCalled();
    Object.assign(details, { open: true });
    copy.dispatchEvent(new Event("click"));
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("google:AbC");
    expect(f.last("p").textContent).toContain("copied");
    writeText.mockRejectedValueOnce(new Error("Clipboard unavailable"));
    copy.dispatchEvent(new Event("click"));
    await Promise.resolve();
    expect(id.select).toHaveBeenCalledOnce();
    expect(id.focus).toHaveBeenCalledOnce();
    id.value = "untrusted input";
    expect(f.onSave).not.toHaveBeenCalled();
    f.last("form").dispatchEvent(new Event("submit"));
    expect(f.onSave).toHaveBeenCalledWith({ name: "Sam", department: "Design", avatarId: "ruby" });
    expect(f.discard).not.toHaveBeenCalled();
  });

  it("explains an ineligible sign-in without offering an identifier to copy", () => {
    const f = fixture();
    f.open("Member", { eligible: false, id: "microsoft:legacy" });
    expect(f.last("p").textContent).toContain("cannot be used");
    expect(f.last("input").value).toBe("Member");
    expect(f.last("button").textContent).toBe("Log out");
    f.end();
  });

  it("cleans up once on disconnect, ignores detached actions and edits a fresh session", () => {
    const f = fixture();
    f.open("Sam");
    f.open("Duplicate");
    expect(f.parent.appendChild).toHaveBeenCalledTimes(1);
    const overlay = f.parent.appendChild.mock.calls[0][0] as NodeStub;
    const oldForm = f.last("form"), logout = f.last("button");
    expect(logout.textContent).toBe("Log out");
    f.last("input").value = "Unsaved";
    f.end();
    f.end();
    expect(f.discard).toHaveBeenCalledOnce();
    expect(overlay.remove).toHaveBeenCalledOnce();
    expect(f.removed).toHaveBeenCalledWith("keydown", expect.any(Function));

    f.open("Rowan");
    oldForm.dispatchEvent(new Event("submit"));
    logout.dispatchEvent(new Event("click"));
    expect(f.onSave).not.toHaveBeenCalled();
    expect(f.onLogout).not.toHaveBeenCalled();
    expect(f.last("input").value).toBe("Rowan");
    f.last("input").value = "Quinn";
    f.last("form").dispatchEvent(new Event("submit"));
    f.end();
    expect(f.onSave).toHaveBeenCalledOnce();
    expect(f.onSave).toHaveBeenCalledWith({ name: "Quinn", department: "Design", avatarId: "ruby" });
    expect(f.lock.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(f.discard).toHaveBeenCalledOnce();
  });

  it("distinguishes session loss with a changed selection from pristine or intentional dismissal", () => {
    const f = fixture();
    f.open("Sam");
    f.end();
    f.open("Sam");
    f.last("select").value = "Engineering";
    f.doc.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
    f.end();
    expect(f.discard).not.toHaveBeenCalled();
    f.open("Sam");
    f.last("select").value = "Engineering";
    f.end();
    expect(f.discard).toHaveBeenCalledOnce();
    expect(f.onSave).not.toHaveBeenCalled();
    expect(f.removed).toHaveBeenCalledTimes(3);
  });
});
