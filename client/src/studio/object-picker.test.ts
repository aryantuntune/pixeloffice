import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, parseBuilding } from "@pixeloffice/shared";
import { addFloor, blankOffice } from "./floor-edits";
import { hits, itemKey, itemsFor, type Item } from "./items";
import { ObjectPicker } from "./object-picker";

afterEach(() => vi.unstubAllGlobals());

function rugs(...pieces: [number, number, number, number][]) {
  const plan = blankOffice("layers", "Workshop", { name: "Ground", width: 7, height: 5 });
  const floor = plan.floors[0];
  floor.spawn = { x: 0, y: 0 };
  floor.furniture = pieces.map(([x, y, w, h]) => ({ kind: "rug", x, y, w, h, solid: false }));
  return itemsFor(parseBuilding(plan).floors[0]).filter(item => item.layer === "furniture");
}

// Exercise native option identity and order without a layout engine or timers.
function picker() {
  const children: Row[] = [];
  class Row {
    constructor(readonly text: string, readonly value: string) {}
    get nextSibling(): Row | null { return children[children.indexOf(this) + 1] ?? null; }
    remove() {
      const index = children.indexOf(this);
      if (index !== -1) children.splice(index, 1);
    }
  }
  vi.stubGlobal("Option", Row);
  vi.stubGlobal("document", {
    createDocumentFragment: () => {
      const rows: Row[] = [];
      return { rows, append: (row: Row) => rows.push(row) };
    },
  });
  const select = {
    selectedIndex: 0,
    replaceChildren: vi.fn(() => { children.length = 0; }),
    append: ({ rows }: { rows: Row[] }) => children.push(...rows),
    insertBefore: vi.fn((row: Row, before: Row | null) => {
      row.remove();
      children.splice(before ? children.indexOf(before) : children.length, 0, row);
    }),
  };
  const inventory = new ObjectPicker(select as unknown as HTMLSelectElement);
  function verify(items: Item[], labels = items.map(item => item.label)) {
    expect(children.map(row => row.value)).toEqual(["", ...items.map(itemKey)]);
    expect(children.slice(1).map(row => row.text)).toEqual(items.map((item, i) => labels[i] + " · " + item.x + ", " + item.y));
    expect(select.selectedIndex).toBe(0);
  }
  return { select, children, inventory, verify };
}

describe("Studio object picker", () => {
  it("distinguishes the entrance from an area with the same rendered name in both lists", () => {
    const { inventory, children, select } = picker();
    const plan = blankOffice("layers", "Workshop", { name: "Ground", width: 7, height: 5 });
    const floor = plan.floors[0];
    floor.spawn = { x: 2, y: 2 };
    floor.areas = [{ name: "Arrival point", type: "DEPARTMENT", x: 2, y: 2, w: 3, h: 2 }];
    floor.furniture = [{ kind: "rug", x: 0, y: 0, w: 1, h: 1, solid: false }];
    const items = itemsFor(parseBuilding(plan).floors[0]);
    const [entrance, rug, area] = items;
    inventory.bind(items);
    expect(children.slice(1).map(option => option.text)).toEqual([
      "Floor entrance · Arrival point · 2, 2", "Rug · 0, 0", "Area · Arrival point · 2, 2",
    ]);
    const original = children[2];
    expect(inventory.layers([entrance, area])).toEqual([
      { item: entrance, label: "Floor entrance · Arrival point" },
      { item: area, label: "Area · Arrival point" },
    ]);
    for (const item of [entrance, area]) {
      inventory.show(item);
      expect(inventory.get(children[select.selectedIndex].value)).toBe(item);
      expect(item.label).toBe("Arrival point");
    }
    inventory.bind([entrance, rug, { ...area, x: 3 }]);
    expect(children[1].text).toBe("Arrival point · 2, 2");
    expect(children[2]).toBe(original);
    expect(children[3].text).toBe("Arrival point · 3, 2");
    expect(inventory.layers([area])[0].label).toBe("Arrival point");
    expect(select.replaceChildren).toHaveBeenCalledOnce();
  });

  it("qualifies a collision introduced by the layer coordinates only in the overlapping list", () => {
    const { inventory, children, verify } = picker();
    const plan = blankOffice("layers", "Workshop", { name: "Ground", width: 7, height: 5 });
    const floor = plan.floors[0];
    floor.areas = [{ name: "Rug · 1, 2", type: "DEPARTMENT", x: 2, y: 2, w: 3, h: 1 }];
    floor.furniture = [
      { kind: "rug", x: 1, y: 2, w: 2, h: 1, solid: false },
      { kind: "rug", x: 2, y: 2, w: 1, h: 1, solid: false },
    ];
    const items = itemsFor(parseBuilding(plan).floors[0]);
    inventory.bind(items);
    verify(items);
    const layers = items.filter(item => hits(item, { x: 2, y: 2 }));
    expect(inventory.layers(layers).map(c => c.label)).toEqual([
      "Rug · 2, 2", "Furniture · Rug · 1, 2", "Area · Rug · 1, 2",
    ]);
    expect(inventory.layers([layers[2]])[0].label).toBe("Rug · 1, 2");
    expect(children.at(-1)?.text).toBe("Rug · 1, 2 · 2, 2");
  });

  it("keeps furniture size and order when an area is named after a qualified layer", () => {
    const { inventory, children } = picker();
    const plan = blankOffice("layers", "Workshop", { name: "Ground", width: 7, height: 5 });
    const floor = plan.floors[0];
    floor.areas = [{ name: "1×1 (1/2) · Rug", type: "DEPARTMENT", x: 2, y: 2, w: 2, h: 2 }];
    floor.furniture = Array.from({ length: 2 }, () => ({ kind: "rug", x: 2, y: 2, w: 1, h: 1, solid: false }));
    const items = itemsFor(parseBuilding(plan).floors[0]).filter(item => item.layer !== "spawn");
    inventory.bind(items);
    const labels = [
      "Furniture · 1×1 (1/2) · Rug · 2, 2", "1×1 (2/2) · Rug · 2, 2", "Area · 1×1 (1/2) · Rug · 2, 2",
    ];
    expect(children.slice(1).map(option => option.text)).toEqual(labels);
    expect(inventory.layers(items).map(c => c.label)).toEqual([
      "1×1 (1/2) · Rug · 2, 2", "1×1 (2/2) · Rug · 2, 2", "1×1 (1/2) · Rug",
    ]);
  });

  it("reserves an authored qualifier and compares the text the browser displays", () => {
    const { inventory, children } = picker();
    const details = { name: "Ground", width: 7, height: 5 };
    const plan = addFloor(blankOffice("layers", "Workshop", details), "upper", { ...details, name: "Upper" });
    const [floor, upper] = plan.floors;
    floor.portals = [{ kind: "stairs", x: 2, y: 2, toFloorId: upper.id, toX: 0, toY: 0, label: "Rug " }];
    upper.portals = [{ kind: "stairs", x: 2, y: 2, toFloorId: floor.id, toX: 0, toY: 0 }];
    floor.furniture = [{ kind: "rug", x: 2, y: 2, w: 1, h: 1, solid: false }];
    floor.areas = [{ name: "Furniture · Rug", type: "DEPARTMENT", x: 2, y: 2, w: 2, h: 2 }];
    const building = parseBuilding(plan);
    const items = itemsFor(building.floors[0], building).filter(item => item.layer !== "spawn");
    inventory.bind(items);
    const rendered = children.slice(1).map(option => option.text.replace(/ +/g, " "));
    expect(rendered).toEqual(["Floor link · Rug · 2, 2", "Furniture (2) · Rug · 2, 2", "Furniture · Rug · 2, 2"]);
    const original = children.slice();
    inventory.bind(items.map(item => ({ ...item })));
    expect(children.every((option, i) => option === original[i])).toBe(true);
    expect(inventory.get(children[2].value)?.layer).toBe("furniture");
  });

  it("compares collapsed ASCII whitespace without removing non-breaking spaces", () => {
    const { inventory, children } = picker();
    const entrance = itemsFor(buildDefaultBuilding().floors[0]).find(item => item.layer === "spawn")!;
    const area = { ...entrance, layer: "area" as const, room: "Arrival point" };
    // Exercise the picker directly. The decoder rejects control characters
    // in imported area names, independently of how the browser renders them.
    for (const space of [" ", "\t", "\n", "\r", "\f"]) {
      const named = { ...area, label: "Arrival" + space + "point" };
      inventory.bind([entrance, named]);
      expect(children[1].text).toContain("Floor entrance · ");
      expect(children[2].text).toContain("Area · " + named.label);
      expect(inventory.layers([entrance, named]).map(c => c.label)).toEqual([
        "Floor entrance · Arrival point", "Area · " + named.label,
      ]);
    }
    const named = { ...area, label: "Arrival point\u00a0" };
    inventory.bind([entrance, named]);
    expect(inventory.layers([entrance, named]).map(c => c.label)).toEqual([entrance.label, named.label]);
  });

  it("distinguishes valid same-origin rugs by footprint and equal layers by local paint order", () => {
    const { inventory, children, select } = picker();
    const list = rugs([2, 2, 1, 1], [2, 2, 2, 3], [2, 2, 2, 3], [1, 2, 3, 2]);
    const expected = [
      "2×3 (1/2) · Rug · 2, 2", "2×3 (2/2) · Rug · 2, 2", "Rug · 1, 2", "1×1 · Rug · 2, 2",
    ];
    inventory.bind(list);
    expect(list.map(i => i.index)).toEqual([2, 1, 3, 0]);
    expect(children.slice(1).map(row => row.text)).toEqual(expected);
    const here = (x: number, y: number) => inventory.layers(list.filter(i => hits(i, { x, y })));
    expect(here(2, 2)).toEqual(list.map((item, i) => ({ item, label: expected[i] })));
    expect(here(3, 4).map(c => c.label)).toEqual(expected.slice(0, 2));
    expect(here(1, 2)).toEqual([{ item: list[2], label: "Rug" }]);
    expect(here(6, 4)).toEqual([]);
    list.forEach((item, index) => {
      expect(inventory.get(children[index + 1].value)).toBe(item);
      inventory.show(item);
      expect(select.selectedIndex).toBe(index + 1);
    });
  });

  it("keeps coordinates on overlapping names from different origins only where needed", () => {
    const { inventory, verify } = picker();
    const list = rugs([1, 2, 3, 2], [2, 2, 2, 3]);
    inventory.bind(list);
    verify(list);
    expect(inventory.layers(list).map(c => c.label)).toEqual(["Rug · 2, 2", "Rug · 1, 2"]);
    expect(inventory.layers([list[0]]).map(c => c.label)).toEqual(["Rug"]);
  });

  it("refreshes affected siblings on add, resize, reorder and removal without replacing unchanged options", () => {
    const { inventory, children, select } = picker();
    const [big, small] = rugs([2, 2, 1, 1], [2, 2, 2, 3]);
    const other = { ...small, index: 7, x: 5 };
    const text = () => children.slice(1).map(c => c.text);
    inventory.bind([small, other]);
    const [, original, untouched] = children;
    inventory.bind([big, small, other]);
    expect(text()).toEqual(["2×3 · Rug · 2, 2", "1×1 · Rug · 2, 2", "Rug · 5, 2"]);
    expect(children[2]).not.toBe(original);
    const first = children[1];
    const resized = { ...small, w: 2, h: 3 };
    inventory.bind([big, resized, other]);
    expect(children[1]).not.toBe(first);
    expect(text()).toEqual(["2×3 (1/2) · Rug · 2, 2", "2×3 (2/2) · Rug · 2, 2", "Rug · 5, 2"]);
    const current = { ...resized };
    inventory.bind([current, big, other]);
    expect(children[1].value).toBe(itemKey(resized));
    expect(inventory.get(children[1].value)).toBe(current);
    expect(inventory.layers([big])[0].label).toBe("2×3 (2/2) · Rug · 2, 2");
    inventory.bind([big, other]);
    expect(text()).toEqual(["Rug · 2, 2", "Rug · 5, 2"]);
    expect(inventory.layers([big])[0].label).toBe("Rug");
    expect(children[2]).toBe(untouched);
    expect(select.replaceChildren).toHaveBeenCalledOnce();
  });

  it.each([16, 17])("counts removals and insertions when relabeling %i siblings", count => {
    const { inventory, select } = picker();
    const [rug] = rugs([1, 1, 1, 1]);
    const list = Array.from({ length: count }, (_, index) => ({ ...rug, index }));
    inventory.bind(list);
    inventory.bind([{ ...list[0], w: 2 }, ...list.slice(1)]);
    // Every old rank changes. Sixteen replacements take exactly 32 live changes.
    expect(select.replaceChildren).toHaveBeenCalledTimes(count === 16 ? 1 : 2);
    expect(select.insertBefore).toHaveBeenCalledTimes(count === 16 ? 16 : 0);
  });

  it("keeps unchanged options and batches a changed group of 4,000 matching layers", () => {
    const { inventory, children, select } = picker();
    const [rug] = rugs([1, 1, 1, 1]);
    const list = Array.from({ length: 4000 }, (_, index) => ({ ...rug, index }));
    inventory.bind(list);
    const first = children[1];
    expect(first.text).toBe("1×1 (1/4000) · Rug · 1, 1");
    expect(children.at(-1)?.text).toBe("1×1 (4000/4000) · Rug · 1, 1");
    inventory.bind(list.map(i => ({ ...i })));
    expect(children[1]).toBe(first);
    expect(select.replaceChildren).toHaveBeenCalledOnce();
    inventory.bind(list.slice(1));
    expect(children[1].text).toBe("1×1 (1/3999) · Rug · 1, 1");
    expect(select.replaceChildren).toHaveBeenCalledTimes(2);
    expect(select.insertBefore).not.toHaveBeenCalled();
  });

  it("starts the count over for identical footprints at another origin", () => {
    const { inventory, children } = picker();
    const list = rugs([1, 2, 2, 3], [2, 2, 2, 3], [1, 2, 2, 3], [2, 2, 2, 3]);
    inventory.bind(list);
    const expected = [
      "2×3 (1/2) · Rug · 2, 2", "2×3 (1/2) · Rug · 1, 2",
      "2×3 (2/2) · Rug · 2, 2", "2×3 (2/2) · Rug · 1, 2",
    ];
    expect(children.slice(1).map(c => c.text)).toEqual(expected);
    expect(inventory.layers(list).map(c => c.label)).toEqual(expected);
  });

  it("keeps all unchanged options when moving across a dense floor, undoing and redoing", () => {
    const { select, children, inventory, verify } = picker();
    const floor = buildDefaultBuilding().floors[0];
    const source = itemsFor(floor).find(i => i.layer === "furniture")!;
    const list = Array.from({ length: 3900 }, (_, index) => ({
      ...source, index, x: (index % 64) * 2, y: Math.floor(index / 64) * 2,
    }));
    inventory.bind(list);
    const fixed = children.slice(2);
    const moved = [...list.slice(1), { ...list[0], y: 127 }];
    for (const current of [moved, list, moved]) {
      inventory.bind(current);
      verify(current);
      const start = current === list ? 2 : 1;
      expect(fixed.every((node, i) => node === children[i + start])).toBe(true);
      inventory.show(current.at(-1));
      expect(select.selectedIndex).toBe(current.length);
    }
    expect(select.replaceChildren).toHaveBeenCalledOnce();
    expect(select.insertBefore).toHaveBeenCalledTimes(3);
  });

  it("batches a wholesale reordering even if the visible entries all have the same keys", () => {
    const { select, inventory, verify } = picker();
    const list = itemsFor(buildDefaultBuilding().floors[0]);
    inventory.bind(list);
    const reversed = [...list].reverse();
    inventory.bind(reversed);
    verify(reversed);
    expect(select.replaceChildren).toHaveBeenCalledTimes(2);
    expect(select.insertBefore).not.toHaveBeenCalled();
  });

  it("resolves an identical key and label to the current record, even after an import", () => {
    const { select, children, inventory } = picker();
    const source = itemsFor(buildDefaultBuilding().floors[0]);
    const other = itemsFor(structuredClone(buildDefaultBuilding().floors[0]));
    const key = itemKey(source[0]);
    inventory.bind(source);
    const option = children[1];
    inventory.bind(other);
    expect(children[1]).toBe(option);
    expect(inventory.get(key)).toBe(other[0]);
    expect(inventory.get(key)!.floor).not.toBe(source[0].floor);
    inventory.show(other[0]);
    expect(select.selectedIndex).toBe(1);
    inventory.bind([]);
    expect(inventory.get(key)).toBeUndefined();
    inventory.show(source[0]);
    expect(select.selectedIndex).toBe(0);
    expect(children).toHaveLength(1);
  });

  it("handles layered items, reordered controls, insertion, rename, deletion and floor changes", () => {
    const { inventory, verify, select } = picker();
    const [ground, upper] = buildDefaultBuilding().floors;
    const [one, two, three] = itemsFor(ground);
    const sameLabel = { ...one, index: 400, layer: "furniture" as const };
    const renamed = { ...two, label: "East <table> & seats" };
    function check(items: Item[], labels?: string[]) {
      inventory.bind(items);
      verify(items, labels);
      items.forEach((item, i) => {
        expect(inventory.get(itemKey(item))).toBe(item);
        inventory.show(item);
        expect(select.selectedIndex).toBe(i + 1);
      });
    }
    check([one, two, three]);
    check([three, one, two]);
    check([sameLabel, three, one, renamed], [
      "Furniture · " + one.label, three.label, "Floor link · " + one.label, renamed.label,
    ]);
    check([one, renamed]);
    check(itemsFor(upper));
    check(itemsFor(ground));
    expect(inventory.get(itemKey(sameLabel))).toBeUndefined();
  });
});
