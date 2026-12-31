export type Display = "Landscape" | "Portrait" | "Laptop";
export type Light = "Morning" | "Rain" | "Dusk";
export type Decoration = "Fern" | "Lamp" | "Clock" | "Pens" | "Books" | "Empty";
export type Frame = "hills" | "beacon" | "moon" | "empty";

export interface Desk {
  readonly light: Light;
  readonly screens: readonly Display[];
  readonly left: Decoration;
  readonly right: Decoration;
  readonly frame: Frame;
  readonly notes: boolean;
  readonly mug: boolean;
}

export interface DisplayLayout {
  readonly types: readonly Display[];
  readonly limit: number;
  canSet(screens: readonly Display[], index: number, type: Display): boolean;
  set(screens: readonly Display[], index: number, type: Display): readonly Display[];
  move(screens: readonly Display[], index: number, offset: -1 | 1): readonly Display[];
}

export interface DeskArtwork {
  draw(canvas: HTMLCanvasElement, desk: Desk): void;
  thumbnail(canvas: HTMLCanvasElement, light: Light): void;
}
