import type { Direction } from "@pixeloffice/shared";

type Availability = "idle" | "stepping" | "locked";

/** Buttons supply direction only. The ordinary movement loop still owns
 * collisions, animation, floor changes and sending the final stop. */
export interface WalkControls {
  press(pointer: number, direction: Direction, releaseCapture: () => void): boolean;
  release(pointer: number): void;
  cancel(pointer?: number): void;
  activate(direction: Direction): boolean;
}

interface Contact {
  pointer: number;
  direction: Direction;
  releaseCapture: () => void;
  canTap: boolean;
}

/** One live contact OR one idle tap waiting for a render. No step queue. */
export class WalkInput implements WalkControls {
  private contact?: Contact;
  private tap?: Direction;

  constructor(
    private readonly availability: () => Availability,
    private readonly changed: () => void,
  ) {}

  press(pointer: number, direction: Direction, releaseCapture: () => void): boolean {
    const state = this.availability();
    if (this.contact || this.tap || state === "locked") return false;
    this.contact = { pointer, direction, releaseCapture, canTap: state === "idle" };
    this.changed();
    return true;
  }

  release(pointer: number): void {
    const current = this.contact;
    if (current?.pointer !== pointer) return;
    this.contact = undefined;
    if (current.canTap && this.availability() === "idle") this.tap = current.direction;
    current.releaseCapture();
    this.changed();
  }

  /** An explicit non-pointer button activation is a single step. */
  activate(direction: Direction): boolean {
    if (this.contact || this.tap || this.availability() !== "idle") return false;
    this.tap = direction;
    this.changed();
    return true;
  }

  cancel(pointer?: number): void {
    // The browser sends lostpointercapture after a normal pointerup too.
    // That notification must not cancel a completed quick tap.
    if (pointer !== undefined && pointer !== this.contact?.pointer) return;
    if (!this.contact && !this.tap) return;
    this.reset();
    this.changed();
  }

  /** Discard input silently when the scene owns the next pose. */
  reset(): void {
    const current = this.contact;
    this.contact = undefined;
    this.tap = undefined;
    current?.releaseCapture();
  }

  /** Keyboard wins even between frames. Never resume the old contact. */
  held(keyboard: Direction | null): Direction | null {
    if (keyboard && (this.contact || this.tap)) this.reset();
    return keyboard ?? this.contact?.direction ?? null;
  }

  /** Only an idle movement update consumes a tap. Observation of a hold
   * during tween completion or a key edge cannot consume it. */
  take(keyboard: Direction | null): Direction | null {
    const direction = this.held(keyboard) ?? this.tap ?? null;
    this.tap = undefined;
    if (this.contact) this.contact.canTap = false;
    return direction;
  }
}
