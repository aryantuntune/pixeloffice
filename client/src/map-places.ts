import type { Area, BuildingSummary } from "@pixeloffice/shared";
import type { DisplayFloor } from "./floor-display";

export interface PlaceView {
  readonly selfId: string;
  readonly floor: DisplayFloor | null;
  readonly building: BuildingSummary | null;
}

export interface MapPlace {
  readonly name: string;
  readonly areas: readonly Area[];
  readonly meetingPoint?: string;
}

const key = (name: string) => name.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
  .trim().replace(/\s+/gu, " ").toLowerCase();

/** Only accepted geometry can supply a name. An old client or an inconsistent
 * floor summary cannot supply a trustworthy meeting point. */
function catalog({ floor, building }: PlaceView) {
  if (!floor?.id || !floor.name || !key(floor.name) || !building) return;
  const current = building.floors.find(entry => entry.id === floor.id);
  if (!current || current.name !== floor.name) return;
  const floorKey = key(floor.name);
  const uniqueFloor = building.floors.filter(entry => key(entry.name) === floorKey).length === 1;

  const groups = new Map<string, Area[]>();
  for (const area of floor.areas) {
    const id = key(area.name);
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(area);
    else groups.set(id, [area]);
  }
  const places: MapPlace[] = Array.from(groups.values(), areas => {
    const name = areas[0].name;
    // On a legacy floor with duplicate labels, show all matching regions.
    // A phrase must identify just one place on just one floor.
    return { name, areas, meetingPoint: uniqueFloor && areas.length === 1 ? name + " · " + floor.name : undefined };
  });
  return { floorName: floor.name, places };
}

export type CopyResult = "copied" | "manual";

/** One session's local map choices. A replacement retires the actual objects,
 * including pending clipboard feedback, even when all visible names match. */
export class MapPlaces {
  private owner?: PlaceView;
  private list?: ReturnType<typeof catalog>;
  private choice?: MapPlace;
  private marked?: MapPlace;
  private copying?: { place: MapPlace };

  get floorName() { return this.list?.floorName; }
  get selected() { return this.choice; }
  get highlight() { return this.marked; }

  update(view: PlaceView): boolean {
    if (this.owner?.floor === view.floor && this.owner.building === view.building &&
        this.owner.selfId === view.selfId) return false;
    this.owner = { floor: view.floor, building: view.building, selfId: view.selfId };
    this.list = catalog(view);
    this.marked = undefined;
    this.clearSelection();
    return true;
  }

  search(query: string): readonly MapPlace[] {
    const text = key(query);
    return this.list?.places.filter(place => key(place.name).includes(text)) ?? [];
  }

  select(place: MapPlace): boolean {
    if (!this.list?.places.includes(place)) return false;
    this.clearSelection();
    this.choice = place;
    return true;
  }

  clearSelection(): void {
    this.copying = undefined;
    this.choice = undefined;
  }

  showOnMap(): void {
    this.marked = this.choice;
  }

  clearHighlight(): void {
    this.marked = undefined;
  }

  async copy(write: (text: string) => Promise<void>): Promise<CopyResult | undefined> {
    const place = this.choice;
    if (!place?.meetingPoint || this.copying) return;
    const request = this.copying = { place };
    let result: CopyResult = "copied";
    try {
      await write(place.meetingPoint);
    } catch {
      result = "manual";
    }
    if (this.copying !== request) return;
    this.copying = undefined;
    return result;
  }
}
