import { generateNKeysBetween } from "fractional-indexing";
import { newerElement, type WhiteboardElement } from "@pixeloffice/shared";

// The SDK's base-62 keys start with a letter encoding the integer length.
// A fractional suffix cannot end with zero. The smallest integer is reserved.
function validIndex(key: unknown): key is string {
  if (typeof key !== "string" || !/^[A-Za-z][0-9A-Za-z]+$/.test(key)) return false;
  const offset = key[0] >= "a" ? key.charCodeAt(0) - "a".charCodeAt(0) : "Z".charCodeAt(0) - key.charCodeAt(0);
  const length = offset + 2;
  return key.length >= length && (key.length === length || !key.endsWith("0")) && !/^A0{26}$/.test(key);
}

/** Presentation only. Never let the editor normalize an authoritative record.
 * Wholly unindexed old scenes already have the SDK's default insertion order.
 * For mixed scenes give each missing/broken index its original insertion slot
 * (including erased slots), so moving another layer cannot move that anchor.
 * Valid keys sort ordinally, with the SDK's stable ID tie for concurrent edits. */
export function boardLayers(records: ReadonlyMap<string, WhiteboardElement>): WhiteboardElement[] {
  return structuredClone(presentationOrder(records));
}

function presentationOrder(records: ReadonlyMap<string, WhiteboardElement>): WhiteboardElement[] {
  const ordered = [...records.values()];
  if (ordered.every(e => !e.isDeleted && e.index == null)) return ordered;
  const layers: (WhiteboardElement & { index: string })[] = [];
  let slots: string[] | undefined;
  for (const [slot, record] of ordered.entries()) {
    if (record.isDeleted) continue;
    const index = validIndex(record.index) ? record.index :
      (slots ??= generateNKeysBetween(null, null, records.size))[slot];
    layers.push({ ...record, index });
  }
  layers.sort((a, b) => ordinal(a.index, b.index) || ordinal(a.id, b.id));
  return layers;
}

function ordinal(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type LayerStamp = Pick<WhiteboardElement, "version" | "versionNonce"> & { index?: unknown };
export interface LayerMove {
  /** Actual post-command order and selected records that changed position. */
  order: string[];
  moved: ReadonlySet<string>;
  /** Only untouched repairs of duplicate keys in this exact applied scene. */
  repairs: ReadonlyMap<string, { source: LayerStamp; applied: LayerStamp }>;
}

export function sameLayer(a: LayerStamp, b: LayerStamp) {
  return a.index === b.index && a.version === b.version && (a.versionNonce ?? 0) === (b.versionNonce ?? 0);
}

/** The SDK makes a tied run strictly increasing on restore. An insertion
 * between two such keys may not be expressible by the moved keys alone.
 * Prefer the existing ID tie. Otherwise take only the required suffix of
 * already repaired stamps, always preserving the winner's original body. */
export function splitLayers(current: ReadonlyMap<string, WhiteboardElement>,
    elements: WhiteboardElement[], { order, moved, repairs }: LayerMove): Map<string, WhiteboardElement> | "blocked" | undefined {
  const projected = new Map(current);
  for (const element of elements) {
    const prior = current.get(element.id);
    if (!prior || newerElement(element, prior)) projected.set(element.id, element);
  }
  const matches = () => {
    const layers = presentationOrder(projected);
    return layers.length === order.length && layers.every((e, i) => e.id === order[i]);
  };
  if (matches()) return;
  const patch = new Map<string, WhiteboardElement>();
  for (const id of moved) {
    const edit = projected.get(id), prior = current.get(id);
    if (!edit || !prior || prior.isDeleted || edit.isDeleted || edit.version <= prior.version ||
        edit.type === "image" || edit.fileId != null) return "blocked";
    patch.set(id, edit);
  }
  let left = -1;
  let suffix: string | undefined;
  for (const [i, id] of order.entries()) {
    if (moved.has(id)) continue;
    const repair = repairs.get(id);
    const key = repair?.source.index;
    const prior = current.get(id);
    if (!repair || !validIndex(key) || (prior && sameLayer(prior, repair.applied))) {
      suffix = undefined;
      left = i;
      continue;
    }
    const start = order[left];
    const split = i > left + 1 && current.get(start)?.index === key;
    if (split || suffix === key) {
      if (!prior || prior.isDeleted || !sameLayer(prior, repair.source)) return "blocked";
      // If every intervening ID fits, the moved records alone can use the tie.
      const inserted = order.slice(left + 1, i);
      const fits = suffix !== key && inserted.every((next, n) => order[left + n] < next && next < id);
      if (fits) {
        for (const next of inserted) patch.set(next, { ...patch.get(next)!, index: key });
      } else {
        const { version, versionNonce, index } = repair.applied;
        if (!validIndex(index) || version <= prior.version || prior.type === "image" || prior.fileId != null) return "blocked";
        patch.set(id, { ...prior, index, version, versionNonce });
        suffix = key;
      }
    } else suffix = undefined;
    left = i;
  }
  for (const [id, value] of patch) projected.set(id, value);
  return matches() ? patch : "blocked";
}
