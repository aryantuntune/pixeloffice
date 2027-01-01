import { PresenceState } from "@pixeloffice/shared";
import { createAdmin } from "../src/ui/admin";
import { Store } from "../src/ui/state";

/** A separate fixture page with a real modal and a manually completed directory read. */
export function directoryFixture() {
  document.body.className = "office-route";
  const parent = document.createElement("div");
  parent.id = "hud-root";
  document.body.append(parent);
  const store = new Store("self");
  store.upsertPlayer({
    sessionId: "self", userId: "self", name: "Sam", department: "Engineering",
    avatarId: "ruby", x: 1, y: 1, dir: "up", presence: PresenceState.AVAILABLE, source: "SYSTEM",
  });

  const reads: Array<(response: Response) => void> = [];
  let unexpected = 0;
  let completed = 0;
  window.fetch = async (path, init) => {
    if (init?.method === "GET") {
      if (path === "/api/meetings/rooms") return Response.json({ rooms: [] });
      if (path === "/api/users") return new Promise<Response>(resolve => reads.push(resolve));
    }
    unexpected++;
    throw Error("Expected a read-only directory fixture");
  };
  Object.assign(window, {
    replyDirectory(status: number, roster: "ordinary" | "distinct" | "tied" | "long" = "ordinary") {
      const settle = reads.shift();
      if (!settle) throw Error("No pending directory read");
      completed++;
      const colleague = { userId: "peer", name: "Taylor", department: "Design", presence: "Available", area: "Studio" };
      if (roster === "long") {
        const users = Array.from({ length: 12 }, (_, index) => ({
          ...colleague, userId: "colleague-" + index,
          name: index === 6 ? "Neelam Ghosh Fernández de la Cruz" : "Colleague " + (index + 1),
          department: index === 6 ? "Customer Experience and Product Research" : "Design",
        }));
        settle(Response.json({ users }, { status }));
        return;
      }
      const alex = { ...colleague, name: "Alex Chen", department: "Engineering", userId: "private-a" };
      const users = roster === "ordinary" ? [colleague] : [
        alex, { ...alex }, { ...alex, userId: "private-b", area: roster === "tied" ? "Studio" : "Library" },
        { ...alex, userId: "private-c", department: "Product" },
      ];
      settle(Response.json({ users }, { status }));
    },
  });
  createAdmin(parent, {
    manage: true, base: "", token: null, store,
    isCurrent: () => true, onOpenChange() {}, onInterrupted() {},
  });
  return () => ({ pending: reads.length, completed, unexpected });
}
