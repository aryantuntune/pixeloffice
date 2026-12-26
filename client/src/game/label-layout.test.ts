import { describe, expect, it, vi } from "vitest";
import { layoutLabels, type Box, type LabelInput, type Placement, type Size } from "./label-layout";
import { shortenName, speechLines } from "./label-text";

const desktop = { w: 1280, h: 720 };
const speech = { w: 174, h: 43 };
function person(key: string, x: number, top: number, zoom = 1, w = 144): LabelInput {
  const half = Math.ceil(11 * zoom);
  return { key, body: { x: x - half, y: top, w: half * 2, h: zoom * 32 },
    name: { w, h: 22 }, short: () => w > 90 ? { w: 90, h: 22 } : undefined, self: false, located: false };
}

function overlaps(a: Box, b: Box) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Independent exact rectangle check, including leader and speech connectors. */
function verify(view: Size, people: LabelInput[], output: Map<LabelInput, Placement>, obstacles: Box[] = []) {
  const taken = [...people.map(p => p.body), ...obstacles];
  for (const [owner, p] of output) {
    const parts = [p.name];
    if (p.stem) parts.push(p.stem);
    if (p.speech) {
      const join = p.join!;
      expect(join.y).toBe(p.anchor.below ? p.name.y + p.name.h : p.speech.y + p.speech.h);
      expect(join.x).toBeGreaterThanOrEqual(Math.max(p.name.x, p.speech.x));
      expect(join.x + join.w).toBeLessThanOrEqual(Math.min(p.name.x + p.name.w, p.speech.x + p.speech.w));
      parts.push(p.speech, join);
    }
    if (p.reaction) parts.push(p.reaction);
    for (const box of parts) {
      expect(box.x >= 0 && box.y >= 0 && box.x + box.w <= view.w && box.y + box.h <= view.h).toBe(true);
      expect(taken.some(other => overlaps(box, other))).toBe(false);
      taken.push(box);
    }
    if (!p.stem) { expect(p.marker).toBe(true); continue; }
    if (p.anchor.lateral) {
      expect(p.stem.y >= owner.body.y && p.stem.y + p.stem.h <= owner.body.y + owner.body.h).toBe(true);
      if (p.anchor.side > 0) expect(p.stem.x + p.stem.w).toBe(p.name.x);
      else expect(p.stem.x).toBe(p.name.x + p.name.w);
      continue;
    }
    expect(p.stem.x + 3).toBeGreaterThanOrEqual(owner.body.x);
    expect(p.stem.x + 3).toBeLessThanOrEqual(owner.body.x + owner.body.w);
    expect(p.stem.x >= p.name.x && p.stem.x + p.stem.w <= p.name.x + p.name.w).toBe(true);
  }
}

describe("projected avatar layout", () => {
  it.each([1, 1.5, 2])("fits two speaking neighbors and a third long name at %s×", zoom => {
    const a = person("self", 600, 310, zoom, 167);
    const b = person("with-badge", 600 + zoom * 32, 310, zoom, 181);
    const c = person("right", 600 + zoom * 64, 310, zoom, 165);
    a.self = true;
    a.short = vi.fn();
    const people = [a, b, c];
    for (const count of [0, 1, 2]) {
      if (count) people[count - 1].speech = speech;
      const layout = layoutLabels(desktop, [...people]);
      verify(desktop, people, layout);
      expect(layout.size).toBe(3);
      expect([...layout.values()].every(p => !p.short)).toBe(true);
      expect([...layout.values()].filter(p => p.speech)).toHaveLength(count);
      expect(layoutLabels(desktop, [c, b, a])).toEqual(layout);
    }
    expect(a.short).not.toHaveBeenCalled();
  });

  it("keeps the same legal side through a small crossing, then re-centers when clear", () => {
    const a = person("self", 600, 310), b = person("visitor", 632, 310);
    a.self = true;
    const p = layoutLabels(desktop, [a, b]).get(a)!;
    expect(p.anchor.side).toBe(-1);
    a.previous = p.anchor;
    b.body.x += 4;
    expect(layoutLabels(desktop, [b, a]).get(a)).toEqual(p);
    expect(layoutLabels(desktop, [a]).get(a)?.anchor).toEqual({ side: 0, rise: 0, below: false });
    for (let delta = 90; delta >= -90; delta -= 3) {
      b.body.x = a.body.x + delta;
      const out = layoutLabels(desktop, [b, a]);
      verify(desktop, [b, a], out);
      expect(out.get(a)?.short).toBe(false);
      a.previous = out.get(a)?.anchor;
      b.previous = out.get(b)?.anchor;
    }
  });

  it("protects every face, a static sign and an open sidebar while placing speech ahead of reactions", () => {
    const a = person("a", 968, 330, 1.5, 156), b = person("b", 820, 312, 1, 67);
    const blockers = [{ x: 1004, y: 64, w: 264, h: 380 }, { x: 912, y: 202, w: 100, h: 21 }];
    a.self = true;
    a.speech = speech;
    a.reaction = { w: 36, h: 34 };
    const result = layoutLabels(desktop, [b, a], blockers);
    verify(desktop, [a, b], result, blockers);
    expect(result.get(a)?.speech).toBeDefined();
    const solo = layoutLabels(desktop, [a]);
    expect(solo.get(a)?.reaction).toBeDefined();
    expect(solo.get(a)?.speech).toBeDefined();
    const onLift = { x: 901, y: 305, w: 163, h: 19 };
    const arrival = layoutLabels(desktop, [a], [onLift]);
    verify(desktop, [a], arrival, [onLift]);
    expect(arrival.get(a)?.anchor.below).toBe(true);
  });

  it("keeps both Reception speakers beside the lift sign and walk-in prompt", () => {
    const a = person("QA First", 640, 564, 1.5, 106);
    const b = person("QA Second", 592, 564, 1.5, 109);
    a.self = true;
    a.speech = { w: 214, h: 68 };
    b.speech = { w: 88, h: 26 };
    const signs = [{ x: 623, y: 540, w: 130, h: 24 }, { x: 517, y: 601, w: 246, h: 40 },
      { x: 487, y: 443, w: 114, h: 26 }];
    const result = layoutLabels(desktop, [a, b], signs);
    verify(desktop, [a, b], result, signs);
    expect(result.get(a)?.anchor.lateral).toBe(true);
    for (const owner of [a, b]) {
      expect(result.get(owner)?.short).toBe(false);
      expect(result.get(owner)?.speech).toBeDefined();
    }
  });

  it("uses a short plate, then a compact marker on the smallest viewport, with a stable priority tie-break", () => {
    const a = person("z", 64, 48, 2), b = person("b", 64, 48, 2), c = person("a", 64, 48, 2);
    a.self = true;
    b.located = true;
    c.speech = { w: 48, h: 20 };
    const tiny = { w: 128, h: 147 };
    const result = layoutLabels(tiny, [b, c, a]);
    expect(result.get(a)).toMatchObject({ short: true, marker: false });
    expect(result.has(b)).toBe(true);
    expect(result.get(c)?.marker).toBe(true);
    verify(tiny, [a, b, c], result);
    const narrow = layoutLabels({ w: 68, h: 140 }, [person("a", 35, 50)]);
    expect([...narrow.values()][0]?.marker).toBe(true);
    const peer = person("peer", 64, 48, 2);
    expect([...layoutLabels(tiny, [peer, c]).keys()][0]).toBe(c);
  });

  it("retains the self and Locate markers between tightly packed rows", () => {
    const people = Array.from({ length: 120 }, (_, i) =>
      person(String(i), 160 + (i % 20) * 32, 120 + Math.floor(i / 20) * 32));
    const [self, locate] = people.slice(50, 52);
    self.self = true;
    locate.located = true;
    const result = layoutLabels(desktop, people);
    verify(desktop, people, result);
    expect(result.get(self)?.name.h).toBe(12);
    expect(result.get(locate)?.name.h).toBe(12);
    expect(result.size).toBeGreaterThan(105);
  });

  it("leaves Locate its only shoulder gap beside the sidebar, with Self first if just one fits", () => {
    const people = Array.from({ length: 12 }, (_, i) =>
      person(String(i), 924 + (i % 4) * 32, 280 + Math.floor(i / 4) * 32));
    const self = people[5], locate = people[6];
    self.self = true;
    locate.located = true;
    const sidebar = { x: 1004, y: 100, w: 264, h: 380 };
    const left = { x: 938, y: 318, w: 4, h: 12 }, middle = { ...left, x: 970 };
    const result = layoutLabels(desktop, [...people], [sidebar]);
    verify(desktop, people, result, [sidebar]);
    expect(result.get(self)?.name).toEqual(left);
    expect(result.get(locate)?.name).toEqual(middle);
    expect(layoutLabels(desktop, [...people].reverse(), [sidebar])).toEqual(result);

    const single = layoutLabels(desktop, [...people], [sidebar, left]);
    verify(desktop, people, single, [sidebar, left]);
    expect(single.get(self)?.name).toEqual(middle);
    expect(single.has(locate)).toBe(false);
  });

  it.each(["self", "located"] as const)("keeps a visible %s tick through fractional zoom in a crowd", flag => {
    // A 1.1× view has 35px tile spacing and 26px silhouettes. Mid-tween
    // rounding can leave just 8px between shoulders. Cover both sides.
    for (const zoom of [1, 1.001, 1.09, 1.1, 1.2, 1.5, 2]) {
      const step = Math.floor(32 * zoom);
      const target = person("target", 640, 333, zoom);
      target[flag] = true;
      const crowd = [target, person("west", 640 - step, 333, zoom), person("east", 640 + step, 333, zoom),
        person("north", 640, 333 - step, zoom), person("south", 640, 333 + step, zoom)];
      const block = { x: target.body.x + target.body.w + 3, y: 339, w: 1, h: 12 };
      for (const signs of [[], [block]]) {
        const result = layoutLabels(desktop, crowd, signs);
        verify(desktop, crowd, result, signs);
        const tick = result.get(target)?.name;
        expect(tick, String(zoom)).toBeDefined();
        expect(tick!.h).toBe(12);
        expect(tick!.w).toBe(step - target.body.w < 10 ? 3 : 4);
        expect(tick!.x > 640).toBe(!signs.length);
        const left = tick!.x > 640 ? target.body : crowd.find(p => p.key === "west")!.body;
        const right = tick!.x > 640 ? crowd.find(p => p.key === "east")!.body : target.body;
        expect(tick!.x - left.x - left.w).toBeGreaterThanOrEqual(2);
        expect(right.x - tick!.x - tick!.w).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it("bounds top, bottom, left, right and several rows of desk seats", () => {
    const corners = [person("nw", 5, 0), person("ne", 1274, 1),
      person("sw", 8, 690), person("se", 1276, 688)];
    const people = Array.from({ length: 120 }, (_, i) =>
      person(String(i), 160 + (i % 15) * 64, 100 + Math.floor(i / 15) * 72, 1, i % 3 ? 45 : 130));
    const all = [...corners, ...people];
    const result = layoutLabels(desktop, all);
    verify(desktop, all, result);
    expect(corners.every(a => !!result.get(a))).toBe(true);
    expect(result.size).toBeGreaterThan(90);
    expect(layoutLabels(desktop, [...all].reverse())).toEqual(result);
  });
});

describe("text shaping", () => {
  const size = (s: string) => Array.from(new Intl.Segmenter().segment(s)).length;
  it("keeps accents, joined emoji and the self suffix intact", () => {
    expect(shortenName("Ame\u0301lie 🚀", "", size, 4)).toBe("Ame\u0301…");
    expect(shortenName("👩🏽‍💻办公室", " (you)", size, 8)).toBe("👩🏽‍💻… (you)");
    expect(shortenName("No space", " (you)", size, 5)).toBe("You");
  });
  it("bounds long unbroken and mixed-script text and uses whole words where possible", () => {
    expect(speechLines("hi  there\nfriend", size, 7)).toEqual(["hi", "there", "friend"]);
    expect(speechLines("👩🏽‍💻".repeat(11), size, 3)).toEqual(["👩🏽‍💻".repeat(3), "👩🏽‍💻".repeat(3), "👩🏽‍💻".repeat(3), "👩🏽‍💻".repeat(2)]);
    const rows = speechLines("席".repeat(140), size, 13);
    expect(rows).toHaveLength(4);
    expect(rows.every(s => size(s) <= 13)).toBe(true);
    expect(rows.join("")).toBe("席".repeat(51) + "…");
    expect(speechLines("W".repeat(140), size, 75)).toEqual(["W".repeat(59) + "…"]);
  });
});
