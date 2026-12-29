import type { BuildingJSON } from "@pixeloffice/shared";
import { mountWorkspace } from "../src/studio/workspace";

// Each browser case has its own page. Serve one synthetic starting plan to
// the real Studio client. No server, credentials, draft storage or publishing.
export function studioFixture(plan: BuildingJSON) {
  let reads = 0, unexpected = 0;
  window.fetch = async (url, init) => {
    if (url !== "/api/maps/studio/active" || init?.method !== "GET" || reads !== 0) {
      unexpected++;
      throw Error("Unexpected Studio request");
    }
    reads++;
    return Response.json({
      storeId: "482df86e-b246-40ab-a7cf-b44598b8f6e6", storageMode: "memory",
      id: plan.id, name: plan.name, building: plan, revision: 1, draftRevision: 1,
    });
  };
  const studio = mountWorkspace(document.body, { storage: { base: "", token: null }, onOpenChange() {} });
  studio.open();
  return () => ({ reads, unexpected, dirty: studio.dirty });
}
