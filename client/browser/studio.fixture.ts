import type { BuildingJSON } from "@pixeloffice/shared";
import { mountWorkspace } from "../src/studio/workspace";

const storeId = "482df86e-b246-40ab-a7cf-b44598b8f6e6";

// Each browser case has its own page. Serve one synthetic starting plan to
// the real Studio client. No server, credentials, draft storage or publishing.
export function studioFixture(plan: BuildingJSON, extraRead?: (url: string) => Promise<Response>) {
  let reads = 0, unexpected = 0;
  window.fetch = async (url, init) => {
    if (extraRead && init?.method === "GET" && typeof url === "string" && url !== "/api/maps/studio/active") {
      return extraRead(url);
    }
    if (url !== "/api/maps/studio/active" || init?.method !== "GET" || reads !== 0) {
      unexpected++;
      throw Error("Unexpected Studio request");
    }
    reads++;
    return Response.json({
      storeId, storageMode: "memory",
      id: plan.id, name: plan.name, building: plan, revision: 1, draftRevision: 1,
    });
  };
  const studio = mountWorkspace(document.body, { storage: { base: "", token: null }, onOpenChange() {} });
  studio.open();
  return () => ({ reads, unexpected, dirty: studio.dirty });
}

export function inspectionFixture(plan: BuildingJSON, saved: BuildingJSON) {
  let drafts = 0, lists = 0, revision = 7;
  let release: (() => void) | undefined;
  let wait: Promise<void> | undefined;
  const workspace = studioFixture(plan, async url => {
    if (url === "/api/maps") {
      lists++;
      return Response.json({
        storeId, storageMode: "memory", publicationEnabled: false,
        activeId: plan.id, activeRevision: 1, activeDraftRevision: 1,
        maps: [
          { id: plan.id, name: plan.name, draftRevision: 1, active: true, publishedRevision: null },
          { id: saved.id, name: saved.name, draftRevision: revision, active: false, publishedRevision: null },
        ],
      });
    }
    if (url !== "/api/maps/draft?id=" + saved.id + "&storeId=" + storeId) {
      throw Error("Unexpected draft read");
    }
    drafts++;
    if (wait) await wait;
    return Response.json({ storeId, draftRevision: revision, building: saved });
  });
  return (action?: "hold" | "continue" | "advance") => {
    if (action === "hold") wait = new Promise<void>(resolve => { release = resolve; });
    if (action === "continue") {
      release?.();
      wait = release = undefined;
    }
    if (action === "advance") revision++;
    return { ...workspace(), drafts, lists };
  };
}
