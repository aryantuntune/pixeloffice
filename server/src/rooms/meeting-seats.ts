import { SlotAllocator } from "./slot-allocator";

/** Room-local assignments, independent of later calendar edits. The same
 * invitation ID can have a different destination for a later participant. */
export class MeetingSeats {
  private readonly slots = new SlotAllocator();
  private readonly held = new Map<string, { floorId: string; areaName: string }>();

  preview(id: string, member: string) { return this.slots.preview(id, member); }
  spaceFor(member: string) { return this.slots.spaceFor(member); }
  destinations() { return Array.from(this.held.values()); }

  assign(id: string, member: string, floorId: string, areaName: string) {
    this.releaseEverywhere(member, id);
    if (this.held.has(member)) return;
    this.slots.assign(id, member);
    this.held.set(member, { floorId, areaName });
  }

  release(id: string, member: string) {
    if (this.spaceFor(member) !== id) return;
    this.slots.release(id, member);
    this.held.delete(member);
  }

  releaseEverywhere(member: string, keep?: string) {
    const id = this.spaceFor(member);
    if (id !== undefined && id !== keep) this.release(id, member);
  }
}
