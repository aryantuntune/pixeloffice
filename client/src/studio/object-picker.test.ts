import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, parseBuilding } from "@pixeloffice/shared";
import { blankOffice } from "./floor-edits";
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
  function verify(items: Item[]) {
    expect(children.map(row => row.value)).toEqual(["", ...items.map(itemKey)]);
    expect(children.slice(1).map(row => row.text)).toEqual(items.map(i => i.label + " · " + i.x + ", " + i.y));
    expect(select.selectedIndex).toBe(0);
  }
  return { select, children, inventory, verify };
}

describe("Studio object picker", () => {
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
    for (const items of [
      [one, two, three], [three, one, two], [sameLabel, three, one, renamed], [one, renamed],
      itemsFor(upper), itemsFor(ground),
    ]) {
      inventory.bind(items);
      verify(items);
      items.forEach((item, i) => {
        expect(inventory.get(itemKey(item))).toBe(item);
        inventory.show(item);
        expect(select.selectedIndex).toBe(i + 1);
      });
    }
    expect(inventory.get(itemKey(sameLabel))).toBeUndefined();
  });
});
