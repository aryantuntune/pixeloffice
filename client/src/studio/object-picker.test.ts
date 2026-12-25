import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { itemKey, itemsFor, type Item } from "./items";
import { ObjectPicker } from "./object-picker";

afterEach(() => vi.unstubAllGlobals());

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
