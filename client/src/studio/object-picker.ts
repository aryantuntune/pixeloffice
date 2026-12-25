import { itemKey, type Item } from "./items";

// Limit live insert/remove operations. Batch larger replacements off the page.
const MAX_LIVE_CHANGES = 32;

interface Choice {
  item: Item;
  index: number;
  option: HTMLOptionElement;
}

function label(item: Item) {
  return item.label + " · " + item.x + ", " + item.y;
}

/** Native select for the currently bound floor. Keys identify option slots,
 * never persistent objects. Always resolve a selection to the latest item. */
export class ObjectPicker {
  private choices = new Map<string, Choice>();
  private readonly prompt = new Option("Find an object…", "");

  constructor(private readonly select: HTMLSelectElement) {}

  get(key: string) { return this.choices.get(key)?.item; }

  show(item?: Item) {
    const index = item && this.choices.get(itemKey(item))?.index;
    this.select.selectedIndex = index === undefined ? 0 : index + 1;
  }

  bind(items: readonly Item[]) {
    const previous = this.choices;
    const next = new Map<string, Choice>();
    let reused = 0;
    let last = -1;
    let reordered = false;
    items.forEach((item, index) => {
      const key = itemKey(item);
      const old = previous.get(key);
      const reusable = old && old.item.label === item.label && old.item.x === item.x && old.item.y === item.y;
      if (reusable) {
        reused++;
        if (old.index < last) reordered = true;
        last = old.index;
      }
      next.set(key, { item, index, option: reusable ? old.option : new Option(label(item), key) });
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
