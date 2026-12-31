import type { Building } from "@pixeloffice/shared";
import { FloorView } from "../src/floor-view";
import type { ActivePlan } from "../src/live-floor";
import { mountMapReadiness } from "../src/ui/map-readiness";
import { mountOnboarding } from "../src/ui/onboarding";
import type { Store } from "../src/ui/state";

/** Keep the real floor handoff, HUD and tour. Control only the two asynchronous
 * boundaries so a test can distinguish a response from a completed render. */
export function mapReadinessFixture(game: HTMLElement, hud: HTMLElement, store: Store, building: Building) {
  game.append(document.createElement("canvas"));
  let request: ((plan: ActivePlan | null) => void) | undefined;
  let complete: (() => void) | undefined;
  let loads = 0;
  let ready = false;
  const tour = mountOnboarding(hud, () => ready);
  const map = mountMapReadiness(game, hud, () => void view.show("retry"));
  const view = new FloorView({
    store,
    isActive: () => map.root.isConnected,
    load: () => new Promise<ActivePlan>((resolve, reject) => {
      loads++;
      request = plan => plan ? resolve(plan) : reject(new Error("Unavailable"));
    }),
    onPhase(phase) {
      ready = phase.phase === "accepted";
      game.style.visibility = ready ? "" : "hidden";
      map.render(phase);
      tour.fit();
    },
  });
  void view.show("welcome");
  view.attach({
    setFloorPending() {},
    setActiveFloor(read, done) {
      complete = () => done(!!read());
    },
  });
  void view.show("welcome");
  return {
    root: map.root, fit: tour.fit,
    controls: {
      read: () => ({
        loads, ready, floor: store.get().floor?.id, canFinish: !!complete,
        focus: document.activeElement?.className,
      }),
      fail: () => request!(null),
      succeed: () => request!({ building }),
      finish: () => complete!(),
      startTour: () => tour.start(),
    },
  };
}
