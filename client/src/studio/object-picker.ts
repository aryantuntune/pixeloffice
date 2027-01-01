import { itemKey, type Item, type Layer } from "./items";

// Limit live insert/remove operations. Batch larger replacements off the page.
const MAX_LIVE_CHANGES = 32;

interface Choice {
  item: Item;
  index: number;
  text: string;
  option: HTMLOptionElement;
}

function atOrigin(item: Item, name = item.label) {
  return name + " · " + item.x + ", " + item.y;
}

const categories: Record<Layer, string> = {
  desk: "Desk", furniture: "Furniture", wall: "Wall", collision: "Legacy obstacle",
  spawn: "Floor entrance", portal: "Floor link", area: "Area", anchor: "Standing spot",
};

// Apply this after coordinates, sizes and paint order. Native options and
// layer buttons collapse spaces. Keep the original text and reserve even
// unique labels so an authored name cannot collide with a new qualifier.
function distinguish(items: readonly Item[], labels: string[]) {
  const rendered = labels.map(label => label.replace(/[ \t\n\f\r]+/g, " ").replace(/^ | $/g, ""));
  const reserved = new Set<string>();
  const repeated = new Set<string>();
  for (const name of rendered) {
    if (reserved.has(name)) repeated.add(name);
    reserved.add(name);
  }
  if (!repeated.size) return labels;

  const next = new Map<string, number>();
  return labels.map((label, index) => {
    const name = rendered[index];
    if (!repeated.has(name)) return label;
    // Lead with the category so it remains visible in a narrow select.
    const category = categories[items[index].layer];
    const key = category + " · " + name;
    let count = next.get(key) ?? 1;
    let prefix = count === 1 ? category : category + " (" + count + ")";
    while (reserved.has(prefix + " · " + name)) {
      count++;
      prefix = category + " (" + count + ")";
    }
    next.set(key, count + 1);
    reserved.add(prefix + " · " + name);
    return prefix + " · " + label;
  });
}

function groups(items: readonly Item[], key: (item: Item) => string) {
  const result = new Map<string, Item[]>();
  for (const item of items) {
    const name = key(item);
    const group = result.get(name);
    if (group) group.push(item);
    else result.set(name, [item]);
  }
  return result;
}

// Use the whole floor's front-to-back order. A neighboring tile can show
// fewer layers without changing a rug's dimensions or its local ordinal.
function furnitureLabels(items: readonly Item[]) {
  const labels = new Map<Item, string>();
  const furniture = items.filter(item => item.layer === "furniture");
  for (const matches of groups(furniture, atOrigin).values()) {
    if (matches.length === 1) continue;
    for (const [size, layers] of groups(matches, item => item.w + "×" + item.h)) {
      layers.forEach((item, i) => {
        const order = layers.length > 1 ? " (" + (i + 1) + "/" + layers.length + ")" : "";
        labels.set(item, atOrigin(item, size + order + " · " + item.label));
      });
    }
  }
  return labels;
}

/** Native select for the currently bound floor. Keys identify option slots,
 * never persistent objects. Always resolve a selection to the latest item. */
export class ObjectPicker {
  private choices = new Map<string, Choice>();
  private qualified = new Map<Item, string>();
  private readonly prompt = new Option("Find an object…", "");

  constructor(private readonly select: HTMLSelectElement) {}

  get(key: string) { return this.choices.get(key)?.item; }

  layers(items: readonly Item[]) {
    const names = groups(items, item => item.label);
    const labels = items.map(item => {
      const repeat = item.layer === "furniture" && names.get(item.label)!.length > 1;
      return this.qualified.get(item) ?? (repeat ? atOrigin(item) : item.label);
    });
    const distinct = distinguish(items, labels);
    return items.map((item, index) => ({ item, label: distinct[index] }));
  }

  show(item?: Item) {
    const index = item && this.choices.get(itemKey(item))?.index;
    this.select.selectedIndex = index === undefined ? 0 : index + 1;
  }

  bind(items: readonly Item[]) {
    this.qualified = furnitureLabels(items);
    const labels = distinguish(items, items.map(item => this.qualified.get(item) ?? atOrigin(item)));
    const previous = this.choices;
    const next = new Map<string, Choice>();
    let reused = 0;
    let last = -1;
    let reordered = false;
    items.forEach((item, index) => {
      const key = itemKey(item);
      const old = previous.get(key);
      const text = labels[index];
      const reusable = old && old.text === text;
      if (reusable) {
        reused++;
        if (old.index < last) reordered = true;
        last = old.index;
      }
      next.set(key, { item, index, text, option: reusable ? old.option : new Option(text, key) });
    });

    // An import or floor change can replace thousands of rows. Detach once
    // before assembling a fresh fragment to avoid repeated live mutations.
    const changes = previous.size + next.size - 2 * reused;
    if (!previous.size || reordered || changes > MAX_LIVE_CHANGES) {
      this.select.replaceChildren();
      const fragment = document.createDocumentFragment();
      fragment.append(this.prompt);
      for (const row of next.values()) fragment.append(row.option);
      this.select.append(fragment);
    } else {
      // A moved object's new depth can place it anywhere in the hit order.
      // Remove changed rows first so the intervening choices stay in place.
      for (const [key, row] of previous) {
        if (next.get(key)?.option !== row.option) row.option.remove();
      }
      let cursor = this.prompt.nextSibling;
      for (const { option } of next.values()) {
        if (cursor === option) cursor = cursor.nextSibling;
        else this.select.insertBefore(option, cursor);
      }
    }
    this.choices = next;
    this.show();
  }
}
