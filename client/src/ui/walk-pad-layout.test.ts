import { describe, it, expect } from "vitest";
import { fitWalkPad } from "./walk-pad-layout";

describe("Measured walking area", () => {
  const toolbar = { left: 8, top: 8, right: 312, bottom: 52 };
  const tiny = { left: 0, top: 0, right: 320, bottom: 240 };
  const chat = { left: 8, top: 152, right: 204, bottom: 232 };

  it("pauses on a tiny screen until the person hides the HUD, then exposes four reachable buttons", () => {
    expect(fitWalkPad(tiny, [toolbar, chat], { left: 8, bottom: 146 })).toBeNull();
    const fit = fitWalkPad(tiny, [{ left: 268, top: 8, right: 312, bottom: 52 }], { left: 8, bottom: 232 });
    expect(fit?.shape.name).toBe("row");
    expect(fit?.box).toEqual({ left: 8, right: 196, top: 188, bottom: 232 });
    expect(fit?.play).toEqual({ left: 0, right: 262, top: 0, bottom: 182 });
  });

  it("fits next to the camera on landscape and above chat on a phone", () => {
    const map = { left: 446, top: 190, right: 560, bottom: 224 };
    const chat = { left: 8, top: 230, right: 348, bottom: 310 };
    const landscape = fitWalkPad({ ...tiny, right: 568, bottom: 320 }, [toolbar, map, chat, { left: 460, top: 8, right: 560, bottom: 52 }], { left: 8, bottom: 224 });
    expect(landscape?.shape.name).toBe("arrows");
    expect(landscape?.play.left).toBe(176);
    const phone = fitWalkPad({ ...tiny, bottom: 568 }, [toolbar], { left: 8, bottom: 474 });
    expect(phone?.shape.name).toBe("arrows");
    expect(phone?.play.bottom).toBe(362);
  });

  it("respects visual viewport offsets, left cutouts and an invitation", () => {
    const view = { left: 84, top: 32, right: 650, bottom: 352 };
    const invite = { left: 84, top: 84, right: 332, bottom: 166 };
    const anchor = { left: 92, bottom: 256 };
    const fit = fitWalkPad(view, [invite], anchor);
    expect(fit?.shape.name).toBe("row");
    expect(fit?.box.top).toBeGreaterThan(invite.bottom);
    expect(fitWalkPad(view, [], { ...anchor, left: 80 })).toBeNull();
    expect(fitWalkPad({ ...view, right: view.left }, [], anchor)).toBeNull();
  });
});
