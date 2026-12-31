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

  it("keeps the full play height beside the arrows when a wider strip would raise the avatar into notices", () => {
    const region = { left: 0, top: 0, right: 740, bottom: 360 };
    const occupied = [
      { left: 8, top: 8, right: 270, bottom: 52 },
      { left: 454, top: 8, right: 732, bottom: 52 },
      { left: 618, top: 230, right: 732, bottom: 264 },
      { left: 8, top: 270, right: 348, bottom: 352 },
      { left: 632, top: 272, right: 732, bottom: 352 },
    ];
    const fit = fitWalkPad(region, occupied, { left: 8, bottom: 264 });
    expect(fit?.shape.name).toBe("arrows");
    expect(fit?.play).toEqual({ left: 176, top: 58, right: 612, bottom: 264 });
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
